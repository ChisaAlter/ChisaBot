import {
  buildApprovalCard,
  decodeApprovalCallback,
  encodeApprovalCallback,
} from "../approval-card";
import {
  decodeFrame,
  encodeFrame,
  type FeishuFrame,
  headerOf,
} from "../feishu-proto";
import {
  asJsonArray,
  asJsonRecord,
  asString,
  errorText,
  type JsonRecord,
  parseJsonRecord,
  readJson,
  readJsonField,
} from "../text";
import type {
  AdapterContext,
  ImActionOutcome,
  ImApprovalCard,
  ImDeliveryReceipt,
  ImInbound,
  ImInboundAction,
  ImReply,
  ImStreamSession,
  TestResult,
} from "../types";
import {
  detectPlatformWindowExpired,
  ImWindowExpiredError,
  isImWindowExpiredError,
} from "../window-expiry";
import { dataBytes, LoopAdapter } from "./base";

/**
 * 飞书 / Lark 自建应用机器人，长连接（WebSocket）收事件，不需要公网回调地址。
 *
 * 长连接协议照飞书官方 Node SDK（MIT，github.com/larksuite/node-sdk ws-client）：
 * 1. POST {域名}/callback/ws/endpoint {AppID, AppSecret} → data.URL（带 device_id、service_id）+ ClientConfig
 *    （PingInterval 秒、ReconnectInterval…）。
 * 2. 连上 URL，收发二进制 pbbp2.Frame（feishu-proto.ts）。method 0 = 控制帧（ping / pong，pong 的 payload
 *    里有新的 ClientConfig），method 1 = 数据帧（header type=event，大事件按 sum/seq 分片）。
 * 3. 每 PingInterval 发一个控制帧 header type=ping、service = service_id。
 * 4. 每个数据帧原样回一帧：headers 加 biz_rt，payload = {"code":200}，否则飞书会重投。
 * 事件 im.message.receive_v1；回复用 POST /open-apis/im/v1/messages/{message_id}/reply，msg_type=post
 * 的 md 标签（飞书客户端会渲染 Markdown），失败再退回纯文本。
 */

export function feishuBase(config: Record<string, string>) {
  // __apiBase：只给测试工具用（接口不接受这个字段），把请求指到本地假服务器。
  if (config.__apiBase) return config.__apiBase;
  return config.domain === "lark"
    ? "https://open.larksuite.com"
    : "https://open.feishu.cn";
}

export async function feishuTenantToken(
  ctx: Pick<AdapterContext, "fetch" | "config" | "secrets">,
) {
  const appId = (ctx.config.appId ?? "").trim();
  const appSecret = (ctx.secrets.appSecret ?? "").trim();
  if (!appId || !appSecret) throw new Error("请填写 App ID 和 App Secret");
  const response = await ctx.fetch(
    `${feishuBase(ctx.config)}/open-apis/auth/v3/tenant_access_token/internal`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    },
  );
  const body = await readJson(response, "获取飞书 tenant_access_token");
  if (body.code !== 0 || !body.tenant_access_token)
    throw new Error(
      `飞书凭据无效：${String(body.code ?? "")} ${String(body.msg ?? "")}`.trim(),
    );
  return {
    token: String(body.tenant_access_token),
    expiresAt: Date.now() + (Number(body.expire) || 7200) * 1000,
  };
}

export async function feishuBotInfo(
  ctx: Pick<AdapterContext, "fetch" | "config">,
  token: string,
) {
  const response = await ctx.fetch(
    `${feishuBase(ctx.config)}/open-apis/bot/v3/info`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  const body = await readJson(response, "读取飞书机器人信息");
  if (body.code !== 0)
    throw new Error(
      `读取飞书机器人信息失败：${String(body.code ?? "")} ${String(body.msg ?? "")}（应用是否已添加「机器人」能力并发布？）`,
    );
  const bot = asJsonRecord(body.bot);
  return {
    openId: String(bot?.open_id ?? ""),
    name: String(bot?.app_name ?? ""),
  };
}

/** 富文本（post）内容 → 文字。 */
function postText(content: unknown): string {
  const root = asJsonRecord(content);
  const body =
    asJsonRecord(root?.zh_cn) ??
    asJsonRecord(root?.en_us) ??
    asJsonRecord(root?.ja_jp) ??
    root;
  const rows = asJsonArray(body?.content);
  const lines = rows.map((row) =>
    asJsonArray(row)
      .map((rawItem) => {
        const item = asJsonRecord(rawItem);
        if (!item) return "";
        if (item.tag === "text" || item.tag === "md")
          return asString(item.text) ?? "";
        if (item.tag === "a")
          return `${String(item.text ?? "")}（${String(item.href ?? "")}）`;
        if (item.tag === "at") return `@${String(item.user_name ?? "")}`;
        return "";
      })
      .join(""),
  );
  return [asString(body?.title), ...lines].filter(Boolean).join("\n");
}

/** im.message.receive_v1 事件 → ImInbound。 */
export function parseFeishuMessage(
  rawEvent: unknown,
  botOpenId: string | null,
): ImInbound | null {
  const event = asJsonRecord(rawEvent);
  const message = asJsonRecord(event?.message);
  if (!message?.message_id) return null;
  const sender = asJsonRecord(event?.sender);
  if (sender?.sender_type && sender.sender_type !== "user") return null;
  let content: JsonRecord = {};
  try {
    content = parseJsonRecord(asString(message.content) ?? "{}");
  } catch { /* ignore: malformed content falls back to empty object */ }
  const mentions = asJsonArray(message.mentions);
  let text = "";
  const attachments: ImInbound["attachments"] = [];
  if (message.message_type === "text") text = String(content.text ?? "");
  else if (message.message_type === "post") text = postText(content);
  else if (message.message_type === "image")
    attachments.push({ kind: "image" });
  else if (message.message_type === "file") attachments.push({ kind: "file" });
  else if (message.message_type === "audio")
    attachments.push({ kind: "voice" });
  else if (message.message_type === "media")
    attachments.push({ kind: "video" });
  let mentioned = message.chat_type === "p2p";
  for (const rawMention of mentions) {
    const mention = asJsonRecord(rawMention);
    if (!mention) continue;
    const isBot = botOpenId
      ? readJsonField(mention.id, "open_id") === botOpenId
      : false;
    if (isBot) mentioned = true;
    const key = asString(mention.key);
    if (key)
      text = text
        .split(key)
        .join(isBot ? "" : `@${String(mention.name ?? "")}`);
  }
  // 不知道机器人自己的 open_id 时：群里有任何 @ 都当作 @ 了机器人（飞书默认只把 @ 机器人的群消息推过来）。
  if (!botOpenId && mentions.length) mentioned = true;
  const senderId = asJsonRecord(sender?.sender_id);
  const userId = String(senderId?.open_id ?? senderId?.user_id ?? "");
  const group = message.chat_type !== "p2p";
  return {
    messageId: String(message.message_id),
    chatType: group ? "group" : "private",
    chatId: group ? String(message.chat_id) : userId,
    userId,
    text: text
      .replace(/\s+/g, (space) => (space.includes("\n") ? "\n" : " "))
      .trim(),
    mentioned,
    reply: { messageId: message.message_id, chatId: message.chat_id },
    attachments: attachments.length ? attachments : undefined,
  };
}

export type FeishuSentCardContext = {
  chatType: "private" | "group";
  chatId: string;
  text: string;
  card: ImApprovalCard;
  at: number;
};

export function buildFeishuApprovalCardPayload(
  card: ImApprovalCard,
  bodyText: string,
  outcome?: ImActionOutcome,
): Record<string, unknown> {
  const headerTemplate = outcome
    ? outcome.decision === "approve"
      ? "green"
      : outcome.decision === "deny"
        ? "red"
        : "grey"
    : "orange";
  const actionElement = outcome
    ? {
        tag: "action",
        actions: [
          {
            tag: "button",
            type: "default",
            disabled: true,
            text: {
              tag: "plain_text",
              content:
                outcome.decision === "approve"
                  ? `已${card.approve.label}`
                  : outcome.decision === "deny"
                    ? `已${card.deny.label}`
                    : "已处理",
            },
          },
        ],
      }
    : {
        tag: "action",
        actions: [
          {
            tag: "button",
            type: "primary",
            text: { tag: "plain_text", content: card.approve.label },
            value: {
              cb: encodeApprovalCallback("approve", card.approvalId),
              approvalId: card.approvalId,
              decision: "approve",
              title: card.title,
              summary: card.summary,
            },
          },
          {
            tag: "button",
            type: "danger",
            text: { tag: "plain_text", content: card.deny.label },
            value: {
              cb: encodeApprovalCallback("deny", card.approvalId),
              approvalId: card.approvalId,
              decision: "deny",
              title: card.title,
              summary: card.summary,
            },
          },
        ],
      };
  return {
    config: { wide_screen_mode: true },
    header: {
      template: headerTemplate,
      title: { tag: "plain_text", content: card.title },
    },
    elements: [
      { tag: "markdown", content: bodyText || card.summary },
      actionElement,
      ...(outcome
        ? [
            {
              tag: "note",
              elements: [{ tag: "plain_text", content: outcome.notice }],
            },
          ]
        : []),
    ],
  };
}

export type ParsedFeishuCardAction = {
  action: ImInboundAction;
  card: ImApprovalCard;
  bodyText: string;
};

/** 飞书长连接 `card.action.trigger` 载荷 → 标准化审批动作。 */
export function parseFeishuCardAction(
  rawEnvelope: unknown,
  lookupCard?: (messageId: string) => FeishuSentCardContext | undefined,
): ParsedFeishuCardAction | null {
  const envelope = asJsonRecord(rawEnvelope);
  const event = asJsonRecord(envelope?.event) ?? envelope;
  if (!event) return null;
  const actionObj = asJsonRecord(event.action);
  const value = asJsonRecord(actionObj?.value);
  if (!value) return null;
  const rawCb = asString(value.cb);
  const decoded = rawCb
    ? decodeApprovalCallback(rawCb)
    : (value.decision === "approve" || value.decision === "deny") &&
        typeof value.approvalId === "string" &&
        value.approvalId.trim()
      ? {
          decision: value.decision as "approve" | "deny",
          approvalId: value.approvalId.trim(),
        }
      : null;
  if (!decoded) return null;
  const operator = asJsonRecord(event.operator);
  const context = asJsonRecord(event.context);
  const userId =
    asString(operator?.open_id) ??
    asString(operator?.user_id) ??
    asString(event.open_id) ??
    "";
  if (!userId) return null;
  const openMessageId =
    asString(context?.open_message_id) ??
    asString(event.open_message_id) ??
    "";
  const openChatId =
    asString(context?.open_chat_id) ?? asString(event.open_chat_id) ?? "";
  const explicitChatType =
    asString(context?.chat_type) ?? asString(event.chat_type);
  const cached = openMessageId ? lookupCard?.(openMessageId) : undefined;
  let chatType: "private" | "group";
  if (explicitChatType) {
    chatType = explicitChatType === "p2p" ? "private" : "group";
  } else if (cached) {
    chatType = cached.chatType;
  } else {
    chatType = "private";
  }
  const chatId =
    chatType === "group"
      ? openChatId || cached?.chatId || userId
      : cached?.chatId || userId;
  const eventId =
    asString(readJsonField(envelope?.header, "event_id")) ??
    asString(event.token) ??
    `${openMessageId}:${userId}:${decoded.approvalId}`;
  const card =
    cached?.card ??
    buildApprovalCard({
      approvalId: decoded.approvalId,
      threadId: "",
      title: asString(value.title),
      summary: asString(value.summary),
    });
  const bodyText = cached?.text ?? card.summary;
  return {
    card,
    bodyText,
    action: {
      actionId: eventId,
      approvalId: decoded.approvalId,
      decision: decoded.decision,
      chatType,
      chatId,
      userId,
      ...(openMessageId ? { messageId: openMessageId } : {}),
      reply: {
        ...(openMessageId ? { messageId: openMessageId } : {}),
        ...(openChatId ? { chatId: openChatId } : {}),
      },
    },
  };
}

export class FeishuAdapter extends LoopAdapter {
  readonly platform = "feishu" as const;
  readonly maxChunk = 8000;
  readonly markdown = true;
  private token: { token: string; expiresAt: number } | null = null;
  private botOpenId: string | null = null;
  private pingTimer: ReturnType<typeof setTimeout> | null = null;
  private pingInterval = 120_000;
  private serviceId = 0;
  private fragments = new Map<string, { parts: Uint8Array[]; at: number }>();
  private workingReactions = new Map<
    string,
    { messageId: string; reactionId?: string; at: number }
  >();
  private sentApprovalCards = new Map<string, FeishuSentCardContext>();

  constructor(ctx: AdapterContext) {
    super(ctx);
  }

  private async tenantToken() {
    if (!this.token || this.token.expiresAt - Date.now() < 120_000)
      this.token = await feishuTenantToken(this.ctx);
    return this.token.token;
  }

  protected override onStop() {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    this.pingTimer = null;
    this.fragments.clear();
  }

  protected async runOnce(): Promise<void> {
    let account: string | null = null;
    try {
      const info = await feishuBotInfo(this.ctx, await this.tenantToken());
      this.botOpenId = info.openId || null;
      account = info.name ? `飞书机器人「${info.name}」` : null;
    } catch (error) {
      this.ctx.log("warn", errorText(error));
    }
    const response = await this.ctx.fetch(
      `${feishuBase(this.ctx.config)}/callback/ws/endpoint`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", locale: "zh" },
        body: JSON.stringify({
          AppID: this.ctx.config.appId ?? "",
          AppSecret: this.ctx.secrets.appSecret ?? "",
        }),
      },
    );
    const body = await readJson(response, "获取飞书长连接地址");
    const data = asJsonRecord(body.data);
    if (body.code !== 0 || !data?.URL)
      throw new Error(
        `获取飞书长连接地址失败：${String(body.code ?? "")} ${String(body.msg ?? "")}`.trim(),
      );
    const url = String(data.URL);
    const query = new URL(url).searchParams;
    this.serviceId = Number(query.get("service_id")) || 0;
    this.pingInterval =
      (Number(readJsonField(data.ClientConfig, "PingInterval")) || 120) * 1000;
    await this.openSocket(url, {
      binary: true,
      onOpen: () => {
        this.markConnected(account);
        this.ctx.log(
          "info",
          `已连上飞书长连接${account ? `（${account}）` : ""}`,
        );
        this.schedulePing();
      },
      onMessage: (data) => this.handle(dataBytes(data)),
    });
  }

  private schedulePing() {
    if (this.pingTimer) clearTimeout(this.pingTimer);
    this.pingTimer = setTimeout(() => {
      try {
        this.sendFrame({
          SeqID: 0n,
          LogID: 0n,
          service: this.serviceId,
          method: 0,
          headers: [{ key: "type", value: "ping" }],
        });
      } catch { /* ignore: ping failure is handled by reconnect */ }
      this.schedulePing();
    }, this.pingInterval);
  }

  private sendFrame(frame: FeishuFrame) {
    const socket = this.socket;
    if (socket?.readyState !== 1) throw new Error("飞书长连接没有连上");
    socket.send(encodeFrame(frame));
  }

  private async handle(bytes: Uint8Array) {
    const frame = decodeFrame(bytes);
    const type = headerOf(frame, "type");
    if (frame.method === 0) {
      if (type === "pong" && frame.payload) {
        try {
          const config = parseJsonRecord(
            new TextDecoder().decode(frame.payload),
          );
          if (Number(config.PingInterval))
            this.pingInterval = Number(config.PingInterval) * 1000;
        } catch { /* ignore: malformed config falls back to defaults */ }
      }
      return;
    }
    if (type !== "event" && type !== "card") return;
    const started = Date.now();
    const messageId = headerOf(frame, "message_id") ?? "";
    const sum = Number(headerOf(frame, "sum") ?? "1") || 1;
    const seq = Number(headerOf(frame, "seq") ?? "0") || 0;
    let payload = frame.payload ?? new Uint8Array();
    if (sum > 1) {
      const entry = this.fragments.get(messageId) ?? {
        parts: new Array<Uint8Array>(sum),
        at: Date.now(),
      };
      entry.parts[seq] = payload;
      this.fragments.set(messageId, entry);
      for (const [key, value] of this.fragments)
        if (Date.now() - value.at > 10_000) this.fragments.delete(key);
      if (entry.parts.filter(Boolean).length < sum) return;
      this.fragments.delete(messageId);
      const total = entry.parts.reduce((n, part) => n + part.length, 0);
      payload = new Uint8Array(total);
      let offset = 0;
      for (const part of entry.parts) {
        payload.set(part, offset);
        offset += part.length;
      }
    }
    let code = 200;
    let responseDataBase64: string | undefined;
    try {
      const event = parseJsonRecord(new TextDecoder().decode(payload));
      const eventType =
        readJsonField(event.header, "event_type") ??
        readJsonField(event.event, "type");
      if (eventType === "im.message.receive_v1") {
        const inbound = parseFeishuMessage(event.event, this.botOpenId);
        if (inbound) this.emit(inbound);
      } else if (eventType === "card.action.trigger" || type === "card") {
        const parsed = parseFeishuCardAction(event, (id) =>
          this.sentApprovalCards.get(id),
        );
        if (parsed && this.ctx.onAction) {
          const outcome = await this.ctx
            .onAction(parsed.action)
            .catch((error) => ({
              status: "error" as const,
              notice: `处理审批失败：${errorText(error).slice(0, 120)}`,
            }));
          const cardResponse: Record<string, unknown> = {
            toast: {
              type:
                outcome.status === "resolved"
                  ? "success"
                  : outcome.status === "rejected"
                    ? "warning"
                    : "info",
              content: outcome.notice,
            },
          };
          if (
            outcome.status === "resolved" ||
            outcome.status === "already_resolved"
          ) {
            cardResponse.card = {
              type: "raw",
              data: buildFeishuApprovalCardPayload(
                parsed.card,
                parsed.bodyText,
                outcome,
              ),
            };
          }
          responseDataBase64 = Buffer.from(
            JSON.stringify(cardResponse),
            "utf8",
          ).toString("base64");
        }
      }
    } catch (error) {
      code = 500;
      this.ctx.log("warn", `解析飞书事件失败：${errorText(error)}`);
    }
    this.sendFrame({
      ...frame,
      headers: [
        ...frame.headers,
        { key: "biz_rt", value: String(Date.now() - started) },
      ],
      payload: new TextEncoder().encode(
        JSON.stringify(
          responseDataBase64 ? { code, data: responseDataBase64 } : { code },
        ),
      ),
    });
  }

  private async parseSendResponse(
    response: Response,
    what: string,
  ): Promise<JsonRecord> {
    const rawBody = await response.text();
    let body: JsonRecord = {};
    let jsonValid = true;
    try {
      body = parseJsonRecord(rawBody);
    } catch {
      jsonValid = false;
    }
    if (!response.ok) {
      const codeStr = body.code != null ? String(body.code) : "";
      const msgStr = asString(body.msg) ?? rawBody.slice(0, 200);
      const combined = `${codeStr} ${msgStr}`.trim();
      if (detectPlatformWindowExpired("feishu", response.status, combined)) {
        throw new ImWindowExpiredError(
          `${what}被拒（回复窗口已过期或不可达）：${combined || response.status}`,
          "feishu",
          codeStr || response.status,
        );
      }
      if (!jsonValid) {
        throw new Error(
          `${what}：HTTP ${response.status}，返回的不是 JSON（Upstream returned invalid JSON）`,
        );
      }
      throw new Error(
        `${what}：HTTP ${response.status} ${rawBody.slice(0, 200)}`,
      );
    }
    if (!jsonValid) {
      throw new Error(
        `${what}：HTTP ${response.status}，返回的不是 JSON（Upstream returned invalid JSON）`,
      );
    }
    if (body.code !== 0) {
      const codeStr = String(body.code ?? "");
      const msgStr = String(body.msg ?? "");
      const combined = `${codeStr} ${msgStr}`.trim();
      if (detectPlatformWindowExpired("feishu", response.status, combined)) {
        throw new ImWindowExpiredError(
          `${what}被拒（回复窗口已过期或不可达）：${combined}`,
          "feishu",
          codeStr || response.status,
        );
      }
      throw new Error(`${what}失败：${combined}`.trim());
    }
    return body;
  }

  private async reply(
    messageId: string,
    msgType: string,
    content: unknown,
  ): Promise<string | undefined> {
    const response = await this.ctx.fetch(
      `${feishuBase(this.ctx.config)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await this.tenantToken()}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          msg_type: msgType,
          content: JSON.stringify(content),
        }),
      },
    );
    const body = await this.parseSendResponse(response, "飞书回复");
    return asString(readJsonField(body.data, "message_id"));
  }

  private async updateMessage(
    messageId: string,
    msgType: string,
    content: unknown,
  ): Promise<void> {
    const response = await this.ctx.fetch(
      `${feishuBase(this.ctx.config)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${await this.tenantToken()}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          msg_type: msgType,
          content: JSON.stringify(content),
        }),
      },
    );
    await this.parseSendResponse(response, "飞书更新消息");
  }

  private rememberSentApprovalCard(
    messageId: string,
    inbound: ImInbound,
    text: string,
    card: ImApprovalCard,
  ) {
    const now = Date.now();
    this.sentApprovalCards.set(messageId, {
      chatType: inbound.chatType,
      chatId: inbound.chatId,
      text,
      card,
      at: now,
    });
    if (this.sentApprovalCards.size > 200) {
      for (const [key, value] of this.sentApprovalCards) {
        if (
          now - value.at > 24 * 60 * 60_000 ||
          this.sentApprovalCards.size > 200
        ) {
          this.sentApprovalCards.delete(key);
        } else break;
      }
    }
  }

  private async sendApprovalCardOrText(
    replyToMessageId: string,
    inbound: ImInbound,
    chunk: string,
    card: ImApprovalCard,
  ): Promise<{ messageId?: string; msgType: "interactive" | "post" | "text" }> {
    try {
      const messageId = await this.reply(
        replyToMessageId,
        "interactive",
        buildFeishuApprovalCardPayload(card, chunk),
      );
      if (messageId) {
        this.rememberSentApprovalCard(messageId, inbound, chunk, card);
      }
      return { messageId, msgType: "interactive" };
    } catch (error) {
      if (isImWindowExpiredError(error)) throw error;
      this.ctx.log(
        "warn",
        `飞书交互审批卡片发送失败（${errorText(error)}），回退文本回复`,
      );
      return this.sendPostOrText(replyToMessageId, chunk);
    }
  }

  private async sendPostOrText(
    replyToMessageId: string,
    chunk: string,
  ): Promise<{ messageId?: string; msgType: "post" | "text" }> {
    try {
      const messageId = await this.reply(replyToMessageId, "post", {
        zh_cn: { content: [[{ tag: "md", text: chunk }]] },
      });
      return { messageId, msgType: "post" };
    } catch (error) {
      if (isImWindowExpiredError(error)) throw error;
      this.ctx.log(
        "warn",
        `Markdown 回复失败（${errorText(error)}），改用纯文本`,
      );
      const messageId = await this.reply(replyToMessageId, "text", {
        text: chunk,
      });
      return { messageId, msgType: "text" };
    }
  }

  private async updatePostOrText(
    messageId: string,
    chunk: string,
    preferredType: "post" | "text",
  ): Promise<void> {
    if (preferredType === "text") {
      await this.updateMessage(messageId, "text", { text: chunk });
      return;
    }
    try {
      await this.updateMessage(messageId, "post", {
        zh_cn: { content: [[{ tag: "md", text: chunk }]] },
      });
    } catch (error) {
      if (isImWindowExpiredError(error)) throw error;
      await this.updateMessage(messageId, "text", { text: chunk });
    }
  }

  private async clearWorkingReaction(inbound: ImInbound): Promise<void> {
    const messageId = String(inbound.reply.messageId ?? inbound.messageId);
    const entry = this.workingReactions.get(messageId);
    if (!entry) return;
    this.workingReactions.delete(messageId);
    if (!entry.reactionId) return;
    try {
      await this.ctx.fetch(
        `${feishuBase(this.ctx.config)}/open-apis/im/v1/messages/${encodeURIComponent(entry.messageId)}/reactions/${encodeURIComponent(entry.reactionId)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${await this.tenantToken()}` },
        },
      );
    } catch { /* ignore: best-effort reaction removal */ }
  }

  async typing(inbound: ImInbound): Promise<void> {
    const messageId = String(inbound.reply.messageId ?? inbound.messageId);
    if (!messageId || this.workingReactions.has(messageId)) return;
    const now = Date.now();
    const record: { messageId: string; reactionId?: string; at: number } = {
      messageId,
      at: now,
    };
    this.workingReactions.set(messageId, record);
    if (this.workingReactions.size > 200) {
      for (const [key, value] of this.workingReactions) {
        if (now - value.at > 30 * 60_000 || this.workingReactions.size > 200) {
          this.workingReactions.delete(key);
        } else break;
      }
    }
    try {
      const response = await this.ctx.fetch(
        `${feishuBase(this.ctx.config)}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reactions`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${await this.tenantToken()}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({ reaction_type: { emoji_type: "Typing" } }),
        },
      );
      const body = await readJson(response, "飞书添加处理中表情");
      if (body.code === 0) {
        const reactionId = asString(readJsonField(body.data, "reaction_id"));
        if (reactionId && this.workingReactions.get(messageId) === record) {
          record.reactionId = reactionId;
        }
      }
    } catch { /* ignore: best-effort typing reaction */ }
  }

  async beginStream(inbound: ImInbound): Promise<ImStreamSession> {
    const replyToMessageId = String(
      inbound.reply.messageId ?? inbound.messageId,
    );
    let draftMessageId: string | null = null;
    let draftMsgType: "post" | "text" = "post";
    let lastText = "";

    return {
      update: async (text: string) => {
        const chunk = text.slice(0, this.maxChunk);
        if (!chunk || chunk === lastText) return;
        if (draftMessageId === null) {
          const sent = await this.sendPostOrText(replyToMessageId, chunk);
          if (!sent.messageId) {
            throw new Error("飞书回复未返回 message_id");
          }
          draftMessageId = sent.messageId;
          draftMsgType = sent.msgType;
          lastText = chunk;
          return;
        }
        await this.updatePostOrText(draftMessageId, chunk, draftMsgType);
        lastText = chunk;
      },
      finish: async (reply: ImReply): Promise<ImDeliveryReceipt> => {
        const [first, ...rest] = reply.chunks;
        const messageIds: string[] = [];
        const approvalCard = reply.approvalCard;
        try {
          if (first != null) {
            if (draftMessageId === null) {
              const sent =
                approvalCard && rest.length === 0
                  ? await this.sendApprovalCardOrText(
                      replyToMessageId,
                      reply.inbound,
                      first,
                      approvalCard,
                    )
                  : await this.sendPostOrText(replyToMessageId, first);
              if (sent.messageId) messageIds.push(sent.messageId);
            } else {
              if (first !== lastText) {
                await this.updatePostOrText(
                  draftMessageId,
                  first,
                  draftMsgType,
                );
              }
              messageIds.push(draftMessageId);
              if (approvalCard && rest.length === 0) {
                const sentCard = await this.sendApprovalCardOrText(
                  replyToMessageId,
                  reply.inbound,
                  first,
                  approvalCard,
                );
                if (sentCard.messageId) messageIds.push(sentCard.messageId);
              }
            }
          }
          for (let index = 0; index < rest.length; index++) {
            const chunk = rest[index] ?? "";
            const isLast = index === rest.length - 1;
            const sent =
              approvalCard && isLast
                ? await this.sendApprovalCardOrText(
                    replyToMessageId,
                    reply.inbound,
                    chunk,
                    approvalCard,
                  )
                : await this.sendPostOrText(replyToMessageId, chunk);
            if (sent.messageId) messageIds.push(sent.messageId);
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
    const messageId = String(
      reply.inbound.reply.messageId ?? reply.inbound.messageId,
    );
    const messageIds: string[] = [];
    const approvalCard = reply.approvalCard;
    try {
      for (let index = 0; index < reply.chunks.length; index++) {
        const chunk = reply.chunks[index] ?? "";
        const isLast = index === reply.chunks.length - 1;
        const sent =
          approvalCard && isLast
            ? await this.sendApprovalCardOrText(
                messageId,
                reply.inbound,
                chunk,
                approvalCard,
              )
            : await this.sendPostOrText(messageId, chunk);
        if (sent.messageId) messageIds.push(sent.messageId);
      }
      return messageIds.length > 0 ? { messageIds } : undefined;
    } finally {
      void this.clearWorkingReaction(reply.inbound);
    }
  }
}

export async function testFeishu(ctx: AdapterContext): Promise<TestResult> {
  try {
    const { token } = await feishuTenantToken(ctx);
    let name = "";
    try {
      name = (await feishuBotInfo(ctx, token)).name;
    } catch (error) {
      return {
        ok: false,
        detail: `App ID / Secret 正确，但${errorText(error)}`,
      };
    }
    const response = await ctx.fetch(
      `${feishuBase(ctx.config)}/callback/ws/endpoint`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", locale: "zh" },
        body: JSON.stringify({
          AppID: ctx.config.appId ?? "",
          AppSecret: ctx.secrets.appSecret ?? "",
        }),
      },
    );
    const body = await readJson(response, "获取飞书长连接地址");
    if (body.code !== 0)
      return {
        ok: false,
        detail: `凭据正确，但长连接不可用：${String(body.code ?? "")} ${String(body.msg ?? "")}`,
      };
    return {
      ok: true,
      detail: `凭据有效，机器人「${name || "未命名"}」，长连接可用`,
    };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  }
}
