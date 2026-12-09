import { randomUUID } from "node:crypto";
import { type BaseEvent, EventType } from "@ag-ui/client";
import {
  canFlushStreamingPrefix,
  evaluateReplyGate,
  isEmptyPromiseReply,
  parseSilentControlToken,
  PROMISED_WORK_RETRY_NUDGE,
  type ReplyGateDecision,
  type ReplyGateInput,
  type TurnRetryClaimPort,
  userRequestsExecution,
} from "../../../shared/reply-gate";
import type { TurnContext } from "../../../shared/turn-context";

export {
  canFlushStreamingPrefix,
  evaluateReplyGate,
  isEmptyPromiseReply,
  parseSilentControlToken,
  PROMISED_WORK_RETRY_NUDGE,
  type ReplyGateDecision,
  type ReplyGateInput,
  type TurnRetryClaimPort,
  userRequestsExecution,
};

export interface TurnRetryClaimRecord {
  claimToken: string;
  claimedAt: number;
  published: boolean;
  terminalReason: string | null;
}

const DEFAULT_MAX_LEDGER_ENTRIES = 10_000;

/**
 * 逻辑 `turnId` 一次性 CAS 重试账本：
 * - 同一 `turnId` 在重连、恢复、二次空承诺下最多认领 1 次重试名额，严防无限续跑死循环；
 * - 有界容量（默认 10,000 条）按插入序淘汰最老键，防止常驻进程内存膨胀。
 */
export class TurnRetryClaimLedger implements TurnRetryClaimPort {
  private readonly records = new Map<string, TurnRetryClaimRecord>();
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options?: { maxEntries?: number; now?: () => number }) {
    this.maxEntries = Math.max(
      16,
      options?.maxEntries ?? DEFAULT_MAX_LEDGER_ENTRIES,
    );
    this.now = options?.now ?? Date.now;
  }

  hasClaimed(turnId: string): boolean {
    return this.records.has(turnId);
  }

  tryClaim(turnId: string): string | null {
    const key = turnId.trim();
    if (!key || this.records.has(key)) return null;
    const claimToken = randomUUID();
    if (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) {
        this.records.delete(oldestKey);
      }
    }
    this.records.set(key, {
      claimToken,
      claimedAt: this.now(),
      published: false,
      terminalReason: null,
    });
    return claimToken;
  }

  markPublished(turnId: string): boolean {
    const key = turnId.trim();
    if (!key) return false;
    const existing = this.records.get(key);
    if (existing) {
      if (existing.published || existing.terminalReason !== null) return false;
      existing.published = true;
      return true;
    }
    if (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) this.records.delete(oldestKey);
    }
    this.records.set(key, {
      claimToken: "",
      claimedAt: this.now(),
      published: true,
      terminalReason: null,
    });
    return true;
  }

  markTerminal(turnId: string, reason: string): boolean {
    const key = turnId.trim();
    if (!key) return false;
    const existing = this.records.get(key);
    if (existing) {
      if (existing.published || existing.terminalReason !== null) return false;
      existing.terminalReason = reason;
      return true;
    }
    if (this.records.size >= this.maxEntries) {
      const oldestKey = this.records.keys().next().value;
      if (oldestKey !== undefined) this.records.delete(oldestKey);
    }
    this.records.set(key, {
      claimToken: "",
      claimedAt: this.now(),
      published: false,
      terminalReason: reason,
    });
    return true;
  }

  getRecord(turnId: string): Readonly<TurnRetryClaimRecord> | null {
    return this.records.get(turnId.trim()) ?? null;
  }
}

export const defaultTurnRetryClaimLedger = new TurnRetryClaimLedger();

export interface StreamingReplyGateBuffer {
  acceptEvent(event: BaseEvent): BaseEvent[];
  onToolExecuted(): void;
  onToolError(): void;
  resetForRetry(): void;
  candidateText(): string;
  executedToolCount(): number;
  hasToolErrors(): boolean;
  finalizeTurn(params: {
    userText: string;
    waitingForApproval?: boolean;
    aborted?: boolean;
    failureReason?: string | null;
    manual?: boolean;
  }): { decision: ReplyGateDecision; flushEvents: BaseEvent[] };
}

/**
 * 服务端流式输出 `ReplyGate` 适配器：
 * - 对可能静默（`schedule` / `wake_up` / `group`）或可能为空头承诺的流式前缀做预发布暂存；
 * - 一旦 `canFlushStreamingPrefix` 确认安全，立即合并刷出并切为直通流；
 * - 回合结束由 `finalizeTurn` 统一裁决 `publish | silent | retry_once | failed`。
 */
export function createStreamingReplyGateBuffer(options: {
  turnId: string;
  context: TurnContext;
  hasTools: boolean;
  ledger?: TurnRetryClaimPort;
}): StreamingReplyGateBuffer {
  const ledger = options.ledger ?? defaultTurnRetryClaimLedger;
  let flushedToClient = false;
  let pendingStartEvent: BaseEvent | null = null;
  let pendingEndEvent: BaseEvent | null = null;
  let activeMessageId: string | null = null;
  let bufferedChunks: string[] = [];
  let accumulatedText = "";
  let toolCount = 0;
  let toolErrors = false;

  const flushBufferedEvents = (): BaseEvent[] => {
    const out: BaseEvent[] = [];
    if (pendingStartEvent) {
      out.push(pendingStartEvent);
      pendingStartEvent = null;
    }
    if (bufferedChunks.length > 0 && activeMessageId) {
      out.push({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId: activeMessageId,
        delta: bufferedChunks.join(""),
      } as BaseEvent);
      bufferedChunks = [];
    }
    if (pendingEndEvent) {
      out.push(pendingEndEvent);
      pendingEndEvent = null;
    }
    flushedToClient = true;
    return out;
  };

  return {
    onToolExecuted() {
      toolCount += 1;
    },

    onToolError() {
      toolErrors = true;
    },

    resetForRetry() {
      flushedToClient = false;
      pendingStartEvent = null;
      pendingEndEvent = null;
      activeMessageId = null;
      bufferedChunks = [];
      accumulatedText = "";
    },

    candidateText() {
      return accumulatedText;
    },

    executedToolCount() {
      return toolCount;
    },

    hasToolErrors() {
      return toolErrors;
    },

    acceptEvent(event: BaseEvent): BaseEvent[] {
      const e = event as BaseEvent & {
        messageId?: string;
        delta?: unknown;
        content?: unknown;
      };
      switch (event.type) {
        case EventType.TOOL_CALL_START:
          toolCount += 1;
          return [event];
        case EventType.TOOL_CALL_RESULT:
          if (
            typeof e.content === "string" &&
            (e.content.startsWith("Error:") || e.content.startsWith("Refused."))
          ) {
            toolErrors = true;
          }
          return [event];
        case EventType.TEXT_MESSAGE_START:
          activeMessageId = e.messageId ?? activeMessageId ?? randomUUID();
          if (flushedToClient) {
            return [event];
          }
          pendingStartEvent = event;
          pendingEndEvent = null;
          return [];
        case EventType.TEXT_MESSAGE_CONTENT: {
          const delta = typeof e.delta === "string" ? e.delta : "";
          if (!delta) return [];
          if (!activeMessageId) {
            activeMessageId = e.messageId ?? randomUUID();
          }
          accumulatedText += delta;
          if (flushedToClient) {
            return [event];
          }
          bufferedChunks.push(delta);
          const safeToFlush = canFlushStreamingPrefix(
            accumulatedText,
            options.context,
            options.hasTools && toolCount === 0,
          );
          if (safeToFlush) {
            return flushBufferedEvents();
          }
          return [];
        }
        case EventType.TEXT_MESSAGE_END:
          if (flushedToClient) {
            return [event];
          }
          pendingEndEvent = event;
          return [];
        default:
          return [event];
      }
    },

    finalizeTurn(params) {
      const decision = evaluateReplyGate(
        {
          turnId: options.turnId,
          context: options.context,
          candidateText: accumulatedText,
          userText: params.userText,
          executedToolCount: toolCount,
          hasToolsAvailable: options.hasTools,
          waitingForApproval: params.waitingForApproval,
          aborted: params.aborted,
          hasToolErrors: toolErrors,
          failureReason: params.failureReason,
          manual: params.manual,
        },
        ledger,
      );

      if (decision.kind === "publish") {
        const events = flushBufferedEvents();
        return { decision, flushEvents: events };
      }

      if (decision.kind === "silent" || decision.kind === "retry_once") {
        pendingStartEvent = null;
        pendingEndEvent = null;
        bufferedChunks = [];
        return { decision, flushEvents: [] };
      }

      const closingEvents: BaseEvent[] = [];
      if (flushedToClient && pendingEndEvent) {
        closingEvents.push(pendingEndEvent);
      }
      pendingStartEvent = null;
      pendingEndEvent = null;
      bufferedChunks = [];
      return { decision, flushEvents: closingEvents };
    },
  };
}
