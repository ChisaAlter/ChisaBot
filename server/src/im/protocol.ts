import type { ContentPart, Message } from "@ag-ui/client";
import type { ImPlatform } from "../../../shared/im";
import {
  AUTHORITY,
  escapeNotes,
  fromNote,
  type ProvenanceAuthority,
} from "../../../shared/provenance";
import {
  resolveTurnContext,
  type TurnContext,
} from "../../../shared/turn-context";
import { parseSilentControlToken } from "../agents/reply-gate";
import { markdownToPlain } from "./text";
import type { ImAdapter, ImInbound, ImInboundAttachment } from "./types";

export const IM_INITIATOR_PREFIX = "im:";

export type Row = {
  id: string;
  owner_user_id: string;
  platform: ImPlatform;
  name: string;
  agent_id: string;
  enabled: boolean;
  config: Record<string, string>;
  secrets: string | null;
  allow_users: string[];
  owner_users: string[];
  allow_devices: boolean;
  allow_private: boolean;
  account: string | null;
  last_message_at: Date | null;
  last_error: string | null;
  created_at: Date;
};

export function isOwnerIdentity(
  row: Pick<Row, "owner_users" | "config">,
  userId: string,
): boolean {
  const senderId = userId.trim();
  if (!senderId) return false;
  const configOwnerId =
    typeof row.config?.ownerUserId === "string"
      ? row.config.ownerUserId.trim()
      : "";
  if (configOwnerId) return senderId === configOwnerId;
  const owners = Array.isArray(row.owner_users)
    ? row.owner_users.map((id) => String(id).trim()).filter(Boolean)
    : [];
  return owners.includes(senderId);
}

/** 仅当确认配置了号主身份且消息来自私聊时判定为号主本人会话，其余（群聊或外部成员）严格隔离。 */
export function isOwnerImSender(
  row: Pick<Row, "owner_users" | "allow_users" | "config">,
  inbound?: Pick<ImInbound, "chatType" | "userId"> | null,
): boolean {
  if (inbound?.chatType !== "private") return false;
  return isOwnerIdentity(row, inbound.userId);
}

export function canUseConnection(row: Row, userId: string): boolean {
  return (
    isOwnerIdentity(row, userId) ||
    (Array.isArray(row.owner_users) && row.owner_users.includes(userId)) ||
    (Array.isArray(row.allow_users) && row.allow_users.includes(userId))
  );
}

export class ImOutboundSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImOutboundSourceError";
  }
}

export function resolveImInboundTurnContext(input: {
  connectionId: string;
  platform: ImPlatform;
  inbound: Pick<ImInbound, "chatType" | "chatId" | "mentioned">;
  threadId?: string;
  isOwnerPrivate: boolean;
}): TurnContext {
  const isGroup = input.inbound.chatType === "group";
  const isSummoned = isGroup ? Boolean(input.inbound.mentioned) : undefined;
  return resolveTurnContext({
    surface: "im",
    audience: isGroup ? "group" : "direct",
    trigger: "message",
    conversationId:
      input.threadId ?? `${input.platform}:${input.inbound.chatId}`,
    threadId: input.threadId,
    imPlatform: input.platform,
    chatType: input.inbound.chatType,
    isOwnerPrivate: input.isOwnerPrivate,
    imUntrustedScope: !input.isOwnerPrivate,
    ...(isGroup
      ? {
          isSummoned,
          policyAllowed: false,
          groupTriggerMode: isSummoned ? "summoned" : "skip",
        }
      : {}),
    forwardedProps: {
      chisabotIm: {
        connectionId: input.connectionId,
        platform: input.platform,
      },
      chatType: input.inbound.chatType,
      ...(!input.isOwnerPrivate ? { imUntrustedScope: true } : {}),
    },
  });
}

export function formatImOutboundText(
  text: string,
  adapter: Pick<ImAdapter, "markdown">,
): string {
  const strippedWebSyntax = text
    .replace(/\r\n/g, "\n")
    .replace(/```(?:doc|draft)[^\n]*\n([\s\S]*?)```/gi, (_, inner: string) =>
      inner.trim(),
    )
    .replace(/⟦chisabot:silent⟧/gi, "")
    .trim();
  return adapter.markdown
    ? strippedWebSyntax
    : markdownToPlain(strippedWebSyntax);
}

export function validateImOutboundSource(input: {
  connectionId: string;
  ownerUserId: string;
  agentId: string;
  threadId: string;
  platform: ImPlatform;
  inbound: Pick<ImInbound, "userId"> & { platform?: ImPlatform };
  text: string;
  expectedConnectionId?: string;
  expectedOwnerUserId?: string;
  expectedAgentId?: string;
  expectedPlatform?: ImPlatform;
  expectedThreadId?: string;
  turnContext?: TurnContext;
}): void {
  if (input.turnContext) {
    if (
      input.turnContext.kind !== "conversation" ||
      input.turnContext.surface !== "im"
    ) {
      throw new ImOutboundSourceError(
        "非 IM 来源的回合禁止直接外发至 IM 渠道。",
      );
    }
    if (
      input.turnContext.imPlatform &&
      input.turnContext.imPlatform !== input.platform
    ) {
      throw new ImOutboundSourceError(
        `IM 渠道平台不一致（预期 ${input.turnContext.imPlatform}，实际 ${input.platform}），已阻止混源外发。`,
      );
    }
  }
  if (input.inbound.platform && input.inbound.platform !== input.platform) {
    throw new ImOutboundSourceError(
      `IM 入站平台（${input.inbound.platform}）与连接平台（${input.platform}）不匹配，已阻止混源外发。`,
    );
  }
  if (
    input.expectedConnectionId &&
    input.expectedConnectionId !== input.connectionId
  ) {
    throw new ImOutboundSourceError("IM 连接 ID 不匹配，已阻止混源外发。");
  }
  if (
    input.expectedOwnerUserId &&
    input.expectedOwnerUserId !== input.ownerUserId
  ) {
    throw new ImOutboundSourceError("IM 所有者不匹配，已阻止混源外发。");
  }
  if (input.expectedAgentId && input.expectedAgentId !== input.agentId) {
    throw new ImOutboundSourceError("IM 关联机器人不匹配，已阻止混源外发。");
  }
  if (input.expectedPlatform && input.expectedPlatform !== input.platform) {
    throw new ImOutboundSourceError("IM 平台不匹配，已阻止混源外发。");
  }
  if (input.expectedThreadId && input.expectedThreadId !== input.threadId) {
    throw new ImOutboundSourceError("IM 会话线程不匹配，已阻止混源外发。");
  }
  if (parseSilentControlToken(input.text)) {
    throw new ImOutboundSourceError("静默控制标记禁止外发到 IM 渠道。");
  }
}

/** IM 回合的 initiator：`{kind:"routine", id:"im:<连接 id>"}`。 */
export function imConnectionOf(
  initiator: { kind: string; id?: string } | undefined | null,
): string | null {
  if (initiator?.kind !== "routine" || typeof initiator.id !== "string")
    return null;
  return initiator.id.startsWith(IM_INITIATOR_PREFIX)
    ? initiator.id.slice(IM_INITIATOR_PREFIX.length)
    : null;
}

/** 平台会话 → 线程键。群聊/频道携带显式 `threadKey`（如 Slack `thread_ts`）时按线程隔离上下文。 */
export function chatKey(
  inbound: Pick<ImInbound, "chatType" | "chatId"> & {
    reply?: Record<string, unknown>;
  },
) {
  const threadKey =
    inbound.chatType === "group" && typeof inbound.reply?.threadKey === "string"
      ? inbound.reply.threadKey.trim()
      : "";
  return threadKey
    ? `${inbound.chatType}:${inbound.chatId}:thread:${threadKey}`
    : `${inbound.chatType}:${inbound.chatId}`;
}

export const NEW_TOPIC = new Set([
  "/new",
  "/reset",
  "新话题",
  "/新话题",
  "重新开始",
]);
export const TAKEOVER_WORDS = new Set(["/takeover", "/接管"]);
export const RELEASE_WORDS = new Set(["/release", "/恢复"]);
export const IM_APPROVE_WORDS = new Set([
  "允许",
  "批准",
  "确认执行",
  "/approve",
  "/allow",
]);
export const IM_DENY_WORDS = new Set(["拒绝", "取消执行", "/deny", "/reject"]);

function formatAttachmentLabel(
  item: ImInboundAttachment,
  inboundText: string,
): { summary: string; hasDetail: boolean } {
  const baseLabel = {
    image: "[图片]",
    file: "[文件]",
    voice: "[语音]",
    video: "[视频]",
  }[item.kind];
  const details: string[] = [];
  if (item.fileName) details.push(item.fileName);
  if (item.mimeType) details.push(item.mimeType);
  if (item.durationMs != null && Number.isFinite(item.durationMs)) {
    details.push(`${Math.max(1, Math.round(item.durationMs / 1000))}秒`);
  }
  if (item.textSummary) details.push(`说明：${item.textSummary}`);
  if (item.kind === "voice" && item.transcript) {
    details.push(
      inboundText.includes(item.transcript)
        ? "已转写"
        : `转写：${item.transcript}`,
    );
  }
  if (item.url) details.push(`地址：${item.url}`);
  else if (item.dataBase64) details.push("已附带内联数据");
  return {
    summary: details.length
      ? `${baseLabel}（${details.join("｜")}）`
      : baseLabel,
    hasDetail: details.length > 0,
  };
}

export function frameInbound(
  platformName: string,
  inbound: ImInbound,
  authority: ProvenanceAuthority = AUTHORITY.informationOnly,
): string {
  const where =
    inbound.chatType === "group"
      ? `${platformName}群聊`
      : `${platformName}私聊`;
  const who = inbound.userName
    ? `${inbound.userName}（${inbound.userId}）`
    : inbound.userId;
  const formatted = (inbound.attachments ?? []).map((item) =>
    formatAttachmentLabel(item, inbound.text),
  );
  const hasAnyDetail = formatted.some((entry) => entry.hasDetail);
  const extras = formatted.length
    ? hasAnyDetail
      ? `${formatted.map((entry) => entry.summary).join("\n")}\n`
      : `${formatted.map((entry) => entry.summary).join("")}（这一版收不到附件内容）\n`
    : "";
  const text = escapeNotes(inbound.text || (extras ? "" : "（空消息）"));
  const safeExtras = escapeNotes(extras);
  const safeWho = escapeNotes(who);
  const note = fromNote({ from: who, what: `${where} message`, authority });
  return `${note}\n［经${where}发来｜发送者：${safeWho}｜你的回复会以文字发回${platformName}，不要画卡片或面板］\n${safeExtras}${text}`;
}

export function buildImUserMessage(
  messageId: string,
  content: string,
  inbound: ImInbound,
): Message {
  const inlineImages = (inbound.attachments ?? []).filter(
    (item): item is ImInboundAttachment & { dataBase64: string } =>
      item.kind === "image" &&
      typeof item.dataBase64 === "string" &&
      item.dataBase64.trim().length > 0,
  );
  if (!inlineImages.length) {
    return { id: messageId, role: "user", content } as Message;
  }
  const parts: ContentPart[] = [
    { type: "text", text: content },
    ...inlineImages.map((img) => ({
      type: "image" as const,
      source: {
        type: "data" as const,
        value: img.dataBase64.trim().replace(/^data:[^;]+;base64,/i, ""),
        mimeType: img.mimeType?.trim() || "image/png",
      },
    })),
  ];
  return { id: messageId, role: "user", content: parts } as Message;
}

export function imQueryTokenAllowed(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  return environment.CHISABOT_IM_ALLOW_QUERY_TOKEN?.trim() === "1";
}
