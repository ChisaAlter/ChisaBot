import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { CHAT_HISTORY_IMPORT_LIMITS } from "../../../shared/chat-history-import";
import type { AgentActor } from "../agents/profile-types";
import type { AppVariables } from "../auth/guards";
import { logger } from "../lib/logger";
import {
  ChatHistoryImportError,
  type ChatHistoryImportService,
  ChatHistoryParseError,
  ChatHistoryZipError,
} from "./history-import-service";

/**
 * `/api/conversations/import/*` 两阶段聊天记录导入路由（所有已登录用户可用）：
 * - `POST /preview`：上传 `.json` 或 `.zip`（≤ 25 MB），自动识别格式并返回可勾选的会话清单与重复标记；
 * - `POST /commit`：校验目标机器人归属后，将选中会话写入 `chisabot_local_threads`。
 */

function actorOf(c: { var: AppVariables }): AgentActor {
  const actor = c.var.actor;
  return {
    id: actor.id,
    role: actor.role === "admin" ? "admin" : "user",
    // 组织上下文不能丢：丢了 agentProfileStore 的组织过滤就会失效（跨组织选 Bot）。
    ...(actor.organizationId ? { organizationId: actor.organizationId } : {}),
    ...(actor.orgRole ? { orgRole: actor.orgRole } : {}),
    ...(actor.permissions ? { permissions: actor.permissions } : {}),
  };
}

function parseSelectedIndices(raw: FormDataEntryValue | null): number[] {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new ChatHistoryImportError("缺少 selectedIndices 参数。", 400, "MISSING_SELECTION");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ChatHistoryImportError(
      "selectedIndices 参数必须是合法的 JSON 数组。",
      400,
      "INVALID_SELECTION",
    );
  }
  if (!Array.isArray(parsed)) {
    throw new ChatHistoryImportError(
      "selectedIndices 参数必须是数组。",
      400,
      "INVALID_SELECTION",
    );
  }
  const indices: number[] = [];
  for (const item of parsed) {
    const n = Number(item);
    if (!Number.isInteger(n) || n < 0) {
      throw new ChatHistoryImportError(
        "selectedIndices 必须包含非负整数。",
        400,
        "INVALID_SELECTION",
      );
    }
    indices.push(n);
  }
  return indices;
}

async function readMultipartUpload(req: Request): Promise<{
  form: FormData;
  bytes: Buffer;
  fileName: string;
  mimeType: string;
}> {
  const contentType = (req.headers.get("content-type") ?? "").toLowerCase();
  if (contentType && !contentType.includes("multipart/form-data")) {
    throw new ChatHistoryImportError(
      "请使用 multipart/form-data 表单并通过 file 字段上传聊天记录文件。",
      400,
      "INVALID_CONTENT_TYPE",
    );
  }
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    throw new ChatHistoryImportError(
      "无法读取上传表单，请确认文件完整且未超出 25 MB 上限。",
      400,
      "INVALID_FORM_DATA",
    );
  }

  const file = form.get("file");
  if (!(file instanceof Blob)) {
    throw new ChatHistoryImportError(
      "请通过表单字段 file 上传 .json 或 .zip 文件。",
      400,
      "MISSING_FILE",
    );
  }
  if (file.size > CHAT_HISTORY_IMPORT_LIMITS.maxUploadBytes) {
    throw new ChatHistoryImportError(
      "文件大小超出 25 MB 同步导入上限，请拆分后重试。",
      413,
      "FILE_TOO_LARGE",
    );
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  const fileName =
    file instanceof File && file.name ? file.name : "conversations.json";
  const mimeType = file.type || "";
  return { form, bytes, fileName, mimeType };
}

export function createChatHistoryImportRoutes(deps: {
  service: ChatHistoryImportService;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const { service, requireUser } = deps;
  const app = new Hono<{ Variables: AppVariables }>();

  app.use("*", requireUser);
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  app.onError((error, c) => {
    if (error instanceof z.ZodError) {
      return c.json(
        { error: error.issues[0]?.message ?? "请求参数格式不正确。" },
        400,
      );
    }
    if (error instanceof ChatHistoryZipError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof ChatHistoryParseError) {
      return c.json({ error: error.message, code: error.code }, error.status);
    }
    if (error instanceof ChatHistoryImportError) {
      return c.json(
        {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        },
        error.status,
      );
    }
    // 严格禁止输出任何原始对话内容或错误体文本，仅记录错误类型与路径
    logger.error(
      JSON.stringify({
        type: "chat-history-import-error",
        route: c.req.path,
        error: error instanceof Error ? error.name : "UnknownError",
      }),
    );
    return c.json({ error: "聊天记录导入服务暂时不可用，请重试。" }, 503);
  });

  const limitMiddleware = bodyLimit({
    maxSize: CHAT_HISTORY_IMPORT_LIMITS.maxRequestBodyBytes,
    onError: (c) =>
      c.json(
        {
          error: "上传文件超出 25 MB 同步导入上限，请拆分后重试。",
          code: "FILE_TOO_LARGE",
        },
        413,
      ),
  });

  app.post("/preview", limitMiddleware, async (c) => {
    const upload = await readMultipartUpload(c.req.raw);
    const preview = await service.previewImport(actorOf(c), {
      bytes: upload.bytes,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
    });
    return c.json({ preview });
  });

  app.post("/commit", limitMiddleware, async (c) => {
    const upload = await readMultipartUpload(c.req.raw);
    const rawAgentId = upload.form.get("agentId");
    if (typeof rawAgentId !== "string" || !rawAgentId.trim()) {
      return c.json(
        { error: "请选择要导入的目标机器人。", code: "MISSING_AGENT" },
        400,
      );
    }
    const selectedIndices = parseSelectedIndices(
      upload.form.get("selectedIndices"),
    );
    const rawDigest = upload.form.get("fileDigest");
    const fileDigest =
      typeof rawDigest === "string" && rawDigest.trim()
        ? rawDigest.trim()
        : undefined;
    const rawSkipDuplicates = upload.form.get("skipDuplicates");
    const skipDuplicates = rawSkipDuplicates !== "false";

    const result = await service.commitImport(actorOf(c), {
      bytes: upload.bytes,
      fileName: upload.fileName,
      mimeType: upload.mimeType,
      agentId: rawAgentId.trim(),
      selectedIndices,
      ...(fileDigest ? { fileDigest } : {}),
      skipDuplicates,
    });
    return c.json({ result });
  });

  return app;
}
