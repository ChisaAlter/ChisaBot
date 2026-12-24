import type { ContentPart, Message } from "@ag-ui/client";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import {
  IM_PLATFORMS,
  type ImConnectionView,
  type ImLogEntry,
  type ImPlatform,
  type ImStatus,
  imPlatform,
} from "../../../shared/im";
import {
  BlockedUrlError,
  type GuardedFetchOptions,
  resolvePublic,
} from "../../../shared/net/guarded-fetch";
import {
  checkPublicUrl,
  isBlockedAddress,
  isBlockedAddressAllowPrivate,
} from "../../../shared/net/ssrf";
import {
  AUTHORITY,
  escapeNotes,
  fromNote,
  type ProvenanceAuthority,
} from "../../../shared/provenance";
import { resolveTurnContext, type TurnContext } from "../../../shared/turn-context";
import {
  defaultTurnRetryClaimLedger,
  evaluateReplyGate,
  parseSilentControlToken,
} from "../agents/reply-gate";
import { gatewayClientIp } from "../auth/gateway-identity";
import type { AppVariables } from "../auth/guards";
import { upgradeWebSocket } from "../channels/socket";
import { conversationAdmissionClosedAsync } from "../conversations/maintenance";
import { decryptSecret, encryptSecret } from "../credentials";
import type { Database } from "../db/client";
import {
  BackgroundTurnNeedsReview,
  readDurableTurn,
} from "../turns/durable-outcome";
import { drawnComponents } from "../turns/run-turn";
import type { TurnRunner } from "../turns/types";
import { repeatWithBackoff, type WakeableRepeating } from "../work/loop";
import { OneBotAdapter } from "./adapters/onebot";
import { WEIXIN_DEFAULT_BASE } from "./adapters/weixin";
import { buildApprovalCard } from "./approval-card";
import {
  createImDelivery,
  type ImDeliveryOptions,
  type ImOutboxRecord,
} from "./delivery";
import { imGuardedFetch, imGuardedFetchPrivate, imGuardedWs } from "./net";
import {
  isQrPlatform,
  pollPlatformQr,
  type QrPlatform,
  startPlatformQr,
} from "./qr-auth";
import { createAdapter, testAdapter } from "./registry";
import {
  createImStreamCoordinator,
  type ImStreamCoordinator,
  type ImStreamThrottle,
} from "./stream";
import { errorText, markdownToPlain, splitText } from "./text";
import type {
  AdapterContext,
  FetchLike,
  ImActionOutcome,
  ImAdapter,
  ImAdapterStatus,
  ImApprovalCard,
  ImInbound,
  ImInboundAction,
  ImInboundAttachment,
  ImLogLevel,
  WsFactory,
  WsLike,
} from "./types";

/**
 * IM 接入（DESIGN.md §49，docs/im.md）：每个人自己的「连接」，一个连接 = 一个平台账号 → 一个机器人。
 *
 * - 存库：chisabot_im_connections（凭据字段整体 AES-GCM 加密，和部署里其它密钥同一把钥匙）、
 *   chisabot_im_chats（平台会话 → 对话 id；「/new」换一条）、chisabot_im_logs（每个连接最近 300 行）。
 * - 运行：开机把启用的连接都连上（适配器自己断线重连、退避），收到消息 → 群里没 @ 就忽略 →
 *   可用名单（主人的平台 id + 白名单；都空 = 谁也不理）→ 按 (连接, 会话) 排队，一次跑一轮 →
 *   机器人回合（与网页端该机器人的主会话互通）→ 回复切段发回去。
 * - 机器人在 IM 里以主人的身份运行；「允许 / 拒绝」审批只在私聊里、且发件人是绑定的主人平台 id、
 *   且待确认正好属于这段对话时才生效——群里、陌生人、别的对话的待确认都不会被批。
 * - 出站：适配器的 HTTP / WebSocket 统一走带防护的默认实现（shared/net，DNS 解析→全部公网→钉死 IP→
 *   逐跳检查重定向），测试仍可用 options.fetch / options.ws 注入替身。
 */

export const IM_INITIATOR_PREFIX = "im:";
const CONNECTION_ID = /^im_[a-z0-9]{6,40}$/;
const MAX_QUEUE = 3;
const LOG_KEEP = 300;

type Row = {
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

type Live = {
  adapter: ImAdapter;
  status: ImAdapterStatus;
  ctx: AdapterContext;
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

function canUseConnection(row: Row, userId: string): boolean {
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

/** 将所有 IM 适配器入站消息统一归约为 `TurnContext(surface: "im")`。 */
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
    conversationId: input.threadId ?? `${input.platform}:${input.inbound.chatId}`,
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

/** IM 出站降级：剥离网页专属 `doc` / `draft` 卡片语法与控制标记，非 Markdown 平台降级纯文本。 */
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

/** IM 外发前防混源校验：阻止非 IM / 跨连接 / 跨机器人 / 跨用户 / 静默标记错发。 */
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

export type ImServiceOptions = {
  database: Database;
  encryptionKey: string;
  runTurn: TurnRunner;
  /** 这个机器人是不是这个人能用的（自己的、没删）。 */
  botAvailable: (ownerUserId: string, agentId: string) => Promise<boolean>;
  /**
   * 解析或创建该机器人在 WebUI 中的直聊会话 threadId，使 IM 聊天与 WebUI 中该机器人的对话完全互通。
   * fresh=true 时（用户在 IM 发送 /new）开启一条新的 WebUI 会话并切换当前会话。
   */
  resolveBotConversation?: (
    ownerUserId: string,
    agentId: string,
    fresh?: boolean,
  ) => Promise<string>;
  /** 记录会话活动（更新 WebUI 会话列表的最近消息摘要与时间）。 */
  recordChannelActivity?: (
    threadId: string,
    actorUserId: string,
    text: string,
  ) => Promise<void>;
  /** 广播会话忙碌状态到 WebUI。 */
  signalThreadBusy?: (threadId: string, busy: boolean) => void;
  /** 回合因为要网页审批而停下（HeadlessToolSuspension）。 */
  isSuspension?: (error: unknown) => boolean;
  /** IM 快捷审批：用户在 IM 里回复「允许 / 批准 / 拒绝」或点击交互卡片按钮时，直接处理挂起的确认卡片。 */
  resolveApproval?: (
    ownerUserId: string,
    threadId: string | null,
    decision: "approve" | "deny",
    approvalId?: string,
  ) => Promise<{ title: string; target?: string | null } | null>;
  /**
   * 审批卡挂起时随「请回复允许 / 拒绝」一起发给 IM 的内容摘要：按审批 id 读回卡片里给人看的
   * 那段说明（名字、模型、提示词前几百字、网页链接），没有可发的说明就返回 null。
   */
  approvalSummary?: (
    ownerUserId: string,
    approvalId: string,
  ) => Promise<string | null>;
  fetch?: FetchLike;
  ws?: WsFactory;
  /** 测试用：替换「保存协议端地址时预查 DNS」的解析实现（不注入就用真实解析）。 */
  resolveDns?: GuardedFetchOptions["resolve"];
  /** 收到语音附件时尽力转写为文本，拼入用户消息正文。 */
  transcribeVoice?: (input: {
    ownerUserId: string;
    attachment: NonNullable<ImInbound["attachments"]>[number];
  }) => Promise<string | null>;
  /** 主动发送或回复遇到平台窗口关闭/过期时的静默归档回调。 */
  onWindowExpired?: (
    record: ImOutboxRecord,
    reason: string,
  ) => Promise<void> | void;
  /** 可选自定义交付恢复退避阶梯（毫秒），默认 [1000, 2000, 5000, 15000]。 */
  deliveryDelaysMs?: readonly number[];
  /** 无 typing / 流式能力平台（钉钉 / QQ 官方 / OneBot）延迟发送单次处理中提示的阈值（毫秒），默认 8000；<=0 禁用。 */
  workingNoticeDelayMs?: number;
  /** 可选覆盖流式更新节流参数（主要用于测试）。 */
  streamThrottle?: Partial<ImStreamThrottle>;
  /** 测试用：注入适配器工厂，验证多平台接入行为而不拨号真实网络。 */
  adapterFactory?: (platform: ImPlatform, ctx: AdapterContext) => ImAdapter;
};

export type ImService = ReturnType<typeof createImService>;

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

const defaultWs: WsFactory = imGuardedWs;

const newId = () => `im_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
const newToken = () =>
  crypto.randomUUID().replace(/-/g, "") +
  crypto.randomUUID().replace(/-/g, "").slice(0, 8);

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

const NEW_TOPIC = new Set(["/new", "/reset", "新话题", "/新话题", "重新开始"]);
const TAKEOVER_WORDS = new Set(["/takeover", "/接管"]);
const RELEASE_WORDS = new Set(["/release", "/恢复"]);
const IM_APPROVE_WORDS = new Set([
  "允许",
  "批准",
  "确认执行",
  "/approve",
  "/allow",
]);
const IM_DENY_WORDS = new Set(["拒绝", "取消执行", "/deny", "/reject"]);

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

/** 给机器人看的那条用户消息：哪个平台、谁发的，然后是富媒体说明与正文。 */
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
  const text = escapeNotes(
    inbound.text || (extras ? "" : "（空消息）"),
  );
  const safeExtras = escapeNotes(extras);
  const safeWho = escapeNotes(who);
  const note = fromNote({ from: who, what: `${where} message`, authority });
  return `${note}\n［经${where}发来｜发送者：${safeWho}｜你的回复会以文字发回${platformName}，不要画卡片或面板］\n${safeExtras}${text}`;
}

function buildImUserMessage(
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

/** 反向 WebSocket 默认只接受 Authorization 头；query token 需显式开启（避免令牌进反代/访问日志）。 */
export function imQueryTokenAllowed(
  environment: Record<string, string | undefined> = process.env,
): boolean {
  return environment.CHISABOT_IM_ALLOW_QUERY_TOKEN?.trim() === "1";
}

export function createImService(options: ImServiceOptions) {
  const sql = options.database.$client;
  // RV-01：默认走带防护的出站实现（DNS 解析→全部公网→钉死 IP→逐跳检查），测试用 options.fetch / options.ws 注入替身。
  const fetcher: FetchLike = options.fetch ?? imGuardedFetch;
  const wsFactory = options.ws ?? defaultWs;
  const live = new Map<string, Live>();
  const allowDevicesCache = new Map<string, boolean>();
  /** 名单全空时「怎么绑主人」提示的节流：连接+发件人 → 上次提示时间（内存即可，重启顶多重发一次）。 */
  const emptyListHintAt = new Map<string, number>();
  const queues = new Map<string, { tail: Promise<void>; size: number }>();
  const logCounts = new Map<string, number>();
  const deliveryOptions: ImDeliveryOptions | undefined = options.onWindowExpired
    ? {
        onWindowExpired: async (record, reason) => {
          await options.onWindowExpired?.(record, reason);
        },
      }
    : undefined;
  const delivery = createImDelivery(options.database, deliveryOptions);
  const activeTurns = new Set<string>();
  const deliveryDelays =
    options.deliveryDelaysMs && options.deliveryDelaysMs.length > 0
      ? options.deliveryDelaysMs
      : ([1_000, 2_000, 5_000, 15_000] as const);
  let deliveryLoop: WakeableRepeating | null = null;
  let recovering = false;
  const wakeDeliveries = () => deliveryLoop?.wake();
  type QrLogin = {
    owner: string;
    platform: QrPlatform;
    state: Record<string, string>;
    createdAt: number;
    result?: {
      config: Record<string, string>;
      secrets: Record<string, string>;
      account?: string;
      boundUserId?: string;
    };
  };
  const qrLogins = new Map<string, QrLogin>();

  async function ensure() {
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_im_connections (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        platform text NOT NULL,
        name text NOT NULL,
        agent_id text NOT NULL,
        enabled boolean NOT NULL DEFAULT true,
        config jsonb NOT NULL DEFAULT '{}'::jsonb,
        secrets text,
        allow_users jsonb NOT NULL DEFAULT '[]'::jsonb,
        allow_devices boolean NOT NULL DEFAULT false,
        account text,
        last_message_at timestamptz,
        last_error text,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS chisabot_im_connections_owner ON chisabot_im_connections (owner_user_id);
      CREATE TABLE IF NOT EXISTS chisabot_im_chats (
        connection_id text NOT NULL,
        chat_key text NOT NULL,
        thread_id text NOT NULL,
        updated_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (connection_id, chat_key)
      );
      CREATE INDEX IF NOT EXISTS chisabot_im_chats_thread ON chisabot_im_chats (thread_id);
      CREATE TABLE IF NOT EXISTS chisabot_im_logs (
        id bigserial PRIMARY KEY,
        connection_id text NOT NULL,
        at timestamptz NOT NULL DEFAULT now(),
        level text NOT NULL,
        text text NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chisabot_im_logs_connection ON chisabot_im_logs (connection_id, id DESC);
      ALTER TABLE chisabot_im_chats ADD COLUMN IF NOT EXISTS last_inbound jsonb;
      ALTER TABLE chisabot_im_chats ADD COLUMN IF NOT EXISTS taken_over boolean NOT NULL DEFAULT false;
      ALTER TABLE chisabot_im_chats ADD COLUMN IF NOT EXISTS taken_over_at timestamptz;
      ALTER TABLE chisabot_im_connections ADD COLUMN IF NOT EXISTS owner_users jsonb NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE chisabot_im_connections ADD COLUMN IF NOT EXISTS allow_private boolean NOT NULL DEFAULT false;
    `);
    await delivery.ensure();
  }

  const rowById = async (
    id: string,
    reader: Pick<Database["$client"], "unsafe"> = sql,
  ) =>
    (
      await reader.unsafe<Row[]>(
        "SELECT * FROM chisabot_im_connections WHERE id = $1",
        [id],
      )
    )[0] ?? null;
  const owned = async (owner: string, id: string) => {
    if (!CONNECTION_ID.test(id)) return null;
    const row = await rowById(id);
    return row && row.owner_user_id === owner ? row : null;
  };
  const requirePlatform = (platform: ImPlatform) => {
    const info = imPlatform(platform);
    if (!info) throw new InputError("不支持这个平台");
    return info;
  };
  const requireRowById = async (id: string) => {
    const row = await rowById(id);
    if (!row) throw new Error(`IM 连接不存在：${id}`);
    return row;
  };

  async function readSecrets(
    row: Pick<Row, "secrets">,
  ): Promise<Record<string, string>> {
    if (!row.secrets) return {};
    try {
      return JSON.parse(
        await decryptSecret(options.encryptionKey, row.secrets),
      );
    } catch {
      return {};
    }
  }
  const sealSecrets = async (secrets: Record<string, string>) =>
    Object.keys(secrets).length
      ? await encryptSecret(options.encryptionKey, JSON.stringify(secrets))
      : null;

  function log(connectionId: string, level: ImLogLevel, text: string) {
    const line = text.slice(0, 1000);
    console.log(
      JSON.stringify({
        type: "im",
        connection: connectionId,
        level,
        text: line.slice(0, 300),
      }),
    );
    void sql
      .unsafe(
        "INSERT INTO chisabot_im_logs (connection_id, level, text) VALUES ($1, $2, $3)",
        [connectionId, level, line],
      )
      .catch(() => {});
    const count = (logCounts.get(connectionId) ?? 0) + 1;
    logCounts.set(connectionId, count);
    if (count % 50 === 0)
      void sql
        .unsafe(
          "DELETE FROM chisabot_im_logs WHERE connection_id = $1 AND id < (SELECT min(id) FROM (SELECT id FROM chisabot_im_logs WHERE connection_id = $1 ORDER BY id DESC LIMIT $2) newest)",
          [connectionId, LOG_KEEP],
        )
        .catch(() => {});
  }

  function setStatus(connectionId: string, status: ImAdapterStatus) {
    const entry = live.get(connectionId);
    if (!entry) return;
    const previous = entry.status;
    entry.status = {
      ...status,
      account:
        status.account ??
        (status.state === "connected" ? null : previous.account),
    };
    if (
      status.state === "connected" &&
      status.account &&
      status.account !== previous.account
    )
      void sql
        .unsafe(
          "UPDATE chisabot_im_connections SET account = $2 WHERE id = $1",
          [connectionId, status.account],
        )
        .catch(() => {});
    if (status.state === "error" && status.detail !== previous.detail)
      void sql
        .unsafe(
          "UPDATE chisabot_im_connections SET last_error = $2 WHERE id = $1",
          [connectionId, status.detail ?? null],
        )
        .catch(() => {});
    if (status.state === "connected" && previous.state !== "connected") {
      void sql
        .unsafe(
          "UPDATE chisabot_im_connections SET last_error = NULL WHERE id = $1",
          [connectionId],
        )
        .catch(() => {});
      wakeDeliveries();
    }
  }

  function view(row: Row, secrets: Record<string, string>): ImConnectionView {
    const info = imPlatform(row.platform);
    const entry = live.get(row.id);
    const status: ImStatus = !row.enabled
      ? "disabled"
      : entry
        ? (entry.status.state as ImStatus)
        : "error";
    const secretKeys = (info?.fields ?? [])
      .filter((field) => field.type === "secret")
      .map((field) => field.key);
    return {
      id: row.id,
      platform: row.platform,
      name: row.name,
      agentId: row.agent_id,
      enabled: row.enabled,
      config: row.config ?? {},
      secrets: Object.fromEntries(
        secretKeys.map((key) => [key, Boolean(secrets[key])]),
      ),
      allowUsers: Array.isArray(row.allow_users) ? row.allow_users : [],
      ownerUsers: Array.isArray(row.owner_users) ? row.owner_users : [],
      allowDevices: row.allow_devices,
      allowPrivate: row.allow_private === true,
      status,
      statusDetail: !row.enabled
        ? null
        : entry
          ? (entry.status.detail ?? null)
          : (row.last_error ?? "还没有启动"),
      account: entry?.status.account ?? row.account,
      lastMessageAt: row.last_message_at
        ? new Date(row.last_message_at).toISOString()
        : null,
      createdAt: new Date(row.created_at).toISOString(),
      ...(row.platform === "onebot" && row.config?.mode === "reverse"
        ? {
            reversePath: `/api/im/onebot/${row.id}`,
            reverseToken: secrets.accessToken ?? "",
          }
        : {}),
    };
  }

  // ---- 运行 ----

  async function stopLive(id: string) {
    const entry = live.get(id);
    if (!entry) return;
    live.delete(id);
    await entry.adapter.stop().catch(() => {});
  }

  /**
   * 「允许内网地址」连接的内网放行只限它自己配置的协议端主机名（RV-01 放宽项）：
   * 管理员开开关的连接，适配器请求里打到 url 类字段配置的那台主机才走内网放行通道；
   * 其余主机、以及用户 / 模型给的任何地址，一律仍走默认的纯公网通道。
   */
  function scopedChannels(
    platform: ImPlatform,
    config: Record<string, string>,
    allowPrivate: boolean,
  ): { fetch: FetchLike; ws: WsFactory } {
    const hosts = new Set<string>();
    if (allowPrivate) {
      for (const field of imPlatform(platform)?.fields ?? []) {
        const value = field.type === "url" ? config[field.key] : undefined;
        if (!value) continue;
        try {
          hosts.add(new URL(value).hostname.toLowerCase());
        } catch { /* ignore: invalid URL is skipped */ }
      }
    }
    const hostOf = (raw: string) => {
      try {
        return new URL(raw).hostname.toLowerCase();
      } catch {
        return null;
      }
    };
    if (!hosts.size) return { fetch: fetcher, ws: wsFactory };
    return {
      fetch: (input, init) =>
        (hosts.has(hostOf(String(input)) ?? "") ? privateFetcher : fetcher)(
          input,
          init,
        ),
      ws: (url, wsOptions) =>
        wsFactory(url, {
          ...wsOptions,
          allowPrivate: hosts.has(hostOf(url) ?? ""),
        }),
    };
  }

  // 内网放行通道：注入替身时沿用替身（测试），否则用放行内网的带防护实现（云元数据仍拦）。
  const privateFetcher: FetchLike = options.fetch ?? imGuardedFetchPrivate;

  async function startRow(row: Row) {
    await stopLive(row.id);
    allowDevicesCache.set(row.id, row.allow_devices);
    if (!row.enabled) return;
    const secrets = await readSecrets(row);
    const channels = scopedChannels(
      row.platform,
      row.config ?? {},
      row.allow_private === true,
    );
    const ctx: AdapterContext = {
      connectionId: row.id,
      config: { ...(row.config ?? {}) },
      secrets,
      log: (level, text) => log(row.id, level, text),
      setStatus: (status) => setStatus(row.id, status),
      onMessage: (message) =>
        onInbound(row.id, message).catch((error) => {
          log(row.id, "error", `处理消息失败：${errorText(error)}`);
          throw error;
        }),
      onAction: (action) => handleInboundAction(row.id, action),
      fetch: channels.fetch,
      ws: channels.ws,
    };
    const adapter = (options.adapterFactory ?? createAdapter)(
      row.platform,
      ctx,
    );
    live.set(row.id, {
      adapter,
      status: { state: "connecting", account: row.account },
      ctx,
    });
    await adapter.start();
    if (!deliveryLoop) {
      deliveryLoop = repeatWithBackoff({
        delaysMs: deliveryDelays,
        initialDelayMs: deliveryDelays[0] ?? 1_000,
        fallbackDelayMs: 1_000,
        run: recoverDeliveriesPass,
        onError: (error) => {
          log("delivery", "error", `交付恢复失败：${errorText(error)}`);
        },
      });
    } else {
      wakeDeliveries();
    }
  }

  async function startAll() {
    const rows = await sql.unsafe<Row[]>(
      "SELECT * FROM chisabot_im_connections ORDER BY created_at",
    );
    for (const row of rows) {
      allowDevicesCache.set(row.id, row.allow_devices);
      if (!row.enabled) continue;
      try {
        await startRow(row);
      } catch (error) {
        log(row.id, "error", `启动失败：${errorText(error)}`);
      }
    }
    return rows.filter((row) => row.enabled).length;
  }

  async function stopAll() {
    deliveryLoop?.stop();
    deliveryLoop = null;
    await Promise.all([...live.keys()].map((id) => stopLive(id)));
  }

  async function threadFor(
    row: Row,
    key: string,
    fresh = false,
    inbound?: Pick<ImInbound, "chatType" | "userId">,
  ): Promise<string> {
    const isGroup = inbound?.chatType === "group" || key.startsWith("group:");
    const ownerPrivate = !isGroup && isOwnerImSender(row, inbound);
    if (ownerPrivate && options.resolveBotConversation) {
      const threadId = await options.resolveBotConversation(
        row.owner_user_id,
        row.agent_id,
        fresh,
      );
      await sql.unsafe(
        `INSERT INTO chisabot_im_chats (connection_id, chat_key, thread_id) VALUES ($1, $2, $3)
         ON CONFLICT (connection_id, chat_key) DO UPDATE SET thread_id = EXCLUDED.thread_id, updated_at = now()`,
        [row.id, key, threadId],
      );
      return threadId;
    }
    const prefix = isGroup ? "im-grp-" : ownerPrivate ? "im-" : "im-ext-";
    if (!fresh) {
      const found = (
        await sql.unsafe<{ thread_id: string }[]>(
          "SELECT thread_id FROM chisabot_im_chats WHERE connection_id = $1 AND chat_key = $2",
          [row.id, key],
        )
      )[0];
      if (
        found?.thread_id &&
        (ownerPrivate || found.thread_id.startsWith(prefix))
      ) {
        return found.thread_id;
      }
    }
    const threadId = `${prefix}${row.id.slice(3)}-${crypto.randomUUID().slice(0, 13)}`;
    await sql.unsafe(
      `INSERT INTO chisabot_im_chats (connection_id, chat_key, thread_id) VALUES ($1, $2, $3)
       ON CONFLICT (connection_id, chat_key) DO UPDATE SET thread_id = EXCLUDED.thread_id, updated_at = now()`,
      [row.id, key, threadId],
    );
    return threadId;
  }

  async function isChatTakenOver(
    connectionId: string,
    key: string,
  ): Promise<boolean> {
    const rows = await sql.unsafe<{ taken_over?: boolean }[]>(
      "SELECT taken_over FROM chisabot_im_chats WHERE connection_id = $1 AND chat_key = $2",
      [connectionId, key],
    );
    return rows[0]?.taken_over === true;
  }

  async function setChatTakenOver(
    row: Row,
    key: string,
    inbound: ImInbound,
    takenOver: boolean,
  ): Promise<void> {
    const threadId = await threadFor(row, key, false, inbound);
    if (takenOver) {
      await sql.unsafe(
        `INSERT INTO chisabot_im_chats (connection_id, chat_key, thread_id, taken_over, taken_over_at)
         VALUES ($1, $2, $3, true, now())
         ON CONFLICT (connection_id, chat_key)
         DO UPDATE SET taken_over = true, taken_over_at = now(), updated_at = now()`,
        [row.id, key, threadId],
      );
      return;
    }
    await sql.unsafe(
      `INSERT INTO chisabot_im_chats (connection_id, chat_key, thread_id, taken_over, taken_over_at)
       VALUES ($1, $2, $3, false, NULL)
       ON CONFLICT (connection_id, chat_key)
       DO UPDATE SET taken_over = false, taken_over_at = NULL, updated_at = now()`,
      [row.id, key, threadId],
    );
  }

  async function enrichInboundMedia(
    row: Row,
    inbound: ImInbound,
  ): Promise<ImInbound> {
    if (!inbound.attachments?.length) return inbound;
    const nextAttachments: ImInboundAttachment[] = [];
    const transcripts: string[] = [];
    for (const attachment of inbound.attachments) {
      if (attachment.kind !== "voice") {
        nextAttachments.push(attachment);
        continue;
      }
      let transcript = attachment.transcript?.trim() || "";
      if (!transcript && options.transcribeVoice) {
        try {
          const result = await options.transcribeVoice({
            ownerUserId: row.owner_user_id,
            attachment,
          });
          transcript = result?.trim() || "";
        } catch (error) {
          log(
            row.id,
            "warn",
            `语音附件转写失败，已保留附件占位：${errorText(error)}`,
          );
        }
      }
      if (transcript) {
        nextAttachments.push({ ...attachment, transcript });
        if (!inbound.text.includes(transcript)) {
          transcripts.push(transcript);
        }
      } else {
        nextAttachments.push(attachment);
      }
    }
    if (!transcripts.length) {
      return { ...inbound, attachments: nextAttachments };
    }
    const voiceText = transcripts
      .map((line) => `[语音转写] ${line}`)
      .join("\n");
    const baseText = inbound.text.trim();
    return {
      ...inbound,
      text: baseText ? `${baseText}\n${voiceText}` : voiceText,
      attachments: nextAttachments,
    };
  }

  async function reply(
    _row: Row,
    adapter: ImAdapter,
    inbound: ImInbound,
    text: string,
  ) {
    if (parseSilentControlToken(text)) return;
    const body = formatImOutboundText(text, adapter);
    const chunks = splitText(body, adapter.maxChunk);
    if (!chunks.length) return;
    await adapter.send({ inbound, chunks, text: body });
  }

  function answerFor(result: { replyText: string; components?: unknown[] }) {
    return (
      (result.replyText?.trim() || "（这次没有文字回复）") +
      (result.components?.length
        ? "\n\n（这条回复里还有卡片，打开 ChisaBot 网页能看到。）"
        : "")
    );
  }

  async function dispatchDelivery(id: string) {
    const state = await delivery.dispatch(id, async (record, reader) => {
      const row = await rowById(record.connection_id, reader);
      const inboundPlatform = (
        record.inbound as ImInbound & { platform?: ImPlatform }
      ).platform;
      if (
        !row ||
        row.owner_user_id !== record.owner_user_id ||
        row.agent_id !== record.agent_id ||
        (inboundPlatform && row.platform !== inboundPlatform) ||
        parseSilentControlToken(record.text) !== null ||
        !row.enabled ||
        !canUseConnection(row, record.inbound.userId)
      )
        return "cancelled";
      const entry = live.get(row.id);
      if (entry?.status.state !== "connected") return null;
      return { send: (message) => entry.adapter.send(message) };
    });
    if (state === "window_expired") {
      return {
        status: "window_expired" as const,
        windowExpired: true as const,
      };
    }
    if (state === "outcome_unknown")
      throw new Error(
        `IM 发送结果待核对，原回复已保存（${id}），不会自动重发。`,
      );
    if (state === "cancelled")
      throw new Error("IM 连接或收件人授权已变更，原回复已保存但没有发送。");
    return state;
  }

  async function queueReply(
    row: Row,
    adapter: ImAdapter,
    inbound: ImInbound,
    threadId: string,
    text: string,
    id: string,
    inboxId?: string,
    sourceMeta?: {
      expectedConnectionId?: string;
      expectedOwnerUserId?: string;
      expectedAgentId?: string;
      expectedPlatform?: ImPlatform;
      expectedThreadId?: string;
      turnContext?: TurnContext;
      stream?: ImStreamCoordinator;
      approvalCard?: ImApprovalCard;
    },
  ) {
    validateImOutboundSource({
      connectionId: row.id,
      ownerUserId: row.owner_user_id,
      agentId: row.agent_id,
      threadId,
      platform: row.platform,
      inbound,
      text,
      ...sourceMeta,
    });
    const body = formatImOutboundText(text, adapter);
    if (!body) {
      await sourceMeta?.stream?.abort("empty_body");
      if (inboxId) {
        await sql
          .unsafe("UPDATE chisabot_im_inbox SET state='staged' WHERE id=$1", [
            inboxId,
          ])
          .catch(() => {});
      }
      return "sent" as const;
    }
    const chunks = splitText(body, adapter.maxChunk);
    const approvalCard = sourceMeta?.approvalCard;
    if (sourceMeta?.stream?.isActive()) {
      const finalized = await sourceMeta.stream.finalize({
        inbound,
        text: body,
        chunks,
        ...(approvalCard ? { approvalCard } : {}),
      });
      if (finalized.delivered) {
        await delivery.recordSent(
          {
            id,
            connection_id: row.id,
            owner_user_id: row.owner_user_id,
            agent_id: row.agent_id,
            thread_id: threadId,
            inbound,
            text: body,
            chunks,
            ...(approvalCard ? { approval_card: approvalCard } : {}),
          },
          finalized.receipt,
          inboxId,
        );
        return "sent" as const;
      }
    }
    await delivery.stage(
      {
        id,
        connection_id: row.id,
        owner_user_id: row.owner_user_id,
        agent_id: row.agent_id,
        thread_id: threadId,
        inbound,
        text: body,
        chunks,
        ...(approvalCard ? { approval_card: approvalCard } : {}),
      },
      inboxId,
    );
    const dispatched = await dispatchDelivery(id);
    if (dispatched === "queued" || dispatched === "sending") {
      wakeDeliveries();
    }
    return dispatched;
  }

  async function recoverDeliveriesPass(): Promise<boolean> {
    if (recovering || !live.size) return false;
    recovering = true;
    try {
      const ids = [...live.keys()];
      const pendingInbox = await delivery.pending(ids);
      let hadWork = pendingInbox.length > 0;
      for (const incoming of pendingInbox) {
        if (activeTurns.has(incoming.id)) continue;
        const row = await rowById(incoming.connection_id),
          entry = live.get(incoming.connection_id);
        if (!row || !entry) continue;
        const result = await readDurableTurn(
          options.database,
          incoming.owner_user_id,
          incoming.thread_id,
          incoming.id,
        );
        if (
          !result ||
          result.status === "running" ||
          result.status === "waiting"
        )
          continue;
        if (result.status === "finished") {
          const recoveredTurnContext = resolveImInboundTurnContext({
            connectionId: row.id,
            platform: row.platform,
            inbound: incoming.inbound,
            threadId: incoming.thread_id,
            isOwnerPrivate: isOwnerImSender(row, incoming.inbound),
          });
          const gateDecision = evaluateReplyGate(
            {
              turnId: incoming.id,
              context: recoveredTurnContext,
              candidateText: result.replyText ?? "",
              userText: incoming.inbound.text ?? "",
              executedToolCount: 0,
              hasToolsAvailable: false,
            },
            defaultTurnRetryClaimLedger,
          );
          if (gateDecision.kind === "silent") {
            await sql
              .unsafe(
                "UPDATE chisabot_im_inbox SET state='staged' WHERE id=$1",
                [incoming.id],
              )
              .catch(() => {});
            continue;
          }
        }
        const text =
          result.status === "finished"
            ? answerFor({
                replyText: result.replyText,
                components: drawnComponents(result.messages ?? []),
              })
            : `抱歉，这次没能回答：${(result.error ?? "原执行中断，请核对已完成的操作。").slice(0, 200)}`;
        await queueReply(
          {
            ...row,
            owner_user_id: incoming.owner_user_id,
            agent_id: incoming.agent_id,
          },
          entry.adapter,
          incoming.inbound,
          incoming.thread_id,
          text,
          `reply:${incoming.id}`,
          incoming.id,
          {
            expectedConnectionId: row.id,
            expectedOwnerUserId: incoming.owner_user_id,
            expectedAgentId: incoming.agent_id,
            expectedPlatform: row.platform,
            expectedThreadId: incoming.thread_id,
          },
        ).catch((error) => log(row.id, "error", errorText(error)));
      }
      const queuedOutbox = await delivery.queued(ids);
      if (queuedOutbox.length > 0) hadWork = true;
      for (const pending of queuedOutbox) {
        await dispatchDelivery(pending.id).catch((error) =>
          log("delivery", "error", errorText(error)),
        );
      }
      return hadWork;
    } finally {
      recovering = false;
    }
  }

  async function recoverDeliveries() {
    await recoverDeliveriesPass();
  }

  async function onInbound(connectionId: string, inbound: ImInbound) {
    const entry = live.get(connectionId);
    if (!entry) return;
    if (inbound.chatType === "group" && !inbound.mentioned) return;
    const row = await rowById(connectionId);
    if (!row?.enabled) return;
    const inboundTurnContext = resolveImInboundTurnContext({
      connectionId,
      platform: row.platform,
      inbound,
      isOwnerPrivate: isOwnerImSender(row, inbound),
    });
    if (
      inboundTurnContext.kind === "conversation" &&
      inboundTurnContext.groupTriggerMode === "skip"
    ) {
      return;
    }
    const platformName = imPlatform(row.platform)?.name ?? row.platform;
    const who = inbound.userName
      ? `${inbound.userName}（${inbound.userId}）`
      : inbound.userId;
    const text = inbound.text.trim();
    // 「/id」谁都能用：把自己的 id 发给主人加进白名单。
    if (text === "/id" || text === "/我的id") {
      await reply(
        row,
        entry.adapter,
        inbound,
        `你的用户 id：${inbound.userId}${inbound.chatType === "group" ? `\n这个群的 id：${inbound.chatId}` : ""}`,
      ).catch(() => {});
      return;
    }
    // 谁能用：主人的平台 id + 白名单里的人；两边都空 = 谁也不理（RV-02：以前是「空 = 所有人可用」，任何人都能以主人身份发起回合、审批）。
    const allow = Array.isArray(row.allow_users) ? row.allow_users : [];
    const owners = Array.isArray(row.owner_users) ? row.owner_users : [];
    const configOwnerId =
      typeof row.config?.ownerUserId === "string"
        ? row.config.ownerUserId.trim()
        : "";
    const isOwnerSender = isOwnerIdentity(row, inbound.userId);
    const isOwnerPrivate = isOwnerImSender(row, inbound);
    if (!canUseConnection(row, inbound.userId)) {
      // 名单全空（多半是升级前扫码绑的连接还没填主人）：私聊回一次怎么绑，同一个发件人 10 分钟内只回一次；群里绝不开口。
      if (
        !owners.length &&
        !allow.length &&
        !configOwnerId &&
        inbound.chatType === "private"
      ) {
        const hintKey = `${row.id}|${inbound.userId}`;
        const last = emptyListHintAt.get(hintKey) ?? 0;
        if (Date.now() - last > 10 * 60_000) {
          if (emptyListHintAt.size > 5000) emptyListHintAt.clear();
          emptyListHintAt.set(hintKey, Date.now());
          log(row.id, "info", `名单为空，已提示 ${who} 怎么绑定主人`);
          await reply(
            row,
            entry.adapter,
            inbound,
            "还没绑定主人：发 /id 拿到你的 id，填到 ChisaBot 连接设置的「主人」里",
          ).catch(() => {});
        }
      }
      log(row.id, "info", `忽略 ${who} 的消息（不在可用名单里）`);
      return;
    }
    await sql
      .unsafe(
        "UPDATE chisabot_im_connections SET last_message_at = now() WHERE id = $1",
        [row.id],
      )
      .catch(() => {});
    const key = chatKey(inbound);
    const cmd = text.toLowerCase();
    if (TAKEOVER_WORDS.has(cmd)) {
      if (!isOwnerSender) {
        log(row.id, "warn", `${who} 不是号主，已拒绝人工接管指令`);
        await reply(
          row,
          entry.adapter,
          inbound,
          "只有连接号主可以执行人工接管（/takeover）操作。",
        ).catch(() => {});
        return;
      }
      await setChatTakenOver(row, key, inbound, true);
      log(row.id, "info", `${who} 开启了人工接管模式（${key}）`);
      await reply(
        row,
        entry.adapter,
        inbound,
        "已进入人工接管模式：本会话收到的普通消息将暂不触发机器人自动回复，发送 /release 或 /恢复 可恢复。",
      ).catch((error) => log(row.id, "warn", `回复失败：${errorText(error)}`));
      return;
    }
    if (RELEASE_WORDS.has(cmd)) {
      if (!isOwnerSender) {
        log(row.id, "warn", `${who} 不是号主，已拒绝恢复自动回复指令`);
        await reply(
          row,
          entry.adapter,
          inbound,
          "只有连接号主可以解除人工接管（/release）操作。",
        ).catch(() => {});
        return;
      }
      await setChatTakenOver(row, key, inbound, false);
      log(row.id, "info", `${who} 解除了人工接管模式（${key}）`);
      await reply(
        row,
        entry.adapter,
        inbound,
        "已解除人工接管模式，机器人已恢复自动回复。",
      ).catch((error) => log(row.id, "warn", `回复失败：${errorText(error)}`));
      return;
    }
    if (await isChatTakenOver(row.id, key)) {
      log(row.id, "info", `会话 ${key} 处于人工接管模式，已忽略自动回复`);
      return;
    }
    if (NEW_TOPIC.has(text)) {
      await threadFor(row, key, true, inbound);
      log(row.id, "info", `${who} 开始了新话题`);
      await reply(row, entry.adapter, inbound, "好的，已开始新话题。").catch(
        (error) => log(row.id, "warn", `回复失败：${errorText(error)}`),
      );
      return;
    }
    if (text === "/help" || text === "/帮助") {
      await reply(
        row,
        entry.adapter,
        inbound,
        "直接发消息就会由机器人回复。\n/new 开始新话题\n/id 查看自己的用户 id\n/takeover 暂停本会话自动回复（仅号主）\n/release 恢复本会话自动回复（仅号主）\n允许 / 拒绝 审批待确认的操作卡片（只有主人在私聊里发才生效）",
      ).catch(() => {});
      return;
    }
    const approvalDecision = IM_APPROVE_WORDS.has(cmd)
      ? ("approve" as const)
      : IM_DENY_WORDS.has(cmd)
        ? ("deny" as const)
        : null;
    if (approvalDecision && options.resolveApproval) {
      // RV-02：只在私聊、发件人是绑定的主人平台 id、且待确认属于这段对话时才批；不兜底别的对话的待确认。
      const deny = async (message: string) => {
        await reply(row, entry.adapter, inbound, message).catch(() => {});
      };
      if (inbound.chatType !== "private") {
        log(row.id, "warn", `${who} 在群聊里尝试审批，已拒绝`);
        await deny("待确认的操作只能由主人在私聊里回复「允许」/「拒绝」处理。");
        return;
      }
      if (!isOwnerPrivate) {
        log(row.id, "warn", `${who} 不是这个连接的主人，审批被忽略`);
        await deny(
          "只有这个连接的主人可以在 IM 里审批：请主人私聊回复，或到网页端处理。",
        );
        return;
      }
      const currentThread = await threadFor(row, key, false, inbound).catch(
        () => null,
      );
      const resolved = currentThread
        ? await options
            .resolveApproval(row.owner_user_id, currentThread, approvalDecision)
            .catch(() => null)
        : null;
      if (resolved) {
        const targetStr = resolved.target ? `（${resolved.target}）` : "";
        const msg =
          approvalDecision === "approve"
            ? `✅ 已批准「${resolved.title}」${targetStr}，机器人正在继续执行。`
            : `🚫 已拒绝「${resolved.title}」${targetStr}，该操作已取消。`;
        log(
          row.id,
          "info",
          `${who} 在 IM 中${approvalDecision === "approve" ? "批准" : "拒绝"}了操作：${resolved.title}`,
        );
        await reply(row, entry.adapter, inbound, msg).catch(() => {});
        return;
      }
      await deny(
        "这段对话没有待确认的操作，不会替你处理别的对话里的确认卡片。",
      );
      return;
    }
    const queueKey = `${row.id}|${key}`;
    if (await conversationAdmissionClosedAsync()) {
      await reply(
        row,
        entry.adapter,
        inbound,
        "服务正在更新，这条消息尚未执行，请稍后重发。",
      );
      return;
    }
    const queue = queues.get(queueKey) ?? { tail: Promise.resolve(), size: 0 };
    if (queue.size >= MAX_QUEUE) {
      log(row.id, "warn", `${who} 的消息太多，排队已满，丢弃一条`);
      await reply(
        row,
        entry.adapter,
        inbound,
        "上一条还在处理，稍等一下再发。",
      ).catch(() => {});
      return;
    }
    queue.size++;
    queues.set(queueKey, queue);
    let accepted: {
      messageId: string;
      threadId: string;
      inbound: ImInbound;
    } | null = null;
    try {
      accepted = await acceptInbound(row, entry.adapter, inbound, key);
    } catch (error) {
      queue.size--;
      if (queue.size <= 0) queues.delete(queueKey);
      throw error;
    }
    if (!accepted) {
      queue.size--;
      if (queue.size <= 0) queues.delete(queueKey);
      return;
    }
    const ready = accepted;
    log(row.id, "info", `收到 ${who}：${text.slice(0, 80) || "（附件）"}`);
    queue.tail = queue.tail
      .then(() =>
        runOne(
          connectionId,
          ready.inbound,
          platformName,
          key,
          ready.messageId,
          ready.threadId,
        ),
      )
      .catch((error) =>
        log(connectionId, "error", `处理失败：${errorText(error)}`),
      )
      .finally(() => {
        queue.size--;
        if (queue.size <= 0) queues.delete(queueKey);
      });
  }

  async function handleInboundAction(
    connectionId: string,
    action: ImInboundAction,
  ): Promise<ImActionOutcome> {
    const row = await rowById(connectionId);
    if (!row?.enabled) {
      return {
        status: "rejected",
        notice: "当前 IM 连接不可用，请到网页端处理。",
      };
    }
    const approvalId = action.approvalId.trim();
    if (!approvalId) {
      return {
        status: "rejected",
        notice: "无效的审批请求标识。",
      };
    }
    const who = action.userName || action.userId || "未知用户";
    if (action.chatType !== "private") {
      log(row.id, "warn", `${who} 在群聊里尝试点击审批按钮，已拒绝`);
      return {
        status: "rejected",
        notice: "待确认的操作只能由主人在私聊里处理。",
      };
    }
    if (!isOwnerImSender(row, action)) {
      log(row.id, "warn", `${who} 不是这个连接的主人，按钮审批被拒绝`);
      return {
        status: "rejected",
        notice: "只有这个连接的主人可以在 IM 里审批该操作。",
      };
    }
    if (!options.resolveApproval) {
      return {
        status: "error",
        notice: "当前服务不支持 IM 快捷审批，请前往网页端处理。",
      };
    }
    const key = chatKey({
      chatType: action.chatType,
      chatId: action.chatId,
      reply: action.reply,
    });
    const currentThread = await threadFor(row, key, false, action).catch(
      () => null,
    );
    const resolved = currentThread
      ? await options
          .resolveApproval(
            row.owner_user_id,
            currentThread,
            action.decision,
            approvalId,
          )
          .catch(() => null)
      : null;
    if (resolved) {
      const targetStr = resolved.target ? `（${resolved.target}）` : "";
      const notice =
        action.decision === "approve"
          ? `✅ 已批准「${resolved.title}」${targetStr}，机器人正在继续执行。`
          : `🚫 已拒绝「${resolved.title}」${targetStr}，该操作已取消。`;
      log(
        row.id,
        "info",
        `${who} 在 IM 卡片中${action.decision === "approve" ? "批准" : "拒绝"}了操作：${resolved.title}（${approvalId}）`,
      );
      return {
        status: "resolved",
        decision: action.decision,
        notice,
        title: resolved.title,
        target: resolved.target ?? null,
      };
    }
    log(
      row.id,
      "info",
      `${who} 点击的审批卡片（${approvalId}）已处理或已失效`,
    );
    return {
      status: "already_resolved",
      notice: "该确认请求已处理或已失效。",
    };
  }

  async function acceptInbound(
    row: Row,
    adapter: ImAdapter,
    inbound: ImInbound,
    key: string,
  ): Promise<{
    messageId: string;
    threadId: string;
    inbound: ImInbound;
  } | null> {
    if (!(await options.botAvailable(row.owner_user_id, row.agent_id))) {
      log(row.id, "error", "对接的机器人不存在或已删除，请在设置里重新选择");
      await reply(
        row,
        adapter,
        inbound,
        "这个连接对接的机器人已经不在了，请主人在 ChisaBot 设置里重新选择。",
      ).catch(() => {});
      return null;
    }
    const messageId = inbound.messageId
      ? `im:${row.id}:${Buffer.from(JSON.stringify([key, inbound.messageId]), "utf8").toString("base64url")}`
      : crypto.randomUUID();
    const received = await delivery.inbox(messageId);
    if (
      received &&
      (received.owner_user_id !== row.owner_user_id ||
        received.agent_id !== row.agent_id)
    ) {
      log(
        row.id,
        "warn",
        "原消息属于此前的机器人配置，不会重新执行或转交新机器人。",
      );
      return null;
    }
    if (received?.state === "staged") {
      await dispatchDelivery(`reply:${messageId}`).catch((error) =>
        log(row.id, "warn", errorText(error)),
      );
      log(
        row.id,
        "info",
        "原消息已有交付记录，按原记录处理，不会重新执行或重复发送。",
      );
      return null;
    }
    const threadId =
      received?.thread_id ?? (await threadFor(row, key, false, inbound));
    const enriched = await enrichInboundMedia(
      row,
      received?.inbound ?? inbound,
    );
    await delivery.accept({
      id: messageId,
      connection_id: row.id,
      owner_user_id: row.owner_user_id,
      agent_id: row.agent_id,
      thread_id: threadId,
      inbound: enriched,
    });
    wakeDeliveries();
    // 定时任务到点或待确认卡片要主动推回这个会话（DESIGN.md §55）：记住最近一条消息的回复信息。
    await sql
      .unsafe(
        "UPDATE chisabot_im_chats SET last_inbound = $3::text::jsonb, updated_at = now() WHERE connection_id = $1 AND chat_key = $2",
        [row.id, key, JSON.stringify(enriched)],
      )
      .catch(() => {});
    return { messageId, threadId, inbound: enriched };
  }

  async function runOne(
    connectionId: string,
    inbound: ImInbound,
    platformName: string,
    key: string,
    messageId: string,
    threadId: string,
  ) {
    const entry = live.get(connectionId);
    const row = await rowById(connectionId);
    if (!entry || !row?.enabled) return;
    // 排队期间名单可能已变更；撤销授权或进入人工接管后不再以主人身份执行尚未开始的消息。
    if (!canUseConnection(row, inbound.userId)) return;
    if (await isChatTakenOver(row.id, key)) return;
    const adapter = entry.adapter;
    const latestInbox = await delivery.inbox(messageId);
    if (
      latestInbox &&
      (latestInbox.owner_user_id !== row.owner_user_id ||
        latestInbox.agent_id !== row.agent_id)
    ) {
      log(
        row.id,
        "warn",
        "原消息属于此前的机器人配置，不会重新执行或转交新机器人。",
      );
      return;
    }
    if (latestInbox?.state === "staged") {
      await dispatchDelivery(`reply:${messageId}`).catch((error) =>
        log(row.id, "warn", errorText(error)),
      );
      log(
        row.id,
        "info",
        "原消息已有交付记录，按原记录处理，不会重新执行或重复发送。",
      );
      return;
    }
    const ownerPrivate = isOwnerImSender(row, inbound);
    const content = frameInbound(
      platformName,
      inbound,
      ownerPrivate ? AUTHORITY.ownRequest : AUTHORITY.informationOnly,
    );
    const userMessage = buildImUserMessage(messageId, content, inbound);
    const inboundTurnContext = resolveImInboundTurnContext({
      connectionId: row.id,
      platform: row.platform,
      inbound,
      threadId,
      isOwnerPrivate: ownerPrivate,
    });
    const rawUserText = inbound.text.trim() || `［${platformName}消息］`;
    void options
      .recordChannelActivity?.(threadId, row.owner_user_id, rawUserText)
      .catch(() => {});
    options.signalThreadBusy?.(threadId, true);
    const started = Date.now();
    void adapter.typing?.(inbound);
    const typingTimer = adapter.typing
      ? setInterval(() => void adapter.typing?.(inbound), 5000)
      : null;
    const workingNoticeDisabled =
      row.config?.workingNotice === "false" ||
      row.config?.workingNotice === "0";
    const workingNoticeDelayMs = options.workingNoticeDelayMs ?? 8000;
    const workingNoticeTimer =
      !adapter.typing &&
      !adapter.beginStream &&
      !workingNoticeDisabled &&
      workingNoticeDelayMs > 0
        ? setTimeout(() => {
            if (live.get(connectionId) !== entry) return;
            const notice = "正在处理中，请稍候…";
            void adapter
              .send({ inbound, text: notice, chunks: [notice] })
              .catch((error) => {
                log(
                  row.id,
                  "warn",
                  `发送延迟处理提示失败：${errorText(error)}`,
                );
              });
          }, workingNoticeDelayMs)
        : null;
    const streamCoordinator = createImStreamCoordinator({
      adapter,
      inbound,
      turnContext: inboundTurnContext,
      throttle: options.streamThrottle,
      onWarn: (message) => log(row.id, "warn", message),
    });
    let answer: string;
    let approvalCard: ImApprovalCard | undefined;
    activeTurns.add(messageId);
    try {
      const result = await runWithRetry(async () => {
        for (;;) {
          const prior = await readDurableTurn(
            options.database,
            row.owner_user_id,
            threadId,
            messageId,
          );
          if (!prior) break;
          if (prior.status === "finished")
            return {
              replyText: prior.replyText,
              components: drawnComponents(prior.messages ?? []),
            };
          if (prior.status === "failed")
            throw new BackgroundTurnNeedsReview(
              prior.error ?? "原消息执行未完成，请核对结果后再发送新请求。",
            );
          if (prior.status === "waiting")
            return {
              replyText:
                "这条消息仍在等待你确认，请在原确认卡片或私聊中处理；没有重新执行。",
            };
          if (live.get(connectionId) !== entry)
            throw new Error("IM observer stopped");
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        return options.runTurn({
          ownerUserId: row.owner_user_id,
          routineId: `${IM_INITIATOR_PREFIX}${row.id}`,
          runId: messageId,
          agentId: row.agent_id,
          threadId,
          instruction: content,
          initiator: { kind: "routine", id: `${IM_INITIATOR_PREFIX}${row.id}` },
          authority: ownerPrivate
            ? AUTHORITY.ownRequest
            : AUTHORITY.informationOnly,
          userMessage,
          onText: streamCoordinator.onText,
          forwardedProps: {
            chisabotIm: { connectionId: row.id, platform: row.platform },
            chatType: inbound.chatType,
            ...(inboundTurnContext.kind === "conversation" &&
            inboundTurnContext.audience === "group" &&
            inboundTurnContext.groupTriggerMode
              ? {
                  chisabotGroup: {
                    triggerMode: inboundTurnContext.groupTriggerMode,
                  },
                }
              : {}),
            ...(!ownerPrivate ? { imUntrustedScope: true } : {}),
          },
        });
      });
      const resultSilent = (result as { silent?: boolean }).silent === true;
      const gateDecision = resultSilent
        ? ({ kind: "silent", reason: "group_pass" } as const)
        : evaluateReplyGate(
            {
              turnId: messageId,
              context: inboundTurnContext,
              candidateText: result.replyText ?? "",
              userText: content,
              executedToolCount: 0,
              hasToolsAvailable: false,
            },
            defaultTurnRetryClaimLedger,
          );
      if (gateDecision.kind === "failed") {
        throw new Error(gateDecision.reason);
      }
      if (gateDecision.kind === "silent") {
        await streamCoordinator.abort("silent");
        await sql
          .unsafe("UPDATE chisabot_im_inbox SET state='staged' WHERE id=$1", [
            messageId,
          ])
          .catch(() => {});
        activeTurns.delete(messageId);
        return;
      }
      const publishedText =
        gateDecision.kind === "publish"
          ? gateDecision.text
          : (result.replyText ?? "");
      answer = answerFor({
        replyText: publishedText,
        components: result.components,
      });
      if (publishedText.trim()) {
        void options
          .recordChannelActivity?.(threadId, row.agent_id, publishedText.trim())
          .catch(() => {});
      }
    } catch (error) {
      if (live.get(connectionId) !== entry) {
        await streamCoordinator.abort("connection_stopped");
        activeTurns.delete(messageId);
        return;
      }
      if (options.isSuspension?.(error)) {
        // 只有主人在私聊里能批（RV-02）：给别人的提示只说去哪确认，不暗示群里/陌生人能批。
        const canApprove = isOwnerImSender(row, inbound);
        /*
         * 卡在审批卡上时把卡片里的内容摘要一起发过去：IM 上看不到卡片本身，让人在回复
         * 「允许 / 拒绝」之前至少看到名字、模型、提示词开头和能看全文的链接。
         * 摘要只发给能在私聊里批的主人，不给群聊/陌生人泄露卡片内容。
         */
        const waiting = (
          error as { waiting?: { kind?: unknown; approvalId?: unknown } }
        ).waiting;
        const waitingApprovalId =
          waiting?.kind === "approval" &&
          typeof waiting.approvalId === "string" &&
          waiting.approvalId.trim()
            ? waiting.approvalId.trim()
            : null;
        const summary =
          canApprove && waitingApprovalId && options.approvalSummary
            ? await options
                .approvalSummary(row.owner_user_id, waitingApprovalId)
                .catch(() => null)
            : null;
        if (canApprove && waitingApprovalId) {
          approvalCard = buildApprovalCard({
            approvalId: waitingApprovalId,
            threadId,
            summary,
          });
        }
        answer = canApprove
          ? summary
            ? `⚠️ 这一步需要确认后才能继续：\n${summary}\n请直接回复「允许」或「拒绝」处理。`
            : "⚠️ 这一步需要确认后才能继续：请直接回复「允许」或「拒绝」处理（也可打开 ChisaBot 网页端确认）。"
          : "⚠️ 这一步需要主人确认后才能继续：请主人在私聊里回复「允许」/「拒绝」，或打开 ChisaBot 网页端确认。";
        log(row.id, "warn", "回合停在需要确认的步骤");
      } else {
        const reason = errorText(error);
        log(row.id, "error", `机器人回合失败：${reason}`);
        answer = `抱歉，这次没能回答：${reason.slice(0, 200)}`;
      }
    } finally {
      if (typingTimer) clearInterval(typingTimer);
      if (workingNoticeTimer) clearTimeout(workingNoticeTimer);
      options.signalThreadBusy?.(threadId, false);
    }
    try {
      // Save the output even if the connection went offline while the Host was running.
      const state = await queueReply(
        row,
        adapter,
        inbound,
        threadId,
        answer,
        `reply:${messageId}`,
        messageId,
        {
          expectedConnectionId: row.id,
          expectedOwnerUserId: row.owner_user_id,
          expectedAgentId: row.agent_id,
          expectedPlatform: row.platform,
          expectedThreadId: threadId,
          turnContext: inboundTurnContext,
          stream: streamCoordinator,
          ...(approvalCard ? { approvalCard } : {}),
        },
      );
      const outcomeStatus =
        typeof state === "object" && state !== null ? state.status : state;
      log(
        row.id,
        "info",
        `${outcomeStatus === "sent" ? "已回复" : outcomeStatus === "window_expired" ? "回复窗口已过期，已转存" : "回复已保存，等待发送"}（${answer.length} 字，用时 ${Math.round((Date.now() - started) / 1000)} 秒）`,
      );
    } catch (error) {
      log(row.id, "error", `回复发送失败：${errorText(error)}`);
    } finally {
      activeTurns.delete(messageId);
    }
  }

  /** 对话刚好被占着（极少：同一条对话另一轮还没放锁）时等一下再试一次。 */
  async function runWithRetry<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (!/already running|thread.*lock/i.test(errorText(error))) throw error;
      await new Promise((resolve) => setTimeout(resolve, 5000));
      return await run();
    }
  }

  // ---- 增删改 ----

  type Input = {
    platform?: unknown;
    name?: unknown;
    agentId?: unknown;
    enabled?: unknown;
    config?: unknown;
    secrets?: unknown;
    allowUsers?: unknown;
    ownerUsers?: unknown;
    allowDevices?: unknown;
    /** 「允许内网地址」：只有管理员能改（路由按 role 传 admin 进来，非管理员传来的值直接忽略）。 */
    allowPrivate?: unknown;
    weixinLogin?: unknown;
    qrLogin?: unknown;
  };

  class InputError extends Error {}

  /**
   * 保存 / 测试 / 绑定时对主机名做一次 DNS 预查：解析结果落在黑名单（含云元数据）上的名字——
   * 比如 169.254.169.254.nip.io——在保存时就拒掉，不等连的时候才发现。返回拦截原因，放行返回 null。
   * 解析失败（暂时没网 / 域名还没建好）不拦：真正连接时 guarded-fetch 还会按同样规则再判一遍。
   */
  async function blockedByDns(
    hostname: string,
    allowPrivate: boolean,
  ): Promise<string | null> {
    try {
      await resolvePublic(hostname, {
        ...(options.resolveDns ? { resolve: options.resolveDns } : {}),
        isBlocked: allowPrivate
          ? isBlockedAddressAllowPrivate
          : isBlockedAddress,
      });
      return null;
    } catch (error) {
      return error instanceof BlockedUrlError ? error.message : null;
    }
  }

  async function cleanFields(
    platform: ImPlatform,
    input: Input,
    current: {
      config: Record<string, string>;
      secrets: Record<string, string>;
    },
    owner: string,
    consumeQr = true,
    allowPrivate = false,
  ) {
    const info = requirePlatform(platform);
    const config: Record<string, string> = { ...current.config };
    const secrets: Record<string, string> = { ...current.secrets };
    const rawConfig = (
      input.config && typeof input.config === "object" ? input.config : {}
    ) as Record<string, unknown>;
    const rawSecrets = (
      input.secrets && typeof input.secrets === "object" ? input.secrets : {}
    ) as Record<string, unknown>;
    const hasControlChars = (raw: string): boolean => {
      for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
      }
      return false;
    };
    for (const field of info.fields) {
      if (field.type === "secret") {
        const value = rawSecrets[field.key] ?? rawConfig[field.key];
        if (typeof value === "string") {
          if (hasControlChars(value))
            throw new InputError(`「${field.label}」不能包含换行或控制字符`);
          if (value.trim()) secrets[field.key] = value.trim().slice(0, 4000);
        } else if (value === null) delete secrets[field.key];
        continue;
      }
      const value = rawConfig[field.key];
      if (typeof value === "string") {
        const trimmed = value.trim().slice(0, 500);
        if (
          field.type === "select" &&
          field.options &&
          trimmed &&
          !field.options.some((option) => option.value === trimmed)
        )
          throw new InputError(`「${field.label}」的值不对`);
        if (field.type === "url" && trimmed) {
          if (!/^(https?|wss?):\/\//.test(trimmed))
            throw new InputError(
              `「${field.label}」要以 http(s):// 或 ws(s):// 开头`,
            );
          const httpForm = trimmed
            .replace(/^ws:/i, "http:")
            .replace(/^wss:/i, "https:");
          // 「允许内网地址」开着时管理员配置的协议端可以指向内网（云元数据仍拦）；关着就还是只认公网。
          const verdict = checkPublicUrl(httpForm, { allowPrivate });
          if (!verdict.ok)
            throw new InputError(`「${field.label}」不安全：${verdict.reason}`);
          const dnsBlock = await blockedByDns(
            verdict.url.hostname,
            allowPrivate,
          );
          if (dnsBlock)
            throw new InputError(`「${field.label}」不安全：${dnsBlock}`);
        }
        if (trimmed) config[field.key] = trimmed;
        else delete config[field.key];
      }
      if (!config[field.key] && field.default)
        config[field.key] = field.default;
    }
    if (typeof rawConfig.ownerUserId === "string") {
      const trimmedOwner = rawConfig.ownerUserId.trim().slice(0, 200);
      if (trimmedOwner) config.ownerUserId = trimmedOwner;
      else delete config.ownerUserId;
    } else if (rawConfig.ownerUserId === null) {
      delete config.ownerUserId;
    }
    const loginKey =
      typeof input.qrLogin === "string" && input.qrLogin
        ? input.qrLogin
        : typeof input.weixinLogin === "string" && input.weixinLogin
          ? input.weixinLogin
          : "";
    let account: string | undefined;
    let boundUserId: string | undefined;
    if (loginKey) {
      const login = qrLogins.get(loginKey);
      if (
        !login ||
        login.owner !== owner ||
        login.platform !== platform ||
        !login.result
      ) {
        const pName = imPlatform(platform)?.name ?? platform;
        throw new InputError(`${pName}扫码授权已失效，请重新扫码`);
      }
      for (const [k, v] of Object.entries(login.result.config)) {
        if (k === "baseUrl" && v) {
          const cleanedBase = v.replace(/\/+$/, "");
          const verdict = checkPublicUrl(cleanedBase);
          if (!verdict.ok)
            throw new InputError(`接口地址不安全：${verdict.reason}`);
          const dnsBlock = await blockedByDns(verdict.url.hostname, false);
          if (dnsBlock) throw new InputError(`接口地址不安全：${dnsBlock}`);
          config[k] = cleanedBase;
        } else if (v) {
          config[k] = v;
        }
      }
      for (const [k, v] of Object.entries(login.result.secrets)) {
        if (v) secrets[k] = v;
      }
      account = login.result.account;
      boundUserId = login.result.boundUserId;
      if (consumeQr) qrLogins.delete(loginKey);
    }
    if (
      platform === "onebot" &&
      config.mode === "reverse" &&
      !secrets.accessToken
    )
      secrets.accessToken = newToken();
    return { config, secrets, account, boundUserId };
  }

  function missingRequired(
    platform: ImPlatform,
    config: Record<string, string>,
    secrets: Record<string, string>,
  ): string | null {
    const info = requirePlatform(platform);
    for (const field of info.fields) {
      if (field.showIf && config[field.showIf.key] !== field.showIf.equals)
        continue;
      const required =
        field.required ||
        (platform === "onebot" &&
          field.key === "url" &&
          config.mode !== "reverse");
      if (!required) continue;
      const value =
        field.type === "secret" ? secrets[field.key] : config[field.key];
      if (!value) return field.label;
    }
    if (platform === "weixin" && !secrets.token) return "微信扫码授权";
    return null;
  }

  const cleanUsers = (value: unknown) =>
    Array.isArray(value)
      ? [
          ...new Set(
            value
              .filter((item): item is string => typeof item === "string")
              .map((item) => item.trim())
              .filter(Boolean),
          ),
        ].slice(0, 200)
      : undefined;

  /** 这次提交动了 url 类字段（协议端地址）没有：值和库里已存的不一样才算动。 */
  function endpointChanged(
    platform: ImPlatform,
    input: Input,
    stored: Record<string, string>,
  ): boolean {
    const raw = (
      input.config && typeof input.config === "object" ? input.config : {}
    ) as Record<string, unknown>;
    return (imPlatform(platform)?.fields ?? []).some(
      (field) =>
        field.type === "url" &&
        typeof raw[field.key] === "string" &&
        (raw[field.key] as string).trim().slice(0, 500) !==
          (stored[field.key] ?? ""),
    );
  }

  /** 扫码绑定时平台回了扫码人自己的用户 id（微信 / QQ 官方 / 企业微信 / 钉钉 / 飞书）就自动算进主人名单，不用手填。 */
  const withBoundOwner = (owners: string[], boundUserId: string | undefined) =>
    boundUserId && !owners.includes(boundUserId)
      ? [...owners, boundUserId]
      : owners;

  async function create(
    owner: string,
    input: Input,
    admin = false,
  ): Promise<ImConnectionView> {
    const platform =
      typeof input.platform === "string"
        ? (input.platform as ImPlatform)
        : null;
    const platformInfo = platform ? imPlatform(platform) : undefined;
    if (!platform || !platformInfo) throw new InputError("不支持这个平台");
    const agentId =
      typeof input.agentId === "string" ? input.agentId.trim() : "";
    if (!agentId || !(await options.botAvailable(owner, agentId)))
      throw new InputError("请选择一个你的机器人");
    const name = (
      typeof input.name === "string" && input.name.trim()
        ? input.name.trim()
        : platformInfo.name
    ).slice(0, 40);
    const allowPrivate = admin && input.allowPrivate === true;
    const { config, secrets, account, boundUserId } = await cleanFields(
      platform,
      input,
      { config: {}, secrets: {} },
      owner,
      true,
      allowPrivate,
    );
    const enabled = input.enabled !== false;
    const missing = missingRequired(platform, config, secrets);
    if (missing && enabled) throw new InputError(`请填写「${missing}」`);
    const id = newId();
    const givenOwners = cleanUsers(input.ownerUsers) ?? [];
    const ownerUsers = withBoundOwner(givenOwners, boundUserId);
    await sql.unsafe(
      `INSERT INTO chisabot_im_connections (id, owner_user_id, platform, name, agent_id, enabled, config, secrets, allow_users, allow_devices, account, owner_users, allow_private)
       VALUES ($1, $2, $3, $4, $5, $6, $7::text::jsonb, $8, $9::text::jsonb, $10, $11, $12::text::jsonb, $13)`,
      [
        id,
        owner,
        platform,
        name,
        agentId,
        enabled,
        JSON.stringify(config),
        await sealSecrets(secrets),
        JSON.stringify(cleanUsers(input.allowUsers) ?? []),
        input.allowDevices === true,
        account ?? null,
        JSON.stringify(ownerUsers),
        allowPrivate,
      ],
    );
    log(id, "info", `创建了连接（${platformInfo.name}）`);
    if (boundUserId && !givenOwners.includes(boundUserId))
      log(id, "info", `扫码绑定的平台账号（${boundUserId}）已自动加为主人`);
    const row = await requireRowById(id);
    await startRow(row);
    return view(row, secrets);
  }

  async function update(
    owner: string,
    id: string,
    input: Input,
    admin = false,
  ): Promise<ImConnectionView | null> {
    const row = await owned(owner, id);
    if (!row) return null;
    const current = {
      config: row.config ?? {},
      secrets: await readSecrets(row),
    };
    // 「允许内网地址」只有管理员能改：非管理员传来的值直接丢掉，沿用库里已存的。
    let allowPrivate = admin
      ? typeof input.allowPrivate === "boolean"
        ? input.allowPrivate
        : row.allow_private === true
      : row.allow_private === true;
    // 开关开着又改了协议端地址 = 要重新确认：管理员这次没把开关再传一遍，就先按「关」算——
    // 新地址是公网则静默落库（开关置关），是内网则被上面的地址校验 400 挡住。
    if (
      allowPrivate &&
      endpointChanged(row.platform, input, current.config) &&
      !(admin && input.allowPrivate === true)
    )
      allowPrivate = false;
    const { config, secrets, account, boundUserId } = await cleanFields(
      row.platform,
      input,
      current,
      owner,
      true,
      allowPrivate,
    );
    let agentId = row.agent_id;
    if (typeof input.agentId === "string" && input.agentId !== row.agent_id) {
      if (!(await options.botAvailable(owner, input.agentId)))
        throw new InputError("请选择一个你的机器人");
      agentId = input.agentId;
      // 切换绑定的机器人后，清空旧会话映射，下一条消息自动绑定到新机器人的会话。
      await sql
        .unsafe("DELETE FROM chisabot_im_chats WHERE connection_id = $1", [id])
        .catch(() => {});
    }
    const enabled =
      typeof input.enabled === "boolean" ? input.enabled : row.enabled;
    const missing = missingRequired(row.platform, config, secrets);
    if (missing && enabled) throw new InputError(`请填写「${missing}」`);
    const name =
      typeof input.name === "string" && input.name.trim()
        ? input.name.trim().slice(0, 40)
        : row.name;
    const allowUsers = cleanUsers(input.allowUsers) ?? row.allow_users;
    const givenOwners =
      cleanUsers(input.ownerUsers) ??
      (Array.isArray(row.owner_users) ? row.owner_users : []);
    const ownerUsers = withBoundOwner(givenOwners, boundUserId);
    const allowDevices =
      typeof input.allowDevices === "boolean"
        ? input.allowDevices
        : row.allow_devices;
    const nextAccount = account ?? row.account;
    await sql.unsafe(
      `UPDATE chisabot_im_connections SET name = $2, agent_id = $3, enabled = $4, config = $5::text::jsonb, secrets = $6,
       allow_users = $7::text::jsonb, allow_devices = $8, account = $9, owner_users = $10::text::jsonb, allow_private = $11, updated_at = now(), last_error = CASE WHEN $4 THEN last_error ELSE NULL END WHERE id = $1`,
      [
        id,
        name,
        agentId,
        enabled,
        JSON.stringify(config),
        await sealSecrets(secrets),
        JSON.stringify(allowUsers),
        allowDevices,
        nextAccount,
        JSON.stringify(ownerUsers),
        allowPrivate,
      ],
    );
    allowDevicesCache.set(id, allowDevices);
    if (boundUserId && !givenOwners.includes(boundUserId))
      log(id, "info", `扫码绑定的平台账号（${boundUserId}）已自动加为主人`);
    const changes = [
      enabled !== row.enabled ? (enabled ? "启用" : "停用") : null,
      agentId !== row.agent_id ? "换了机器人" : null,
      JSON.stringify(config) !== JSON.stringify(row.config ?? {}) ||
      JSON.stringify(secrets) !== JSON.stringify(current.secrets)
        ? "改了配置"
        : null,
    ].filter(Boolean);
    if (changes.length) log(id, "info", `设置已更新：${changes.join("、")}`);
    const next = await requireRowById(id);
    // 只改了名字 / 白名单 / 机器人：不用重连。
    const reconnect =
      enabled !== row.enabled ||
      allowPrivate !== (row.allow_private === true) ||
      JSON.stringify(config) !== JSON.stringify(row.config ?? {}) ||
      JSON.stringify(secrets) !== JSON.stringify(current.secrets) ||
      (enabled && !live.has(id));
    if (reconnect) await startRow(next);
    return view(next, secrets);
  }

  async function remove(owner: string, id: string): Promise<boolean> {
    const row = await owned(owner, id);
    if (!row) return false;
    await stopLive(id);
    await delivery.cancelConnection(id);
    allowDevicesCache.delete(id);
    await sql.unsafe("DELETE FROM chisabot_im_connections WHERE id = $1", [id]);
    await sql.unsafe("DELETE FROM chisabot_im_chats WHERE connection_id = $1", [
      id,
    ]);
    await sql.unsafe("DELETE FROM chisabot_im_logs WHERE connection_id = $1", [
      id,
    ]);
    return true;
  }

  async function list(owner: string): Promise<ImConnectionView[]> {
    const rows = await sql.unsafe<Row[]>(
      "SELECT * FROM chisabot_im_connections WHERE owner_user_id = $1 ORDER BY created_at",
      [owner],
    );
    return Promise.all(
      rows.map(async (row) => view(row, await readSecrets(row))),
    );
  }

  async function logs(owner: string, id: string): Promise<ImLogEntry[] | null> {
    if (!(await owned(owner, id))) return null;
    const rows = await sql.unsafe<
      { at: Date; level: ImLogEntry["level"]; text: string }[]
    >(
      "SELECT at, level, text FROM chisabot_im_logs WHERE connection_id = $1 ORDER BY id DESC LIMIT 100",
      [id],
    );
    return rows.map((row) => ({
      at: new Date(row.at).toISOString(),
      level: row.level,
      text: row.text,
    }));
  }

  function testContext(
    platform: ImPlatform,
    id: string,
    config: Record<string, string>,
    secrets: Record<string, string>,
    allowPrivate: boolean,
  ): AdapterContext {
    const channels = scopedChannels(platform, config, allowPrivate);
    return {
      connectionId: id,
      config,
      secrets,
      log: () => {},
      setStatus: () => {},
      onMessage: () => {},
      fetch: channels.fetch,
      ws: channels.ws,
    };
  }

  async function test(owner: string, id: string) {
    const row = await owned(owner, id);
    if (!row) return null;
    const secrets = await readSecrets(row);
    const result = await testAdapter(
      row.platform,
      testContext(
        row.platform,
        id,
        row.config ?? {},
        secrets,
        row.allow_private === true,
      ),
      live.get(id)?.adapter,
    );
    log(id, result.ok ? "info" : "warn", `测试连接：${result.detail}`);
    return result;
  }

  /** 保存前测试：用表单里的值（编辑时空密钥沿用已保存的；扫码未保存时保留 qrLogin 会话供后续保存使用）。 */
  async function testDraft(
    owner: string,
    input: Input & { id?: unknown },
    admin = false,
  ) {
    const existing =
      typeof input.id === "string" ? await owned(owner, input.id) : null;
    const platform = (existing?.platform ?? input.platform) as ImPlatform;
    if (!imPlatform(platform)) throw new InputError("不支持这个平台");
    const current = existing
      ? { config: existing.config ?? {}, secrets: await readSecrets(existing) }
      : { config: {}, secrets: {} };
    let allowPrivate = admin
      ? typeof input.allowPrivate === "boolean"
        ? input.allowPrivate
        : existing?.allow_private === true
      : existing?.allow_private === true;
    // 和 update 同一条规矩：开关开着又改了协议端地址，没重新传开关就按「关」测试。
    if (
      existing &&
      allowPrivate &&
      endpointChanged(platform, input, current.config) &&
      !(admin && input.allowPrivate === true)
    )
      allowPrivate = false;
    const { config, secrets } = await cleanFields(
      platform,
      input,
      current,
      owner,
      false,
      allowPrivate,
    );
    return testAdapter(
      platform,
      testContext(
        platform,
        existing?.id ?? "draft",
        config,
        secrets,
        allowPrivate,
      ),
      existing ? live.get(existing.id)?.adapter : undefined,
    );
  }

  // ---- 多平台扫码授权（微信 / QQ 官方 / 企业微信 / 钉钉 / 飞书） ----

  function pruneQrLogins() {
    for (const [key, value] of qrLogins) {
      if (Date.now() - value.createdAt > 15 * 60_000) qrLogins.delete(key);
    }
  }

  async function qrStart(
    owner: string,
    body: { platform?: string; baseUrl?: string; domain?: string },
  ) {
    const platform = body.platform ?? "weixin";
    if (!isQrPlatform(platform))
      throw new InputError("该平台不支持直接扫码绑定");
    let baseUrl = body.baseUrl;
    if (platform === "weixin") {
      baseUrl = (
        baseUrl && /^https?:\/\//.test(baseUrl) ? baseUrl : WEIXIN_DEFAULT_BASE
      ).replace(/\/+$/, "");
      const verdict = checkPublicUrl(baseUrl);
      if (!verdict.ok)
        throw new InputError(`微信接口地址不安全：${verdict.reason}`);
      const dnsBlock = await blockedByDns(verdict.url.hostname, false);
      if (dnsBlock) throw new InputError(`微信接口地址不安全：${dnsBlock}`);
    }
    pruneQrLogins();
    const started = await startPlatformQr(
      { platform, baseUrl, domain: body.domain },
      fetcher,
    );
    const sessionKey =
      started.qrcode ||
      `qr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    qrLogins.set(sessionKey, {
      owner,
      platform,
      state: started.state,
      createdAt: Date.now(),
    });
    return {
      session: sessionKey,
      qrcode: started.qrcode,
      url: started.qrUrl,
      qrKind: started.qrKind,
    };
  }

  async function qrPoll(owner: string, sessionKey: string) {
    const login = qrLogins.get(sessionKey);
    if (!login || login.owner !== owner) return { status: "expired" as const };
    if (login.result) {
      return {
        status: "confirmed" as const,
        loginKey: sessionKey,
        account: login.result.account ?? null,
        config: login.result.config,
      };
    }
    if (login.platform === "weixin" && login.state.baseUrl) {
      const baseVerdict = checkPublicUrl(login.state.baseUrl);
      if (!baseVerdict.ok)
        throw new InputError(`微信接口地址不安全：${baseVerdict.reason}`);
      const dnsBlock = await blockedByDns(baseVerdict.url.hostname, false);
      if (dnsBlock) throw new InputError(`微信接口地址不安全：${dnsBlock}`);
    }
    const polled = await pollPlatformQr(login.platform, login.state, fetcher);
    if (polled.nextState) {
      login.state = polled.nextState;
    }
    if (polled.status === "confirmed" && polled.secrets) {
      const nextConfig = { ...(polled.config ?? {}) };
      if (nextConfig.baseUrl) {
        const checked = checkPublicUrl(nextConfig.baseUrl.replace(/\/+$/, ""));
        if (!checked.ok || (await blockedByDns(checked.url.hostname, false))) {
          delete nextConfig.baseUrl;
        }
      }
      login.result = {
        config: nextConfig,
        secrets: polled.secrets,
        account: polled.account,
        ...(polled.boundUserId ? { boundUserId: polled.boundUserId } : {}),
      };
      return {
        status: "confirmed" as const,
        loginKey: sessionKey,
        account: polled.account ?? null,
        config: nextConfig,
      };
    }
    if (polled.status === "expired") {
      qrLogins.delete(sessionKey);
      return {
        status: "expired" as const,
        ...(polled.message ? { message: polled.message } : {}),
      };
    }
    return {
      status:
        polled.status === "scaned" ? ("scanned" as const) : ("wait" as const),
    };
  }

  async function weixinQr(owner: string, baseUrl?: string) {
    const res = await qrStart(owner, { platform: "weixin", baseUrl });
    return { qrcode: res.qrcode, url: res.url };
  }

  async function weixinQrPoll(owner: string, qrcode: string) {
    const res = await qrPoll(owner, qrcode);
    if (res.status === "confirmed") {
      return {
        status: "confirmed" as const,
        loginKey: res.loginKey,
        account: res.account,
      };
    }
    return { status: res.status };
  }

  // ---- OneBot 反向连接 ----

  async function authorizeReverse(id: string, token: string): Promise<boolean> {
    if (!CONNECTION_ID.test(id)) return false;
    const row = await rowById(id);
    if (
      row?.platform !== "onebot" ||
      row.config?.mode !== "reverse" ||
      !row.enabled
    )
      return false;
    const secrets = await readSecrets(row);
    const expected = secrets.accessToken ?? "";
    if (!expected || token.length !== expected.length) return false;
    let diff = 0;
    for (let index = 0; index < expected.length; index++)
      diff |= expected.charCodeAt(index) ^ token.charCodeAt(index);
    return diff === 0;
  }

  function attachReverse(
    id: string,
    socket: WsLike,
    selfId: string | null,
  ): boolean {
    const entry = live.get(id);
    if (!entry || !(entry.adapter instanceof OneBotAdapter)) return false;
    const ok = entry.adapter.attach(socket, selfId);
    if (ok) log(id, "info", `协议端已连入${selfId ? `（QQ ${selfId}）` : ""}`);
    return ok;
  }

  // ---- 路由 ----

  const reverseFailures = new Map<string, { count: number; until: number }>();

  function routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>) {
    const app = new Hono<{ Variables: AppVariables }>();

    // 协议端（NapCat 等）连进来：不走登录，用连接自己的 access token（公网网关对 /api/im/onebot/ 放行）。
    app.get(
      "/onebot/:id",
      async (c, next) => {
        // 计数键 = 网关给的真实 IP（审计 #5）；不读客户端可伪造的 CF-Connecting-IP，和设备令牌限速同一个取法。
        const ip =
          gatewayClientIp(c.req.raw.headers, {
            remoteAddress:
              (c.env as { remoteAddress?: string } | undefined)?.remoteAddress ??
              null,
          }) ?? "?";
        const failure = reverseFailures.get(ip);
        if (failure && failure.count >= 20 && failure.until > Date.now())
          return c.json({ error: "失败次数过多" }, 429);
        const header = c.req.header("authorization") ?? "";
        const queryToken = imQueryTokenAllowed()
          ? (c.req.query("access_token") ?? "")
          : "";
        const token =
          header.replace(/^(Bearer|Token)\s+/i, "").trim() || queryToken;
        if (!(await authorizeReverse(c.req.param("id"), token))) {
          const next429 =
            failure && failure.until > Date.now()
              ? failure
              : { count: 0, until: Date.now() + 10 * 60_000 };
          next429.count++;
          if (reverseFailures.size > 5000) reverseFailures.clear();
          reverseFailures.set(ip, next429);
          return c.json(
            { error: "token 不对或连接没有启用反向 WebSocket" },
            401,
          );
        }
        if (c.req.header("upgrade")?.toLowerCase() !== "websocket")
          return c.json({ error: "这里要用 WebSocket 连接" }, 400);
        await next();
      },
      upgradeWebSocket((c) => {
        const id = c.req.param("id");
        const selfId = c.req.header("x-self-id") ?? null;
        const shim: WsLike = {
          readyState: 0,
          send: () => {},
          close: () => {},
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
        };
        return {
          onOpen: (_event, ws) => {
            shim.readyState = 1;
            shim.send = (data) => ws.send(data as string);
            shim.close = (code, reason) => {
              shim.readyState = 3;
              ws.close(code, reason);
            };
            if (!id || !attachReverse(id, shim, selfId))
              ws.close(1008, "disabled");
          },
          onMessage: (event) => shim.onmessage?.({ data: event.data }),
          onClose: (event) => {
            shim.readyState = 3;
            shim.onclose?.({ code: (event as { code?: number }).code });
          },
          onError: () => shim.onerror?.({}),
        };
      }),
    );

    const authed = new Hono<{ Variables: AppVariables }>();
    authed.use("*", requireUser);
    authed.use(
      "*",
      bodyLimit({
        maxSize: 64 * 1024,
        onError: (c) => c.json({ error: "请求体过大。" }, 413),
      }),
    );
    const fail = (c: Context, error: unknown) => {
      if (error instanceof InputError)
        return c.json({ error: error.message }, 400);
      console.error(error);
      return c.json({ error: "出错了，请重试" }, 500);
    };
    authed.get("/platforms", (c) => c.json({ platforms: IM_PLATFORMS }));
    authed.get("/connections", async (c) => {
      c.header("Cache-Control", "no-store");
      return c.json({ connections: await list(c.var.actor.id) });
    });
    authed.post("/connections", async (c) => {
      try {
        return c.json(
          {
            connection: await create(
              c.var.actor.id,
              (await c.req.json().catch(() => ({}))) as Input,
              c.var.actor.role === "admin",
            ),
          },
          201,
        );
      } catch (error) {
        return fail(c, error);
      }
    });
    authed.post("/test", async (c) => {
      try {
        return c.json(
          await testDraft(
            c.var.actor.id,
            (await c.req.json().catch(() => ({}))) as Input,
            c.var.actor.role === "admin",
          ),
        );
      } catch (error) {
        return fail(c, error);
      }
    });
    authed.patch("/connections/:id", async (c) => {
      try {
        const updated = await update(
          c.var.actor.id,
          c.req.param("id"),
          (await c.req.json().catch(() => ({}))) as Input,
          c.var.actor.role === "admin",
        );
        return updated
          ? c.json({ connection: updated })
          : c.json({ error: "没有这个连接" }, 404);
      } catch (error) {
        return fail(c, error);
      }
    });
    authed.delete("/connections/:id", async (c) =>
      (await remove(c.var.actor.id, c.req.param("id")))
        ? c.json({ ok: true })
        : c.json({ error: "没有这个连接" }, 404),
    );
    authed.post("/connections/:id/test", async (c) => {
      const result = await test(c.var.actor.id, c.req.param("id"));
      return result ? c.json(result) : c.json({ error: "没有这个连接" }, 404);
    });
    authed.get("/connections/:id/logs", async (c) => {
      c.header("Cache-Control", "no-store");
      const entries = await logs(c.var.actor.id, c.req.param("id"));
      return entries
        ? c.json({ logs: entries })
        : c.json({ error: "没有这个连接" }, 404);
    });
    authed.get("/connections/:id/deliveries", async (c) => {
      // Historical records remain retrievable by their owner after a connection is removed.
      c.header("Cache-Control", "no-store");
      return c.json({
        deliveries: await delivery.history(c.var.actor.id, c.req.param("id")),
      });
    });
    authed.post("/qr/start", async (c) => {
      try {
        const body = (await c.req.json().catch(() => ({}))) as {
          platform?: string;
          baseUrl?: string;
          domain?: string;
        };
        return c.json(await qrStart(c.var.actor.id, body));
      } catch (error) {
        if (error instanceof InputError) return fail(c, error);
        return c.json({ error: `获取二维码失败：${errorText(error)}` }, 502);
      }
    });
    authed.get("/qr/status", async (c) => {
      try {
        c.header("Cache-Control", "no-store");
        const session = c.req.query("session") ?? c.req.query("qrcode") ?? "";
        return c.json(await qrPoll(c.var.actor.id, session));
      } catch (error) {
        return c.json({ error: `查询扫码状态失败：${errorText(error)}` }, 502);
      }
    });
    authed.post("/weixin/qr", async (c) => {
      try {
        const body = (await c.req.json().catch(() => ({}))) as {
          baseUrl?: string;
        };
        return c.json(await weixinQr(c.var.actor.id, body.baseUrl));
      } catch (error) {
        if (error instanceof InputError) return fail(c, error);
        return c.json({ error: `获取二维码失败：${errorText(error)}` }, 502);
      }
    });
    authed.get("/weixin/qr/status", async (c) => {
      try {
        c.header("Cache-Control", "no-store");
        return c.json(
          await weixinQrPoll(c.var.actor.id, c.req.query("qrcode") ?? ""),
        );
      } catch (error) {
        return c.json({ error: `查询扫码状态失败：${errorText(error)}` }, 502);
      }
    });
    app.route("/", authed);
    return app;
  }

  return {
    ensure,
    startAll,
    stopAll,
    list,
    create,
    update,
    remove,
    logs,
    test,
    testDraft,
    routes,
    attachReverse,
    authorizeReverse,
    qrStart,
    qrPoll,
    weixinQr,
    weixinQrPoll,
    /**
     * 主动把一段文字发到某个 IM 对话（定时任务到点或待确认卡片提示，DESIGN.md §55）：按这个对话最近一条消息的回复信息发。
     * 有的平台只许在一段时间内被动回复（QQ 官方机器人 msg_id 5 分钟、企业微信智能机器人按消息流式），过期会失败。
     */
    async pushToThread(
      threadId: string,
      text: string,
      opts?: {
        privateOnly?: boolean;
        deliveryId?: string;
        connectionId?: string;
        ownerUserId?: string;
        agentId?: string;
        platform?: ImPlatform;
        turnContext?: TurnContext;
      },
    ): Promise<{ status: "window_expired"; windowExpired: true } | undefined> {
      if (
        opts?.turnContext &&
        (opts.turnContext.kind !== "conversation" ||
          opts.turnContext.surface !== "im")
      ) {
        throw new ImOutboundSourceError(
          "非 IM 来源的回合禁止直接外发至 IM 渠道。",
        );
      }
      if (parseSilentControlToken(text)) {
        return undefined;
      }
      const deliveryId = `push:${opts?.deliveryId ?? crypto.randomUUID()}`;
      const existing = await delivery.get(deliveryId);
      if (existing) {
        if (
          existing.thread_id !== threadId ||
          (opts?.connectionId && existing.connection_id !== opts.connectionId) ||
          (opts?.ownerUserId && existing.owner_user_id !== opts.ownerUserId) ||
          (opts?.agentId && existing.agent_id !== opts.agentId)
        )
          throw new Error("IM 交付标识不属于这段对话");
        const dispatched = await dispatchDelivery(deliveryId);
        if (
          typeof dispatched === "object" &&
          dispatched !== null &&
          dispatched.windowExpired
        ) {
          return dispatched;
        }
        return undefined;
      }
      const chat = (
        await sql.unsafe<{ connection_id: string; last_inbound: unknown }[]>(
          `SELECT connection_id,last_inbound FROM (
            SELECT connection_id,last_inbound,updated_at AS at FROM chisabot_im_chats WHERE thread_id=$1
            UNION ALL SELECT connection_id,inbound,created_at FROM chisabot_im_inbox WHERE thread_id=$1
          ) targets WHERE last_inbound IS NOT NULL AND ($2::text IS NULL OR connection_id=$2)
          ${opts?.privateOnly ? "AND last_inbound->>'chatType'='private'" : ""} ORDER BY at DESC LIMIT 1`,
          [threadId, opts?.connectionId ?? null],
        )
      )[0];
      if (!chat)
        throw new Error("找不到这个 IM 对话（可能已经 /new 换了新话题）");
      const entry = live.get(chat.connection_id);
      const row = await rowById(chat.connection_id);
      if (!row?.enabled) throw new Error("IM 连接已停用或删除");
      let inbound = chat.last_inbound as ImInbound | string | null;
      if (typeof inbound === "string")
        inbound = JSON.parse(inbound) as ImInbound;
      if (!inbound) throw new Error("这个 IM 对话还没有可回复的消息");
      if (!canUseConnection(row, inbound.userId))
        throw new Error("这个 IM 对话的发送者已不在可用名单里");
      const adapter =
        entry?.adapter ??
        (options.adapterFactory ?? createAdapter)(
          row.platform,
          testContext(row.platform, row.id, row.config, {}, row.allow_private),
        );
      const dispatched = await queueReply(
        row,
        adapter,
        inbound,
        threadId,
        text,
        deliveryId,
        undefined,
        {
          expectedConnectionId: opts?.connectionId,
          expectedOwnerUserId: opts?.ownerUserId,
          expectedAgentId: opts?.agentId,
          expectedPlatform: opts?.platform,
          expectedThreadId: threadId,
          turnContext: opts?.turnContext,
        },
      );
      if (
        typeof dispatched === "object" &&
        dispatched !== null &&
        dispatched.windowExpired
      ) {
        log(row.id, "info", "主动推送遇到回复窗口过期，已转交静默处理");
        return dispatched;
      }
      log(row.id, "info", `主动推送消息已保存（${text.length} 字）`);
      return undefined;
    },
    /** IM 回合能不能用电脑 / 设备类工具（连接里的开关）。 */
    allowsDevices: (connectionId: string) =>
      allowDevicesCache.get(connectionId) === true,
    /** 测试用：当前适配器。 */
    adapterOf: (connectionId: string) =>
      live.get(connectionId)?.adapter ?? null,
    statusOf: (connectionId: string) => live.get(connectionId)?.status ?? null,
    recoverDeliveries,
    wakeDeliveries,
    deliveries: delivery.history,
    InputError,
  };
}
