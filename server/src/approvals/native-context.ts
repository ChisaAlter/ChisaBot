import { AsyncLocalStorage } from "node:async_hooks";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  Middleware,
  type RunAgentInput,
} from "@ag-ui/client";
import { Observable, type Subscription } from "rxjs";
import { CHISABOT_WAITING_METADATA } from "../../../shared/conversations";
import {
  authorityForInitiator,
  authorityFromForwardedProps,
} from "../../../shared/provenance";

export { CHISABOT_WAITING_METADATA };

import { deferredToolResultContent } from "../agents/history-sanitize";
import type { AuditInitiator } from "../audit";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import {
  approvalLevelFromForwardedProps,
  approvalLevelSourceFromForwardedProps,
} from "./level";
import { withApprovalContext } from "./types";

type NativeRun = {
  input: RunAgentInput;
  messages: Message[];
  state: unknown;
  waiting?: HeadlessToolSuspension;
  suspensionAbort: AbortController;
  batchToolCalls: Map<string, { parentId: string; name: string }>;
  resultedToolCallIds: Set<string>;
  deferredEmittedIds: Set<string>;
  nonWriteBatch: Map<string, Promise<void>>;
  waitForCall(id: string): Promise<void>;
  suspend(error: HeadlessToolSuspension): void;
};
const nativeRuns = new AsyncLocalStorage<NativeRun>();

export function currentNativeSuspensionSignal(): AbortSignal | undefined {
  return nativeRuns.getStore()?.suspensionAbort.signal;
}

export async function executeNativeApprovalTool<T>(
  name: string,
  args: unknown,
  toolCallId: string | undefined,
  initiator: AuditInitiator | undefined,
  execute: () => Promise<T>,
  options?: { effect?: "read" | "write" },
): Promise<T> {
  const run = nativeRuns.getStore();
  if (!run || !toolCallId) return execute();
  if (run.waiting) throw run.waiting;
  await run.waitForCall(toolCallId);
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  if (run.waiting) throw run.waiting;
  const effect = options?.effect ?? "write";
  if (effect === "write") {
    // 同批非副作用/人机交互工具先跑完并确认未挂起后再放行副作用工具（双顺序均防兄弟 shell 抢跑）。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (run.waiting) return deferredToolResultContent() as T;
    const nonWrites = [...run.nonWriteBatch.values()];
    if (nonWrites.length > 0) await Promise.all(nonWrites);
    if (run.waiting) return deferredToolResultContent() as T;
  }
  const callMessage = run.messages.find(
    (message) =>
      message.role === "assistant" &&
      message.toolCalls?.some((call) => call.id === toolCallId),
  );
  if (!callMessage)
    throw new Error(
      "The native tool call was not captured in its AG-UI conversation.",
    );
  const continuation = {
    runId: run.input.runId,
    threadId: run.input.threadId,
    toolCallId,
    toolName: name,
    args,
    messages: run.messages,
    state: run.state,
    context: run.input.context,
    forwardedProps: run.input.forwardedProps,
    initiator,
    authority:
      authorityFromForwardedProps(run.input.forwardedProps) ??
      authorityForInitiator(initiator),
    ...(approvalLevelFromForwardedProps(run.input.forwardedProps)
      ? {
          approvalLevel: approvalLevelFromForwardedProps(
            run.input.forwardedProps,
          ),
        }
      : {}),
    ...(approvalLevelSourceFromForwardedProps(run.input.forwardedProps)
      ? {
          approvalLevelSource: approvalLevelSourceFromForwardedProps(
            run.input.forwardedProps,
          ),
        }
      : {}),
  };
  const tracked = Promise.resolve().then(() =>
    withApprovalContext(continuation, execute),
  );
  if (effect !== "write") {
    run.nonWriteBatch.set(
      toolCallId,
      tracked.then(
        () => undefined,
        () => undefined,
      ),
    );
  }
  try {
    return await tracked;
  } catch (error) {
    if (error instanceof HeadlessToolSuspension && !run.waiting) {
      run.waiting = error;
      run.suspensionAbort.abort();
      run.suspend(error);
    }
    throw error;
  }
}

class NativeStream extends AbstractAgent {
  constructor(
    private readonly source: () => Observable<BaseEvent>,
    input: RunAgentInput,
  ) {
    super({ initialMessages: input.messages, initialState: input.state });
  }
  run() {
    return this.source();
  }
}
class NativeApprovalMiddleware extends Middleware {
  run(input: RunAgentInput, next: AbstractAgent) {
    return new Observable<BaseEvent>((subscriber) => {
      let subscription: Subscription | undefined;
      let suspended = false;
      const captured = new Set<string>();
      const awaiting = new Map<
        string,
        {
          resolve(): void;
          reject(error: Error): void;
          timer: ReturnType<typeof setTimeout>;
        }
      >();
      const run: NativeRun = {
        input,
        messages: input.messages,
        state: input.state,
        suspensionAbort: new AbortController(),
        batchToolCalls: new Map(),
        resultedToolCallIds: new Set(),
        deferredEmittedIds: new Set(),
        nonWriteBatch: new Map(),
        waitForCall(id) {
          if (captured.has(id)) return Promise.resolve();
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
              awaiting.delete(id);
              reject(
                new Error(
                  "The native tool call was not emitted through AG-UI.",
                ),
              );
            }, 2_000);
            awaiting.set(id, { resolve, reject, timer });
          });
        },
        suspend(error) {
          if (suspended || subscriber.closed) return;
          suspended = true;
          const continuationRecord =
            error.waiting.continuation &&
            typeof error.waiting.continuation === "object"
              ? (error.waiting.continuation as Record<string, unknown>)
              : undefined;
          const continuationToolCallId =
            typeof continuationRecord?.toolCallId === "string"
              ? continuationRecord.toolCallId
              : undefined;
          const suspendingParentId = continuationToolCallId
            ? run.batchToolCalls.get(continuationToolCallId)?.parentId
            : undefined;
          for (const [siblingId, info] of run.batchToolCalls) {
            if (siblingId === continuationToolCallId) continue;
            if (
              suspendingParentId !== undefined &&
              info.parentId !== suspendingParentId
            )
              continue;
            if (
              run.resultedToolCallIds.has(siblingId) ||
              run.deferredEmittedIds.has(siblingId)
            )
              continue;
            run.deferredEmittedIds.add(siblingId);
            run.resultedToolCallIds.add(siblingId);
            subscriber.next({
              type: EventType.TOOL_CALL_RESULT,
              messageId: `deferred-tool:${siblingId}`,
              toolCallId: siblingId,
              role: "tool",
              content: deferredToolResultContent(error.message),
            } as BaseEvent);
          }
          subscriber.next({
            type: EventType.CUSTOM,
            name: "chisabot.headless.waiting",
            value: { ...error.waiting, message: error.message },
          });
          subscriber.next({
            type: EventType.RUN_FINISHED,
            runId: input.runId,
            threadId: input.threadId,
            outcome: {
              type: "interrupt",
              interrupts: [
                {
                  id:
                    continuationToolCallId ??
                    String(error.waiting.requestId ?? "approval"),
                  reason: "human_input",
                  message: error.message,
                  // Also on the interrupt: a run relayed through Intelligence arrives without the
                  // CUSTOM event above, and the interrupt is what a headless turn still sees.
                  metadata: {
                    [CHISABOT_WAITING_METADATA]: {
                      ...error.waiting,
                      message: error.message,
                    },
                  },
                },
              ],
            },
          });
          subscriber.complete();
          subscription?.unsubscribe();
        },
      };
      subscription = nativeRuns.run(run, () =>
        this.runNextWithState(input, next).subscribe({
          next({ event, messages, state }) {
            run.messages = messages;
            run.state = state;
            if (
              event.type === EventType.TOOL_CALL_START &&
              typeof event.toolCallId === "string"
            ) {
              run.batchToolCalls.set(event.toolCallId, {
                parentId:
                  typeof event.parentMessageId === "string"
                    ? event.parentMessageId
                    : "",
                name:
                  typeof event.toolCallName === "string"
                    ? event.toolCallName
                    : "",
              });
            } else if (
              event.type === EventType.TOOL_CALL_RESULT &&
              typeof event.toolCallId === "string"
            ) {
              run.resultedToolCallIds.add(event.toolCallId);
            }
            if (!run.waiting) subscriber.next(event);
            if (
              event.type === EventType.TOOL_CALL_END &&
              typeof event.toolCallId === "string"
            ) {
              captured.add(event.toolCallId);
              const pending = awaiting.get(event.toolCallId);
              if (pending) {
                clearTimeout(pending.timer);
                awaiting.delete(event.toolCallId);
                pending.resolve();
              }
            }
          },
          error: (error) => subscriber.error(error),
          complete: () => subscriber.complete(),
        }),
      );
      return () => {
        subscription?.unsubscribe();
        for (const pending of awaiting.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("The native tool run was stopped."));
        }
        awaiting.clear();
      };
    });
  }
}
export function nativeApprovalRun(
  input: RunAgentInput,
  source: () => Observable<BaseEvent>,
) {
  return new NativeApprovalMiddleware().run(
    input,
    new NativeStream(source, input),
  );
}
