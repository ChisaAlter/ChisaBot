import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { firstValueFrom, Observable, toArray } from "rxjs";
import type { DshEvent, DshHostClient } from "../../runtime/dsh/src/client.mjs";
import { createAgentCoreEngineService } from "../src/agents/core-engine-service";
import {
  CoreRoutedAgent,
  type CoreRoutedAgentConfig,
} from "../src/agents/core-routed-agent";
import {
  computeCanonicalWatermark,
  computeCoreConfigFingerprint,
  createCoreSessionLedger,
} from "../src/agents/core-session-ledger";
import { splitPriorAndCurrentTurn } from "../src/agents/cross-core-context";
import { createAgentCoreStore } from "../src/agents/core-store";
import {
  DshRuntimeAgent,
  type DshRuntimeBinding,
} from "../src/agents/dsh-runtime";
import type { AgentActor } from "../src/agents/profile-types";
import { PERSON_INITIATOR } from "../src/audit";
import { createConversationBindings } from "../src/conversations/bindings";
import { sharedDshClientPool } from "../src/conversations/dsh-client-pool";
import { DshEventProjection } from "../src/conversations/dsh-events";
import {
  ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
  agentAcknowledgesStop,
  assertSettlementInvariant,
  CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
  decideFinalSettlement,
  EXECUTION_SETTLEMENT_PROTOCOL,
  type ExecutionSettlementParticipant,
  type ExecutionSettlementSnapshot,
  isDshExecutionSettled,
  SettlementInvariantError,
  STALE_COMPLETED_RUN_ERROR_MESSAGE,
} from "../src/conversations/dsh-settlement-kernel";
import { recoverConversations } from "../src/conversations/recovery";
import { createDshRunJournal } from "../src/conversations/run-journal";
import type { createDshToolGateway } from "../src/conversations/tool-gateway";
import {
  createDatabaseAsync,
  createPgliteDatabase,
  type Database,
} from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createLocalConversations,
  type LocalConversationBackend,
  prepareConversationMessages,
} from "../src/local-conversations";
import { PersonalMemoryMiddleware } from "../src/memory/tools";
import { truncateThread } from "../src/thread-truncate";

const TEST_ACTOR: AgentActor = {
  id: "user-dsh-cleanroom",
  role: "admin",
};
const TEST_BOT_ID = "bot-dsh-cleanroom";

function makeUserInput(
  threadId: string,
  runId: string,
  text: string,
  userMessageId = `msg-user-${randomUUID()}`,
): RunAgentInput {
  return {
    threadId,
    runId,
    state: {},
    messages: [
      {
        id: userMessageId,
        role: "user",
        content: text,
      } as Message,
    ],
    tools: [],
    context: [],
    forwardedProps: {
      chisabotRun: JSON.stringify({
        actorId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        threadId,
        runId,
      }),
    },
  };
}

function readRunScope(assertion: unknown) {
  if (typeof assertion !== "string" || !assertion) return null;
  try {
    const parsed = JSON.parse(assertion) as {
      actorId: string;
      botId: string;
      threadId: string;
      runId: string;
    };
    return {
      ...parsed,
      depth: 0,
      initiator: PERSON_INITIATOR,
    };
  } catch {
    return null;
  }
}

function signRunScope(input: RunAgentInput): string {
  const existing = (
    input.forwardedProps as { chisabotRun?: unknown } | undefined
  )?.chisabotRun;
  if (typeof existing === "string" && existing) return existing;
  return JSON.stringify({
    actorId: TEST_ACTOR.id,
    botId: TEST_BOT_ID,
    threadId: input.threadId,
    runId: input.runId,
  });
}

/**
 * 实现强类型 `EXECUTION_SETTLEMENT_PROTOCOL` 的可控 DSH 内核测试替身（驱动 CoreRoutedAgent + PostgresAgentRunner 矩阵）。
 */
class ProtocolDshInnerAgent
  extends AbstractAgent
  implements ExecutionSettlementParticipant
{
  private dshSettled = false;
  private abortController?: AbortController;

  readonly [EXECUTION_SETTLEMENT_PROTOCOL] =
    (): ExecutionSettlementSnapshot => ({
      kind: "persistent_kernel",
      kernel: "dsh",
      acknowledgesStop: true,
      settled: this.dshSettled,
    });

  constructor(
    private readonly opts: {
      journal: ReturnType<typeof createDshRunJournal>;
      coreLedger: ReturnType<typeof createCoreSessionLedger>;
      coreStore: ReturnType<typeof createAgentCoreStore>;
      bindings: ReturnType<typeof createConversationBindings>;
      replyText: string;
      configFingerprint: string;
      mode?:
        | "normal"
        | "stop_after_partial"
        | "hang_in_observing"
        | "settle_on_abort_after_delay";
      partialReadyResolve?: () => void;
      abortSettleDelayMs?: number;
    },
  ) {
    super({ agentId: TEST_BOT_ID });
  }

  override abortRun(): void {
    this.abortController?.abort();
  }

  override clone(): ProtocolDshInnerAgent {
    return new ProtocolDshInnerAgent(this.opts);
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    this.dshSettled = false;
    return new Observable<BaseEvent>((subscriber) => {
      const abort = new AbortController();
      this.abortController = abort;

      void (async () => {
        const binding = await this.opts.bindings.getOrCreate({
          threadId: input.threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          runtimeId: "dsh:local",
          revision: 1,
        });
        await this.opts.coreLedger.prepareSessionForTurn({
          threadId: input.threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          canonicalTarget: "native:dsh",
          runId: input.runId,
          attempt: 1,
          priorMessages: [],
          configFingerprint: this.opts.configFingerprint,
        });
        await this.opts.coreStore.transitionRunState({
          runId: input.runId,
          attempt: 1,
          fromStates: ["admitted", "running"],
          nextState: "running",
        });
        const requestId =
          input.messages.findLast((m) => m.role === "user")?.id ?? input.runId;
        await this.opts.journal.accept({
          thread_id: input.threadId,
          run_id: input.runId,
          owner_user_id: TEST_ACTOR.id,
          bot_id: TEST_BOT_ID,
          session_id: binding.sessionId,
          binding_revision: binding.revision,
          generation: "gen-1",
          baseline: 0,
          input,
          initiator: PERSON_INITIATOR,
          request_id: requestId,
        });
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        await this.opts.journal.status(
          input.threadId,
          input.runId,
          "observing",
        );

        const mode = this.opts.mode ?? "normal";

        if (mode === "settle_on_abort_after_delay") {
          this.opts.partialReadyResolve?.();
          await new Promise<void>((resolveWait) => {
            const onAbort = () => {
              const t = setTimeout(
                resolveWait,
                this.opts.abortSettleDelayMs ?? 120,
              );
              t.unref?.();
            };
            if (abort.signal.aborted) onAbort();
            else
              abort.signal.addEventListener("abort", onAbort, { once: true });
          });
          this.dshSettled = true;
          await this.opts.journal.status(
            input.threadId,
            input.runId,
            "projecting",
          );
          await this.opts.coreStore.transitionRunState({
            runId: input.runId,
            attempt: 1,
            fromStates: ["admitted", "running", "awaiting_input", "stopping"],
            nextState: "cancelled",
            failureCode: "core_cancelled",
          });
          subscriber.next({
            type: EventType.RUN_ERROR,
            threadId: input.threadId,
            runId: input.runId,
            code: "DSH_RUN_CANCELLED",
            message: "用户已停止这一轮。",
          } as BaseEvent);
          subscriber.complete();
          return;
        }

        if (mode === "hang_in_observing") {
          this.opts.partialReadyResolve?.();
          await new Promise<void>((resolveWait) => {
            if (abort.signal.aborted) resolveWait();
            else
              abort.signal.addEventListener("abort", () => resolveWait(), {
                once: true,
              });
          });
          // 模拟 DSH 停机确认尚未到达（dshSettled=false，journal 仍停留在 observing）便断开连接。
          subscriber.next({
            type: EventType.RUN_ERROR,
            code: "DSH_RUNTIME_ERROR",
            message: "DSH observation temporarily disconnected during stop.",
          } as BaseEvent);
          subscriber.complete();
          return;
        }

        const replyId = `msg-assistant-${randomUUID()}`;
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: replyId,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: replyId,
          delta: this.opts.replyText,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_END,
          messageId: replyId,
        } as BaseEvent);

        if (mode === "stop_after_partial") {
          // 留出一个事件循环 tick 让 @ag-ui/client 将局部消息同步至 runner 的 latest 快照后再通知点击 Stop。
          await new Promise((r) => setTimeout(r, 40));
          this.opts.partialReadyResolve?.();
          await new Promise<void>((resolveWait) => {
            if (abort.signal.aborted) resolveWait();
            else
              abort.signal.addEventListener("abort", () => resolveWait(), {
                once: true,
              });
          });
          this.dshSettled = true;
          await this.opts.journal.status(
            input.threadId,
            input.runId,
            "projecting",
          );
          // 忠实复现暗坑 B：DshRuntimeAgent 在本地快照落盘前先把 pin 置为 cancelled。
          await this.opts.coreStore.transitionRunState({
            runId: input.runId,
            attempt: 1,
            fromStates: ["admitted", "running", "awaiting_input", "stopping"],
            nextState: "cancelled",
            failureCode: "core_cancelled",
          });
          subscriber.next({
            type: EventType.RUN_ERROR,
            threadId: input.threadId,
            runId: input.runId,
            code: "DSH_RUN_CANCELLED",
            message: "用户已停止这一轮。",
          } as BaseEvent);
          subscriber.complete();
          return;
        }

        this.dshSettled = true;
        await this.opts.journal.status(
          input.threadId,
          input.runId,
          "projecting",
        );
        await this.opts.coreLedger.stageRunCompletion({
          threadId: input.threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          canonicalTarget: "native:dsh",
          runId: input.runId,
          attempt: 1,
          externalSessionId: binding.sessionId,
          dshRevision: binding.revision,
        });
        this.opts.coreLedger.registerPostCommitPromotion({
          threadId: input.threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          canonicalTarget: "native:dsh",
          runId: input.runId,
          attempt: 1,
          configFingerprint: this.opts.configFingerprint,
          onPromoted: () => {
            void this.opts.coreStore
              .transitionRunState({
                runId: input.runId,
                attempt: 1,
                fromStates: [
                  "admitted",
                  "running",
                  "awaiting_input",
                  "stopping",
                ],
                nextState: "completed",
              })
              .catch(() => {});
          },
        });
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.complete();
      })().catch((err) => {
        if (!subscriber.closed) subscriber.error(err);
      });

      return () => {};
    });
  }
}

class DummyBuiltinAgent extends AbstractAgent {
  override clone(): DummyBuiltinAgent {
    return new DummyBuiltinAgent({ agentId: TEST_BOT_ID });
  }
  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable<BaseEvent>((s) => {
      s.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      s.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      s.complete();
    });
  }
}

function createFakeGateway(): ReturnType<typeof createDshToolGateway> {
  return {
    register: () => ({
      capability: `cap-${randomUUID()}`,
      close: () => {},
    }),
    abandonRun: async () => {},
    whenIdle: async () => {},
    originContextFor: () => undefined,
    inspectExecutionPhase: () => "boundary",
    resumeConfirmation: async () => ({ resumed: false }),
  } as unknown as ReturnType<typeof createDshToolGateway>;
}

/**
 * 构造可注入 `sharedDshClientPool` 的内存态 `DshHostClient`，用于驱动真实 `DshRuntimeAgent` 端到端恢复测试。
 */
function createInMemoryDshHostClient(options: {
  sessionId: string;
  runId: string;
  generation?: string;
  events: readonly DshEvent[];
  sessionActive?: boolean;
  failWaitError?: Error;
  failHealthOnCatchProbe?: boolean;
}): DshHostClient {
  const generation = options.generation ?? "gen-1";
  let connected = true;
  let healthCalls = 0;

  const buildHealth = () => {
    healthCalls += 1;
    if (options.failHealthOnCatchProbe && healthCalls >= 2) {
      throw new Error("DSH host unreachable during probe.");
    }
    return {
      ok: true as const,
      ownerUserId: TEST_ACTOR.id,
      protocol: 1,
      runtimeVersion: "test-1.0",
      generation,
      sessions: [
        {
          sessionId: options.sessionId,
          runId: options.runId,
          state: options.sessionActive ? "running" : "idle",
          stopped: !options.sessionActive,
        },
      ],
    };
  };

  const records = options.events.map((event) => ({ event }));
  const maxCursor = options.events.reduce(
    (acc, ev) => Math.max(ev.seq, acc),
    0,
  );

  const client = {
    get isConnected() {
      return connected;
    },
    lastHealth: undefined as ReturnType<typeof buildHealth> | undefined,
    health: async () => {
      const h = buildHealth();
      client.lastHealth = h;
      return h;
    },
    bind: async () => ({ sessionId: options.sessionId, cursor: maxCursor }),
    reattach: async () => ({ sessionId: options.sessionId, cursor: maxCursor }),
    receipt: async () => ({ accepted: true }),
    eventsAfter: async (_sid: string, afterSeq: number, upToSeq?: number) => {
      const filtered = records.filter(
        (r) =>
          r.event.seq > afterSeq &&
          (upToSeq === undefined || r.event.seq <= upToSeq),
      );
      const cursor =
        upToSeq !== undefined ? Math.min(maxCursor, upToSeq) : maxCursor;
      return { cursor, records: filtered };
    },
    async *follow(_sid: string, signal?: AbortSignal) {
      yield {
        type: "snapshot" as const,
        cursor: maxCursor,
        assistantStream: undefined,
      };
      await new Promise<void>((resolve) => {
        if (!signal || signal.aborted) {
          resolve();
          return;
        }
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
    },
    prompt: async () => ({ accepted: true }),
    steer: async () => ({ action: "queued" as const }),
    updateQueuedItem: async () => ({ accepted: true }),
    wait: async () => {
      if (options.failWaitError) {
        throw options.failWaitError;
      }
      return { reason: "idle" };
    },
    stop: async () => ({ accepted: true }),
    release: async () => ({ released: true }),
    dispose: async () => ({ disposed: true }),
    checkpoint: async () => ({ cursor: maxCursor }),
    close: async () => {
      connected = false;
    },
  };
  return client as unknown as DshHostClient;
}

async function installSnapshotWriteFailureTrigger(
  db: Database,
  minMessagesToFail = 2,
): Promise<{ cleanup: () => Promise<void> }> {
  const suffix = randomUUID().replace(/-/g, "_");
  const fnName = `chisabot_fail_snap_fn_${suffix}`;
  const trgName = `chisabot_fail_snap_trg_${suffix}`;
  await db.$client.unsafe(`
    CREATE OR REPLACE FUNCTION ${fnName}() RETURNS trigger AS $$
    BEGIN
      IF jsonb_typeof(NEW.messages) = 'array' AND jsonb_array_length(NEW.messages) >= ${minMessagesToFail} THEN
        RAISE EXCEPTION 'injected_final_snapshot_write_failure';
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
  `);
  await db.$client.unsafe(
    `CREATE TRIGGER ${trgName} BEFORE UPDATE ON chisabot_local_threads FOR EACH ROW EXECUTE FUNCTION ${fnName}()`,
  );
  return {
    cleanup: async () => {
      await db.$client.unsafe(
        `DROP TRIGGER IF EXISTS ${trgName} ON chisabot_local_threads`,
      );
      await db.$client.unsafe(`DROP FUNCTION IF EXISTS ${fnName}()`);
    },
  };
}

describe("DSH clean-room settlement kernel, CoreRoutedAgent protocol & PGlite fault-injection matrix (Layer 3 & Layer 5)", () => {
  let db: Database;
  let backend: LocalConversationBackend;
  let journal: ReturnType<typeof createDshRunJournal>;
  let bindings: ReturnType<typeof createConversationBindings>;
  let coreStore: ReturnType<typeof createAgentCoreStore>;
  let coreLedger: ReturnType<typeof createCoreSessionLedger>;
  let coreService: ReturnType<typeof createAgentCoreEngineService>;
  let configFingerprint: string;

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    journal = createDshRunJournal(db);
    await journal.ensure();
    bindings = createConversationBindings(db);
    await bindings.ensure();
    coreStore = createAgentCoreStore({ database: db, bootDefaultCore: "dsh" });
    await coreStore.ensure();
    coreLedger = createCoreSessionLedger({ database: db, store: coreStore });
    backend = await createLocalConversations(db);
    backend.setRunCommittedListener((ev) =>
      coreLedger.notifyRunCanonicallyCommitted(ev),
    );
    await ensureAllRuntimeTables(db.$client);
    coreService = createAgentCoreEngineService({
      database: db,
      store: coreStore,
      ledger: coreLedger,
      profiles: {
        getForActor: async () => ({
          id: TEST_BOT_ID,
          name: "Cleanroom Bot",
          title: "Assistant",
          roleDescription: "Test assistant",
        }),
        listForActor: async () => [],
      } as never,
      bootDefaultCore: "dsh",
      desktopLocal: true,
      dshHealth: {
        inspectPassive: async () => ({
          status: "ready",
          version: "1.0",
        }),
        probeActive: async () => ({
          status: "ready",
          version: "1.0",
        }),
      } as never,
    });
    const promptHash = createHash("sha256")
      .update("cleanroom-system-prompt")
      .digest("hex");
    configFingerprint = computeCoreConfigFingerprint({
      canonicalTarget: "native:dsh",
      systemPromptSha256: promptHash,
    });
  }, 30_000);

  afterAll(async () => {
    await db?.$client.close?.();
  }, 15_000);

  async function readTruncationFloor(tid: string): Promise<number> {
    return (await coreLedger.readTruncationCount(tid)) + 1;
  }

  function buildRoutedProtocolAgent(opts: {
    replyText: string;
    mode?:
      | "normal"
      | "stop_after_partial"
      | "hang_in_observing"
      | "settle_on_abort_after_delay";
    partialReadyResolve?: () => void;
    buildDelayMs?: number;
    abortSettleDelayMs?: number;
    onEnterBuild?: () => void;
    onInnerBuilt?: () => void;
  }): CoreRoutedAgent {
    const dummy = new DummyBuiltinAgent({ agentId: TEST_BOT_ID });
    const dshBinding: DshRuntimeBinding = {
      toolGatewayUrl: "http://127.0.0.1:0",
      readRun: readRunScope,
      targetFor: async () => ({
        id: "dsh:local",
        ownerUserId: TEST_ACTOR.id,
        connectionFile: "memory://dsh",
      }),
      bindings,
      gateway: createFakeGateway(),
      journal,
      coreSessionLedger: coreLedger,
      coreStore,
      revisionFor: (tid) => readTruncationFloor(tid),
    };
    const cfg: CoreRoutedAgentConfig = {
      botId: TEST_BOT_ID,
      botName: "Cleanroom Bot",
      runtime: {
        actorFor: async () => TEST_ACTOR,
        coreEngineService: coreService,
        dshBinding,
      } as never,
      whole: dummy,
      builtinAgent: dummy,
      buildDshAgent: async (_binding, coreMeta) => {
        opts.onEnterBuild?.();
        if (opts.buildDelayMs) {
          await new Promise((r) => setTimeout(r, opts.buildDelayMs));
        }
        opts.onInnerBuilt?.();
        return new ProtocolDshInnerAgent({
          journal,
          coreLedger,
          coreStore,
          bindings,
          replyText: opts.replyText,
          configFingerprint:
            coreMeta?.coreConfigFingerprint ?? configFingerprint,
          mode: opts.mode,
          partialReadyResolve: opts.partialReadyResolve,
          abortSettleDelayMs: opts.abortSettleDelayMs,
        }) as unknown as DshRuntimeAgent;
      },
      signRun: signRunScope,
      prepareInput: async (inp) => inp,
      systemPromptPreview: () => "cleanroom-system-prompt",
    };
    return new CoreRoutedAgent(cfg);
  }

  async function seedThread(threadId: string) {
    await backend.client.getOrCreateThread({
      threadId,
      userId: TEST_ACTOR.id,
      agentId: TEST_BOT_ID,
    });
  }

  async function pinDshTurn(
    agent: CoreRoutedAgent,
    threadId: string,
    runId: string,
  ) {
    const prepared = await agent.prepareAdmissionPin({
      actorId: TEST_ACTOR.id,
      threadId,
      runId,
    });
    if (prepared) {
      await coreService.commitAdmissionPin(prepared, db.$client);
    }
  }

  async function waitUntilJournalNotActive(
    threadId: string,
    runId: string,
    maxPolls = 60,
  ) {
    for (let i = 0; i < maxPolls; i += 1) {
      const [row] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      if (
        row &&
        row.status !== "admitting" &&
        row.status !== "observing" &&
        row.status !== "projecting"
      ) {
        return row.status;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    return null;
  }

  test("[Matrix 1: normal × snapshot_ok] CoreRoutedAgent preserves EXECUTION_SETTLEMENT_PROTOCOL across Observable teardown and settles atomically", async () => {
    const threadId = `th-norm-ok-${randomUUID()}`;
    const runId = `run-norm-ok-${randomUUID()}`;
    const replyText = "正常完成并经协议凭证结算的回复";
    await seedThread(threadId);

    const agent = buildRoutedProtocolAgent({ replyText });
    await pinDshTurn(agent, threadId, runId);

    const events = await firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent,
          input: makeUserInput(threadId, runId, "你好"),
        })
        .pipe(toArray()),
    );
    expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
    // Observable 已 teardown，协议快照仍必须保持 settled=true。
    expect(isDshExecutionSettled(agent)).toBe(true);
    expect(agentAcknowledgesStop(agent)).toBe(true);

    const [localRow] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [threadId, runId],
    );
    const [dshRow] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
      [threadId, runId],
    );
    const [threadRow] = await db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );

    const oracle = decideFinalSettlement({
      stopIntent: "none",
      projection: { kind: "committed", snapshotSequence: 1n },
      executionFailed: false,
      settlement: {
        kind: "persistent_kernel",
        kernel: "dsh",
        acknowledgesStop: true,
        settled: true,
      },
    });
    expect(localRow?.status).toBe(oracle.localRunStatus);
    expect(dshRow?.status).toBe("settled");
    expect(
      threadRow?.messages.some(
        (m) => m.role === "assistant" && m.content === replyText,
      ),
    ).toBe(true);

    // 异步 post-commit 提升完成核验，并确认恢复扫盘 0 重放。
    for (let i = 0; i < 20; i += 1) {
      if ((await coreStore.getRunBinding(runId))?.state === "completed") break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect((await coreStore.getRunBinding(runId))?.state).toBe("completed");

    let recoveryBuilds = 0;
    await recoverConversations({
      backend,
      journal,
      coreStore,
      buildAgentFor: async () => {
        recoveryBuilds += 1;
        return new DummyBuiltinAgent();
      },
    });
    expect(recoveryBuilds).toBe(0);
  });

  test("[Matrix 2: normal × snapshot_write_fail (Codex R1 P1)] uncommitted snapshot leaves local='error' & dsh='projecting', then recovery bypasses inbox pause and persists full reply", async () => {
    const threadId = `th-norm-fail-${randomUUID()}`;
    const runId = `run-norm-fail-${randomUUID()}`;
    const replyText = "普通完成快照写库失败后经恢复补写成功的完整回复";
    await seedThread(threadId);

    const fault = await installSnapshotWriteFailureTrigger(db, 2);
    try {
      const agent = buildRoutedProtocolAgent({ replyText });
      await pinDshTurn(agent, threadId, runId);

      let caught: unknown = null;
      try {
        await firstValueFrom(
          backend.runner
            .run({
              threadId,
              agent,
              input: makeUserInput(threadId, runId, "触发快照写库故障"),
            })
            .pipe(toArray()),
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).not.toBeNull();
      // 流收到错误时，finally 已清理完活跃运行态。
      expect(backend.control.isActive(threadId)).toBe(false);

      const oracleFail = decideFinalSettlement({
        stopIntent: "none",
        projection: { kind: "uncommitted", reason: "persistence_error" },
        executionFailed: true,
        settlement: {
          kind: "persistent_kernel",
          kernel: "dsh",
          acknowledgesStop: true,
          settled: true,
        },
      });
      const [localFail] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      const [dshFail] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      const [threadFail] = await db.$client.unsafe<{ messages: Message[] }[]>(
        "SELECT messages FROM chisabot_local_threads WHERE id=$1",
        [threadId],
      );
      const [inboxCtrl] = await db.$client.unsafe<{ paused: boolean }[]>(
        "SELECT paused FROM chisabot_thread_inbox_control WHERE thread_id=$1",
        [threadId],
      );

      expect(localFail?.status).toBe(oracleFail.localRunStatus);
      expect(dshFail?.status).toBe("projecting");
      expect(
        (threadFail?.messages ?? []).filter((m) => m.role === "assistant")
          .length,
      ).toBe(0);
      expect(inboxCtrl?.paused).toBe(true);
      expect((await coreStore.getRunBinding(runId))?.state).not.toBe(
        "completed",
      );
      expect(
        (await journal.pending()).some(
          (r) => r.thread_id === threadId && r.run_id === runId,
        ),
      ).toBe(true);

      // 解除写库触发器，执行恢复扫盘（同时验证 inbox.paused 保持 true 不误解冻暂停补充）。
      await fault.cleanup();

      class ReplayNormalAgent
        extends AbstractAgent
        implements ExecutionSettlementParticipant
      {
        private settled = false;
        readonly [EXECUTION_SETTLEMENT_PROTOCOL] =
          (): ExecutionSettlementSnapshot => ({
            kind: "persistent_kernel",
            kernel: "dsh",
            acknowledgesStop: true,
            settled: this.settled,
          });
        override clone(): ReplayNormalAgent {
          return new ReplayNormalAgent();
        }
        run(recInput: RunAgentInput): Observable<BaseEvent> {
          return new Observable<BaseEvent>((sub) => {
            void (async () => {
              const msgId = `msg-rec-${randomUUID()}`;
              sub.next({
                type: EventType.RUN_STARTED,
                threadId: recInput.threadId,
                runId: recInput.runId,
              } as BaseEvent);
              sub.next({
                type: EventType.TEXT_MESSAGE_START,
                messageId: msgId,
                role: "assistant",
              } as BaseEvent);
              sub.next({
                type: EventType.TEXT_MESSAGE_CONTENT,
                messageId: msgId,
                delta: replyText,
              } as BaseEvent);
              sub.next({
                type: EventType.TEXT_MESSAGE_END,
                messageId: msgId,
              } as BaseEvent);
              this.settled = true;
              await journal.status(
                recInput.threadId,
                recInput.runId,
                "projecting",
              );
              sub.next({
                type: EventType.RUN_FINISHED,
                threadId: recInput.threadId,
                runId: recInput.runId,
              } as BaseEvent);
              sub.complete();
            })().catch((e) => sub.error(e));
            return () => {};
          });
        }
      }

      await recoverConversations({
        backend,
        journal,
        coreStore,
        buildAgentFor: async () => new ReplayNormalAgent(),
      });
      expect(await waitUntilJournalNotActive(threadId, runId)).toBe("settled");

      const [localOk] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      const [threadOk] = await db.$client.unsafe<{ messages: Message[] }[]>(
        "SELECT messages FROM chisabot_local_threads WHERE id=$1",
        [threadId],
      );
      const [inboxAfter] = await db.$client.unsafe<{ paused: boolean }[]>(
        "SELECT paused FROM chisabot_thread_inbox_control WHERE thread_id=$1",
        [threadId],
      );
      expect(localOk?.status).toBe("finished");
      expect(
        threadOk?.messages.some(
          (m) => m.role === "assistant" && m.content === replyText,
        ),
      ).toBe(true);
      expect(inboxAfter?.paused).toBe(true);
    } finally {
      await fault.cleanup();
    }
  });

  test("[Matrix 3 & 4 Differential: stop_at_projecting × snapshot_ok vs snapshot_write_fail (Codex R2 P1 + Catch A + Catch B)] real DshRuntimeAgent recovers exact partial reply after Stop + snapshot failure", async () => {
    const partialText = "停止前已生成的局部助手回答内容";

    // --- 对照组 (Matrix 3: stop_at_projecting × snapshot_ok) ---
    const ctrlThreadId = `th-stop-ctrl-${randomUUID()}`;
    const ctrlRunId = `run-stop-ctrl-${randomUUID()}`;
    await seedThread(ctrlThreadId);
    let ctrlReady!: () => void;
    const ctrlPartialDone = new Promise<void>((r) => {
      ctrlReady = r;
    });
    const ctrlAgent = buildRoutedProtocolAgent({
      replyText: partialText,
      mode: "stop_after_partial",
      partialReadyResolve: ctrlReady,
    });
    await pinDshTurn(ctrlAgent, ctrlThreadId, ctrlRunId);
    const ctrlRunPromise = firstValueFrom(
      backend.runner
        .run({
          threadId: ctrlThreadId,
          agent: ctrlAgent,
          input: makeUserInput(ctrlThreadId, ctrlRunId, "请流式输出后停止"),
        })
        .pipe(toArray()),
    );
    await ctrlPartialDone;
    await backend.runner.stop({ threadId: ctrlThreadId, runId: ctrlRunId });
    await ctrlRunPromise;

    const [ctrlThread] = await db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [ctrlThreadId],
    );
    const [ctrlLocal] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [ctrlThreadId, ctrlRunId],
    );
    const [ctrlDsh] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
      [ctrlThreadId, ctrlRunId],
    );
    expect(ctrlLocal?.status).toBe("stopped");
    expect(ctrlDsh?.status).toBe("settled");
    expect(ctrlThread?.messages.length).toBe(2);
    expect(ctrlThread?.messages[1]?.content).toBe(partialText);

    // --- 故障组 (Matrix 4: stop_at_projecting × snapshot_write_fail + 真实 DshRuntimeAgent 恢复) ---
    const faultThreadId = `th-stop-fault-${randomUUID()}`;
    const faultRunId = `run-stop-fault-${randomUUID()}`;
    const faultUserMsgId = `msg-u-stop-${randomUUID()}`;
    await seedThread(faultThreadId);

    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-dsh-r2-"));
    const connFile = join(tempDir, "connection.json");
    const mockEndpoint = `http://127.0.0.1:19876/?token=${randomUUID()}`;
    writeFileSync(
      connFile,
      JSON.stringify({ endpoint: mockEndpoint, ownerUserId: TEST_ACTOR.id }),
      "utf8",
    );

    const fault = await installSnapshotWriteFailureTrigger(db, 2);
    let mockClient: DshHostClient | undefined;
    try {
      let faultReady!: () => void;
      const faultPartialDone = new Promise<void>((r) => {
        faultReady = r;
      });
      const faultAgent = buildRoutedProtocolAgent({
        replyText: partialText,
        mode: "stop_after_partial",
        partialReadyResolve: faultReady,
      });
      await pinDshTurn(faultAgent, faultThreadId, faultRunId);

      const faultRunPromise = firstValueFrom(
        backend.runner
          .run({
            threadId: faultThreadId,
            agent: faultAgent,
            input: makeUserInput(
              faultThreadId,
              faultRunId,
              "请流式输出后停止",
              faultUserMsgId,
            ),
          })
          .pipe(toArray()),
      );
      await faultPartialDone;
      await backend.runner.stop({ threadId: faultThreadId, runId: faultRunId });

      let caughtStopWriteErr: unknown = null;
      try {
        await faultRunPromise;
      } catch (err) {
        caughtStopWriteErr = err;
      }
      expect(caughtStopWriteErr).not.toBeNull();

      // 核心断言（Codex R2 P1 + 暗坑 A + 暗坑 B）：
      // 1. entry.stopped=true 时快照写库失败，绝不可被 finally 或尾部 late-stop 覆写为 'stopped'，必须落 'error'；
      // 2. chisabot_dsh_runs 保持 'projecting' 且 stop_requested=true；
      // 3. runPin 已处于 'cancelled'（暗坑 B 前置条件）。
      const [faultLocalBefore] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [faultThreadId, faultRunId],
      );
      const [faultDshBefore] = await db.$client.unsafe<
        { status: string; stop_requested: boolean; session_id: string }[]
      >(
        "SELECT status, stop_requested, session_id FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
        [faultThreadId, faultRunId],
      );
      const [faultThreadBefore] = await db.$client.unsafe<
        { messages: Message[] }[]
      >("SELECT messages FROM chisabot_local_threads WHERE id=$1", [
        faultThreadId,
      ]);
      const pinBeforeRecover = await coreStore.getRunBinding(faultRunId);

      expect(faultLocalBefore?.status).toBe("error");
      expect(faultDshBefore?.status).toBe("projecting");
      expect(faultDshBefore?.stop_requested).toBe(true);
      expect(faultThreadBefore?.messages.length).toBe(1);
      expect(pinBeforeRecover?.state).toBe("cancelled");

      // 解除写库触发器，用真实 DshRuntimeAgent 从持久 DSH 事件流恢复局部助手消息！
      await fault.cleanup();
      const sessionId = faultDshBefore?.session_id ?? `sess-${randomUUID()}`;
      mockClient = createInMemoryDshHostClient({
        sessionId,
        runId: faultRunId,
        events: [
          {
            seq: 1,
            type: "user/message",
            data: { source: { kind: "rpc", rpcId: faultUserMsgId } },
          } as unknown as DshEvent,
          {
            seq: 2,
            type: "assistant/message",
            data: {
              turn: 1,
              step: 1,
              message: { content: [{ type: "text", text: partialText }] },
            },
          } as unknown as DshEvent,
          {
            seq: 3,
            type: "turn/end",
            data: { turn: 1, reason: { kind: "aborted" } },
          } as unknown as DshEvent,
        ],
      });
      sharedDshClientPool.release(mockEndpoint, mockClient);

      const realDshBinding: DshRuntimeBinding = {
        toolGatewayUrl: "http://127.0.0.1:0",
        readRun: readRunScope,
        targetFor: async () => ({
          id: "dsh:local",
          ownerUserId: TEST_ACTOR.id,
          connectionFile: connFile,
        }),
        bindings,
        gateway: createFakeGateway(),
        journal,
        coreSessionLedger: coreLedger,
        coreStore,
        revisionFor: (tid) => readTruncationFloor(tid),
      };

      await recoverConversations({
        backend,
        journal,
        coreStore,
        buildAgentFor: async () =>
          new DshRuntimeAgent({
            botId: TEST_BOT_ID,
            binding: realDshBinding,
            signRun: signRunScope,
            tools: [],
            prompt: () => "cleanroom-system-prompt",
            connection: {
              provider: "openai",
              baseUrl: "http://127.0.0.1:0/v1",
              apiKey: "test-key",
              model: "gpt-test",
            },
            modelInfo: async () => ({
              contextWindow: 128_000,
              maxOutputTokens: 4096,
              supportsImages: false,
            }),
            fallbacks: async () => [],
            coreAttempt: 1,
            coreSessionLedger: coreLedger,
            coreStore,
            coreConfigFingerprint: configFingerprint,
          }),
      });

      expect(await waitUntilJournalNotActive(faultThreadId, faultRunId)).toBe(
        "settled",
      );

      const [faultLocalAfter] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [faultThreadId, faultRunId],
      );
      const [faultThreadAfter] = await db.$client.unsafe<
        { messages: Message[] }[]
      >("SELECT messages FROM chisabot_local_threads WHERE id=$1", [
        faultThreadId,
      ]);
      const bogusEditedEvents = await db.$client.unsafe<{ c: number }[]>(
        `SELECT count(*)::int AS c FROM chisabot_local_events
         WHERE thread_id=$1 AND run_id=$2
           AND event->>'type'='RUN_ERROR'
           AND event->>'message'=$3`,
        [faultThreadId, faultRunId, CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE],
      );

      // 与正常停止对照组完全等价：2 条消息（保留停止前局部助手回答）、终态 stopped + settled、0 条伪造编辑红条！
      expect(faultLocalAfter?.status).toBe("stopped");
      expect(faultThreadAfter?.messages.length).toBe(
        ctrlThread?.messages.length ?? 2,
      );
      expect(faultThreadAfter?.messages[1]?.role).toBe("assistant");
      expect(faultThreadAfter?.messages[1]?.content).toBe(partialText);
      expect(bogusEditedEvents[0]?.c).toBe(0);
    } finally {
      await fault.cleanup();
      await sharedDshClientPool.invalidate(mockClient);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[Matrix 5 & 6: stop_during_observing × {snapshot_ok, snapshot_write_fail}] recovers stop without 409 deadlock and preserves stopped terminal status", async () => {
    for (const injectWriteFail of [false, true]) {
      const threadId = `th-obs-stop-${injectWriteFail ? "fail" : "ok"}-${randomUUID()}`;
      const runId = `run-obs-stop-${randomUUID()}`;
      await seedThread(threadId);

      const fault = injectWriteFail
        ? await installSnapshotWriteFailureTrigger(db, 2)
        : null;
      try {
        let obsReady!: () => void;
        const obsEntered = new Promise<void>((r) => {
          obsReady = r;
        });
        const agent = buildRoutedProtocolAgent({
          replyText: "",
          mode: "hang_in_observing",
          partialReadyResolve: obsReady,
        });
        await pinDshTurn(agent, threadId, runId);

        const runPromise = firstValueFrom(
          backend.runner
            .run({
              threadId,
              agent,
              input: makeUserInput(
                threadId,
                runId,
                "进入 observing 后点击停止",
              ),
            })
            .pipe(toArray()),
        );
        await obsEntered;
        await backend.runner.stop({ threadId, runId });
        try {
          await runPromise;
        } catch {
          /* snapshot_write_fail expected */
        }

        const [localMid] = await db.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, runId],
        );
        const [dshMid] = await db.$client.unsafe<
          { status: string; stop_requested: boolean }[]
        >(
          "SELECT status, stop_requested FROM chisabot_dsh_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, runId],
        );
        expect(localMid?.status).toBe(injectWriteFail ? "error" : "stopped");
        expect(dshMid?.status).toBe("observing");
        expect(dshMid?.stop_requested).toBe(true);

        if (fault) await fault.cleanup();

        class ConfirmStopAgent
          extends AbstractAgent
          implements ExecutionSettlementParticipant
        {
          private settled = false;
          readonly [EXECUTION_SETTLEMENT_PROTOCOL] =
            (): ExecutionSettlementSnapshot => ({
              kind: "persistent_kernel",
              kernel: "dsh",
              acknowledgesStop: true,
              settled: this.settled,
            });
          override clone(): ConfirmStopAgent {
            return new ConfirmStopAgent();
          }
          run(inp: RunAgentInput): Observable<BaseEvent> {
            return new Observable<BaseEvent>((sub) => {
              void (async () => {
                sub.next({
                  type: EventType.RUN_STARTED,
                  threadId: inp.threadId,
                  runId: inp.runId,
                } as BaseEvent);
                this.settled = true;
                await journal.status(inp.threadId, inp.runId, "projecting");
                sub.next({
                  type: EventType.RUN_ERROR,
                  code: "DSH_RUN_CANCELLED",
                  message: "用户已停止这一轮。",
                } as BaseEvent);
                sub.complete();
              })().catch((e) => sub.error(e));
              return () => {};
            });
          }
        }

        await recoverConversations({
          backend,
          journal,
          coreStore,
          buildAgentFor: async () => new ConfirmStopAgent(),
        });
        expect(await waitUntilJournalNotActive(threadId, runId)).toBe(
          "settled",
        );

        const [localEnd] = await db.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, runId],
        );
        expect(localEnd?.status).toBe("stopped");
      } finally {
        if (fault) await fault.cleanup();
      }
    }
  });

  test("[Matrix 7 & 8: truncate_edit × {normal, after_stop_uncommitted}] real DshRuntimeAgent strictly rejects stale execution after truncation even when stop_requested=true", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-dsh-trunc-"));
    const connFile = join(tempDir, "connection.json");
    const endpoint = `http://127.0.0.1:19877/?token=${randomUUID()}`;
    writeFileSync(
      connFile,
      JSON.stringify({ endpoint, ownerUserId: TEST_ACTOR.id }),
      "utf8",
    );
    let mockClient: DshHostClient | undefined;
    try {
      const threadId = `th-trunc-${randomUUID()}`;
      const run1 = `run-trunc-1-${randomUUID()}`;
      const userMsg1 = `msg-u-trunc-1-${randomUUID()}`;
      await seedThread(threadId);

      // 先完成一轮合法对话以便从 userMsg1 执行真实 truncateThread。
      const firstAgent = buildRoutedProtocolAgent({ replyText: "第一轮回复" });
      await pinDshTurn(firstAgent, threadId, run1);
      await firstValueFrom(
        backend.runner
          .run({
            threadId,
            agent: firstAgent,
            input: makeUserInput(threadId, run1, "第一轮问题", userMsg1),
          })
          .pipe(toArray()),
      );

      // 构造一轮已请求 Stop 但未提交、随后被用户截断吊销绑定的旧回合。
      const staleRunId = `run-stale-after-stop-${randomUUID()}`;
      const staleUserId = `msg-u-stale-${randomUUID()}`;
      const oldBinding = await bindings.get(threadId);
      expect(oldBinding).not.toBeNull();
      await coreStore.pinRun({
        runId: staleRunId,
        threadId,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        canonicalTarget: "native:dsh",
        instanceId: null,
        configFingerprint,
      });
      await coreStore.transitionRunState({
        runId: staleRunId,
        attempt: 1,
        fromStates: ["admitted", "running"],
        nextState: "cancelled",
        failureCode: "core_cancelled",
      });
      await journal.accept({
        thread_id: threadId,
        run_id: staleRunId,
        owner_user_id: TEST_ACTOR.id,
        bot_id: TEST_BOT_ID,
        session_id: oldBinding?.sessionId ?? "sess-old",
        binding_revision: oldBinding?.revision ?? 1,
        generation: "gen-1",
        baseline: 0,
        input: makeUserInput(threadId, staleRunId, "旧分支输入", staleUserId),
        initiator: PERSON_INITIATOR,
        request_id: staleUserId,
      });
      await journal.stop(threadId, staleRunId);

      // 真实执行 truncateThread 推进截断水位并使旧 binding 失效（同时模拟旧 DSH 日志仍停留在 projecting 以触发恢复重入门禁）。
      const truncated = await truncateThread(db, {
        threadId,
        ownerUserId: TEST_ACTOR.id,
        fromMessageId: userMsg1,
        mode: "edit",
      });
      expect(truncated.removed.includes(userMsg1)).toBe(true);
      await journal.status(threadId, staleRunId, "projecting");

      mockClient = createInMemoryDshHostClient({
        sessionId: oldBinding?.sessionId ?? "sess-old",
        runId: staleRunId,
        events: [],
      });
      sharedDshClientPool.release(endpoint, mockClient);

      const dshAgent = new DshRuntimeAgent({
        botId: TEST_BOT_ID,
        binding: {
          toolGatewayUrl: "http://127.0.0.1:0",
          readRun: readRunScope,
          targetFor: async () => ({
            id: "dsh:local",
            ownerUserId: TEST_ACTOR.id,
            connectionFile: connFile,
          }),
          bindings,
          gateway: createFakeGateway(),
          journal,
          coreSessionLedger: coreLedger,
          coreStore,
          revisionFor: (tid) => readTruncationFloor(tid),
        },
        signRun: signRunScope,
        tools: [],
        prompt: () => "cleanroom-system-prompt",
        connection: {
          provider: "openai",
          baseUrl: "http://127.0.0.1:0/v1",
          apiKey: "k",
          model: "gpt-test",
        },
        modelInfo: async () => ({
          contextWindow: 128_000,
          maxOutputTokens: 4096,
        }),
        fallbacks: async () => [],
        coreAttempt: 1,
        coreSessionLedger: coreLedger,
        coreStore,
        coreConfigFingerprint: configFingerprint,
      });

      const emitted = await firstValueFrom(
        dshAgent
          .run(makeUserInput(threadId, staleRunId, "旧分支输入", staleUserId))
          .pipe(toArray()),
      );
      const errEv = emitted.find((e) => e.type === EventType.RUN_ERROR) as
        | (BaseEvent & { message?: string })
        | undefined;
      expect(errEv?.message).toBe(CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE);
      expect((await journal.get(threadId, staleRunId))?.status).toBe(
        "interrupted",
      );
    } finally {
      await sharedDshClientPool.invalidate(mockClient);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[Catch C & Completed-Pin Gates] transient DSH disconnect keeps pin='running' for clean recovery, while completed pins never misreport edit or regress to failed", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-dsh-gates-"));
    const connFile = join(tempDir, "connection.json");
    const endpoint = `http://127.0.0.1:19878/?token=${randomUUID()}`;
    writeFileSync(
      connFile,
      JSON.stringify({ endpoint, ownerUserId: TEST_ACTOR.id }),
      "utf8",
    );
    let mockClient: DshHostClient | undefined;
    try {
      // 1. 暗坑 C：DSH 探活短暂失败（dshSettled=false，journal='observing'），pin 必须保持 'running' 而非 'failed'！
      const threadC = `th-catch-c-${randomUUID()}`;
      const runC = `run-catch-c-${randomUUID()}`;
      const userC = `msg-u-c-${randomUUID()}`;
      await seedThread(threadC);
      await coreStore.pinRun({
        runId: runC,
        threadId: threadC,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        canonicalTarget: "native:dsh",
        instanceId: null,
        configFingerprint,
      });
      const bindingC = await bindings.getOrCreate({
        threadId: threadC,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        runtimeId: "dsh:local",
        revision: 1,
      });
      await journal.accept({
        thread_id: threadC,
        run_id: runC,
        owner_user_id: TEST_ACTOR.id,
        bot_id: TEST_BOT_ID,
        session_id: bindingC.sessionId,
        binding_revision: bindingC.revision,
        generation: "gen-1",
        baseline: 0,
        input: makeUserInput(threadC, runC, "断连测试", userC),
        initiator: PERSON_INITIATOR,
        request_id: userC,
      });

      // 注入在 receipt 确认（promptSubmitted=true、进入 observing）之后于终态补拉 eventsAfter 瞬断、且 catch 探活也不可达的 client。
      let eventsAfterCalls = 0;
      const failingClient = createInMemoryDshHostClient({
        sessionId: bindingC.sessionId,
        runId: runC,
        events: [],
        sessionActive: true,
        failHealthOnCatchProbe: true,
      });
      const origEventsAfter = failingClient.eventsAfter.bind(failingClient);
      (
        failingClient as unknown as {
          eventsAfter: typeof failingClient.eventsAfter;
        }
      ).eventsAfter = async (...args) => {
        eventsAfterCalls += 1;
        // 第 1 次是 baseline (-1..0)，放行以进入 observing 并完成 receipt；第 2 次终态补拉抛瞬断错误。
        if (eventsAfterCalls >= 2) {
          throw new Error("transient socket reset during observing");
        }
        return origEventsAfter(...args);
      };
      mockClient = failingClient;
      sharedDshClientPool.release(endpoint, failingClient);

      const makeRealDsh = () =>
        new DshRuntimeAgent({
          botId: TEST_BOT_ID,
          binding: {
            toolGatewayUrl: "http://127.0.0.1:0",
            readRun: readRunScope,
            targetFor: async () => ({
              id: "dsh:local",
              ownerUserId: TEST_ACTOR.id,
              connectionFile: connFile,
            }),
            bindings,
            gateway: createFakeGateway(),
            journal,
            coreSessionLedger: coreLedger,
            coreStore,
            revisionFor: (tid) => readTruncationFloor(tid),
          },
          signRun: signRunScope,
          tools: [],
          prompt: () => "cleanroom-system-prompt",
          connection: {
            provider: "openai",
            baseUrl: "http://127.0.0.1:0/v1",
            apiKey: "k",
            model: "gpt-test",
          },
          modelInfo: async () => ({
            contextWindow: 128_000,
            maxOutputTokens: 4096,
          }),
          fallbacks: async () => [],
          coreAttempt: 1,
          coreSessionLedger: coreLedger,
          coreStore,
          coreConfigFingerprint: configFingerprint,
        });

      await firstValueFrom(
        makeRealDsh()
          .run(makeUserInput(threadC, runC, "断连测试", userC))
          .pipe(toArray()),
      );
      expect((await coreStore.getRunBinding(runC))?.state).toBe("running");

      // 2. completed + !canonicallyCommitted：fail-closed 报错但不误报编辑，且绝不把 completed 倒退为 failed！
      await coreStore.transitionRunState({
        runId: runC,
        attempt: 1,
        fromStates: ["admitted", "running"],
        nextState: "completed",
      });
      await sharedDshClientPool.invalidate(mockClient);
      mockClient = createInMemoryDshHostClient({
        sessionId: bindingC.sessionId,
        runId: runC,
        events: [],
      });
      sharedDshClientPool.release(endpoint, mockClient);

      const unverifiedEvents = await firstValueFrom(
        makeRealDsh()
          .run(makeUserInput(threadC, runC, "断连测试", userC))
          .pipe(toArray()),
      );
      const unverifiedErr = unverifiedEvents.find(
        (e) => e.type === EventType.RUN_ERROR,
      ) as (BaseEvent & { message?: string }) | undefined;
      expect(unverifiedErr?.message).toBe(STALE_COMPLETED_RUN_ERROR_MESSAGE);
      expect((await coreStore.getRunBinding(runC))?.state).toBe("completed");

      // 3. completed + canonicallyCommitted：静默幂等结算为 settled，零 RUN_ERROR。
      await db.$client.unsafe(
        "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'finished') ON CONFLICT (thread_id, run_id) DO UPDATE SET status='finished'",
        [threadC, runC],
      );
      await db.$client.unsafe(
        "INSERT INTO chisabot_local_events(thread_id, run_id, event) VALUES($1, $2, $3::text::jsonb)",
        [threadC, runC, JSON.stringify({ type: EventType.RUN_FINISHED })],
      );
      await journal.status(threadC, runC, "projecting");
      await sharedDshClientPool.invalidate(mockClient);
      mockClient = createInMemoryDshHostClient({
        sessionId: bindingC.sessionId,
        runId: runC,
        events: [],
      });
      sharedDshClientPool.release(endpoint, mockClient);

      const quietEvents = await firstValueFrom(
        makeRealDsh()
          .run(makeUserInput(threadC, runC, "断连测试", userC))
          .pipe(toArray()),
      );
      expect(quietEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(
        false,
      );
      expect(quietEvents.some((e) => e.type === EventType.RUN_FINISHED)).toBe(
        true,
      );
      expect((await journal.get(threadC, runC))?.status).toBe("settled");
      expect((await coreStore.getRunBinding(runC))?.state).toBe("completed");
    } finally {
      await sharedDshClientPool.invalidate(mockClient);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[Self-Healing & Crash-Window Idempotency] reconcileCorruptedCompletedRuns repairs corrupted threads, preserves genuine edit errors, and reconcileSettled converges finished+projecting", async () => {
    const corruptedThread = `th-corrupt-${randomUUID()}`;
    const corruptedRun = `run-corrupt-${randomUUID()}`;
    const genuineThread = `th-genuine-${randomUUID()}`;
    const genuineRun = `run-genuine-${randomUUID()}`;
    const crashThread = `th-crash-${randomUUID()}`;
    const crashRun = `run-crash-${randomUUID()}`;
    await seedThread(corruptedThread);
    await seedThread(genuineThread);
    await seedThread(crashThread);

    // 1. 构造与用户截图完全同构的存量损坏记录（已完成 RUN_FINISHED 后被追加伪造编辑报错）。
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'error')",
      [corruptedThread, corruptedRun],
    );
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_events(thread_id, run_id, event) VALUES($1, $2, $3::text::jsonb), ($1, $2, $4::text::jsonb), ($1, $2, $5::text::jsonb)",
      [
        corruptedThread,
        corruptedRun,
        JSON.stringify({ type: EventType.RUN_STARTED }),
        JSON.stringify({ type: EventType.RUN_FINISHED }),
        JSON.stringify({
          type: EventType.RUN_ERROR,
          code: "DSH_RUNTIME_ERROR",
          message: CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
        }),
      ],
    );
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET snapshot_sequence = (SELECT max(sequence) FROM chisabot_local_events WHERE thread_id=$1) WHERE id=$1",
      [corruptedThread],
    );
    await journal.accept({
      thread_id: corruptedThread,
      run_id: corruptedRun,
      owner_user_id: TEST_ACTOR.id,
      bot_id: TEST_BOT_ID,
      session_id: `sess-${randomUUID()}`,
      binding_revision: 1,
      generation: "gen-1",
      baseline: 0,
      input: makeUserInput(corruptedThread, corruptedRun, "hi"),
      initiator: PERSON_INITIATOR,
      request_id: "req-corrupt",
    });
    await journal.status(corruptedThread, corruptedRun, "interrupted");
    await coreStore.pinRun({
      runId: corruptedRun,
      threadId: corruptedThread,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      instanceId: null,
      configFingerprint,
    });
    await coreStore.transitionRunState({
      runId: corruptedRun,
      attempt: 1,
      nextState: "failed",
      failureCode: "core_dsh_unavailable",
    });

    // 2. 对照组：真实未完成编辑拦截（无 RUN_FINISHED），严禁被误删！
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'error')",
      [genuineThread, genuineRun],
    );
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_events(thread_id, run_id, event) VALUES($1, $2, $3::text::jsonb), ($1, $2, $4::text::jsonb)",
      [
        genuineThread,
        genuineRun,
        JSON.stringify({ type: EventType.RUN_STARTED }),
        JSON.stringify({
          type: EventType.RUN_ERROR,
          code: "DSH_RUNTIME_ERROR",
          message: CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
        }),
      ],
    );

    // 3. 崩溃窗口滞留：local_runs='finished' + RUN_FINISHED，但 chisabot_dsh_runs='projecting'。
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'finished')",
      [crashThread, crashRun],
    );
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_events(thread_id, run_id, event) VALUES($1, $2, $3::text::jsonb)",
      [crashThread, crashRun, JSON.stringify({ type: EventType.RUN_FINISHED })],
    );
    await journal.accept({
      thread_id: crashThread,
      run_id: crashRun,
      owner_user_id: TEST_ACTOR.id,
      bot_id: TEST_BOT_ID,
      session_id: `sess-${randomUUID()}`,
      binding_revision: 1,
      generation: "gen-1",
      baseline: 0,
      input: makeUserInput(crashThread, crashRun, "crash"),
      initiator: PERSON_INITIATOR,
      request_id: "req-crash",
    });
    await journal.status(crashThread, crashRun, "projecting");

    const healed = await journal.reconcileCorruptedCompletedRuns();
    expect(healed).toEqual({
      repaired: 1,
      removedEvents: 1,
      restoredBindings: 1,
    });
    const settled = await journal.reconcileSettled();
    expect(settled.settled).toBe(1);

    const [repairedLocal] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [corruptedThread, corruptedRun],
    );
    expect(repairedLocal?.status).toBe("finished");
    expect((await journal.get(corruptedThread, corruptedRun))?.status).toBe(
      "settled",
    );
    expect((await coreStore.getRunBinding(corruptedRun))?.state).toBe(
      "completed",
    );

    const [genuineLocal] = await db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [genuineThread, genuineRun],
    );
    expect(genuineLocal?.status).toBe("error");
    expect((await journal.get(crashThread, crashRun))?.status).toBe("settled");

    // 即使直接调用 runner.run({ recover: true }) 重击 finished 回合，也必须幂等收敛不重开。
    await journal.status(crashThread, crashRun, "projecting");
    let directRuns = 0;
    class NeverRunAgent extends AbstractAgent {
      override clone(): NeverRunAgent {
        return new NeverRunAgent();
      }
      run(): Observable<BaseEvent> {
        directRuns += 1;
        return new Observable((s) => s.complete());
      }
    }
    await firstValueFrom(
      backend.runner
        .run({
          threadId: crashThread,
          agent: new NeverRunAgent(),
          input: makeUserInput(crashThread, crashRun, "crash"),
          recover: true,
          join: false,
        })
        .pipe(toArray()),
    );
    expect(directRuns).toBe(0);
    expect((await journal.get(crashThread, crashRun))?.status).toBe("settled");
  });

  test("[CoreRoutedAgent Async Races & Bare DB] delayed acknowledgesStop past STOP_GRACE_MS, async unsubscribe zero-orphan, and missing chisabot_dsh_runs table no-op", async () => {
    // 1. 异步 buildDshAgent 挂起期间退订，绝不产生孤儿内层订阅。
    const orphanThread = `th-orphan-${randomUUID()}`;
    const orphanRun = `run-orphan-${randomUUID()}`;
    await seedThread(orphanThread);
    let innerBuilt = false;
    let notifyEnteredBuild!: () => void;
    const enteredBuild = new Promise<void>((r) => {
      notifyEnteredBuild = r;
    });
    const asyncAgent = buildRoutedProtocolAgent({
      replyText: "不该执行",
      buildDelayMs: 60,
      onEnterBuild: notifyEnteredBuild,
      onInnerBuilt: () => {
        innerBuilt = true;
      },
    });
    await pinDshTurn(asyncAgent, orphanThread, orphanRun);
    const sub = asyncAgent
      .run(makeUserInput(orphanThread, orphanRun, "进入 buildDshAgent 后退订"))
      .subscribe();
    await enteredBuild;
    sub.unsubscribe();
    await new Promise((r) => setTimeout(r, 90));
    expect(innerBuilt).toBe(true);
    expect(await journal.get(orphanThread, orphanRun)).toBeUndefined();

    // 2. 延迟解析内层 DSH 越过 STOP_GRACE_MS (1500ms)：segmentWork 启动时内层尚未解析（agentAcknowledgesStop=false），
    //    随后内层进入 observing 再触发 Stop，到期动态复核 agentAcknowledgesStop=true 防止提前 detach 并正常结算。
    const stopThread = `th-delay-stop-${randomUUID()}`;
    const stopRun = `run-delay-stop-${randomUUID()}`;
    await seedThread(stopThread);
    let notifyObserving!: () => void;
    const enteredObserving = new Promise<void>((r) => {
      notifyObserving = r;
    });
    const slowAgent = buildRoutedProtocolAgent({
      replyText: "",
      mode: "settle_on_abort_after_delay",
      buildDelayMs: 80,
      abortSettleDelayMs: 1700,
      partialReadyResolve: notifyObserving,
    });
    await pinDshTurn(slowAgent, stopThread, stopRun);
    const slowStream = firstValueFrom(
      backend.runner
        .run({
          threadId: stopThread,
          agent: slowAgent,
          input: makeUserInput(stopThread, stopRun, "慢停机确认"),
        })
        .pipe(toArray()),
    );
    await enteredObserving;
    await backend.runner.stop({ threadId: stopThread, runId: stopRun });
    await slowStream;
    expect((await journal.get(stopThread, stopRun))?.status).toBe("settled");

    // 3. 裸库缺少 chisabot_dsh_runs 表时 reconcile 辅助函数安全返回 0。
    const bareDb = await createDatabaseAsync("pglite://memory");
    try {
      const bareJournal = createDshRunJournal(bareDb);
      expect(await bareJournal.reconcileSettled()).toEqual({ settled: 0 });
      expect(await bareJournal.reconcileCorruptedCompletedRuns()).toEqual({
        repaired: 0,
        removedEvents: 0,
        restoredBindings: 0,
      });
    } finally {
      await bareDb.$client.close?.();
    }
  }, 30_000);

  test("[Layer 5 Runtime Invariants] assertSettlementInvariant throws SettlementInvariantError in throw mode and returns fail-closed plan with structured alert in fail_closed mode", () => {
    const uncommittedInput = {
      stopIntent: "user_stop" as const,
      projection: {
        kind: "uncommitted" as const,
        reason: "persistence_error" as const,
      },
      executionFailed: true,
      settlement: {
        kind: "persistent_kernel" as const,
        kernel: "dsh" as const,
        acknowledgesStop: true,
        settled: true,
      },
    };
    const illegalPlan = {
      localRunStatus: "stopped" as const,
      settleDshJournal: true,
      markDshStopRequested: false,
      inboxOutcome: "stopped" as const,
      commandStatus: "stopped" as const,
      allowFrontendRelay: false,
      fireOnRunCommitted: false,
      allowLateStopLocalOverride: true,
    };

    expect(() =>
      assertSettlementInvariant(
        uncommittedInput,
        illegalPlan,
        { threadId: "th-inv", runId: "run-inv" },
        { mode: "throw" },
      ),
    ).toThrow(SettlementInvariantError);

    const alerts: Record<string, unknown>[] = [];
    const safePlan = assertSettlementInvariant(
      uncommittedInput,
      illegalPlan,
      { threadId: "th-inv", runId: "run-inv" },
      {
        mode: "fail_closed",
        onViolation: (payload) => alerts.push(payload),
      },
    );
    expect(alerts.length).toBe(1);
    expect(alerts[0]?.type).toBe("dsh-settlement-invariant-violation");
    expect(alerts[0]?.code).toBe(
      "TERMINAL_STATUS_WITHOUT_COMMITTED_PROJECTION",
    );
    expect(safePlan).toEqual({
      localRunStatus: "error",
      settleDshJournal: false,
      markDshStopRequested: true,
      inboxOutcome: "stopped",
      commandStatus: "failed",
      allowFrontendRelay: false,
      fireOnRunCommitted: false,
      allowLateStopLocalOverride: false,
    });
  });

  test("[P1 Recovery Transient Disconnect] recoverConversations preserves pending DSH run across a transient host connect failure with 0 DSH_RUNTIME_ERROR and converges on the second sweep", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-dsh-transient-"));
    const connFile = join(tempDir, "connection.json");
    const endpoint = `http://127.0.0.1:19879/?token=${randomUUID()}`;
    writeFileSync(
      connFile,
      JSON.stringify({ endpoint, ownerUserId: TEST_ACTOR.id }),
      "utf8",
    );
    let pooledClient: DshHostClient | undefined;
    try {
      const threadId = `th-transient-rec-${randomUUID()}`;
      const runId = `run-transient-rec-${randomUUID()}`;
      const userMsgId = `msg-u-transient-${randomUUID()}`;
      const replyText = "第二次扫盘连接恢复后成功收敛的持久回复";
      const runInput = makeUserInput(
        threadId,
        runId,
        "断连重试测试",
        userMsgId,
      );

      await seedThread(threadId);
      await coreStore.pinRun({
        runId,
        threadId,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        canonicalTarget: "native:dsh",
        instanceId: null,
        configFingerprint,
      });
      await coreStore.transitionRunState({
        runId,
        attempt: 1,
        fromStates: ["admitted"],
        nextState: "running",
      });
      const binding = await bindings.getOrCreate({
        threadId,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        runtimeId: "dsh:local",
        revision: 1,
      });
      await journal.accept({
        thread_id: threadId,
        run_id: runId,
        owner_user_id: TEST_ACTOR.id,
        bot_id: TEST_BOT_ID,
        session_id: binding.sessionId,
        binding_revision: binding.revision,
        generation: "gen-1",
        baseline: 0,
        input: runInput,
        initiator: PERSON_INITIATOR,
        request_id: userMsgId,
      });
      await journal.status(threadId, runId, "observing");

      // Sweep 1：注入 1 次短暂 DSH Host 连接失败（acquireVerifiedDshHost() 内 health() 立即抛错）。
      const unavailableClient = {
        lastHealth: undefined,
        health: async () => {
          throw new Error("ECONNREFUSED: transient DSH host unavailable");
        },
        close: async () => {},
      } as unknown as DshHostClient;
      pooledClient = unavailableClient;
      sharedDshClientPool.release(endpoint, unavailableClient);

      const buildRealDshAgent = () =>
        new DshRuntimeAgent({
          botId: TEST_BOT_ID,
          binding: {
            toolGatewayUrl: "http://127.0.0.1:0",
            readRun: readRunScope,
            targetFor: async () => ({
              id: "dsh:local",
              ownerUserId: TEST_ACTOR.id,
              connectionFile: connFile,
            }),
            bindings,
            gateway: createFakeGateway(),
            journal,
            coreSessionLedger: coreLedger,
            coreStore,
            revisionFor: (tid) => readTruncationFloor(tid),
          },
          signRun: signRunScope,
          tools: [],
          prompt: () => "cleanroom-system-prompt",
          connection: {
            provider: "openai",
            baseUrl: "http://127.0.0.1:0/v1",
            apiKey: "k",
            model: "gpt-test",
          },
          modelInfo: async () => ({
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            supportsImages: false,
          }),
          fallbacks: async () => [],
          coreAttempt: 1,
          coreSessionLedger: coreLedger,
          coreStore,
          coreConfigFingerprint: configFingerprint,
        });

      await recoverConversations({
        backend,
        journal,
        coreStore,
        buildAgentFor: async () => buildRealDshAgent(),
      });

      // 等待第 1 轮恢复结束释放线程租约（chisabot_local_runs='error' 且不再活跃）。
      const sweep1Deadline = Date.now() + 5_000;
      while (Date.now() < sweep1Deadline) {
        const [localRow] = await db.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, runId],
        );
        if (
          localRow?.status === "error" &&
          !backend.control.isActive(threadId)
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // 断言第 1 轮后：chisabot_dsh_runs 保持可恢复、pending().length === 1、0 条 DSH_RUNTIME_ERROR、run_core_bindings 未标 failed。
      expect((await journal.get(threadId, runId))?.status).toBe("observing");
      const pendingAfterSweep1 = (await journal.pending()).filter(
        (r) => r.run_id === runId,
      );
      expect(pendingAfterSweep1).toHaveLength(1);
      const dshErrorsAfterSweep1 = await db.$client.unsafe<{ c: number }[]>(
        `SELECT count(*)::int AS c FROM chisabot_local_events
         WHERE thread_id=$1 AND run_id=$2
           AND event->>'type'='RUN_ERROR'
           AND event->>'code'='DSH_RUNTIME_ERROR'`,
        [threadId, runId],
      );
      expect(dshErrorsAfterSweep1[0]?.c).toBe(0);
      const allRunErrorsAfterSweep1 = await db.$client.unsafe<{ c: number }[]>(
        `SELECT count(*)::int AS c FROM chisabot_local_events
         WHERE thread_id=$1 AND run_id=$2
           AND event->>'type'='RUN_ERROR'`,
        [threadId, runId],
      );
      expect(allRunErrorsAfterSweep1[0]?.c).toBe(0);
      expect((await coreStore.getRunBinding(runId))?.state).toBe("running");

      // Sweep 2：DSH Host 恢复在线，再次扫盘应成功重放并收敛至 settled + finished + completed。
      const healthyClient = createInMemoryDshHostClient({
        sessionId: binding.sessionId,
        runId,
        events: [
          {
            seq: 1,
            type: "user/message",
            data: { source: { kind: "rpc", rpcId: userMsgId } },
          } as unknown as DshEvent,
          {
            seq: 2,
            type: "assistant/message",
            data: {
              turn: 1,
              step: 1,
              message: { content: [{ type: "text", text: replyText }] },
            },
          } as unknown as DshEvent,
          {
            seq: 3,
            type: "turn/end",
            data: { turn: 1, reason: { kind: "completed" } },
          } as unknown as DshEvent,
        ],
      });
      pooledClient = healthyClient;
      sharedDshClientPool.release(endpoint, healthyClient);

      await recoverConversations({
        backend,
        journal,
        coreStore,
        buildAgentFor: async () => buildRealDshAgent(),
      });

      expect(await waitUntilJournalNotActive(threadId, runId)).toBe("settled");
      const [localAfterSweep2] = await db.$client.unsafe<{ status: string }[]>(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [threadId, runId],
      );
      expect(localAfterSweep2?.status).toBe("finished");
      expect(
        (await journal.pending()).filter((r) => r.run_id === runId),
      ).toHaveLength(0);
      const dshErrorsAfterSweep2 = await db.$client.unsafe<{ c: number }[]>(
        `SELECT count(*)::int AS c FROM chisabot_local_events
         WHERE thread_id=$1 AND run_id=$2
           AND event->>'type'='RUN_ERROR'
           AND event->>'code'='DSH_RUNTIME_ERROR'`,
        [threadId, runId],
      );
      expect(dshErrorsAfterSweep2[0]?.c).toBe(0);
      expect((await coreStore.getRunBinding(runId))?.state).not.toBe("failed");
      const [threadAfterSweep2] = await db.$client.unsafe<
        { messages: Message[] }[]
      >("SELECT messages FROM chisabot_local_threads WHERE id=$1", [threadId]);
      expect(
        threadAfterSweep2?.messages.some(
          (m) => m.role === "assistant" && m.content === replyText,
        ),
      ).toBe(true);
    } finally {
      await sharedDshClientPool.invalidate(pooledClient);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[Non-Edit Terminated Recovery] cancelled (!stop_requested) and failed pins converge as non-edit interruption without misreporting edited conversation", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "chisabot-dsh-non-edit-"));
    const connFile = join(tempDir, "connection.json");
    const endpoint = `http://127.0.0.1:19880/?token=${randomUUID()}`;
    writeFileSync(
      connFile,
      JSON.stringify({ endpoint, ownerUserId: TEST_ACTOR.id }),
      "utf8",
    );
    let mockClient: DshHostClient | undefined;
    try {
      const makeRealDsh = () =>
        new DshRuntimeAgent({
          botId: TEST_BOT_ID,
          binding: {
            toolGatewayUrl: "http://127.0.0.1:0",
            readRun: readRunScope,
            targetFor: async () => ({
              id: "dsh:local",
              ownerUserId: TEST_ACTOR.id,
              connectionFile: connFile,
            }),
            bindings,
            gateway: createFakeGateway(),
            journal,
            coreSessionLedger: coreLedger,
            coreStore,
            revisionFor: (tid) => readTruncationFloor(tid),
          },
          signRun: signRunScope,
          tools: [],
          prompt: () => "cleanroom-system-prompt",
          connection: {
            provider: "openai",
            baseUrl: "http://127.0.0.1:0/v1",
            apiKey: "k",
            model: "gpt-test",
          },
          modelInfo: async () => ({
            contextWindow: 128_000,
            maxOutputTokens: 4096,
            supportsImages: false,
          }),
          fallbacks: async () => [],
          coreAttempt: 1,
          coreSessionLedger: coreLedger,
          coreStore,
          coreConfigFingerprint: configFingerprint,
        });

      for (const pinState of ["cancelled", "failed"] as const) {
        const threadId = `th-non-edit-${pinState}-${randomUUID()}`;
        const runId = `run-non-edit-${pinState}-${randomUUID()}`;
        const userId = `msg-u-${pinState}-${randomUUID()}`;
        const runInput = makeUserInput(
          threadId,
          runId,
          "异常中止恢复测试",
          userId,
        );
        await seedThread(threadId);
        await db.$client.unsafe(
          "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'error')",
          [threadId, runId],
        );
        await coreStore.pinRun({
          runId,
          threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          canonicalTarget: "native:dsh",
          instanceId: null,
          configFingerprint,
        });
        await coreStore.transitionRunState({
          runId,
          attempt: 1,
          fromStates: ["admitted"],
          nextState: pinState,
          failureCode:
            pinState === "cancelled"
              ? "core_cancelled"
              : "core_dsh_unavailable",
        });
        const binding = await bindings.getOrCreate({
          threadId,
          ownerUserId: TEST_ACTOR.id,
          botId: TEST_BOT_ID,
          runtimeId: "dsh:local",
          revision: 1,
        });
        await journal.accept({
          thread_id: threadId,
          run_id: runId,
          owner_user_id: TEST_ACTOR.id,
          bot_id: TEST_BOT_ID,
          session_id: binding.sessionId,
          binding_revision: binding.revision,
          generation: "gen-1",
          baseline: 0,
          input: runInput,
          initiator: PERSON_INITIATOR,
          request_id: userId,
        });
        // 模拟 guarded() 持久化异常中止（stop_requested=false, pin='cancelled'）或 DSH 失败后快照写库失败（pin='failed'）。
        await journal.status(threadId, runId, "projecting");

        await sharedDshClientPool.invalidate(mockClient);
        mockClient = createInMemoryDshHostClient({
          sessionId: binding.sessionId,
          runId,
          events: [],
        });
        sharedDshClientPool.release(endpoint, mockClient);

        await recoverConversations({
          backend,
          journal,
          coreStore,
          buildAgentFor: async () => makeRealDsh(),
        });

        expect(await waitUntilJournalNotActive(threadId, runId)).toBe(
          "interrupted",
        );
        const [localRow] = await db.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
          [threadId, runId],
        );
        expect(localRow?.status).toBe("error");
        expect((await coreStore.getRunBinding(runId))?.state).toBe(pinState);

        const errEvents = await db.$client.unsafe<{ message: string | null }[]>(
          `SELECT event->>'message' AS message
           FROM chisabot_local_events
           WHERE thread_id=$1 AND run_id=$2 AND event->>'type'='RUN_ERROR'`,
          [threadId, runId],
        );
        expect(errEvents.length).toBeGreaterThanOrEqual(1);
        expect(
          errEvents.some(
            (e) => e.message === ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
          ),
        ).toBe(true);
        expect(
          errEvents.some(
            (e) => e.message === CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
          ),
        ).toBe(false);
      }

      // 端到端 guarded() 路径：流式写事件触发 PG 持久化异常 -> guarded() 调用 agent.abortRun() 而不置 stop_requested ->
      // 保留 Committed-Before-Terminal（local='error', journal='projecting', stop_requested=false, pin='cancelled'）->
      // 下轮 recoverConversations 走 fail_closed_terminated 收敛，绝不误报「这段对话已被编辑」。
      const guardedThread = `th-guarded-abort-${randomUUID()}`;
      const guardedRun = `run-guarded-abort-${randomUUID()}`;
      const guardedUserId = `msg-u-guarded-${randomUUID()}`;
      await seedThread(guardedThread);
      const guardedBinding = await bindings.getOrCreate({
        threadId: guardedThread,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        runtimeId: "dsh:local",
        revision: 1,
      });
      await coreStore.pinRun({
        runId: guardedRun,
        threadId: guardedThread,
        ownerUserId: TEST_ACTOR.id,
        botId: TEST_BOT_ID,
        canonicalTarget: "native:dsh",
        instanceId: null,
        configFingerprint,
      });
      await coreStore.transitionRunState({
        runId: guardedRun,
        attempt: 1,
        fromStates: ["admitted"],
        nextState: "running",
      });
      await journal.accept({
        thread_id: guardedThread,
        run_id: guardedRun,
        owner_user_id: TEST_ACTOR.id,
        bot_id: TEST_BOT_ID,
        session_id: guardedBinding.sessionId,
        binding_revision: guardedBinding.revision,
        generation: "gen-1",
        baseline: 0,
        input: makeUserInput(
          guardedThread,
          guardedRun,
          "持久化异常中止测试",
          guardedUserId,
        ),
        initiator: PERSON_INITIATOR,
        request_id: guardedUserId,
      });
      await journal.status(guardedThread, guardedRun, "observing");

      const triggerFn = `fail_guarded_evt_${randomUUID().replace(/-/g, "")}`;
      await db.$client.unsafe(`
        CREATE OR REPLACE FUNCTION ${triggerFn}() RETURNS trigger AS $$
        BEGIN
          IF NEW.thread_id = '${guardedThread}' AND NEW.event->>'type' = 'TEXT_MESSAGE_START' THEN
            RAISE EXCEPTION 'simulated stream append persistence failure';
          END IF;
          RETURN NEW;
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER ${triggerFn}_trg
          BEFORE INSERT ON chisabot_local_events
          FOR EACH ROW EXECUTE FUNCTION ${triggerFn}();
      `);

      class GuardedAbortDshAgent
        extends AbstractAgent
        implements ExecutionSettlementParticipant
      {
        private settled = false;
        private resolveAbort?: () => void;
        readonly [EXECUTION_SETTLEMENT_PROTOCOL] =
          (): ExecutionSettlementSnapshot => ({
            kind: "persistent_kernel",
            kernel: "dsh",
            acknowledgesStop: true,
            settled: this.settled,
          });
        override clone(): GuardedAbortDshAgent {
          return new GuardedAbortDshAgent();
        }
        override abortRun(): void {
          this.resolveAbort?.();
          super.abortRun();
        }
        override run(runInput: RunAgentInput): Observable<BaseEvent> {
          return new Observable<BaseEvent>((sub) => {
            void (async () => {
              const aborted = new Promise<void>((resolve) => {
                this.resolveAbort = resolve;
              });
              const msgId = `${runInput.runId}:assistant`;
              sub.next({
                type: EventType.RUN_STARTED,
                threadId: runInput.threadId,
                runId: runInput.runId,
              } as BaseEvent);
              sub.next({
                type: EventType.TEXT_MESSAGE_START,
                messageId: msgId,
                role: "assistant",
              } as BaseEvent);
              // 等待 guarded() 捕获持久化异常并调用 agent.abortRun()。
              await aborted;
              this.settled = true;
              await journal.status(
                runInput.threadId,
                runInput.runId,
                "projecting",
              );
              await coreStore.transitionRunState({
                runId: runInput.runId,
                attempt: 1,
                fromStates: [
                  "admitted",
                  "running",
                  "awaiting_input",
                  "stopping",
                ],
                nextState: "cancelled",
                failureCode: "core_cancelled",
              });
              sub.next({
                type: EventType.RUN_ERROR,
                code: "DSH_RUN_CANCELLED",
                message: "用户已停止这一轮。",
              } as BaseEvent);
              sub.complete();
            })().catch((e) => sub.error(e));
            return () => {};
          });
        }
      }

      try {
        await expect(
          firstValueFrom(
            backend.runner
              .run({
                threadId: guardedThread,
                agent: new GuardedAbortDshAgent(),
                input: makeUserInput(
                  guardedThread,
                  guardedRun,
                  "持久化异常中止测试",
                  guardedUserId,
                ),
              })
              .pipe(toArray()),
          ),
        ).rejects.toThrow();
      } finally {
        await db.$client.unsafe(
          `DROP TRIGGER IF EXISTS ${triggerFn}_trg ON chisabot_local_events; DROP FUNCTION IF EXISTS ${triggerFn}();`,
        );
      }

      // 核验 Committed-Before-Terminal：local='error', journal='projecting', stop_requested=false, pin='cancelled'。
      const [guardedLocalBefore] = await db.$client.unsafe<
        { status: string }[]
      >(
        "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
        [guardedThread, guardedRun],
      );
      expect(guardedLocalBefore?.status).toBe("error");
      const guardedJournalBefore = await journal.get(guardedThread, guardedRun);
      expect(guardedJournalBefore?.status).toBe("projecting");
      expect(guardedJournalBefore?.stop_requested).toBe(false);
      expect((await coreStore.getRunBinding(guardedRun))?.state).toBe(
        "cancelled",
      );

      // 下一轮 15s 恢复扫盘：必须以非编辑文案收敛为 interrupted，绝不误报「这段对话已被编辑」。
      await sharedDshClientPool.invalidate(mockClient);
      mockClient = createInMemoryDshHostClient({
        sessionId: guardedBinding.sessionId,
        runId: guardedRun,
        events: [],
      });
      sharedDshClientPool.release(endpoint, mockClient);

      await recoverConversations({
        backend,
        journal,
        coreStore,
        buildAgentFor: async () => makeRealDsh(),
      });

      expect(await waitUntilJournalNotActive(guardedThread, guardedRun)).toBe(
        "interrupted",
      );
      const guardedErrEvents = await db.$client.unsafe<
        { message: string | null }[]
      >(
        `SELECT event->>'message' AS message
         FROM chisabot_local_events
         WHERE thread_id=$1 AND run_id=$2 AND event->>'type'='RUN_ERROR'`,
        [guardedThread, guardedRun],
      );
      expect(
        guardedErrEvents.some(
          (e) => e.message === ABORTED_OR_FAILED_RECOVERY_ERROR_MESSAGE,
        ),
      ).toBe(true);
      expect(
        guardedErrEvents.some(
          (e) => e.message === CORRUPTED_RECOVERY_EDITED_ERROR_MESSAGE,
        ),
      ).toBe(false);
    } finally {
      await sharedDshClientPool.invalidate(mockClient);
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("[System Message Isolation] middleware-injected role=system messages never leak into DshEventProjection or persisted thread messages", async () => {
    const userMsg: Message = {
      id: "msg-u-sys-1",
      role: "user",
      content: "你好啊星灵",
    };
    const memorySys: Message = {
      id: "chisabot:personal-memory",
      role: "system",
      content: "用户偏好简洁中文回复",
    };
    const answerFirstSys: Message = {
      id: "chisabot:answer-first",
      role: "system",
      content: "先给结论再展开",
    };
    const extraRuntimeSys: Message = {
      id: "standing-role:bot-1",
      role: "system",
      content: "You are Xingling.",
    };
    const assistantMsg: Message = {
      id: "msg-a-sys-1",
      role: "assistant",
      content: "你好，我在。有什么要处理的？",
    };

    // 1. DshEventProjection 源头不得把 initialMessages 中的 role=system 带入 snapshot。
    const emittedFromProjection: BaseEvent[] = [];
    const projection = new DshEventProjection(
      "sess-sys-filter",
      (ev) => emittedFromProjection.push(ev),
      [memorySys, answerFirstSys, extraRuntimeSys, userMsg],
    );
    expect(projection.snapshot().some((m) => m.role === "system")).toBe(false);
    expect(projection.snapshot().map((m) => m.id)).toEqual([userMsg.id]);

    // 2. prepareConversationMessages.project() 出口拦截所有非输入 role=system 快照回流。
    const prepared = prepareConversationMessages([], [userMsg], [userMsg]);
    const projected = prepared.project([
      memorySys,
      answerFirstSys,
      extraRuntimeSys,
      userMsg,
      assistantMsg,
    ]);
    expect(projected.some((m) => m.role === "system")).toBe(false);
    expect(projected.map((m) => m.id)).toEqual([userMsg.id, assistantMsg.id]);

    // 3. 端到端通过 PersonalMemoryMiddleware + MESSAGES_SNAPSHOT 经真实 PostgresAgentRunner 落库验证。
    const threadId = `th-sys-leak-${randomUUID()}`;
    const runId = `run-sys-leak-${randomUUID()}`;
    await seedThread(threadId);

    class SnapshotEchoAgent extends AbstractAgent {
      override run(input: RunAgentInput): Observable<BaseEvent> {
        return new Observable<BaseEvent>((subscriber) => {
          const reply: Message = {
            id: `${input.runId}:assistant`,
            role: "assistant",
            content: "收到，不泄漏 system 消息。",
          };
          subscriber.next({
            type: EventType.RUN_STARTED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          // 刻意把中间件注入的 input.messages（含 role=system）原样经 MESSAGES_SNAPSHOT 回传。
          subscriber.next({
            type: EventType.MESSAGES_SNAPSHOT,
            messages: [...input.messages, reply],
          } as BaseEvent);
          subscriber.next({
            type: EventType.RUN_FINISHED,
            threadId: input.threadId,
            runId: input.runId,
          } as BaseEvent);
          subscriber.complete();
        });
      }
    }

    const agent = new SnapshotEchoAgent();
    agent.use(
      new PersonalMemoryMiddleware(TEST_BOT_ID, async () => "核心记忆内容", {
        isGroupChat: false,
      }),
    );

    const stream = backend.runner.run({
      threadId,
      agent,
      input: makeUserInput(threadId, runId, "你好啊星灵", userMsg.id),
    });
    await firstValueFrom(stream.pipe(toArray()));

    const [row] = await db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    expect(row?.messages.some((m) => m.role === "system")).toBe(false);
    expect(row?.messages.some((m) => m.id === "chisabot:personal-memory")).toBe(
      false,
    );
    expect(row?.messages.some((m) => m.id === "chisabot:answer-first")).toBe(
      false,
    );
    expect(
      row?.messages.some(
        (m) =>
          m.role === "assistant" && m.content === "收到，不泄漏 system 消息。",
      ),
    ).toBe(true);
  });

  test("[Watermark Alignment] legacy threads containing persisted role=system rows still match canonical watermark and resume without watermark_mismatch", async () => {
    const threadId = `th-legacy-sys-wm-${randomUUID()}`;
    const run1 = `run-legacy-1-${randomUUID()}`;
    const run2 = `run-legacy-2-${randomUUID()}`;
    const u1: Message = { id: "m-u1", role: "user", content: "第一轮你好" };
    const a1: Message = {
      id: "m-a1",
      role: "assistant",
      content: "第一轮回复",
    };
    const u2: Message = { id: "m-u2", role: "user", content: "第二轮续聊" };
    const leakedMem: Message = {
      id: "chisabot:personal-memory",
      role: "system",
      content: "旧版本泄漏入库的记忆",
    };
    const leakedAnswerFirst: Message = {
      id: "chisabot:answer-first",
      role: "system",
      content: "旧版本泄漏入库的提示",
    };

    // 1. 纯函数水位口径校验：夹带/尾随 role=system 时与纯非 system 序列完全一致。
    const wmClean = computeCanonicalWatermark([u1, a1], 0);
    const wmWithSystem = computeCanonicalWatermark(
      [leakedMem, u1, a1, leakedAnswerFirst],
      0,
    );
    expect(wmWithSystem).toEqual(wmClean);
    expect(wmWithSystem.lastMessageId).toBe(a1.id);
    expect(wmWithSystem.messageCount).toBe(2);

    // 2. 真实 PG 账本续接验证：存量线程 messages 含历史泄漏的 role=system（甚至位于末尾）。
    await seedThread(threadId);
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, run1],
    );
    const turn1Prepared = await coreLedger.prepareSessionForTurn({
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: run1,
      attempt: 1,
      priorMessages: [],
      configFingerprint,
    });
    expect(turn1Prepared.decision.action).toBe("fresh");
    const rev1 = turn1Prepared.dshRevision;
    expect(rev1).not.toBeNull();

    await coreStore.pinRun({
      runId: run1,
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      instanceId: null,
      configFingerprint,
    });
    await coreStore.transitionRunState({
      runId: run1,
      attempt: 1,
      fromStates: ["admitted"],
      nextState: "running",
    });
    await coreLedger.stageRunCompletion({
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: run1,
      attempt: 1,
      externalSessionId: "sess-legacy-sys",
      dshRevision: rev1,
    });

    // 写入含历史泄漏 role=system（含尾部 system）的持久化线程快照与 finished run。
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = NULL WHERE id = $1",
      [threadId, JSON.stringify([u1, a1, leakedMem, leakedAnswerFirst])],
    );
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'finished')",
      [threadId, run1],
    );

    const promoted = await coreLedger.confirmRunCommitted({
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: run1,
      attempt: 1,
      configFingerprint,
    });
    expect(promoted).toBe(true);
    const promotedSession = await coreStore.getThreadSession({
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
    });
    expect(promotedSession?.watermark.lastMessageId).toBe(a1.id);
    expect(promotedSession?.watermark.messageCount).toBe(2);

    // 3. 下一轮用 splitPriorAndCurrentTurn 计算 priorMessages（与 DshRuntimeAgent / ProviderCore 一致），必须命中 resume 而非 watermark_mismatch！
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [threadId, run2],
    );
    const { priorMessages } = splitPriorAndCurrentTurn([
      u1,
      a1,
      leakedMem,
      leakedAnswerFirst,
      u2,
    ]);
    const turn2Prepared = await coreLedger.prepareSessionForTurn({
      threadId,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: run2,
      attempt: 1,
      priorMessages,
      configFingerprint,
    });
    expect(turn2Prepared.decision.action).toBe("resume");
    expect(turn2Prepared.dshRevision).toBe(rev1);

    // 4. 尾部守卫验证：当线程尾消息为下一轮 user + 历史泄漏 system 时，resolveCommitWitnessInLockedTx 必须拒绝把该快照记为旧回合见证。
    const guardThread = `th-tail-guard-${randomUUID()}`;
    const guardRun = `run-tail-guard-${randomUUID()}`;
    await seedThread(guardThread);
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET run_id = $2 WHERE id = $1",
      [guardThread, guardRun],
    );
    const guardPrepared = await coreLedger.prepareSessionForTurn({
      threadId: guardThread,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: guardRun,
      attempt: 1,
      priorMessages: [],
      configFingerprint,
    });
    await coreStore.pinRun({
      runId: guardRun,
      threadId: guardThread,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      instanceId: null,
      configFingerprint,
    });
    await coreStore.transitionRunState({
      runId: guardRun,
      attempt: 1,
      fromStates: ["admitted"],
      nextState: "running",
    });
    await coreLedger.stageRunCompletion({
      threadId: guardThread,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: guardRun,
      attempt: 1,
      externalSessionId: "sess-tail-guard",
      dshRevision: guardPrepared.dshRevision,
    });
    await db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages = $2::text::jsonb, run_id = NULL WHERE id = $1",
      [guardThread, JSON.stringify([u1, a1, u2, leakedAnswerFirst])],
    );
    await db.$client.unsafe(
      "INSERT INTO chisabot_local_runs(thread_id, run_id, status) VALUES($1, $2, 'finished')",
      [guardThread, guardRun],
    );
    const guardOutcome = await coreLedger.confirmRunCommitted({
      threadId: guardThread,
      ownerUserId: TEST_ACTOR.id,
      botId: TEST_BOT_ID,
      canonicalTarget: "native:dsh",
      runId: guardRun,
      attempt: 1,
      configFingerprint,
    });
    expect(guardOutcome).toBe(false);
  });
});
