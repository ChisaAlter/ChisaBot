import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import {
  CHAT_HISTORY_IMPORT_LIMITS,
  type ChatHistoryImportCommitFailure,
  type ChatHistoryImportCommitItem,
  type ChatHistoryImportCommitResult,
  type ChatHistoryImportPreview,
  type ChatHistoryPreviewConversation,
} from "../../../shared/chat-history-import";
import type { AgentProfileStore } from "../agents/profile-store";
import type { AgentActor } from "../agents/profile-types";
import { syncDirectThreadSearchMessages } from "../channels/search-index";
import type { Database } from "../db/client";
import { localThreads } from "../db/schema/conversations";
import { sha256Hex } from "../lib/runtime-helpers";
import {
  ChatHistoryParseError,
  type ParsedHistoryDocument,
  parseChatHistoryJsonText,
} from "./history-import-parsers";
import {
  ChatHistoryZipError,
  extractHistoryJsonFromZip,
  isZipBuffer,
} from "./history-import-zip";

/**
 * 聊天记录两阶段导入服务（Preview + Commit）。
 *
 * 工程与安全约束：
 * - 严格按 `actor.id` 隔离：`owner_user_id` 恒由服务端认证身份派生；
 * - 写入前在事务内通过 `agentProfileStore.getWithin` 验证 `agentId` 归属与可见性；
 * - 零新增表 / 零迁移：将去重指纹写入 `chisabot_local_threads.state.chisabotImport`；
 * - 事务级 `pg_advisory_xact_lock` 防止并发重复提交产生重复行；
 * - 绝不在日志中输出任何原始对话内容或用户消息文本。
 */

export class ChatHistoryImportError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 413 = 400,
    readonly code?: string,
  ) {
    super(message);
    this.name = "ChatHistoryImportError";
  }
}

export type ChatHistoryUploadInput = {
  bytes: Buffer;
  fileName: string;
  mimeType: string;
};

export type ChatHistoryCommitInput = ChatHistoryUploadInput & {
  agentId: string;
  selectedIndices: number[];
  fileDigest?: string;
  skipDuplicates?: boolean;
};

export type ChatHistoryImportService = {
  previewImport(
    actor: AgentActor,
    upload: ChatHistoryUploadInput,
  ): Promise<ChatHistoryImportPreview>;
  commitImport(
    actor: AgentActor,
    input: ChatHistoryCommitInput,
  ): Promise<ChatHistoryImportCommitResult>;
};

const ALLOWED_EXTENSIONS = new Set([".json", ".zip"]);
const BLOCKED_MIME_PREFIXES = [
  "image/",
  "video/",
  "audio/",
  "font/",
];
const BLOCKED_MIME_EXACT = new Set([
  "application/pdf",
  "application/x-msdownload",
  "application/x-executable",
  "application/x-sh",
  "text/html",
  "text/csv",
  "application/xml",
  "text/xml",
]);

function fileExtensionOf(fileName: string): string {
  const idx = fileName.lastIndexOf(".");
  return idx >= 0 ? fileName.slice(idx).toLowerCase() : "";
}

function validateAndDecodeUpload(upload: ChatHistoryUploadInput): {
  fileDigest: string;
  parsed: ParsedHistoryDocument;
} {
  const { bytes, fileName, mimeType } = upload;
  if (bytes.length === 0) {
    throw new ChatHistoryImportError("上传的文件为空，请选择有效的导出文件。", 400, "EMPTY_FILE");
  }
  if (bytes.length > CHAT_HISTORY_IMPORT_LIMITS.maxUploadBytes) {
    throw new ChatHistoryImportError(
      "文件大小超出 25 MB 同步导入上限，请拆分后重试。",
      413,
      "FILE_TOO_LARGE",
    );
  }

  const normalizedMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (
    BLOCKED_MIME_PREFIXES.some((prefix) => normalizedMime.startsWith(prefix)) ||
    BLOCKED_MIME_EXACT.has(normalizedMime)
  ) {
    throw new ChatHistoryImportError(
      `不支持的文件类型（${normalizedMime}）。请上传 .json 或 .zip 格式的聊天记录导出文件。`,
      400,
      "UNSUPPORTED_MIME",
    );
  }

  const ext = fileExtensionOf(fileName);
  const looksZip = isZipBuffer(bytes);
  if (ext && !ALLOWED_EXTENSIONS.has(ext) && !looksZip) {
    throw new ChatHistoryImportError(
      `不支持的文件后缀（${ext}）。请上传 .json 或 .zip 格式的聊天记录导出文件。`,
      400,
      "UNSUPPORTED_EXTENSION",
    );
  }

  const fileDigest = sha256Hex(bytes);

  let jsonText: string;
  if (looksZip || ext === ".zip" || normalizedMime === "application/zip" || normalizedMime === "application/x-zip-compressed") {
    const extracted = extractHistoryJsonFromZip(bytes);
    jsonText = extracted.jsonBytes.toString("utf8");
  } else {
    jsonText = bytes.toString("utf8");
  }

  const parsed = parseChatHistoryJsonText(jsonText);
  return { fileDigest, parsed };
}

type QueryExecutor = Pick<Database, "select">;

async function findExistingDigests(
  executor: QueryExecutor,
  ownerUserId: string,
  digests: readonly string[],
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (digests.length === 0) return map;

  const digestExpr = sql<string>`${localThreads.state}->'chisabotImport'->>'sourceDigest'`;
  // 分批查询，避免单次 IN 子句参数过多
  const CHUNK_SIZE = 500;
  for (let i = 0; i < digests.length; i += CHUNK_SIZE) {
    const chunk = digests.slice(i, i + CHUNK_SIZE);
    const rows = await executor
      .select({
        id: localThreads.id,
        digest: digestExpr,
      })
      .from(localThreads)
      .where(
        and(
          eq(localThreads.ownerUserId, ownerUserId),
          inArray(digestExpr, chunk),
        ),
      );
    for (const row of rows) {
      if (row.digest && !map.has(row.digest)) {
        map.set(row.digest, row.id);
      }
    }
  }
  return map;
}

export function createChatHistoryImportService(deps: {
  database: Database;
  agentProfileStore: AgentProfileStore;
}): ChatHistoryImportService {
  const { database, agentProfileStore } = deps;

  return {
    async previewImport(actor, upload) {
      const { fileDigest, parsed } = validateAndDecodeUpload(upload);
      const digests = parsed.conversations.map((c) => c.sourceDigest);
      const existing = await findExistingDigests(database, actor.id, digests);

      let totalMessages = 0;
      let duplicateCount = 0;
      const conversations: ChatHistoryPreviewConversation[] =
        parsed.conversations.map((conv) => {
          const existingThreadId = existing.get(conv.sourceDigest);
          const isDuplicate = existingThreadId !== undefined;
          if (isDuplicate) duplicateCount += 1;
          totalMessages += conv.messages.length;
          return {
            index: conv.index,
            sourceDigest: conv.sourceDigest,
            title: conv.title,
            messageCount: conv.messages.length,
            createdAt: conv.createdAt,
            updatedAt: conv.updatedAt,
            isDuplicate,
            ...(existingThreadId ? { existingThreadId } : {}),
          };
        });

      return {
        format: parsed.format,
        fileName: upload.fileName || "conversations.json",
        fileSize: upload.bytes.length,
        fileDigest,
        totalConversations: conversations.length,
        totalMessages,
        duplicateCount,
        conversations,
      };
    },

    async commitImport(actor, input) {
      const agentId = input.agentId.trim();
      if (!agentId) {
        throw new ChatHistoryImportError("请选择要导入的目标机器人。", 400, "MISSING_AGENT");
      }

      const uniqueIndices = [...new Set(input.selectedIndices)].filter(
        (n) => Number.isInteger(n) && n >= 0,
      );
      if (uniqueIndices.length === 0) {
        throw new ChatHistoryImportError(
          "请至少选择 1 段对话再执行导入。",
          400,
          "EMPTY_SELECTION",
        );
      }

      const { fileDigest, parsed } = validateAndDecodeUpload(input);
      if (input.fileDigest && input.fileDigest !== fileDigest) {
        throw new ChatHistoryImportError(
          "上传文件与预览阶段不一致，请重新选择文件后再导入。",
          409,
          "DIGEST_MISMATCH",
        );
      }

      const skipDuplicates = input.skipDuplicates !== false;
      const selectedConvs = uniqueIndices
        .map((idx) => parsed.conversations[idx])
        .filter((item): item is NonNullable<typeof item> => item !== undefined);

      if (selectedConvs.length === 0) {
        throw new ChatHistoryImportError(
          "所选对话索引超出文件范围，请重新预览后再导入。",
          400,
          "INVALID_SELECTION",
        );
      }

      const imported: ChatHistoryImportCommitItem[] = [];
      const skippedDigests: string[] = [];
      const failed: ChatHistoryImportCommitFailure[] = [];

      await database.transaction(
        async (tx) => {
          // 1. 事务内校验目标机器人归属与可见性（严格租户隔离）
          const profile = await agentProfileStore.getWithin(tx, actor, agentId);
          if (!profile) {
            throw new ChatHistoryImportError(
              "指定的机器人不存在或你无权访问该机器人。",
              404,
              "AGENT_NOT_FOUND",
            );
          }

          // 2. 同一用户串行化导入提交，杜绝并发双击造成重复行
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${`chat-history-import:${actor.id}`}))`,
          );

          // 3. 在锁内复查已有指纹
          const existing = await findExistingDigests(
            tx,
            actor.id,
            selectedConvs.map((c) => c.sourceDigest),
          );

          const importedAt = new Date().toISOString();
          const now = new Date();

          for (const conv of selectedConvs) {
            if (skipDuplicates && existing.has(conv.sourceDigest)) {
              skippedDigests.push(conv.sourceDigest);
              continue;
            }

            const threadId = `imp-${randomUUID()}`;
            const createdAtDate = conv.createdAt
              ? new Date(conv.createdAt)
              : now;
            const updatedAtDate = conv.updatedAt
              ? new Date(conv.updatedAt)
              : createdAtDate;

            await tx.insert(localThreads).values({
              id: threadId,
              ownerUserId: actor.id,
              organizationId: actor.organizationId ?? null,
              agentId,
              name: conv.title,
              archived: false,
              messages: conv.messages,
              state: {
                chisabotImport: {
                  format: parsed.format,
                  sourceDigest: conv.sourceDigest,
                  importedAt,
                },
              },
              snapshotSequence: 0n,
              threadKind: "primary",
              createdAt: createdAtDate,
              updatedAt: updatedAtDate,
            });

            await syncDirectThreadSearchMessages(tx, {
              threadId,
              ownerUserId: actor.id,
              channelId: "",
              agentId,
              messages: conv.messages,
              fallbackTimestamp: updatedAtDate,
              cacheKey: database,
            });

            existing.set(conv.sourceDigest, threadId);
            imported.push({
              index: conv.index,
              threadId,
              title: conv.title,
              messageCount: conv.messages.length,
              updatedAt: updatedAtDate.toISOString(),
            });
          }
        },
        { isolationLevel: "read committed" },
      );

      // 按 updatedAt 降序取最新导入的线程作为快捷打开目标
      let latestThreadId: string | null = null;
      let latestMs = -1;
      for (const item of imported) {
        const ms = Date.parse(item.updatedAt);
        if (ms >= latestMs) {
          latestMs = ms;
          latestThreadId = item.threadId;
        }
      }

      return {
        agentId,
        format: parsed.format,
        importedCount: imported.length,
        skippedDuplicateCount: skippedDigests.length,
        failedCount: failed.length,
        imported,
        skippedDigests,
        failed,
        latestThreadId,
      };
    },
  };
}

export { ChatHistoryParseError, ChatHistoryZipError };
