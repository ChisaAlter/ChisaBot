import {
  appendApprovalOutcomeText,
  decodeApprovalCallback,
  encodeApprovalCallback,
} from "../approval-card";
import {
  asJsonArray,
  asJsonRecord,
  asString,
  errorText,
  type JsonRecord,
  parseJsonRecord,
  readJson,
} from "../text";
import type {
  AdapterContext,
  ImActionOutcome,
  ImApprovalCard,
  ImDeliveryReceipt,
  ImInbound,
  ImInboundAction,
  ImInboundAttachment,
  ImMediaKind,
  ImReply,
  ImReplyFile,
  ImStreamSession,
  TestResult,
} from "../types";
import {
  detectPlatformWindowExpired,
  ImWindowExpiredError,
} from "../window-expiry";
import { dataText, LoopAdapter, randomId } from "./base";

/**
 * Slack 官方机器人（Socket Mode + Web API）。
 *
 * 流程：
 * 1. `POST auth.test`（`botToken`）识别自身 `user_id` 与 `bot_id`，防自循环。
 * 2. `POST apps.connections.open`（`appToken`）申请 Socket Mode WSS 地址并建连。
 * 3. `hello`/`disconnect` 等控制帧或被过滤忽略的事件立即回发 `{ envelope_id }` ACK；有效 `events_api` 入站消息
 *    等待入库受理完成后再回发 `{ envelope_id }` ACK（受理异常时不发 ACK 以便 Slack 重投）：
 *    - 私聊（`im`）自动触发；频道/多人会话仅响应 `app_mention` 或正文中 `@<botUserId>`。
 *    - 同一条消息若同时收到 `message` 与 `app_mention`，通过 `${channel}:${ts}` 去重只处理一次。
 * 4. 回复调用 `POST chat.postMessage`，支持 `thread_ts`，并在遇到 `channel_is_archived` / `cannot_dm_bot` 等窗口失效错误时抛出 `ImWindowExpiredError`。
 */

const SLACK_TERMINAL_WINDOW_ERRORS = new Set([
  "channel_is_archived",
  "cannot_dm_bot",
  "is_archived",
  "account_inactive",
  "user_is_restricted",
]);

export function slackApiBase(config: Record<string, string>): string {
  // __apiBase：只给本地测试替身注入用。
  if (config.__apiBase) return config.__apiBase.replace(/\/+$/, "");
  return (config.apiBase || "https://slack.com/api").replace(/\/+$/, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function classifySlackFile(file: JsonRecord): ImInboundAttachment {
  const mimeType = asString(file.mimetype);
  const fileType = (asString(file.filetype) ?? "").toLowerCase();
  const fileName = asString(file.name) ?? asString(file.title);
  const url =
    asString(file.url_private_download) ??
    asString(file.url_private) ??
    asString(file.permalink);
  const normalizedMime = (mimeType ?? "").toLowerCase();

  let kind: ImMediaKind = "file";
  if (
    normalizedMime.startsWith("image/") ||
    /^(png|jpe?g|gif|webp|bmp|svg)$/.test(fileType)
  ) {
    kind = "image";
  } else if (
    normalizedMime.startsWith("audio/") ||
    /^(ogg|opus|mp3|wav|m4a|aac|flac)$/.test(fileType)
  ) {
    kind = "voice";
  } else if (
    normalizedMime.startsWith("video/") ||
    /^(mp4|mov|webm|mkv|avi)$/.test(fileType)
  ) {
    kind = "video";
  }

  return {
    kind,
    ...(url ? { url } : {}),
    ...(mimeType ? { mimeType } : {}),
    ...(fileName ? { fileName } : {}),
  };
}

/** Slack Events API 事件 → `ImInbound`；bot 自身或系统子类型消息返回 null。 */
export function parseSlackEvent(
  rawEvent: unknown,
  botUserId: string | null,
  botId: string | null = null,
): ImInbound | null {
  const event = asJsonRecord(rawEvent);
  if (!event) return null;
  const eventType = asString(event.type);
  if (eventType !== "message" && eventType !== "app_mention") return null;

  if (event.bot_id) return null;
  if (botId && asString(event.bot_id) === botId) return null;

  const subtype = asString(event.subtype);
  if (subtype && subtype !== "file_share" && subtype !== "thread_broadcast") {
    return null;
  }

  const userId = asString(event.user) ?? "";
  if (!userId) return null;
  if (botUserId && userId === botUserId) return null;

  const channel = asString(event.channel) ?? "";
  if (!channel) return null;

  const channelType = asString(event.channel_type) ?? "";
  const isPrivate =
    eventType === "message" &&
    (channelType === "im" || (!channelType && channel.startsWith("D")));

  let text = asString(event.text) ?? "";
  let mentioned = isPrivate || eventType === "app_mention";

  if (botUserId) {
    const mentionTagRe = new RegExp(
      `<@${escapeRegExp(botUserId)}(?:\\|[^>]*)?>`,
      "g",
    );
    if (mentionTagRe.test(text)) {
      mentioned = true;
      text = text.replace(mentionTagRe, "");
    }
  } else if (eventType === "app_mention") {
    text = text.replace(/^\s*<@[A-Z0-9]+(?:\|[^>]*)?>\s*/, "");
  }

  const attachments = asJsonArray(event.files)
    .map((item) => asJsonRecord(item))
    .filter((item): item is JsonRecord => item !== null)
    .map(classifySlackFile);

  const ts = asString(event.ts) ?? asString(event.event_ts) ?? "";
  const explicitThreadTs = asString(event.thread_ts);
  const threadTs =
    explicitThreadTs ?? (isPrivate ? undefined : ts || undefined);
  const messageId = ts ? `${channel}:${ts}` : randomId();

  return {
    messageId,
    chatType: isPrivate ? "private" : "group",
    chatId: isPrivate ? userId : channel,
    userId,
    text: text.trim(),
    mentioned,
    reply: {
      channel,
      ...(threadTs ? { threadTs } : {}),
      ...(explicitThreadTs && !isPrivate
        ? { threadKey: explicitThreadTs }
        : {}),
      ...(ts ? { ts } : {}),
    },
    ...(attachments.length ? { attachments } : {}),
  };
}

function formatSlackFiles(files: ImReplyFile[]): string {
  return files
    .map((file) => {
      const label = file.fileName ?? file.kind;
      return file.url ? `<${file.url}|${label}>` : `[${label}]`;
    })
    .join("\n");
}

export function buildSlackApprovalBlocks(
  card: ImApprovalCard,
  text: string,
): Record<string, unknown>[] {
  const sectionText = (text || card.summary).slice(0, 2950);
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: sectionText },
    },
    {
      type: "actions",
      block_id: `chisabot_approval:${card.approvalId}`.slice(0, 255),
      elements: [
        {
          type: "button",
          action_id: "chisabot_approval_approve",
          style: "primary",
          text: { type: "plain_text", text: card.approve.label },
          value: encodeApprovalCallback("approve", card.approvalId),
        },
        {
          type: "button",
          action_id: "chisabot_approval_deny",
          style: "danger",
          text: { type: "plain_text", text: card.deny.label },
          value: encodeApprovalCallback("deny", card.approvalId),
        },
      ],
    },
  ];
}

export function buildSlackResolvedBlocks(
  originalText: string | undefined,
  outcome: ImActionOutcome,
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const base = (originalText ?? "").trim();
  if (base) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: base.slice(0, 2950) },
    });
  }
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: outcome.notice.slice(0, 2950) }],
  });
  return blocks;
}

export type ParsedSlackInteractive = {
  action: ImInboundAction;
  channel: string;
  ts?: string;
  originalText?: string;
};

/** Slack Socket Mode `interactive` (`block_actions`) 载荷 → 标准化审批动作。 */
export function parseSlackInteractive(
  rawPayload: unknown,
  envelopeId?: string,
): ParsedSlackInteractive | null {
  const payload = asJsonRecord(rawPayload);
  if (!payload || asString(payload.type) !== "block_actions") return null;
  const actions = asJsonArray(payload.actions);
  const firstAction = asJsonRecord(actions[0]);
  const rawValue = asString(firstAction?.value);
  if (!rawValue) return null;
  const decoded = decodeApprovalCallback(rawValue);
  if (!decoded) return null;
  const user = asJsonRecord(payload.user);
  const userId = asString(user?.id) ?? "";
  if (!userId) return null;
  const channel = asJsonRecord(payload.channel);
  const container = asJsonRecord(payload.container);
  const channelId =
    asString(channel?.id) ?? asString(container?.channel_id) ?? "";
  if (!channelId) return null;
  const message = asJsonRecord(payload.message);
  const ts = asString(message?.ts) ?? asString(container?.message_ts);
  const isPrivate =
    channel?.is_im === true ||
    asString(channel?.name) === "directmessage" ||
    channelId.startsWith("D");
  const userName = asString(user?.name) ?? asString(user?.username);
  const originalText = asString(message?.text) ?? undefined;
  const threadTs =
    asString(message?.thread_ts) ?? asString(container?.thread_ts);
  const actionId =
    envelopeId ||
    asString(payload.trigger_id) ||
    `${channelId}:${ts ?? ""}:${userId}`;
  return {
    channel: channelId,
    ...(ts ? { ts } : {}),
    ...(originalText ? { originalText } : {}),
    action: {
      actionId,
      approvalId: decoded.approvalId,
      decision: decoded.decision,
      chatType: isPrivate ? "private" : "group",
      chatId: isPrivate ? userId : channelId,
      userId,
      ...(userName ? { userName } : {}),
      ...(ts ? { messageId: `${channelId}:${ts}` } : {}),
      reply: {
        channel: channelId,
        ...(ts ? { ts } : {}),
        ...(threadTs ? { threadTs } : {}),
      },
    },
  };
}

export class SlackAdapter extends LoopAdapter {
  readonly platform = "slack" as const;
  readonly maxChunk = 3800;
  readonly markdown = true;

  private botUserId: string | null = null;
  private botId: string | null = null;
  private workingReactions = new Map<
    string,
    { channel: string; ts: string; at: number }
  >();

  constructor(ctx: AdapterContext) {
    super(ctx);
  }

  private get botToken(): string {
    return (this.ctx.secrets.botToken ?? this.ctx.secrets.token ?? "").trim();
  }

  private get appToken(): string {
    return (this.ctx.secrets.appToken ?? "").trim();
  }

  private get apiBase(): string {
    return slackApiBase(this.ctx.config);
  }

  private async postSlack(
    method: string,
    token: string,
    body: Record<string, unknown>,
  ): Promise<{ response: Response; parsed: JsonRecord }> {
    const response = await this.ctx.fetch(`${this.apiBase}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(body),
    });
    const raw = await response.text();
    let parsed: JsonRecord = {};
    try {
      parsed = parseJsonRecord(raw);
    } catch { /* ignore: non-JSON response body falls back to empty object */ }
    return { response, parsed };
  }

  protected async runOnce(): Promise<void> {
    if (!this.botToken || !this.appToken) {
      throw new Error("请填写 Slack Bot Token 和 App-Level Token");
    }

    const authRes = await this.ctx.fetch(`${this.apiBase}/auth.test`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
    const authBody = await readJson(authRes, "Slack auth.test");
    if (!authBody.ok) {
      throw new Error(
        `Slack Bot Token 无效：${asString(authBody.error) ?? authRes.status}`,
      );
    }
    this.botUserId = asString(authBody.user_id) ?? null;
    this.botId = asString(authBody.bot_id) ?? null;
    const accountLabel =
      asString(authBody.user) ?? asString(authBody.bot_id) ?? "Slack 机器人";

    const openRes = await this.ctx.fetch(
      `${this.apiBase}/apps.connections.open`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.appToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
    );
    const openBody = await readJson(openRes, "Slack apps.connections.open");
    const wssUrl = asString(openBody.url);
    if (!openBody.ok || !wssUrl) {
      throw new Error(
        `打开 Slack Socket Mode 失败：${asString(openBody.error) ?? openRes.status}`,
      );
    }

    await this.openSocket(wssUrl, {
      onOpen: () => {
        this.markConnected(`Slack @${accountLabel}`);
        this.ctx.log("info", `已连上 Slack Socket Mode（@${accountLabel}）`);
      },
      onMessage: (data) => this.handle(dataText(data)),
    });
  }

  private ackEnvelope(envelopeId: string | undefined) {
    if (!envelopeId) return;
    try {
      this.sendJson({ envelope_id: envelopeId });
    } catch { /* ignore: ack failure is handled by socket close */ }
  }

  private async handle(text: string) {
    const frame = parseJsonRecord(text);
    const envelopeId = asString(frame.envelope_id);
    const frameType = asString(frame.type);
    if (frameType === "hello") {
      this.ackEnvelope(envelopeId);
      this.ctx.log("info", "Slack Socket Mode 收到 hello 就绪帧");
      return;
    }
    if (frameType === "disconnect") {
      this.ackEnvelope(envelopeId);
      const reason = asString(frame.reason) ?? "disconnect";
      this.ctx.log("info", `Slack Socket Mode 要求重连：${reason}`);
      this.socket?.close(4000, reason);
      return;
    }
    if (frameType === "interactive") {
      this.ackEnvelope(envelopeId);
      await this.handleInteractive(frame.payload, envelopeId);
      return;
    }
    if (frameType === "events_api") {
      const payload = asJsonRecord(frame.payload);
      const inbound = parseSlackEvent(
        payload?.event,
        this.botUserId,
        this.botId,
      );
      if (!inbound) {
        this.ackEnvelope(envelopeId);
        return;
      }
      const accepted = await this.emit(inbound, { throwOnError: true });
      if (accepted) this.ackEnvelope(envelopeId);
      return;
    }
    this.ackEnvelope(envelopeId);
  }

  private async handleInteractive(
    rawPayload: unknown,
    envelopeId?: string,
  ): Promise<void> {
    const parsed = parseSlackInteractive(rawPayload, envelopeId);
    if (!parsed || !this.ctx.onAction) return;
    const outcome = await this.ctx.onAction(parsed.action).catch((error) => ({
      status: "error" as const,
      notice: `处理审批失败：${errorText(error).slice(0, 120)}`,
    }));
    if (
      (outcome.status === "resolved" ||
        outcome.status === "already_resolved") &&
      parsed.ts &&
      this.botToken
    ) {
      const updatedText = appendApprovalOutcomeText(
        parsed.originalText,
        outcome,
        this.maxChunk,
      );
      const { response, parsed: resBody } = await this.postSlack(
        "chat.update",
        this.botToken,
        {
          channel: parsed.channel,
          ts: parsed.ts,
          text: updatedText,
          blocks: buildSlackResolvedBlocks(parsed.originalText, outcome),
        },
      );
      try {
        this.assertSlackOk("chat.update", response, resBody);
      } catch (error) {
        this.ctx.log("warn", `更新 Slack 审批卡片失败：${errorText(error)}`);
      }
    }
  }

  private assertSlackOk(
    method: string,
    response: Response,
    parsed: JsonRecord,
  ): void {
    if (!response.ok || parsed.ok === false) {
      const errCode = asString(parsed.error) ?? "";
      const errDetail = `${errCode} ${asString(parsed.warning) ?? ""}`.trim();
      if (
        SLACK_TERMINAL_WINDOW_ERRORS.has(errCode) ||
        detectPlatformWindowExpired("slack", response.status, errDetail)
      ) {
        throw new ImWindowExpiredError(
          `Slack 发送失败（频道不可达或已归档）：${errCode || response.status}`,
          "slack",
          errCode || response.status,
        );
      }
      throw new Error(
        `Slack ${method} 失败：HTTP ${response.status} ${errCode || "unknown"}`.trim(),
      );
    }
  }

  private async clearWorkingReaction(inbound: ImInbound): Promise<void> {
    const entry = this.workingReactions.get(inbound.messageId);
    if (!entry) return;
    this.workingReactions.delete(inbound.messageId);
    if (!this.botToken) return;
    try {
      await this.postSlack("reactions.remove", this.botToken, {
        channel: entry.channel,
        timestamp: entry.ts,
        name: "hourglass_flowing_sand",
      });
    } catch { /* ignore: best-effort reaction removal */ }
  }

  async typing(inbound: ImInbound): Promise<void> {
    if (!this.botToken) return;
    if (this.workingReactions.has(inbound.messageId)) return;
    const channel = asString(inbound.reply.channel) ?? inbound.chatId;
    const ts = asString(inbound.reply.ts);
    if (!channel || !ts) return;
    const now = Date.now();
    this.workingReactions.set(inbound.messageId, { channel, ts, at: now });
    if (this.workingReactions.size > 200) {
      for (const [key, value] of this.workingReactions) {
        if (now - value.at > 30 * 60_000 || this.workingReactions.size > 200) {
          this.workingReactions.delete(key);
        } else break;
      }
    }
    try {
      await this.postSlack("reactions.add", this.botToken, {
        channel,
        timestamp: ts,
        name: "hourglass_flowing_sand",
      });
    } catch { /* ignore: best-effort typing reaction */ }
  }

  async beginStream(inbound: ImInbound): Promise<ImStreamSession | null> {
    if (!this.botToken) return null;
    const channel = asString(inbound.reply.channel) ?? inbound.chatId;
    const threadTs =
      asString(inbound.reply.threadTs) ?? asString(inbound.reply.thread_ts);
    let draftTs: string | null = null;
    let draftChannel = channel;
    let lastText = "";

    return {
      update: async (text: string) => {
        const chunk = text.slice(0, this.maxChunk);
        if (!chunk || chunk === lastText) return;
        if (draftTs === null) {
          const { response, parsed } = await this.postSlack(
            "chat.postMessage",
            this.botToken,
            {
              channel,
              text: chunk,
              ...(threadTs ? { thread_ts: threadTs } : {}),
            },
          );
          this.assertSlackOk("chat.postMessage", response, parsed);
          const sentTs = asString(parsed.ts);
          if (!sentTs) throw new Error("Slack chat.postMessage 未返回 ts");
          draftTs = sentTs;
          draftChannel = asString(parsed.channel) ?? channel;
          lastText = chunk;
          return;
        }
        const { response, parsed } = await this.postSlack(
          "chat.update",
          this.botToken,
          {
            channel: draftChannel,
            ts: draftTs,
            text: chunk,
          },
        );
        this.assertSlackOk("chat.update", response, parsed);
        lastText = chunk;
      },
      finish: async (reply: ImReply): Promise<ImDeliveryReceipt | undefined> => {
        const linkFiles = (reply.files ?? []).filter((file) => file.url);
        const chunks = reply.chunks.length
          ? [...reply.chunks]
          : reply.text.trim()
            ? [reply.text.trim()]
            : [];
        if (linkFiles.length > 0) {
          const suffix = formatSlackFiles(linkFiles);
          if (chunks.length > 0) {
            const lastIndex = chunks.length - 1;
            const merged = `${chunks[lastIndex] ?? ""}\n${suffix}`.trim();
            if (merged.length <= this.maxChunk) {
              chunks[lastIndex] = merged;
            } else {
              chunks.push(suffix);
            }
          } else {
            chunks.push(suffix);
          }
        }
        if (chunks.length === 0) {
          void this.clearWorkingReaction(reply.inbound);
          return undefined;
        }

        const [first, ...rest] = chunks;
        const messageIds: string[] = [];
        const approvalCard = reply.approvalCard;
        try {
          if (first != null) {
            const firstBlocks =
              approvalCard && rest.length === 0
                ? buildSlackApprovalBlocks(approvalCard, first)
                : undefined;
            if (draftTs === null) {
              const { response, parsed } = await this.postSlack(
                "chat.postMessage",
                this.botToken,
                {
                  channel,
                  text: first,
                  ...(threadTs ? { thread_ts: threadTs } : {}),
                  ...(firstBlocks ? { blocks: firstBlocks } : {}),
                },
              );
              this.assertSlackOk("chat.postMessage", response, parsed);
              const sentTs = asString(parsed.ts);
              if (sentTs) messageIds.push(sentTs);
            } else {
              if (first !== lastText || firstBlocks) {
                const { response, parsed } = await this.postSlack(
                  "chat.update",
                  this.botToken,
                  {
                    channel: draftChannel,
                    ts: draftTs,
                    text: first,
                    ...(firstBlocks ? { blocks: firstBlocks } : {}),
                  },
                );
                this.assertSlackOk("chat.update", response, parsed);
              }
              messageIds.push(draftTs);
            }
          }
          for (let index = 0; index < rest.length; index++) {
            const chunk = rest[index] ?? "";
            const isLast = index === rest.length - 1;
            const blocks =
              approvalCard && isLast
                ? buildSlackApprovalBlocks(approvalCard, chunk)
                : undefined;
            const { response, parsed } = await this.postSlack(
              "chat.postMessage",
              this.botToken,
              {
                channel,
                text: chunk,
                ...(threadTs ? { thread_ts: threadTs } : {}),
                ...(blocks ? { blocks } : {}),
              },
            );
            this.assertSlackOk("chat.postMessage", response, parsed);
            const sentTs = asString(parsed.ts);
            if (sentTs) messageIds.push(sentTs);
          }
          return { messageIds };
        } finally {
          void this.clearWorkingReaction(reply.inbound);
        }
      },
      abort: async () => {
        await this.clearWorkingReaction(inbound);
      },
    };
  }

  async send(reply: ImReply): Promise<ImDeliveryReceipt | undefined> {
    if (!this.botToken) throw new Error("请填写 Slack Bot Token");
    const channel =
      asString(reply.inbound.reply.channel) ?? reply.inbound.chatId;
    const threadTs =
      asString(reply.inbound.reply.threadTs) ??
      asString(reply.inbound.reply.thread_ts);
    const linkFiles = (reply.files ?? []).filter((file) => file.url);
    const chunks = reply.chunks.length
      ? [...reply.chunks]
      : reply.text.trim()
        ? [reply.text.trim()]
        : [];
    if (linkFiles.length > 0) {
      const suffix = formatSlackFiles(linkFiles);
      if (chunks.length > 0) {
        const lastIndex = chunks.length - 1;
        const merged = `${chunks[lastIndex] ?? ""}\n${suffix}`.trim();
        if (merged.length <= this.maxChunk) {
          chunks[lastIndex] = merged;
        } else {
          chunks.push(suffix);
        }
      } else {
        chunks.push(suffix);
      }
    }
    if (chunks.length === 0) {
      void this.clearWorkingReaction(reply.inbound);
      return undefined;
    }

    const messageIds: string[] = [];
    const approvalCard = reply.approvalCard;
    try {
      for (let index = 0; index < chunks.length; index++) {
        const chunk = chunks[index] ?? "";
        const isLast = index === chunks.length - 1;
        const blocks =
          approvalCard && isLast
            ? buildSlackApprovalBlocks(approvalCard, chunk)
            : undefined;
        const { response, parsed } = await this.postSlack(
          "chat.postMessage",
          this.botToken,
          {
            channel,
            text: chunk,
            ...(threadTs ? { thread_ts: threadTs } : {}),
            ...(blocks ? { blocks } : {}),
          },
        );
        this.assertSlackOk("chat.postMessage", response, parsed);
        const sentTs = asString(parsed.ts);
        if (sentTs) messageIds.push(sentTs);
      }
      return { messageIds };
    } finally {
      void this.clearWorkingReaction(reply.inbound);
    }
  }
}

export async function testSlack(ctx: AdapterContext): Promise<TestResult> {
  const botToken = (ctx.secrets.botToken ?? ctx.secrets.token ?? "").trim();
  const appToken = (ctx.secrets.appToken ?? "").trim();
  if (!botToken) return { ok: false, detail: "请填写 Bot Token (xoxb-)" };
  if (!appToken) return { ok: false, detail: "请填写 App-Level Token (xapp-)" };
  try {
    const base = slackApiBase(ctx.config);
    const authRes = await ctx.fetch(`${base}/auth.test`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
    });
    const authBody = await readJson(authRes, "Slack auth.test");
    if (!authBody.ok) {
      return {
        ok: false,
        detail: `Bot Token 无效：${asString(authBody.error) ?? authRes.status}`,
      };
    }
    const openRes = await ctx.fetch(`${base}/apps.connections.open`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${appToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });
    const openBody = await readJson(openRes, "Slack apps.connections.open");
    if (!openBody.ok || !asString(openBody.url)) {
      return {
        ok: false,
        detail: `App-Level Token 无效：${asString(openBody.error) ?? openRes.status}`,
      };
    }
    const label = asString(authBody.user) ?? asString(authBody.user_id) ?? "";
    return {
      ok: true,
      detail: `凭据有效，机器人${label ? ` @${label}` : ""}，Socket Mode 可用`,
    };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  }
}
