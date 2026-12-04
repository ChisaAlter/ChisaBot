import { randomUUID } from "node:crypto";
import type { BaseEvent } from "@ag-ui/client";
import { EventType } from "@ag-ui/client";
import { Observable } from "rxjs";
import {
  STOPPED_EMPTY_REPLY_TEXT,
  stoppedEmptyReplyMessageId,
} from "../../../shared/stopped-reply";
import {
  failureReplyRecovered,
  finalAnswerForFailure,
  type ToolFailure,
  toolFailureOf,
} from "./tool-failure-recovery";

const MEANINGFUL_TEXT_RE = /[^\s\-*_=~.·•…。—–─━]/u;

function hasMeaningfulText(delta: unknown): boolean {
  return typeof delta === "string" && MEANINGFUL_TEXT_RE.test(delta);
}

/**
 * The terminal forms a deliberate Stop takes in the two runtimes. An interrupt outcome is not in
 * this list: it means the turn is waiting for a person, not that it ended.
 */
function stoppedTerminal(event: BaseEvent & Record<string, unknown>): boolean {
  if (event.type === EventType.RUN_FINISHED) {
    const outcome = event.outcome;
    return (
      typeof outcome === "object" &&
      outcome !== null &&
      (outcome as { type?: unknown }).type === "cancelled"
    );
  }
  if (event.type !== EventType.RUN_ERROR) return false;
  const code = typeof event.code === "string" ? event.code : "";
  const message = typeof event.message === "string" ? event.message : "";
  return (
    code === "DSH_RUN_CANCELLED" ||
    message === "This run was stopped." ||
    message.startsWith("This run was stopped before admission") ||
    message.startsWith("用户已停止这一轮")
  );
}

export function guaranteeFinalAnswer(
  source: Observable<BaseEvent>,
): Observable<BaseEvent> {
  return new Observable<BaseEvent>((subscriber) => {
    const names = new Map<string, string>();
    /** 按工具名记住尚未被同一工具成功重试覆盖的失败，并追踪其后的成功推进与文本回复。 */
    const unresolved = new Map<
      string,
      { failure: ToolFailure; subsequentSuccesses: number; textAfter: string }
    >();
    let pendingCall = false;
    let afterToolsText = "";
    let spokeAny = false;
    let stopNoticeWritten = false;
    const writeText = (messageId: string, delta: string) => {
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId,
      } as BaseEvent);
    };
    const subscription = source.subscribe({
      next: (event) => {
        const e = event as BaseEvent & Record<string, unknown>;
        switch (event.type) {
          case EventType.TOOL_CALL_START:
            names.set(String(e.toolCallId), String(e.toolCallName ?? ""));
            pendingCall = true;
            break;
          case EventType.TOOL_CALL_RESULT: {
            pendingCall = false;
            afterToolsText = "";
            const name =
              names.get(String(e.toolCallId)) ??
              (typeof e.toolCallName === "string" ? e.toolCallName : "");
            const failure = toolFailureOf(name, e.content);
            if (failure) {
              unresolved.delete(failure.name);
              unresolved.set(failure.name, {
                failure,
                subsequentSuccesses: 0,
                textAfter: "",
              });
            } else {
              if (name) unresolved.delete(name);
              for (const entry of unresolved.values()) {
                entry.subsequentSuccesses += 1;
              }
            }
            break;
          }
          case EventType.TEXT_MESSAGE_CONTENT:
          case EventType.TEXT_MESSAGE_CHUNK:
            if (typeof e.delta === "string") {
              afterToolsText += e.delta;
              for (const entry of unresolved.values()) {
                entry.textAfter += e.delta;
              }
            }
            if (hasMeaningfulText(e.delta)) spokeAny = true;
            break;
          case EventType.RUN_ERROR:
          case EventType.RUN_FINISHED: {
            if (stoppedTerminal(e) && !spokeAny && !stopNoticeWritten) {
              /*
               * CB-150: a deliberate Stop is not an error, but it is also not an answer. When the
               * turn is ending before the first visible token, write the one honest sentence now —
               * in band, before the terminal event — so live replay, reload and other clients all
               * have a body instead of a bare「已停止」mark.
               */
              stopNoticeWritten = true;
              writeText(
                stoppedEmptyReplyMessageId(String(e.runId ?? randomUUID())),
                STOPPED_EMPTY_REPLY_TEXT,
              );
            } else if (
              event.type === EventType.RUN_FINISHED &&
              unresolved.size > 0 &&
              !pendingCall &&
              !e.outcome &&
              !e.interrupt
            ) {
              const latest = [...unresolved.values()].at(-1);
              const replyAfterTools = afterToolsText.trim();
              if (
                latest &&
                (!hasMeaningfulText(replyAfterTools) ||
                  !failureReplyRecovered({
                    replyAfterTools,
                    replyAfterFailure: latest.textAfter,
                    subsequentSuccesses: latest.subsequentSuccesses,
                  }))
              ) {
                writeText(
                  `final-answer-${randomUUID()}`,
                  finalAnswerForFailure(latest.failure),
                );
              }
            }
            break;
          }
        }
        subscriber.next(event);
      },
      error: (error) => subscriber.error(error),
      complete: () => subscriber.complete(),
    });
    return () => subscription.unsubscribe();
  });
}
