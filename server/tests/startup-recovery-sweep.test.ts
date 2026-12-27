import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { RunAgentInput } from "@ag-ui/client";
import { recoverConversations } from "../src/conversations/recovery";
import type { LocalConversationBackend } from "../src/local-conversations";

/**
 * 启动恢复 sweep（产品化闭环）：崩溃后积压的未完成回合不再逐个串行等 agent 构建——
 * 新建的最先恢复、不同线程有界并发（<= 4）、同一线程的记录保持顺序。
 */

function makeInput(threadId: string, runId: string): RunAgentInput {
  return {
    threadId,
    runId,
    state: {},
    messages: [
      { id: `m-${randomUUID()}`, role: "user", content: "继续" } as never,
    ],
    tools: [],
    context: [],
    forwardedProps: {},
  } as RunAgentInput;
}

function makePendingRecord(threadId: string, runId: string) {
  return {
    thread_id: threadId,
    run_id: runId,
    owner_user_id: "user-1",
    bot_id: "bot-1",
    input: makeInput(threadId, runId),
    initiator: { kind: "person" as const },
  };
}

function makeBackend(onRun: (threadId: string) => void) {
  return {
    commands: {
      reconcile: async () => {},
      pending: async () => [],
      status: async () => {},
    },
    capacity: { queued: async () => [] },
    control: { isActive: () => false },
    client: {
      releaseOrphanedLock: async () => ({ released: true }),
      closeInterruptedRun: async () => true,
    },
    runner: {
      run: (params: { threadId: string }) => {
        onRun(params.threadId);
        return { subscribe: () => ({ unsubscribe() {} }) };
      },
    },
  } as unknown as LocalConversationBackend;
}

function makeJournal(pending: unknown[]) {
  return {
    reconcileCorruptedCompletedRuns: async () => {},
    reconcileSettled: async () => {},
    pending: async () => pending,
    status: async () => {},
  } as never;
}

describe("startup recovery sweep ordering and bounds", () => {
  test("recovers newest threads first with bounded concurrency instead of serial N× awaits", async () => {
    const threads = Array.from({ length: 8 }, (_, i) => `th-${i}`);
    // SQL returns oldest-first, matching the production journal query.
    const pending = threads.map((threadId) =>
      makePendingRecord(threadId, `run-${threadId}`),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    const buildOrder: string[] = [];
    const started: string[] = [];
    const backend = makeBackend((threadId) => started.push(threadId));

    await recoverConversations({
      backend,
      journal: makeJournal(pending),
      buildAgentFor: async ({ threadId }) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        buildOrder.push(threadId ?? "");
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return {} as never;
      },
    });

    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    expect(started).toHaveLength(8);
    // The four newest rooms are built in the first wave, so they recover first.
    expect(buildOrder.slice(0, 4)).toEqual(["th-7", "th-6", "th-5", "th-4"]);
    expect(buildOrder.slice(4)).toEqual(["th-3", "th-2", "th-1", "th-0"]);
  });

  test("keeps one thread's records ordered while other threads recover in parallel", async () => {
    const pending = [
      makePendingRecord("th-a", "run-a1"),
      makePendingRecord("th-b", "run-b1"),
      makePendingRecord("th-a", "run-a2"),
    ];
    const started: string[] = [];
    const backend = makeBackend((threadId) => started.push(threadId));
    await recoverConversations({
      backend,
      journal: makeJournal(pending),
      buildAgentFor: async ({ runId }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return { runId } as never;
      },
    });
    // The same thread never overlaps: its newest record runs before its older one.
    expect(started.filter((t) => t === "th-a")).toHaveLength(2);
    expect(started[0]).toBe("th-a");
    expect(started[1]).toBe("th-b");
    expect(started[2]).toBe("th-a");
  });

  test("still drains capacity-queued and pending commands after the journal sweep", async () => {
    const started: string[] = [];
    const failedStatus: string[] = [];
    const queued = [
      {
        thread_id: "th-queued",
        run_id: "run-queued",
        owner_user_id: "user-1",
        bot_id: "bot-1",
        execution: {
          initiator: { kind: "person" as const },
          input: makeInput("th-queued", "run-queued"),
        },
      },
    ];
    const commands = [
      {
        thread_id: "th-cmd",
        command_id: "cmd-1",
        run_id: "run-cmd",
        execution_run_id: null,
        owner_user_id: "user-1",
        bot_id: "bot-1",
        input: makeInput("th-cmd", "run-cmd"),
        status: "accepted",
      },
      {
        // No user message: the command settles as failed instead of starting a turn.
        thread_id: "th-empty",
        command_id: "cmd-2",
        run_id: "run-empty",
        execution_run_id: null,
        owner_user_id: "user-1",
        bot_id: "bot-1",
        input: { ...makeInput("th-empty", "run-empty"), messages: [] },
        status: "accepted",
      },
    ];
    const backend = {
      ...(makeBackend((threadId) => started.push(threadId)) as object),
      capacity: { queued: async () => queued },
      commands: {
        reconcile: async () => {},
        pending: async () => commands,
        status: async (threadId: string) => {
          failedStatus.push(threadId);
        },
      },
    } as unknown as LocalConversationBackend;

    await recoverConversations({
      backend,
      buildAgentFor: async () => ({}) as never,
    });

    expect(started).toContain("th-queued");
    expect(started).toContain("th-cmd");
    expect(started).not.toContain("th-empty");
    expect(failedStatus).toEqual(["th-empty"]);
  });
});
