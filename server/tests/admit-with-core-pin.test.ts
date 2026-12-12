import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { EMPTY, type Observable } from "rxjs";
import { admitCommandWithCorePin } from "../src/conversations/admit-with-core-pin";
import { createConversationCommands } from "../src/conversations/commands";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { ensureTruncationTable } from "../src/thread-truncate";

const ACTOR_ID = "user-admit-pin";
const AGENT_ID = "bot-admit-pin";

class DummyAgent extends AbstractAgent {
  constructor() {
    super({ agentId: AGENT_ID });
  }
  override clone(): DummyAgent {
    return new DummyAgent();
  }
  run(_input: RunAgentInput): Observable<BaseEvent> {
    return EMPTY;
  }
}

function makeRunInput(
  threadId: string,
  messageId: string,
  content: string,
  overrides?: Partial<RunAgentInput>,
): RunAgentInput {
  return {
    threadId,
    runId: "client-supplied-run-id",
    state: {},
    messages: [
      {
        id: messageId,
        role: "user",
        content,
      } as Message,
    ],
    tools: [],
    context: [],
    forwardedProps: { source: "web" },
    ...overrides,
  };
}

describe("admitCommandWithCorePin PGlite transactional integration", () => {
  let closeDb: () => Promise<void>;
  let database: Database;
  let commands: ReturnType<typeof createConversationCommands>;
  let seq = 0;

  const nextThreadId = () => `thread-admit-${++seq}`;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    database = handle.db;
    closeDb = () => handle.close();
    await ensureAllRuntimeTables(database.$client);
    commands = createConversationCommands(database);
  });

  afterAll(async () => {
    await closeDb();
  });

  test("regeneration admits one fresh command per committed revision, never for a stale parent", async () => {
    await ensureTruncationTable(database);
    const threadId = nextThreadId();
    const agent = new DummyAgent();
    const input = makeRunInput(threadId, "question", "same question");
    const sql = database.$client;
    await sql.unsafe(
      `INSERT INTO chisabot_local_threads(id, owner_user_id, agent_id, messages)
       VALUES ($1,$2,$3,$4::text::jsonb)`,
      [threadId, ACTOR_ID, AGENT_ID, JSON.stringify(input.messages)],
    );
    const original = await commands.accept(ACTOR_ID, AGENT_ID, input);
    const revision = () =>
      sql.unsafe(
        `INSERT INTO chisabot_thread_truncations(thread_id,owner_user_id,from_message_id,mode)
         VALUES ($1,$2,'question','regenerate')`,
        [threadId, ACTOR_ID],
      );
    let commits = 0;
    const send = (version: string, parent = "question") =>
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent,
        runInput: makeRunInput(threadId, parent, "same question", {
          forwardedProps: { chisabotRegenerateRevision: version },
        }),
        preparePin: async ({ runId }) => runId,
        commitPin: async () => ++commits,
      });
    await revision();
    await expect(send("1", "another")).rejects.toMatchObject({ status: 409 });
    const [one, retry] = await Promise.all([send("1"), send("1")]);
    expect(one.record.run_id).not.toBe(original.record.run_id);
    expect(one.record.run_id).toBe(retry.record.run_id);
    expect(one.record.command_id).toBe("regenerate:1:question");
    await revision();
    await revision();
    await expect(send("2")).rejects.toMatchObject({ status: 409 });
    const next = await send("3");
    expect(next.record.run_id).not.toBe(one.record.run_id);
    expect((await send("1")).record.run_id).toBe(one.record.run_id);
    expect(commits).toBe(2);
  });

  test("generates a server runId and commits the core pin atomically inside commands.accept", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-pin-1";
    const agent = new DummyAgent();
    const runInput = makeRunInput(threadId, messageId, "hello world");

    let preparedRunId = "";
    let commitCalls = 0;

    const accepted = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent,
      runInput,
      preparePin: async (ctx) => {
        preparedRunId = ctx.runId;
        expect(ctx.threadId).toBe(threadId);
        expect(ctx.actorId).toBe(ACTOR_ID);
        expect(ctx.agentId).toBe(AGENT_ID);
        expect(ctx.runId).not.toBe("client-supplied-run-id");
        return {
          runId: ctx.runId,
          threadId: ctx.threadId,
          canonicalTarget: "native:dsh",
          fingerprint: "fp-admit-1",
        };
      },
      commitPin: async (prepared, tx) => {
        commitCalls += 1;
        await tx.unsafe(
          `INSERT INTO chisabot_run_core_bindings(
             run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
           ) VALUES ($1, $2, $3, $4, $5, $6, 'admitted')`,
          [
            prepared.runId,
            prepared.threadId,
            ACTOR_ID,
            AGENT_ID,
            prepared.canonicalTarget,
            prepared.fingerprint,
          ],
        );
      },
    });

    expect(accepted.alreadyAccepted).toBe(false);
    expect(accepted.record.run_id).toBe(preparedRunId);
    expect(accepted.record.run_id).not.toBe("client-supplied-run-id");
    expect(commitCalls).toBe(1);

    // Verify both chisabot_conversation_commands and chisabot_run_core_bindings have the exact same server runId
    const storedCommand = await commands.get(ACTOR_ID, threadId, messageId);
    expect(storedCommand?.run_id).toBe(preparedRunId);

    const [binding] = await database.$client.unsafe<
      { run_id: string; thread_id: string; state: string }[]
    >(
      "SELECT run_id, thread_id, state FROM chisabot_run_core_bindings WHERE run_id = $1",
      [preparedRunId],
    );
    expect(binding).toEqual({
      run_id: preparedRunId,
      thread_id: threadId,
      state: "admitted",
    });
  });

  test("accepts command with server runId without calling commitPin when preparePin returns null", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-pin-null";
    let commitCalled = false;
    let preparedRunId = "";

    const accepted = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput: makeRunInput(threadId, messageId, "no pin needed"),
      preparePin: async (ctx) => {
        preparedRunId = ctx.runId;
        return null;
      },
      commitPin: async () => {
        commitCalled = true;
      },
    });

    expect(accepted.alreadyAccepted).toBe(false);
    expect(accepted.record.run_id).toBe(preparedRunId);
    expect(commitCalled).toBe(false);
  });

  test("skipCorePin bypasses commands.get, preparePin, and commitPin", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-skip-pin";
    let prepareCalled = false;
    let commitCalled = false;

    const accepted = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput: makeRunInput(threadId, messageId, "bypass pin"),
      skipCorePin: true,
      preparePin: async () => {
        prepareCalled = true;
        return { runId: "should-not-happen" };
      },
      commitPin: async () => {
        commitCalled = true;
      },
    });

    expect(accepted.alreadyAccepted).toBe(false);
    expect(prepareCalled).toBe(false);
    expect(commitCalled).toBe(false);

    const bindings = await database.$client.unsafe(
      "SELECT 1 FROM chisabot_run_core_bindings WHERE thread_id = $1",
      [threadId],
    );
    expect(bindings).toHaveLength(0);
  });

  test("reuses existingCommand and idempotent retries without invoking preparePin or commitPin", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-idem-1";
    const runInput = makeRunInput(threadId, messageId, "idempotent payload");
    let prepareCalls = 0;
    let commitCalls = 0;

    const first = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput,
      preparePin: async (ctx) => {
        prepareCalls += 1;
        return { runId: ctx.runId };
      },
      commitPin: async (prepared, tx) => {
        commitCalls += 1;
        await tx.unsafe(
          `INSERT INTO chisabot_run_core_bindings(
             run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
           ) VALUES ($1, $2, $3, $4, 'native:dsh', 'fp-idem', 'admitted')`,
          [prepared.runId, threadId, ACTOR_ID, AGENT_ID],
        );
      },
    });
    expect(first.alreadyAccepted).toBe(false);
    expect(prepareCalls).toBe(1);
    expect(commitCalls).toBe(1);

    // 1. Retry without passing existingCommand -> commands.get finds row and skips preparePin/commitPin
    const retryAuto = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput,
      preparePin: async () => {
        prepareCalls += 1;
        return { runId: "unexpected" };
      },
      commitPin: async () => {
        commitCalls += 1;
      },
    });
    expect(retryAuto.alreadyAccepted).toBe(true);
    expect(retryAuto.record.run_id).toBe(first.record.run_id);
    expect(prepareCalls).toBe(1);
    expect(commitCalls).toBe(1);

    // 2. Retry passing explicit existingCommand -> skips commands.get, preparePin, commitPin
    const retryExplicit = await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput,
      existingCommand: first.record,
      preparePin: async () => {
        prepareCalls += 1;
        return { runId: "unexpected" };
      },
      commitPin: async () => {
        commitCalls += 1;
      },
    });
    expect(retryExplicit.alreadyAccepted).toBe(true);
    expect(retryExplicit.record.run_id).toBe(first.record.run_id);
    expect(prepareCalls).toBe(1);
    expect(commitCalls).toBe(1);
  });

  test("rolls back command admission and partial pin writes when commitPin throws", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-rollback-pin";
    let attemptedRunId = "";

    await expect(
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent: new DummyAgent(),
        runInput: makeRunInput(threadId, messageId, "must rollback"),
        preparePin: async (ctx) => {
          attemptedRunId = ctx.runId;
          return { runId: ctx.runId };
        },
        commitPin: async (prepared, tx) => {
          await tx.unsafe(
            `INSERT INTO chisabot_run_core_bindings(
               run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
             ) VALUES ($1, $2, $3, $4, 'native:dsh', 'fp-rb', 'admitted')`,
            [prepared.runId, threadId, ACTOR_ID, AGENT_ID],
          );
          throw new Error("simulated pin commit failure");
        },
      }),
    ).rejects.toThrow("simulated pin commit failure");

    // Both the command row and the partial core binding row must be rolled back
    const cmd = await commands.get(ACTOR_ID, threadId, messageId);
    expect(cmd).toBeUndefined();

    const bindings = await database.$client.unsafe(
      "SELECT 1 FROM chisabot_run_core_bindings WHERE run_id = $1",
      [attemptedRunId],
    );
    expect(bindings).toHaveLength(0);
  });

  test("returns HTTP 409 conflict when duplicate messageId has mismatched payload", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-conflict-1";

    await admitCommandWithCorePin({
      commands,
      actorId: ACTOR_ID,
      agentId: AGENT_ID,
      agent: new DummyAgent(),
      runInput: makeRunInput(threadId, messageId, "original content"),
      preparePin: async (ctx) => ({ runId: ctx.runId }),
      commitPin: async (prepared, tx) => {
        await tx.unsafe(
          `INSERT INTO chisabot_run_core_bindings(
             run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
           ) VALUES ($1, $2, $3, $4, 'native:dsh', 'fp-c1', 'admitted')`,
          [prepared.runId, threadId, ACTOR_ID, AGENT_ID],
        );
      },
    });

    // Different message content with same messageId -> 409
    await expect(
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent: new DummyAgent(),
        runInput: makeRunInput(threadId, messageId, "tampered content"),
        preparePin: async (ctx) => ({ runId: ctx.runId }),
        commitPin: async () => {},
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Different forwardedProps with same messageId and skipCorePin -> 409
    await expect(
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent: new DummyAgent(),
        runInput: makeRunInput(threadId, messageId, "original content", {
          forwardedProps: { source: "different" },
        }),
        skipCorePin: true,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test("concurrent identical admissions commit exactly one core pin and return the same server runId", async () => {
    const threadId = nextThreadId();
    const messageId = "msg-concurrent-idem";
    const runInput = makeRunInput(threadId, messageId, "concurrent retry");
    let commitCalls = 0;

    const [first, second] = await Promise.all([
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent: new DummyAgent(),
        runInput,
        existingCommand: undefined,
        preparePin: async (ctx) => ({ runId: ctx.runId }),
        commitPin: async (prepared, tx) => {
          commitCalls += 1;
          await tx.unsafe(
            `INSERT INTO chisabot_run_core_bindings(
               run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
             ) VALUES ($1, $2, $3, $4, 'native:dsh', 'fp-conc', 'admitted')`,
            [prepared.runId, threadId, ACTOR_ID, AGENT_ID],
          );
        },
      }),
      admitCommandWithCorePin({
        commands,
        actorId: ACTOR_ID,
        agentId: AGENT_ID,
        agent: new DummyAgent(),
        runInput,
        existingCommand: undefined,
        preparePin: async (ctx) => ({ runId: ctx.runId }),
        commitPin: async (prepared, tx) => {
          commitCalls += 1;
          await tx.unsafe(
            `INSERT INTO chisabot_run_core_bindings(
               run_id, thread_id, owner_user_id, bot_id, canonical_target, config_fingerprint, state
             ) VALUES ($1, $2, $3, $4, 'native:dsh', 'fp-conc', 'admitted')`,
            [prepared.runId, threadId, ACTOR_ID, AGENT_ID],
          );
        },
      }),
    ]);

    expect(first.record.run_id).toBe(second.record.run_id);
    expect(commitCalls).toBe(1);
    expect([first.alreadyAccepted, second.alreadyAccepted].sort()).toEqual([
      false,
      true,
    ]);

    const bindings = await database.$client.unsafe<{ run_id: string }[]>(
      "SELECT run_id FROM chisabot_run_core_bindings WHERE thread_id = $1",
      [threadId],
    );
    expect([...bindings]).toEqual([{ run_id: first.record.run_id }]);
  });
});
