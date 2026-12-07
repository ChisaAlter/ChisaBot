/**
 * 外部智能体提供方核心运行时（`ProviderCoreRuntimeAgent extends AbstractAgent`）。
 *
 * 让已配置的 `codex` / `claude` / `antigravity` / `acp` / `opencode` / `gemini` / `aider` / `custom`
 * 实例通过既有 `PostgresAgentRunner` 作为 Bot Core 执行（零改动 `server/src/local-conversations.ts`）：
 * 1. 基于 `chisabot_run_core_bindings` 固定目标 + `CoreSessionLedger` 水位验证决定续接或冷建；
 * 2. 续接快路径强制 `strictResume: true`；遇到 `session_resume_failed`（`promptSubmitted: false`）
 *    时透明回落至冷建，发送有界 Cross-Core Context Handoff Packet（旧助手/工具/子代理/附件输出
 *    统一经 `markUntrusted()` 封装）；
 * 3. 通过 `subscribeTaskEvents(taskId, { afterSeq, onEvent })` 消费有界重放 + 实时流，向 AG-UI 投影
 *    `TEXT_MESSAGE_*`、纯观测 `TOOL_CALL_*`、`chisabot.core_progress` 与 `chisabot.core_needs_input`；
 * 4. 两阶段会话提交见证：仅在 `RUN_FINISHED` 且 PG canonical 提交核实后提升缓存为 `ready`；
 * 5. `abortRun()` 先 CAS `stopping`，再下发 `agent_stop` 并级联中止子任务，超宽限时有界收尾并隔离会话。
 */

import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable } from "rxjs";
import type {
  BotCoreProfileOverride,
  CanonicalTargetId,
  CoreFailureCode,
} from "../../../shared/agent-core";
import type { AgentInstanceView } from "../../../shared/agent-providers";
import type {
  AgentProfile,
  LocalAgentDiff,
  LocalAgentQuestion,
  LocalAgentTaskStatus,
} from "../../../shared/local-agents";
import { currentToolAbort } from "../confirmations/context";
import { markUntrusted } from "../untrusted-content";
import type { CoreSessionLedger } from "./core-session-ledger";
import type {
  AgentCoreStore,
  PinnedCoreConfigSnapshot,
  RunCoreBindingRecord,
} from "./core-store";
import { guaranteeFinalAnswer } from "./final-answer-guard";

const DEFAULT_HANDOFF_BUDGET_CHARS = 48_000;
const DEFAULT_STOP_GRACE_MS = 2_500;
const NEEDS_INPUT_EXPIRES_MS = 10 * 60_000;

export type CoreTaskStreamEvent =
  | {
      seq: number;
      at: string;
      type: "started";
      sessionId: string | null;
      workdir?: string | null;
    }
  | {
      seq: number;
      at: string;
      type: "text";
      text: string;
    }
  | {
      seq: number;
      at: string;
      type: "tool";
      text: string;
      step?: string | null;
      toolCallId?: string;
      toolName?: string;
      args?: string;
      result?: string;
    }
  | {
      seq: number;
      at: string;
      type: "status" | "stderr" | "approval" | "question";
      text: string;
      step?: string | null;
    }
  | {
      seq: number;
      at: string;
      type: "session_resume_failed";
      sessionId: string | null;
      promptSubmitted: boolean;
      reason: string;
    }
  | {
      seq: number;
      at: string;
      type: "needs_input";
      reqId: string;
      questions: LocalAgentQuestion[];
      askedAt: string;
    }
  | {
      seq: number;
      at: string;
      type: "input_answered";
      reqId: string;
    }
  | {
      seq: number;
      at: string;
      type: "terminal";
      status: "done" | "failed" | "cancelled";
      summary: string | null;
      error: string | null;
      diff: LocalAgentDiff | null;
      sessionId: string | null;
      resumeFailed?: boolean;
      promptSubmitted?: boolean;
      deviceConfirmed?: boolean;
    };

export type DispatchCoreAttemptInput = {
  ownerUserId: string;
  botId: string;
  botName: string | null;
  threadId: string;
  runId: string;
  attempt: number;
  instanceId: string;
  prompt: string;
  title?: string;
  cwd?: string | null;
  profileOverride?: BotCoreProfileOverride | null;
  pinnedConfigSnapshot?: PinnedCoreConfigSnapshot | null;
  resumeSessionId?: string | null;
  strictResume?: boolean;
  ancestors: readonly CanonicalTargetId[];
  timeoutMs?: number;
};

export type DispatchCoreAttemptResult = {
  taskId: string;
  deviceId: string;
  environmentId: string;
  instanceName: string;
  driver: string;
  cwd: string;
  profile: AgentProfile;
};

export type StopCoreAttemptResult = {
  confirmed: boolean;
  unknownRemoteState: boolean;
  status: LocalAgentTaskStatus;
};

export type ProviderCoreLocalAgentsAdapter = {
  dispatchCoreAttempt(
    input: DispatchCoreAttemptInput,
  ): Promise<DispatchCoreAttemptResult>;
  stopAttempt(input: {
    ownerUserId: string;
    taskId: string;
    reason?: string;
    graceMs?: number;
  }): Promise<StopCoreAttemptResult>;
  subscribeTaskEvents(
    taskId: string,
    options: {
      afterSeq?: number;
      onEvent: (event: CoreTaskStreamEvent) => void;
    },
  ): () => void;
  stopChildrenForParentRun?(parentRunId: string): Promise<number>;
};

export type ProviderCoreRuntimeConfiguration = {
  botId: string;
  botName: string | null;
  ownerUserId: string;
  instance: AgentInstanceView;
  workspaceRoot: string | null;
  profileOverride: BotCoreProfileOverride | null;
  configFingerprint: string;
  configSnapshot?: PinnedCoreConfigSnapshot | null;
  pinnedRun: RunCoreBindingRecord;
  systemPrompt: string;
  coreStore: AgentCoreStore;
  coreSessionLedger: CoreSessionLedger;
  localAgents: ProviderCoreLocalAgentsAdapter;
  prepareInput?: (input: RunAgentInput) => Promise<RunAgentInput>;
  stopGraceMs?: number;
  handoffBudgetChars?: number;
  timeoutMs?: number;
};

function clipText(value: string, max: number): string {
  return value.length > max
    ? `${value.slice(0, Math.max(0, max - 16))}\n[已截断]`
    : value;
}

function extractMessageTextAndAttachments(message: Message): {
  text: string;
  attachments: string[];
} {
  if (typeof message.content === "string") {
    return { text: message.content, attachments: [] };
  }
  if (!Array.isArray(message.content)) {
    return { text: "", attachments: [] };
  }
  const texts: string[] = [];
  const attachments: string[] = [];
  for (const part of message.content as Array<Record<string, unknown>>) {
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
    } else if (part.type === "image") {
      const name =
        typeof part.filename === "string" && part.filename.trim()
          ? part.filename.trim()
          : "图片附件";
      attachments.push(`[图片附件: ${name}]`);
    } else {
      const label =
        typeof part.filename === "string" && part.filename.trim()
          ? part.filename.trim()
          : String(part.type ?? "binary");
      attachments.push(`[外部附件: ${label}]`);
    }
  }
  return { text: texts.join("\n"), attachments };
}

function splitPriorAndCurrentTurn(messages: readonly Message[]): {
  systemMessages: Message[];
  priorMessages: Message[];
  currentUserMessages: Message[];
} {
  const systemMessages = messages.filter((m) => m.role === "system");
  const nonSystem = messages.filter((m) => m.role !== "system");
  const users = nonSystem.filter((m) => m.role === "user");
  const latest = users.at(-1);
  if (!latest) {
    return {
      systemMessages,
      priorMessages: nonSystem,
      currentUserMessages: [],
    };
  }
  const lastAssistant = nonSystem.findLastIndex((m) => m.role === "assistant");
  const currentUserMessages = nonSystem
    .slice(lastAssistant + 1)
    .filter((m) => m.role === "user");
  const firstCurrent = currentUserMessages[0] ?? latest;
  const cut = nonSystem.indexOf(firstCurrent);
  return {
    systemMessages,
    priorMessages: cut > 0 ? nonSystem.slice(0, cut) : [],
    currentUserMessages: currentUserMessages.length
      ? currentUserMessages
      : [latest],
  };
}

function isSubagentDeliveryMessage(msg: Message, text: string): boolean {
  const id = typeof msg.id === "string" ? msg.id : "";
  return (
    id.startsWith("local-agent-result-") ||
    id.startsWith("worker-result-") ||
    text.includes("⟦chisabot:local-agent-result:") ||
    text.includes("⟦chisabot:worker-result:")
  );
}

/**
 * 构造有界跨核心上下文交接包（Cross-Core Context Handoff Packet）：
 * - 系统段：保留 Bot 系统指令与规则；
 * - 历史段：按字符预算保留最近 canonical 对话历史，并将所有旧助手回复、工具结果、
 *   子代理摘要与外部附件统一以 `markUntrusted()` 封装，防止提示词注入升级为系统指令；
 * - 当前段：明确标注本轮用户最新请求；若当前输入本身为后台子代理/工人回流，同样以 `markUntrusted()` 封装。
 */
export function buildCrossCoreHandoffPacket(input: {
  systemPrompt: string;
  messages: readonly Message[];
  budgetChars?: number;
}): {
  incrementalPrompt: string;
  handoffPrompt: string;
  priorMessages: Message[];
} {
  const budget = Math.max(
    4_000,
    input.budgetChars ?? DEFAULT_HANDOFF_BUDGET_CHARS,
  );
  const { systemMessages, priorMessages, currentUserMessages } =
    splitPriorAndCurrentTurn(input.messages);

  const currentTurnParts = currentUserMessages.map((msg) => {
    const { text, attachments } = extractMessageTextAndAttachments(msg);
    const trimmed = text.trim();
    const sections: string[] = [];
    if (trimmed) {
      sections.push(
        isSubagentDeliveryMessage(msg, trimmed)
          ? `[当前子代理/后台回报]\n${markUntrusted(trimmed, "current subagent delivery")}`
          : trimmed,
      );
    }
    if (attachments.length > 0) {
      sections.push(
        markUntrusted(
          attachments.join("\n"),
          "current turn attachment metadata",
        ),
      );
    }
    return sections.join("\n");
  });
  const incrementalPrompt =
    currentTurnParts.filter(Boolean).join("\n\n").trim() ||
    "请继续处理当前任务。";

  const systemSections: string[] = [];
  if (input.systemPrompt.trim()) {
    systemSections.push(input.systemPrompt.trim());
  }
  for (const sys of systemMessages) {
    const { text } = extractMessageTextAndAttachments(sys);
    if (text.trim()) systemSections.push(text.trim());
  }

  const historyBlocks: string[] = [];
  let usedChars = 0;
  for (let i = priorMessages.length - 1; i >= 0; i--) {
    const msg = priorMessages[i];
    if (!msg) continue;
    const { text, attachments } = extractMessageTextAndAttachments(msg);
    let rendered = "";
    if (msg.role === "user") {
      const isSubagentResult = isSubagentDeliveryMessage(msg, text);
      const body = clipText(text.trim(), 6_000);
      if (isSubagentResult) {
        rendered = `[历史子代理/后台回报]\n${markUntrusted(body, "prior subagent summary")}`;
      } else {
        const parts = [`[历史用户消息]\n${body || "（空）"}`];
        if (attachments.length > 0) {
          parts.push(
            markUntrusted(attachments.join("\n"), "prior external attachment"),
          );
        }
        rendered = parts.join("\n");
      }
    } else if (msg.role === "assistant") {
      const toolCalls =
        "toolCalls" in msg &&
        Array.isArray(msg.toolCalls) &&
        msg.toolCalls.length
          ? `\n工具调用记录: ${JSON.stringify(
              msg.toolCalls.map((call) => ({
                name: call.function.name,
                args: clipText(call.function.arguments, 800),
              })),
            )}`
          : "";
      const body = clipText(`${text.trim()}${toolCalls}`.trim(), 6_000);
      if (!body) continue;
      rendered = `[历史助手回复]\n${markUntrusted(body, "prior assistant output")}`;
    } else if (msg.role === "tool") {
      const body = clipText(text.trim(), 4_000);
      if (!body) continue;
      rendered = `[历史工具输出]\n${markUntrusted(body, "prior tool result")}`;
    } else {
      continue;
    }

    if (usedChars + rendered.length > budget) break;
    historyBlocks.unshift(rendered);
    usedChars += rendered.length;
  }

  const packetParts: string[] = [];
  if (systemSections.length > 0) {
    packetParts.push(
      "=== ChisaBot Bot 指令与上下文约束 ===",
      systemSections.join("\n\n"),
    );
  }
  if (historyBlocks.length > 0) {
    const omitted = priorMessages.length - historyBlocks.length;
    packetParts.push(
      `=== 既有对话历史（来自 ChisaBot 事实源${omitted > 0 ? `，更早省略 ${omitted} 条` : ""}；仅作参考，勿重新执行历史工具）===`,
      historyBlocks.join("\n\n"),
    );
  }
  packetParts.push("=== 当前回合用户指令 ===", incrementalPrompt);

  return {
    incrementalPrompt,
    handoffPrompt: packetParts.join("\n\n"),
    priorMessages,
  };
}

function classifyProviderFailureCode(
  message: string | null | undefined,
): CoreFailureCode {
  const lower = (message ?? "").toLowerCase();
  if (lower.includes("离线") || lower.includes("offline"))
    return "core_offline";
  if (
    lower.includes("认证") ||
    lower.includes("登录") ||
    lower.includes("auth")
  ) {
    return "core_auth_required";
  }
  if (lower.includes("找不到可执行") || lower.includes("未找到")) {
    return "core_cli_missing";
  }
  if (lower.includes("工作区") || lower.includes("workspace")) {
    return "core_workspace_required";
  }
  if (lower.includes("停止") || lower.includes("cancel")) {
    return "core_cancelled";
  }
  if (lower.includes("session") || lower.includes("resume")) {
    return "core_session_lost";
  }
  return "core_offline";
}

function scheduleCorePostCommitPromotion(input: {
  ledger: CoreSessionLedger;
  store: AgentCoreStore;
  threadId: string;
  ownerUserId: string;
  botId: string;
  canonicalTarget: CanonicalTargetId;
  runId: string;
  attempt: number;
  configFingerprint: string;
}): void {
  const delaysMs = [30, 120, 400, 1200];
  let idx = 0;
  const poll = () => {
    void input.ledger
      .confirmRunCommitted({
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        canonicalTarget: input.canonicalTarget,
        runId: input.runId,
        attempt: input.attempt,
        configFingerprint: input.configFingerprint,
      })
      .then((promoted) => {
        if (promoted) {
          void input.store
            .transitionRunState({
              runId: input.runId,
              attempt: input.attempt,
              nextState: "completed",
            })
            .catch(() => {});
          return;
        }
        if (idx < delaysMs.length) {
          const wait = delaysMs[idx++] ?? 500;
          const timer = setTimeout(poll, wait);
          timer.unref?.();
        }
      })
      .catch(() => {});
  };
  const firstTimer = setTimeout(poll, delaysMs[idx++] ?? 30);
  firstTimer.unref?.();
}

export class ProviderCoreRuntimeAgent extends AbstractAgent {
  readonly acknowledgesStop = true;
  private active?: {
    abort: AbortController;
    runId: string;
    attempt: number;
    taskId?: string;
    stopRequested: boolean;
    settledOutcome: "done" | "failed" | "cancelled" | null;
    pinStopPromise?: Promise<void>;
    taskStopPromises: Map<string, Promise<StopCoreAttemptResult | undefined>>;
  };

  constructor(
    private readonly configuration: ProviderCoreRuntimeConfiguration,
  ) {
    super({ agentId: configuration.botId });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return guaranteeFinalAnswer(this.runStream(input));
  }

  private runStream(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const cfg = this.configuration;
      const canonicalTarget = cfg.pinnedRun.canonicalTarget;
      const attempt = cfg.pinnedRun.attempt;
      const stopGraceMs = cfg.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;

      const active: NonNullable<ProviderCoreRuntimeAgent["active"]> = {
        abort: new AbortController(),
        runId: input.runId,
        attempt,
        stopRequested: false,
        settledOutcome: null,
        taskStopPromises: new Map(),
      };
      this.active = active;

      const emit = (event: BaseEvent) => {
        if (!subscriber.closed) subscriber.next(event);
      };

      let textOpen = false;
      let textSegmentIndex = 0;
      let currentMessageId = "";
      let emittedAnyText = false;
      let toolCallCounter = 0;
      let activeUnsubscribe: (() => void) | null = null;
      let observedSessionId: string | null = null;
      let sessionClaimed = false;

      const ensureTextOpen = (): string => {
        if (!textOpen) {
          textSegmentIndex += 1;
          currentMessageId = `${input.runId}:core:${textSegmentIndex}`;
          textOpen = true;
          emit({
            type: EventType.TEXT_MESSAGE_START,
            messageId: currentMessageId,
            role: "assistant",
          } as BaseEvent);
        }
        return currentMessageId;
      };

      const closeTextIfOpen = () => {
        if (!textOpen) return;
        textOpen = false;
        emit({
          type: EventType.TEXT_MESSAGE_END,
          messageId: currentMessageId,
        } as BaseEvent);
      };

      const emitTextDelta = (delta: string) => {
        if (!delta) return;
        const msgId = ensureTextOpen();
        emittedAnyText = true;
        emit({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: msgId,
          delta,
        } as BaseEvent);
      };

      const emitObservedToolCall = (
        event: Extract<CoreTaskStreamEvent, { type: "tool" }>,
      ) => {
        // 外部工具调用仅作纯观测展示，绝不触发 ChisaBot 二次执行。
        const parentMessageId = ensureTextOpen();
        toolCallCounter += 1;
        const toolCallId =
          event.toolCallId || `${input.runId}:ext-tool:${toolCallCounter}`;
        const toolCallName = event.toolName || "external_tool";
        const argsJson = event.args ?? JSON.stringify({ summary: event.text });
        emit({
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName,
          parentMessageId,
        } as BaseEvent);
        emit({
          type: EventType.TOOL_CALL_ARGS,
          toolCallId,
          delta: argsJson,
        } as BaseEvent);
        emit({
          type: EventType.TOOL_CALL_END,
          toolCallId,
        } as BaseEvent);
        emit({
          type: EventType.TOOL_CALL_RESULT,
          messageId: `${toolCallId}:result`,
          toolCallId,
          content: event.result ?? event.text,
          role: "tool",
        } as BaseEvent);
        emit({
          type: EventType.CUSTOM,
          name: "chisabot.core_progress",
          value: {
            taskId: active.taskId ?? null,
            kind: "tool",
            text: event.text,
            step: event.step ?? null,
            instanceName: cfg.instance.name,
            driver: cfg.instance.driver,
          },
        } as BaseEvent);
      };

      const outerSignal = currentToolAbort();
      const onOuterAbort = () => {
        void this.stopActive(active);
      };
      outerSignal?.addEventListener("abort", onOuterAbort, { once: true });
      if (outerSignal?.aborted) onOuterAbort();

      const executeSingleDispatch = (params: {
        prompt: string;
        resumeSessionId: string | null;
        strictResume: boolean;
      }): Promise<{
        outcome: "done" | "cancelled" | "failed" | "resume_fallback";
        summary: string | null;
        error: string | null;
        diff: LocalAgentDiff | null;
        sessionId: string | null;
      }> => {
        return new Promise((resolve, reject) => {
          let settled = false;
          let emittedUnknownRemoteState = false;
          let sawAttemptOutput = false;
          let sawResumeFailedSignal = false;
          let resumeFailedReason = "";

          const emitUnknownRemoteStateOnce = (taskId: string | null) => {
            if (emittedUnknownRemoteState) return;
            emittedUnknownRemoteState = true;
            emit({
              type: EventType.CUSTOM,
              name: "chisabot.core_progress",
              value: {
                taskId,
                status: "unknown_remote_state",
                kind: "status",
                text: "已发送停止指令，设备确认前保留容量占用且隔离会话缓存。",
                instanceName: cfg.instance.name,
                driver: cfg.instance.driver,
              },
            } as BaseEvent);
          };

          const finishOnce = (value: {
            outcome: "done" | "cancelled" | "failed" | "resume_fallback";
            summary: string | null;
            error: string | null;
            diff: LocalAgentDiff | null;
            sessionId: string | null;
          }) => {
            if (settled) return;
            settled = true;
            activeUnsubscribe?.();
            activeUnsubscribe = null;
            resolve(value);
          };

          const onAbortDuringAttempt = () => {
            void this.stopActive(active).then((stopRes) => {
              if (stopRes?.unknownRemoteState) {
                emitUnknownRemoteStateOnce(active.taskId ?? null);
                finishOnce({
                  outcome: "cancelled",
                  summary: null,
                  error: "用户已停止这一轮。",
                  diff: null,
                  sessionId: null,
                });
              } else if (stopRes?.confirmed) {
                finishOnce({
                  outcome: "cancelled",
                  summary: null,
                  error: "用户已停止这一轮。",
                  diff: null,
                  sessionId: null,
                });
              }
            });
          };
          active.abort.signal.addEventListener("abort", onAbortDuringAttempt, {
            once: true,
          });

          void (async () => {
            if (active.stopRequested || active.abort.signal.aborted) {
              await this.stopActive(active);
              finishOnce({
                outcome: "cancelled",
                summary: null,
                error: "用户已停止这一轮。",
                diff: null,
                sessionId: null,
              });
              return;
            }
            const dispatched = await cfg.localAgents.dispatchCoreAttempt({
              ownerUserId: cfg.ownerUserId,
              botId: cfg.botId,
              botName: cfg.botName,
              threadId: input.threadId,
              runId: input.runId,
              attempt,
              instanceId: cfg.instance.id,
              prompt: params.prompt,
              cwd: cfg.workspaceRoot,
              profileOverride: cfg.profileOverride,
              pinnedConfigSnapshot:
                cfg.configSnapshot ?? cfg.pinnedRun.configSnapshot ?? null,
              resumeSessionId: params.resumeSessionId,
              strictResume: params.strictResume,
              ancestors: [canonicalTarget],
              ...(cfg.timeoutMs ? { timeoutMs: cfg.timeoutMs } : {}),
            });
            active.taskId = dispatched.taskId;
            if (active.stopRequested || active.abort.signal.aborted) {
              // 派发挂起期间收到停止：绝不再写回 running，而是对刚拿到的 taskId 立即收敛到该次取消。
              onAbortDuringAttempt();
              return;
            }
            await cfg.coreStore
              .transitionRunState({
                runId: input.runId,
                attempt,
                fromStates: ["admitted", "running"],
                nextState: "running",
                taskId: dispatched.taskId,
              })
              .catch(() => {});

            if (active.stopRequested || active.abort.signal.aborted) {
              onAbortDuringAttempt();
              return;
            }

            let emittedLinesInAttempt = 0;
            activeUnsubscribe = cfg.localAgents.subscribeTaskEvents(
              dispatched.taskId,
              {
                afterSeq: 0,
                onEvent: (ev) => {
                  if (settled) return;
                  if (ev.type === "started") {
                    if (ev.sessionId) observedSessionId = ev.sessionId;
                    emit({
                      type: EventType.CUSTOM,
                      name: "chisabot.core_progress",
                      value: {
                        taskId: dispatched.taskId,
                        kind: "status",
                        text: `${cfg.instance.name} 已启动`,
                        step: "正在执行",
                        instanceName: cfg.instance.name,
                        driver: cfg.instance.driver,
                      },
                    } as BaseEvent);
                    return;
                  }
                  if (ev.type === "session_resume_failed") {
                    if (ev.promptSubmitted === false) {
                      sawResumeFailedSignal = true;
                      resumeFailedReason = ev.reason;
                    }
                    return;
                  }
                  if (ev.type === "text") {
                    if (active.abort.signal.aborted) return;
                    sawAttemptOutput = true;
                    const prefix = emittedLinesInAttempt > 0 ? "\n" : "";
                    emittedLinesInAttempt += 1;
                    emitTextDelta(`${prefix}${ev.text}`);
                    return;
                  }
                  if (ev.type === "tool") {
                    if (active.abort.signal.aborted) return;
                    sawAttemptOutput = true;
                    emitObservedToolCall(ev);
                    return;
                  }
                  if (ev.type === "needs_input") {
                    if (active.abort.signal.aborted) return;
                    closeTextIfOpen();
                    void cfg.coreStore
                      .transitionRunState({
                        runId: input.runId,
                        attempt,
                        fromStates: ["running", "awaiting_input"],
                        nextState: "awaiting_input",
                        taskId: dispatched.taskId,
                      })
                      .catch(() => {});
                    emit({
                      type: EventType.CUSTOM,
                      name: "chisabot.core_needs_input",
                      value: {
                        taskId: dispatched.taskId,
                        requestId: ev.reqId,
                        attempt,
                        expiresAt: new Date(
                          Date.now() + NEEDS_INPUT_EXPIRES_MS,
                        ).toISOString(),
                        questions: ev.questions,
                        askedAt: ev.askedAt,
                        instanceName: cfg.instance.name,
                        driver: cfg.instance.driver,
                      },
                    } as BaseEvent);
                    return;
                  }
                  if (ev.type === "input_answered") {
                    if (active.abort.signal.aborted) return;
                    void cfg.coreStore
                      .transitionRunState({
                        runId: input.runId,
                        attempt,
                        fromStates: ["awaiting_input"],
                        nextState: "running",
                        taskId: dispatched.taskId,
                      })
                      .catch(() => {});
                    emit({
                      type: EventType.CUSTOM,
                      name: "chisabot.core_progress",
                      value: {
                        taskId: dispatched.taskId,
                        kind: "status",
                        text: "已提交用户答复，继续执行",
                        step: "正在执行",
                        instanceName: cfg.instance.name,
                        driver: cfg.instance.driver,
                      },
                    } as BaseEvent);
                    return;
                  }
                  if (
                    ev.type === "status" ||
                    ev.type === "stderr" ||
                    ev.type === "approval" ||
                    ev.type === "question"
                  ) {
                    emit({
                      type: EventType.CUSTOM,
                      name: "chisabot.core_progress",
                      value: {
                        taskId: dispatched.taskId,
                        kind: ev.type,
                        text: ev.text,
                        step: ev.step ?? null,
                        instanceName: cfg.instance.name,
                        driver: cfg.instance.driver,
                      },
                    } as BaseEvent);
                    return;
                  }
                  if (ev.type === "terminal") {
                    active.abort.signal.removeEventListener(
                      "abort",
                      onAbortDuringAttempt,
                    );
                    if (ev.sessionId) observedSessionId = ev.sessionId;
                    const canTransparentlyFallback =
                      params.strictResume &&
                      Boolean(params.resumeSessionId) &&
                      !active.stopRequested &&
                      !active.abort.signal.aborted &&
                      !sawAttemptOutput &&
                      (sawResumeFailedSignal ||
                        (ev.resumeFailed === true &&
                          ev.promptSubmitted === false));
                    if (canTransparentlyFallback) {
                      finishOnce({
                        outcome: "resume_fallback",
                        summary: null,
                        error: resumeFailedReason || ev.error,
                        diff: null,
                        sessionId: null,
                      });
                      return;
                    }
                    if (
                      ev.status === "cancelled" &&
                      ev.deviceConfirmed === false
                    ) {
                      emitUnknownRemoteStateOnce(active.taskId ?? dispatched.taskId);
                    }
                    finishOnce({
                      outcome:
                        active.abort.signal.aborted || ev.status === "cancelled"
                          ? "cancelled"
                          : ev.status === "done"
                            ? "done"
                            : "failed",
                      summary: ev.summary,
                      error: ev.error,
                      diff: ev.diff,
                      sessionId: ev.sessionId ?? observedSessionId,
                    });
                  }
                },
              },
            );
          })().catch((err) => {
            active.abort.signal.removeEventListener(
              "abort",
              onAbortDuringAttempt,
            );
            if (!settled) {
              settled = true;
              reject(err);
            }
          });
        });
      };

      const work = async () => {
        const preparedInput = cfg.prepareInput
          ? await cfg.prepareInput(input)
          : input;

        const { incrementalPrompt, handoffPrompt } =
          buildCrossCoreHandoffPacket({
            systemPrompt: cfg.systemPrompt,
            messages: preparedInput.messages,
            budgetChars: cfg.handoffBudgetChars,
          });
        // 必须从原始持久化 `input.messages` 计算 canonical 水位，保持与 `chisabot_local_threads.messages` 一致。
        const { priorMessages: canonicalPrior } = splitPriorAndCurrentTurn(
          input.messages,
        );

        const preparedSession =
          await cfg.coreSessionLedger.prepareSessionForTurn({
            threadId: input.threadId,
            ownerUserId: cfg.ownerUserId,
            botId: cfg.botId,
            canonicalTarget,
            runId: input.runId,
            attempt,
            priorMessages: canonicalPrior,
            configFingerprint: cfg.configFingerprint,
          });
        sessionClaimed = true;

        emit({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        if (input.tools.length > 0) {
          emit({
            type: EventType.CUSTOM,
            name: "chisabot.backend-owned-tools",
            value: { names: input.tools.map((tool) => tool.name) },
          } as BaseEvent);
        }

        if (active.abort.signal.aborted) {
          throw new Error("用户已停止这一轮。");
        }

        await cfg.coreStore
          .invalidateOtherEngineSessions({
            threadId: input.threadId,
            ownerUserId: cfg.ownerUserId,
            botId: cfg.botId,
            keepCanonicalTarget: canonicalTarget,
          })
          .catch(() => {});

        const useResumeFastPath =
          preparedSession.decision.action === "resume" &&
          Boolean(preparedSession.resumeSessionId);

        let result = await executeSingleDispatch({
          prompt: useResumeFastPath ? incrementalPrompt : handoffPrompt,
          resumeSessionId: useResumeFastPath
            ? preparedSession.resumeSessionId
            : null,
          strictResume: useResumeFastPath,
        });

        if (result.outcome === "resume_fallback") {
          emit({
            type: EventType.CUSTOM,
            name: "chisabot.core_progress",
            value: {
              taskId: active.taskId ?? null,
              kind: "status",
              stage: "resume_fallback",
              text: "原有外部会话不可续接（未提交新提示词），已自动携带跨核心上下文包重新建立会话。",
              instanceName: cfg.instance.name,
              driver: cfg.instance.driver,
            },
          } as BaseEvent);
          observedSessionId = null;
          result = await executeSingleDispatch({
            prompt: handoffPrompt,
            resumeSessionId: null,
            strictResume: false,
          });
        }

        if (
          result.outcome === "done" &&
          !active.stopRequested &&
          !active.abort.signal.aborted
        ) {
          if (!emittedAnyText && result.summary?.trim()) {
            emitTextDelta(result.summary.trim());
          }
          closeTextIfOpen();
          if (result.diff?.files?.length) {
            emit({
              type: EventType.CUSTOM,
              name: "chisabot.core_progress",
              value: {
                taskId: active.taskId ?? null,
                kind: "diff",
                diff: result.diff,
                instanceName: cfg.instance.name,
                driver: cfg.instance.driver,
              },
            } as BaseEvent);
          }
          const finalSessionId = result.sessionId ?? observedSessionId;
          // 正常终态先锁定 settledOutcome = "done"，确保 Observable complete teardown 绝不会误调 stopActive()。
          active.settledOutcome = "done";
          // 两阶段提交见证：先登记候选句柄，待 PG canonical 落盘核实后再提升为 ready。
          await cfg.coreSessionLedger
            .stageRunCompletion({
              threadId: input.threadId,
              ownerUserId: cfg.ownerUserId,
              botId: cfg.botId,
              canonicalTarget,
              runId: input.runId,
              attempt,
              externalSessionId: finalSessionId,
              dshRevision: null,
            })
            .catch(() => {});
          scheduleCorePostCommitPromotion({
            ledger: cfg.coreSessionLedger,
            store: cfg.coreStore,
            threadId: input.threadId,
            ownerUserId: cfg.ownerUserId,
            botId: cfg.botId,
            canonicalTarget,
            runId: input.runId,
            attempt,
            configFingerprint: cfg.configFingerprint,
          });
          emit({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          return;
        }

        closeTextIfOpen();
        await cfg.coreSessionLedger
          .abortRunSession({
            threadId: input.threadId,
            ownerUserId: cfg.ownerUserId,
            botId: cfg.botId,
            canonicalTarget,
            runId: input.runId,
            attempt,
          })
          .catch(() => {});

        if (
          result.outcome === "cancelled" ||
          active.stopRequested ||
          active.abort.signal.aborted
        ) {
          active.settledOutcome = "cancelled";
          await cfg.coreStore
            .transitionRunState({
              runId: input.runId,
              attempt,
              nextState: "cancelled",
              failureCode: "core_cancelled",
            })
            .catch(() => {});
          emit({
            type: EventType.RUN_ERROR,
            threadId: input.threadId,
            runId: input.runId,
            code: "CORE_RUN_CANCELLED",
            message: "用户已停止这一轮。",
          } as BaseEvent);
          return;
        }

        active.settledOutcome = "failed";
        const failureCode = classifyProviderFailureCode(result.error);
        await cfg.coreStore
          .transitionRunState({
            runId: input.runId,
            attempt,
            nextState: "failed",
            failureCode,
          })
          .catch(() => {});
        emit({
          type: EventType.RUN_ERROR,
          threadId: input.threadId,
          runId: input.runId,
          code: failureCode,
          message:
            result.error?.trim() ||
            `外部智能体核心「${cfg.instance.name}」执行失败。`,
        } as BaseEvent);
      };

      void work()
        .catch(async (error) => {
          closeTextIfOpen();
          active.settledOutcome =
            active.stopRequested || active.abort.signal.aborted
              ? "cancelled"
              : "failed";
          if (sessionClaimed) {
            await cfg.coreSessionLedger
              .abortRunSession({
                threadId: input.threadId,
                ownerUserId: cfg.ownerUserId,
                botId: cfg.botId,
                canonicalTarget,
                runId: input.runId,
                attempt,
              })
              .catch(() => {});
          }
          const msg =
            error instanceof Error
              ? error.message
              : `外部智能体核心「${cfg.instance.name}」执行失败。`;
          const code: CoreFailureCode =
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
              ? (error as { code: CoreFailureCode }).code
              : active.stopRequested || active.abort.signal.aborted
                ? "core_cancelled"
                : classifyProviderFailureCode(msg);
          await cfg.coreStore
            .transitionRunState({
              runId: input.runId,
              attempt,
              nextState:
                active.stopRequested || active.abort.signal.aborted
                  ? "cancelled"
                  : "failed",
              failureCode: code,
            })
            .catch(() => {});
          emit({
            type: EventType.RUN_ERROR,
            threadId: input.threadId,
            runId: input.runId,
            code,
            message: msg,
          } as BaseEvent);
        })
        .finally(() => {
          outerSignal?.removeEventListener("abort", onOuterAbort);
          activeUnsubscribe?.();
          activeUnsubscribe = null;
          if (this.active === active) this.active = undefined;
          subscriber.complete();
        });

      return () => {
        // 只有运行中被动退订（未进入任何终态）才触发停止；正常完成或已收敛终态严禁回写 stopping。
        if (active.settledOutcome !== null) return;
        void this.stopActive(active, stopGraceMs);
      };
    });
  }

  private async stopActive(
    active: NonNullable<ProviderCoreRuntimeAgent["active"]>,
    graceMs = this.configuration.stopGraceMs ?? DEFAULT_STOP_GRACE_MS,
  ): Promise<StopCoreAttemptResult | undefined> {
    if (active.settledOutcome === "done") return undefined;
    active.stopRequested = true;
    active.abort.abort();
    if (!active.pinStopPromise) {
      active.pinStopPromise = (async () => {
        // 先 CAS 持久化 stopping，阻止后续审批、追问、新派发与会话提升。
        await this.configuration.coreStore
          .transitionRunState({
            runId: active.runId,
            attempt: active.attempt,
            fromStates: ["admitted", "running", "awaiting_input"],
            nextState: "stopping",
          })
          .catch(() => {});
        await this.configuration.localAgents
          .stopChildrenForParentRun?.(active.runId)
          .catch(() => 0);
      })();
    }
    await active.pinStopPromise;
    const taskId = active.taskId;
    if (!taskId) return undefined;
    let taskStop = active.taskStopPromises.get(taskId);
    if (!taskStop) {
      taskStop = (async () => {
        const res = await this.configuration.localAgents.stopAttempt({
          ownerUserId: this.configuration.ownerUserId,
          taskId,
          reason: "用户已停止这一轮。",
          graceMs,
        });
        // 停止核心任务后再次清扫可能并发落库的子任务。
        await this.configuration.localAgents
          .stopChildrenForParentRun?.(active.runId)
          .catch(() => 0);
        return res;
      })().catch(() => undefined);
      active.taskStopPromises.set(taskId, taskStop);
    }
    return taskStop;
  }

  override abortRun() {
    if (this.active) {
      void this.stopActive(this.active);
    }
  }

  override clone(): ProviderCoreRuntimeAgent {
    return new ProviderCoreRuntimeAgent(this.configuration);
  }
}
