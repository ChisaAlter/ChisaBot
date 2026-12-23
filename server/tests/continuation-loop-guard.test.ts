import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Message } from "@ag-ui/client";
import { DshRuntimeAgent } from "../src/agents/dsh-runtime";
import type { ApprovalContinuation } from "../src/approvals/types";
import { PERSON_INITIATOR } from "../src/audit";
import type { Confirmations } from "../src/confirmations/service";
import { createConversationBindings } from "../src/conversations/bindings";
import { createConfirmationResumer } from "../src/conversations/confirmation-resume";
import {
  configureContinuationGuard,
  NO_PROGRESS_STRIKES,
  nextContinuationGuard,
  recordContinuationOutcome,
  resetContinuationGuard,
  resetContinuationGuardForThread,
  SAME_ERROR_STRIKES,
} from "../src/conversations/continuation-guard";
import {
  ContinuationCancelled,
  continuationView,
} from "../src/conversations/continuation-work";
import { createDshRunJournal } from "../src/conversations/run-journal";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import type { LocalConversationBackend } from "../src/local-conversations";
import type { TurnRunner } from "../src/turns/types";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);
const OWNER_ID = "user-cont-guard";
const AGENT_ID = "bot-cont-guard";

type ResumeResult = Awaited<ReturnType<DshRuntimeAgent["resumeConfirmation"]>>;

class FakeDshRuntimeAgent extends DshRuntimeAgent {
  constructor(
    private readonly handler: () => Promise<ResumeResult>,
  ) {
    super({ botId: AGENT_ID } as ConstructorParameters<
      typeof DshRuntimeAgent
    >[0]);
  }
  override async resumeConfirmation(): Promise<ResumeResult> {
    return this.handler();
  }
}

function makeSnapshot(
  threadId: string,
  runId: string,
): ApprovalContinuation {
  return {
    runId,
    threadId,
    toolCallId: `call-${runId}`,
    toolName: "shell_exec",
    args: { cmd: "echo ok" },
    messages: [{ id: `msg-${runId}`, role: "user", content: "run" } as Message],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: PERSON_INITIATOR,
  };
}

function makeBackendDouble(): LocalConversationBackend {
  return {
    control: { isActive: () => false },
    leases: {
      acquire: async () => {},
      renew: async () => {},
      release: async () => {},
    },
  } as unknown as LocalConversationBackend;
}

describe("continuation loop guard", () => {
  test("two continuations without a successful tool call stall; success resets the streak", () => {
    let state = {
      noProgressStrikes: 0,
      lastError: null as string | null,
      sameErrorStrikes: 0,
    };
    const first = nextContinuationGuard(state, { successfulToolCalls: 0 });
    expect(first.stalled).toBe(false);
    expect(first.state.noProgressStrikes).toBe(1);
    state = first.state;
    const second = nextContinuationGuard(state, { successfulToolCalls: 0 });
    expect(second.stalled).toBe(true);
    expect(second.reason).toBe("no_progress");
    expect(second.message).toContain("stalled");
    expect(NO_PROGRESS_STRIKES).toBe(2);

    const recovered = nextContinuationGuard(second.state, {
      successfulToolCalls: 1,
    });
    expect(recovered.stalled).toBe(false);
    expect(recovered.state.noProgressStrikes).toBe(0);
  });

  test("a normal text reply counts as progress and resets the no-progress streak", () => {
    const first = nextContinuationGuard(
      { noProgressStrikes: 1, lastError: null, sameErrorStrikes: 0 },
      { successfulToolCalls: 0, replyText: "Here is the answer." },
    );
    expect(first.stalled).toBe(false);
    expect(first.state.noProgressStrikes).toBe(0);
  });

  test("three identical errors stall; a different error resets the same-error streak", () => {
    const state = {
      noProgressStrikes: 0,
      lastError: null as string | null,
      sameErrorStrikes: 0,
    };
    const one = nextContinuationGuard(state, {
      successfulToolCalls: 1,
      error: "boom",
    });
    expect(one.stalled).toBe(false);
    const two = nextContinuationGuard(one.state, {
      successfulToolCalls: 1,
      error: "boom",
    });
    expect(two.stalled).toBe(false);
    const different = nextContinuationGuard(two.state, {
      successfulToolCalls: 1,
      error: "other",
    });
    expect(different.stalled).toBe(false);
    expect(different.state.sameErrorStrikes).toBe(1);
    const again = nextContinuationGuard(different.state, {
      successfulToolCalls: 1,
      error: "other",
    });
    expect(again.stalled).toBe(false);
    const third = nextContinuationGuard(again.state, {
      successfulToolCalls: 1,
      error: "other",
    });
    expect(third.stalled).toBe(true);
    expect(third.reason).toBe("same_error");
    expect(SAME_ERROR_STRIKES).toBe(3);
  });
});

describe("continuation loop guard persistence and resume integration (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let database: Database;
  let journal: ReturnType<typeof createDshRunJournal>;
  let bindings: ReturnType<typeof createConversationBindings>;
  let seq = 0;

  const nextIds = () => {
    seq += 1;
    return {
      threadId: `thread-cg-${seq}`,
      runId: `run-cg-${seq}`,
      requestId: `req-cg-${seq}`,
    };
  };

  async function seedDshRun(threadId: string, runId: string) {
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id)
       VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      [threadId, OWNER_ID, AGENT_ID],
    );
    const binding = await bindings.getOrCreate({
      threadId,
      ownerUserId: OWNER_ID,
      botId: AGENT_ID,
      runtimeId: "dsh:local",
      revision: 1,
    });
    await journal.accept({
      thread_id: threadId,
      run_id: runId,
      owner_user_id: OWNER_ID,
      bot_id: AGENT_ID,
      session_id: binding.sessionId,
      binding_revision: binding.revision,
      generation: "gen-1",
      baseline: 0,
      input: {
        threadId,
        runId,
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      initiator: PERSON_INITIATOR,
      request_id: `req-seed-${runId}`,
    });
    await journal.status(threadId, runId, "waiting");
  }

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-cont-guard-"));
    handle = await createPgliteDatabase(
      `pglite://${join(tempRoot, "pg").replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    database = handle.db;
    await ensureAllRuntimeTables(database.$client);
    journal = createDshRunJournal(database);
    bindings = createConversationBindings(database);
  }, 120_000);

  afterAll(async () => {
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }, 60_000);

  test("records strikes durably per thread and resets on success", async () => {
    const threadId = `thread-persist-${++seq}`;
    const first = await recordContinuationOutcome(database, {
      threadId,
      outcome: { successfulToolCalls: 0 },
    });
    expect(first.stalled).toBe(false);
    const second = await recordContinuationOutcome(database, {
      threadId,
      outcome: { successfulToolCalls: 0 },
    });
    expect(second.stalled).toBe(true);
    expect(second.reason).toBe("no_progress");
    await resetContinuationGuard(database, threadId);
    const afterReset = await recordContinuationOutcome(database, {
      threadId,
      outcome: { successfulToolCalls: 1 },
    });
    expect(afterReset.stalled).toBe(false);
    expect(afterReset.state.noProgressStrikes).toBe(0);
  });

  test("a stalled continuation shows failed(stalled) instead of completed", async () => {
    const threadId = `thread-stalled-view-${++seq}`;
    const runId = `confirmation:req-stalled-${seq}`;
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_threads(id,owner_user_id,agent_id)
       VALUES($1,$2,$3) ON CONFLICT (id) DO NOTHING`,
      [threadId, OWNER_ID, AGENT_ID],
    );
    await database.$client.unsafe(
      `INSERT INTO chisabot_local_runs(thread_id,run_id,status,finished_at)
       VALUES($1,$2,'finished',now())`,
      [threadId, runId],
    );
    await database.$client.unsafe(
      `INSERT INTO work_items(kind,key,finished_at,last_error,payload)
       VALUES('conversation.confirmation-response',$1,now(),$2,'{}'::jsonb)`,
      [
        `req-stalled-${seq}`,
        "stalled: 续执行连续 2 次没有成功的工具调用，已停止重试。",
      ],
    );
    const view = await continuationView(database, {
      kind: "conversation.confirmation-response",
      key: `req-stalled-${seq}`,
      threadId,
      runId,
    });
    expect(view?.state).toBe("failed");
    if (view?.state === "failed") expect(view.error).toContain("stalled");
  });

  test("the configured guard can be reset for a new user turn without a database handle", async () => {
    const threadId = `thread-reset-${++seq}`;
    configureContinuationGuard(database);
    await recordContinuationOutcome(database, {
      threadId,
      outcome: { successfulToolCalls: 0 },
    });
    await resetContinuationGuardForThread(threadId);
    const next = await recordContinuationOutcome(database, {
      threadId,
      outcome: { successfulToolCalls: 0 },
    });
    expect(next.stalled).toBe(false);
    expect(next.state.noProgressStrikes).toBe(1);
  });

  test("two resumed confirmations with no successful tool call end as stalled", async () => {
    const ids = nextIds();
    await seedDshRun(ids.threadId, ids.runId);
    const snapshot = makeSnapshot(ids.threadId, ids.runId);
    const confirmations = {
      durableDecision: async () => ({
        ownerUserId: OWNER_ID,
        agentId: AGENT_ID,
        requestId: ids.requestId,
        approved: true,
        snapshot,
      }),
    } as unknown as Confirmations;
    const runTurn = (async () => ({
      replyText: "",
      toolStats: { attempted: 0, succeeded: 0, failed: 0, errors: [] },
    })) as unknown as TurnRunner;
    const resume = createConfirmationResumer({
      database,
      backend: makeBackendDouble(),
      confirmations,
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(
          async () => ({ content: "ok" }) as ResumeResult,
        ),
      runTurn,
    });
    await resume(OWNER_ID, ids.requestId);
    // A second continuation on the same thread (new request id) hits the guard.
    const secondRequestId = `${ids.requestId}-2`;
    const secondSnapshot = makeSnapshot(ids.threadId, ids.runId);
    const resume2 = createConfirmationResumer({
      database,
      backend: makeBackendDouble(),
      confirmations: {
        durableDecision: async () => ({
          ownerUserId: OWNER_ID,
          agentId: AGENT_ID,
          requestId: secondRequestId,
          approved: true,
          snapshot: secondSnapshot,
        }),
      } as unknown as Confirmations,
      buildAgentFor: async () =>
        new FakeDshRuntimeAgent(
          async () => ({ content: "ok" }) as ResumeResult,
        ),
      runTurn,
    });
    await expect(resume2(OWNER_ID, secondRequestId)).rejects.toBeInstanceOf(
      ContinuationCancelled,
    );
    // A stall resets the guard so a later retry is not killed immediately.
    await expect(resume2(OWNER_ID, secondRequestId)).resolves.toBeUndefined();
  });
});
