import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createElement as h } from "react";
import { TurnInterruptedMarker } from "../src/components/channels/transcript/transcript-rows";
import { resetToastsForTest, Toaster } from "../src/components/ui/toast";
import { ClientError } from "../src/lib/client";
import {
  clearTurnHandoffsForThread,
  queuedFor,
  queueMessage,
  recordTurnHandoff,
  resetQueuedMessages,
  turnHandoffsFor,
} from "../src/lib/conversations/thread-inbox";
import { formatUserError, presentUserError } from "../src/lib/user-error";

const realFetch = globalThis.fetch;

beforeEach(() => {
  resetToastsForTest();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  cleanup();
  resetToastsForTest();
});

describe("Line C unique user-error mapper: machine codes -> Chinese with detail", () => {
  test("maps run_still_active, ApprovalRefusedError, APPROVAL_ALREADY_DECIDED and workspace_conflict to Chinese summaries", () => {
    const c1 = presentUserError(
      new ClientError("run_still_active", 409, { code: "run_still_active" }),
    );
    expect(c1.summary).toBe("原任务仍在运行中，请稍后再试。");
    expect(c1.summary).not.toContain("run_still_active");
    expect(c1.detail).toContain("run_still_active");
    expect(c1.detail).toContain("HTTP 409");

    const bare = presentUserError(new Error("run_still_active"));
    expect(bare.summary).toBe("原任务仍在运行中，请稍后再试。");
    expect(formatUserError(bare)).not.toContain("run_still_active");

    const refused = presentUserError(
      new ClientError("ApprovalRefusedError", 400, { code: "ApprovalRefusedError" }),
    );
    expect(refused.summary).toBe("当前操作需要审批或已被拒绝，未执行。");

    const decided = presentUserError(
      new ClientError("APPROVAL_ALREADY_DECIDED", 409, { code: "APPROVAL_ALREADY_DECIDED" }),
    );
    expect(decided.summary).toBe("该审批已处理，无需重复操作。");

    const lock = presentUserError(
      new ClientError("workspace_conflict", 409, { code: "workspace_conflict" }),
    );
    expect(lock.summary).toBe("当前对话正在操作同一工作区，暂不能同时恢复原任务到后台。");
  });
});

describe("Line C TurnInterruptedMarker: no raw machine-code toast, expandable detail on failure", () => {
  test("failed restore surfaces Chinese summary and details block without any error toast carrying run_still_active", async () => {
    const view = render(
      h(
        "div",
        null,
        h(Toaster, {}),
        h(TurnInterruptedMarker, {
          canRestore: true,
          onRestoreToBackground: async () => {
            throw new ClientError("run_still_active", 409, { code: "run_still_active" });
          },
        }),
      ),
    );
    fireEvent.click(view.getByTestId("turn-restore-bg-pill"));
    await waitFor(() => {
      expect(view.queryByTestId("turn-restore-error")).not.toBeNull();
    });
    const errorBox = view.getByTestId("turn-restore-error");
    const summarySpan = errorBox.querySelector("span")?.textContent ?? "";
    expect(summarySpan).toBe("原任务仍在运行中，请稍后再试。");
    expect(summarySpan).not.toContain("run_still_active");
    const details = errorBox.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.textContent).toContain("HTTP 409");
    expect(details?.textContent).toContain("run_still_active");

    const toastEls = document.querySelectorAll('[data-kind="error"]');
    expect(toastEls.length).toBe(0);
  });
});

describe("Line C recordTurnHandoff & queueMessage CB-104 convergence", () => {
  test("demoted_to_background handoff clears canRestoreToBackground while interrupted follow-up keeps sticky flag", () => {
    const threadId = "t-linec-handoff-merge";
    clearTurnHandoffsForThread(threadId);
    recordTurnHandoff(threadId, {
      fromMessageId: "u-a",
      fromRunId: "run-a",
      triggerMessageId: "u-b",
      kind: "interrupted",
      canRestoreToBackground: true,
      overrideExpiresAt: Date.now() + 15_000,
      updatedAt: Date.now(),
    });
    recordTurnHandoff(threadId, {
      fromMessageId: "u-a",
      triggerMessageId: "u-b",
      kind: "interrupted",
      canRestoreToBackground: false,
      updatedAt: Date.now(),
    });
    expect(turnHandoffsFor(threadId).get("u-a")?.canRestoreToBackground).toBe(true);

    recordTurnHandoff(threadId, {
      fromMessageId: "u-a",
      fromRunId: "run-a",
      triggerMessageId: "u-b",
      kind: "demoted_to_background",
      workerId: "wk-1",
      canRestoreToBackground: false,
      updatedAt: Date.now(),
    });
    const merged = turnHandoffsFor(threadId).get("u-a");
    expect(merged?.kind).toBe("demoted_to_background");
    expect(merged?.canRestoreToBackground).toBe(false);
    expect(merged?.workerId).toBe("wk-1");
  });

  test("smart queueMessage that waited out stopping returns send (never parked by parkWhenInactive) even while inboxPausedFor true", async () => {
    const threadId = "t-linec-queue-stop-wait";
    resetQueuedMessages();
    let posts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/inbox") && init?.method === "POST") {
        posts += 1;
        if (posts <= 2) {
          return new Response(
            JSON.stringify({ queued: false, stopping: true, status: "queued", mode: "smart" }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ queued: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const outcome = await queueMessage(
      threadId,
      "停止后紧接发的 smart 消息",
      "msg-cb104-smart-1",
      { mode: "smart", parkWhenInactive: true, awaitActiveMs: 5_000 },
    );
    expect(outcome).toBe("send");
    expect(posts).toBe(3);
    expect(queuedFor(threadId).find((item) => item.id === "msg-cb104-smart-1")).toBeUndefined();
  });
});
