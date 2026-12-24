import {
  appendApprovalOutcomeText,
  decodeApprovalCallback,
  encodeApprovalCallback,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
} from "../approval-card";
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
} from "../window-expiry";
import { LoopAdapter } from "./base";

/**
 * Telegram Bot API，长轮询 getUpdates（core.telegram.org/bots/api）。群里 @机器人、回复机器人的消息、
 * 或 /命令@机器人 才算叫到它。
 */

export function telegramBase(config: Record<string, string>, token: string) {
  return `${(config.apiBase || "https://api.telegram.org").replace(/\/+$/, "")}/bot${token}`;
}

export function parseTelegramUpdate(
  rawUpdate: unknown,
  me: { id: number; username: string } | null,
): ImInbound | null {
  const update = asJsonRecord(rawUpdate);
  const message = asJsonRecord(update?.message);
  const chat = asJsonRecord(message?.chat);
  const from = asJsonRecord(message?.from);
  if (!message || !chat || !from || from.is_bot) return null;
  const group = chat.type !== "private";
  let text = String(message.text ?? message.caption ?? "");
  let mentioned = !group;
  const username = me?.username ? `@${me.username}` : null;
  if (group && username) {
    if (text.toLowerCase().includes(username.toLowerCase())) {
      mentioned = true;
      text = text.replace(
        new RegExp(username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"),
        "",
      );
    }
    if (me && readJsonField(message.reply_to_message, "from", "id") === me.id)
      mentioned = true;
  }
  const attachments: ImInbound["attachments"] = [];
  if (message.photo) attachments.push({ kind: "image" });
  if (message.document) attachments.push({ kind: "file" });
  if (message.voice) attachments.push({ kind: "voice" });
  if (message.video) attachments.push({ kind: "video" });
  const name =
    [asString(from.first_name), asString(from.last_name)]
      .filter(Boolean)
      .join(" ") || asString(from.username);
  return {
    messageId: `${String(chat.id)}:${String(message.message_id)}`,
    chatType: group ? "group" : "private",
    chatId: String(chat.id),
    userId: String(from.id),
    userName: name,
    text: text.trim(),
    mentioned,
    reply: { messageId: message.message_id },
    attachments: attachments.length ? attachments : undefined,
  };
}

export type ParsedTelegramCallback = {
  action: ImInboundAction;
  callbackQueryId: string;
  chatId: string;
  messageId?: number | string;
  originalText?: string;
};

export function parseTelegramCallbackQuery(
  rawUpdate: unknown,
): ParsedTelegramCallback | null {
  const update = asJsonRecord(rawUpdate);
  const cq = asJsonRecord(update?.callback_query);
  const from = asJsonRecord(cq?.from);
  if (!cq || !from || from.is_bot) return null;
  const callbackQueryId = asString(cq.id);
  const data = asString(cq.data);
  if (!callbackQueryId || !data) return null;
  const decoded = decodeApprovalCallback(data);
  if (!decoded) return null;
  const message = asJsonRecord(cq.message);
  const chat = asJsonRecord(message?.chat);
  const isPrivate = chat ? chat.type === "private" : false;
  const chatId = chat?.id != null ? String(chat.id) : String(from.id);
  const userId = String(from.id);
  const rawMessageId = message?.message_id;
  const messageId =
    typeof rawMessageId === "number" || typeof rawMessageId === "string"
      ? rawMessageId
      : undefined;
  const originalText =
    asString(message?.text) ?? asString(message?.caption) ?? undefined;
  const userName =
    [asString(from.first_name), asString(from.last_name)]
      .filter(Boolean)
      .join(" ") || asString(from.username);
  return {
    callbackQueryId,
    chatId,
    messageId,
    originalText,
    action: {
      actionId: callbackQueryId,
      approvalId: decoded.approvalId,
      decision: decoded.decision,
      chatType: isPrivate ? "private" : "group",
      chatId,
      userId,
      ...(userName ? { userName } : {}),
      ...(messageId != null ? { messageId: `${chatId}:${messageId}` } : {}),
      reply: {
        callbackQueryId,
        chatId,
        ...(messageId != null ? { messageId } : {}),
      },
    },
  };
}

export function buildTelegramApprovalMarkup(
  card: ImApprovalCard,
): Record<string, unknown> | undefined {
  const approveData = encodeApprovalCallback("approve", card.approvalId);
  const denyData = encodeApprovalCallback("deny", card.approvalId);
  if (
    Buffer.byteLength(approveData, "utf8") > TELEGRAM_CALLBACK_DATA_MAX_BYTES ||
    Buffer.byteLength(denyData, "utf8") > TELEGRAM_CALLBACK_DATA_MAX_BYTES
  ) {
    return undefined;
  }
  return {
    inline_keyboard: [
      [
        { text: `✅ ${card.approve.label}`, callback_data: approveData },
        { text: `🚫 ${card.deny.label}`, callback_data: denyData },
      ],
    ],
  };
}

export class TelegramAdapter extends LoopAdapter {
  readonly platform = "telegram" as const;
  readonly maxChunk = 4000;
  readonly markdown = false;
  private offset = 0;
  private me: { id: number; username: string } | null = null;
  private readonly requests = new Set<AbortController>();

  constructor(ctx: AdapterContext) {
    super(ctx);
  }

  private get base() {
    return telegramBase(this.ctx.config, (this.ctx.secrets.token ?? "").trim());
  }

  protected override onStop() {
    for (const controller of this.requests) controller.abort();
    this.requests.clear();
  }

  private async call(
    method: string,
    body: Record<string, unknown>,
    timeoutMs = 15_000,
  ): Promise<unknown> {
    if (this.stopped) throw new Error("连接已停止");
    const controller = new AbortController();
    this.requests.add(controller);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.ctx.fetch(`${this.base}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const rawBody = await response.text();
      let parsed: JsonRecord = {};
      try {
        parsed = parseJsonRecord(rawBody);
      } catch { /* ignore: non-JSON response body falls back to empty object */ }
      if (!response.ok || !parsed.ok) {
        if (response.status === 409)
          throw new Error(
            "另一个程序正在用这个 Token 收消息（或设置了 webhook）：同一个 Token 只能有一个地方收消息",
          );
        const codeStr =
          parsed.error_code != null ? String(parsed.error_code) : "";
        const descStr = asString(parsed.description) ?? rawBody.slice(0, 200);
        const combined = `${codeStr} ${descStr}`.trim();
        const effectiveStatus =
          typeof parsed.error_code === "number"
            ? parsed.error_code
            : response.status;
        if (
          detectPlatformWindowExpired("telegram", effectiveStatus, combined)
        ) {
          throw new ImWindowExpiredError(
            `Telegram ${method} 被拒（用户已屏蔽或会话不可达）：${combined || effectiveStatus}`,
            "telegram",
            codeStr || effectiveStatus,
          );
        }
        throw new Error(
          `Telegram ${method} 失败：${String(parsed.error_code ?? response.status)} ${String(parsed.description ?? "")}`.trim(),
        );
      }
      return parsed.result;
    } finally {
      clearTimeout(timer);
      this.requests.delete(controller);
    }
  }

  protected async runOnce(): Promise<void> {
    if (!(this.ctx.secrets.token ?? "").trim())
      throw new Error("请填写 Bot Token");
    const me = asJsonRecord(await this.call("getMe", {})) ?? {};
    if (this.stopped) return;
    this.me = { id: Number(me.id), username: String(me.username ?? "") };
    this.markConnected(`@${this.me.username}`);
    this.ctx.log("info", `已连上 Telegram（@${this.me.username}）`);
    while (!this.stopped) {
      let updates: unknown[];
      try {
        updates = asJsonArray(
          await this.call(
            "getUpdates",
            {
              offset: this.offset,
              timeout: 30,
              allowed_updates: ["message", "callback_query"],
            },
            40_000,
          ),
        );
      } catch (error) {
        if (this.stopped) return;
        if ((error as Error)?.name === "AbortError") continue;
        throw error;
      }
      if (this.stopped) return;
      for (const rawUpdate of updates) {
        const update = asJsonRecord(rawUpdate);
        if (update)
          this.offset = Math.max(this.offset, Number(update.update_id) + 1);
        const callback = parseTelegramCallbackQuery(rawUpdate);
        if (callback) {
          await this.handleCallbackQuery(callback);
          continue;
        }
        const inbound = parseTelegramUpdate(rawUpdate, this.me);
        if (inbound) this.emit(inbound);
      }
    }
  }

  private async handleCallbackQuery(
    parsed: ParsedTelegramCallback,
  ): Promise<void> {
    if (!this.ctx.onAction) {
      await this.call("answerCallbackQuery", {
        callback_query_id: parsed.callbackQueryId,
      }).catch(() => {});
      return;
    }
    const outcome = await this.ctx.onAction(parsed.action).catch((error) => ({
      status: "error" as const,
      notice: `处理审批失败：${errorText(error).slice(0, 120)}`,
    }));
    await this.call("answerCallbackQuery", {
      callback_query_id: parsed.callbackQueryId,
      text: outcome.notice.slice(0, 200),
      show_alert: outcome.status === "rejected",
    }).catch(() => {});
    if (
      (outcome.status === "resolved" ||
        outcome.status === "already_resolved") &&
      parsed.messageId != null
    ) {
      const updatedText = appendApprovalOutcomeText(
        parsed.originalText,
        outcome,
        this.maxChunk,
      );
      await this.editChunk(parsed.chatId, parsed.messageId, updatedText, {
        inline_keyboard: [],
      }).catch((error) => {
        this.ctx.log(
          "warn",
          `更新 Telegram 审批按钮消息失败：${errorText(error)}`,
        );
      });
    }
  }

  async typing(inbound: ImInbound) {
    try {
      await this.call(
        "sendChatAction",
        { chat_id: inbound.chatId, action: "typing" },
        8000,
      );
    } catch { /* ignore: best-effort typing indicator */ }
  }

  private async sendChunk(
    chatId: string,
    text: string,
    replyToMessageId?: number | string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<string | undefined> {
    const result = asJsonRecord(
      await this.call("sendMessage", {
        chat_id: chatId,
        text,
        ...(replyToMessageId
          ? {
              reply_parameters: {
                message_id: replyToMessageId,
                allow_sending_without_reply: true,
              },
            }
          : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    );
    return result?.message_id != null ? String(result.message_id) : undefined;
  }

  private async editChunk(
    chatId: string,
    messageId: number | string,
    text: string,
    replyMarkup?: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (error) {
      if (errorText(error).toLowerCase().includes("message is not modified")) {
        return;
      }
      throw error;
    }
  }

  async beginStream(inbound: ImInbound): Promise<ImStreamSession> {
    const rawMessageId = inbound.reply.messageId;
    const replyToMessageId =
      typeof rawMessageId === "number" || typeof rawMessageId === "string"
        ? rawMessageId
        : undefined;
    let draftMessageId: string | null = null;
    let lastText = "";

    return {
      update: async (text: string) => {
        const content = text.slice(0, this.maxChunk);
        if (!content || content === lastText) return;
        if (draftMessageId === null) {
          const sentId = await this.sendChunk(
            inbound.chatId,
            content,
            replyToMessageId,
          );
          if (!sentId)
            throw new Error("Telegram sendMessage 未返回 message_id");
          draftMessageId = sentId;
          lastText = content;
          return;
        }
        await this.editChunk(inbound.chatId, draftMessageId, content);
        lastText = content;
      },
      finish: async (reply: ImReply): Promise<ImDeliveryReceipt> => {
        const [first, ...rest] = reply.chunks;
        const messageIds: string[] = [];
        const approvalMarkup = reply.approvalCard
          ? buildTelegramApprovalMarkup(reply.approvalCard)
          : undefined;
        if (first != null) {
          const attachOnFirst = rest.length === 0 ? approvalMarkup : undefined;
          if (draftMessageId === null) {
            const sentId = await this.sendChunk(
              reply.inbound.chatId,
              first,
              replyToMessageId,
              attachOnFirst,
            );
            if (sentId) messageIds.push(sentId);
          } else {
            if (first !== lastText || attachOnFirst) {
              await this.editChunk(
                reply.inbound.chatId,
                draftMessageId,
                first,
                attachOnFirst,
              );
            }
            messageIds.push(draftMessageId);
          }
        }
        for (let index = 0; index < rest.length; index++) {
          const chunk = rest[index] ?? "";
          const isLast = index === rest.length - 1;
          const sentId = await this.sendChunk(
            reply.inbound.chatId,
            chunk,
            undefined,
            isLast ? approvalMarkup : undefined,
          );
          if (sentId) messageIds.push(sentId);
        }
        return { messageIds };
      },
      abort: async () => {},
    };
  }

  async send(reply: ImReply): Promise<ImDeliveryReceipt | undefined> {
    const rawMessageId = reply.inbound.reply.messageId;
    const messageId =
      typeof rawMessageId === "number" || typeof rawMessageId === "string"
        ? rawMessageId
        : undefined;
    const approvalMarkup = reply.approvalCard
      ? buildTelegramApprovalMarkup(reply.approvalCard)
      : undefined;
    const messageIds: string[] = [];
    for (let index = 0; index < reply.chunks.length; index++) {
      const chunk = reply.chunks[index] ?? "";
      const isFirst = index === 0;
      const isLast = index === reply.chunks.length - 1;
      const sentId = await this.sendChunk(
        reply.inbound.chatId,
        chunk,
        isFirst ? messageId : undefined,
        isLast ? approvalMarkup : undefined,
      );
      if (sentId) messageIds.push(sentId);
    }
    return messageIds.length > 0 ? { messageIds } : undefined;
  }
}

export async function testTelegram(ctx: AdapterContext): Promise<TestResult> {
  try {
    const response = await ctx.fetch(
      `${telegramBase(ctx.config, (ctx.secrets.token ?? "").trim())}/getMe`,
    );
    const body = await readJson(response, "Telegram getMe").catch(
      (error): JsonRecord => ({
        ok: false,
        description: errorText(error),
      }),
    );
    if (!body.ok)
      return {
        ok: false,
        detail: `Token 无效：${String(body.description ?? "")}`,
      };
    return {
      ok: true,
      detail: `Token 有效，机器人 @${String(readJsonField(body.result, "username") ?? "")}`,
    };
  } catch (error) {
    return { ok: false, detail: errorText(error) };
  }
}
