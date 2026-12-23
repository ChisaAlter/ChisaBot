import { afterAll, beforeAll, describe, expect, jest, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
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
import type { MiddlewareHandler } from "hono";
import { firstValueFrom, Observable, toArray } from "rxjs";
import type { DshEvent, DshHostClient } from "../../runtime/dsh/src/client.mjs";
import { VOICE_WS_PROTOCOL_PREFIX } from "../../shared/voice-call";
import type { WorkflowDefinition } from "../../shared/workflows";
import {
  DshRuntimeAgent,
  type DshRuntimeBinding,
} from "../src/agents/dsh-runtime";
import { reconnectVerifiedDshHost } from "../src/agents/dsh-session-executor";
import { PERSON_INITIATOR } from "../src/audit";
import type { AppVariables } from "../src/auth/guards";
import { HeadlessToolSuspension } from "../src/computer/headless-tools";
import { createConversationBindings } from "../src/conversations/bindings";
import { createExecutionCapacity } from "../src/conversations/capacity";
import { sharedDshClientPool } from "../src/conversations/dsh-client-pool";
import { isDshExecutionSettled } from "../src/conversations/dsh-settlement-kernel";
import { createConversationRoutes } from "../src/conversations/routes";
import { createDshRunJournal } from "../src/conversations/run-journal";
import { createDshToolGateway } from "../src/conversations/tool-gateway";
import { createToolOperationStore } from "../src/conversations/tool-operations";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import { createResponsibilityEngine } from "../src/responsibilities/engine";
import { createSchedules } from "../src/schedules/service";
import { createVoiceCallService } from "../src/voice/voice-routes";
import type { VoiceSocketLike } from "../src/voice/voice-session";
import { createWorkflowEngine } from "../src/workflows/engine";
import type { StoredRun, WorkflowStore } from "../src/workflows/store";

const OWNER = "user-wave1-runtime";
const BOT = "bot-wave1-runtime";

function fakeAuth(
  userId: string,
): MiddlewareHandler<{ Variables: AppVariables }> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

class DelayedTextAgent extends AbstractAgent {
  constructor(
    private readonly delayMs: number,
    private readonly replyText: string,
  ) {
    super({ agentId: BOT });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      let cancelled = false;
      const timer = setTimeout(() => {
        if (cancelled) return;
        const msgId = `asst-${randomUUID()}`;
        subscriber.next({
          type: EventType.RUN_STARTED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_START,
          messageId: msgId,
          role: "assistant",
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_CONTENT,
          messageId: msgId,
          delta: this.replyText,
        } as BaseEvent);
        subscriber.next({
          type: EventType.TEXT_MESSAGE_END,
          messageId: msgId,
        } as BaseEvent);
        subscriber.next({
          type: EventType.RUN_FINISHED,
          threadId: input.threadId,
          runId: input.runId,
        } as BaseEvent);
        subscriber.complete();
      }, this.delayMs);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    });
  }

  override clone(): DelayedTextAgent {
    return new DelayedTextAgent(this.delayMs, this.replyText);
  }
}

describe("Wave 1 Server Runtime Bugfix Regressions", () => {
  let dbDir: string;
  let dbHandle: PgliteDatabaseHandle;
  let backend: LocalConversationBackend;

  beforeAll(async () => {
    dbDir = mkdtempSync(join(tmpdir(), "chisabot-wave1-runtime-"));
    dbHandle = await createPgliteDatabase(`pglite://${dbDir}/db`);
    await ensureAllRuntimeTables(dbHandle.db.$client);
    backend = await createLocalConversations(dbHandle.db);
  }, 60_000);

  afterAll(async () => {
    if (dbHandle) await dbHandle.close();
    rmSync(dbDir, { recursive: true, force: true });
  }, 60_000);

  test("P0 #1a: reconnectVerifiedDshHost aborts immediately on stopSignal without invoking onReconnectTimeout", async () => {
    const missingFile = join(dbDir, "nonexistent-dsh-connection.json");
    const followController = new AbortController();
    const stopController = new AbortController();
    let timeoutCalled = false;
    const stopTimer = setTimeout(() => stopController.abort(), 35);

    const startedAt = Date.now();
    try {
      await expect(
        reconnectVerifiedDshHost({
          target: {
            id: "dsh:missing",
            ownerUserId: OWNER,
            connectionFile: missingFile,
          },
          actorId: OWNER,
          expectedGeneration: "gen-1",
          getCurrentClient: () => ({}) as DshHostClient,
          setCurrentClient: () => {},
          signal: followController.signal,
          stopSignal: stopController.signal,
          maxDurationMs: 60_000,
          onReconnectTimeout: () => {
            timeoutCalled = true;
          },
        }),
      ).rejects.toThrow("已停止等待重连");
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(timeoutCalled).toBe(false);
    } finally {
      clearTimeout(stopTimer);
    }
  });

  test("P0 #1b: DshRuntimeAgent foreground run exits cleanly on Stop or bounded reconnectMaxDurationMs when DSH Host dies", async () => {
    const missingFile = join(dbDir, "dead-host-conn.json");
    const liveFile = join(dbDir, "live-host-conn.json");
    writeFileSync(liveFile, JSON.stringify({ endpoint: "http://127.0.0.1:1" }));

    const journal = createDshRunJournal(dbHandle.db);
    await journal.ensure();
    const bindings = createConversationBindings(dbHandle.db);
    await bindings.ensure();
    const operations = createToolOperationStore(dbHandle.db);
    await operations.ensure();
    const gateway = createDshToolGateway(operations);

    const makeUnreachableClient = (opts: {
      onWaiting?: () => void;
    }): DshHostClient => {
      let waitCalled = false;
      const client = {
        lastHealth: {
          protocol: 1,
          generation: "gen-wave1",
          ownerUserId: OWNER,
          sessions: [],
        },
        get isConnected() {
          return !waitCalled;
        },
        async close() {},
        async health() {
          if (waitCalled) throw new Error("DSH host unreachable");
          return client.lastHealth;
        },
        async bind() {
          return { ok: true };
        },
        async reattach() {
          return { ok: true };
        },
        async receipt() {
          return { accepted: false };
        },
        async prompt() {
          return { accepted: true };
        },
        async eventsAfter() {
          return { records: [] as { event: DshEvent }[], cursor: -1 };
        },
        follow(_sessionId: string, signal: AbortSignal) {
          return {
            async *[Symbol.asyncIterator]() {
              yield {
                type: "snapshot" as const,
                cursor: -1,
                assistantStream: null,
              };
              await new Promise<void>((resolve) => {
                if (signal.aborted) {
                  resolve();
                  return;
                }
                signal.addEventListener("abort", () => resolve(), {
                  once: true,
                });
              });
            },
          };
        },
        async wait() {
          waitCalled = true;
          opts.onWaiting?.();
          throw new Error("DSH socket closed");
        },
        async stop() {
          throw new Error("DSH host unreachable");
        },
        async release() {
          return { released: false };
        },
      };
      return client as unknown as DshHostClient;
    };

    const runScenario = async (mode: "stop" | "timeout") => {
      const threadId = `thread-dsh-p0-${mode}-${randomUUID()}`;
      const runId = `run-dsh-p0-${mode}-${randomUUID()}`;
      await backend.client.getOrCreateThread({
        threadId,
        userId: OWNER,
        agentId: BOT,
      });
      let targetFile = liveFile;
      let agent!: DshRuntimeAgent;
      const client = makeUnreachableClient({
        onWaiting: () => {
          targetFile = missingFile;
          if (mode === "stop") {
            const t = setTimeout(() => agent.abortRun(), 25);
            t.unref?.();
          }
        },
      });
      const acquireSpy = spyOn(
        sharedDshClientPool,
        "acquire",
      ).mockResolvedValue(client);
      const binding: DshRuntimeBinding = {
        toolGatewayUrl: "http://127.0.0.1:0",
        readRun: () => ({
          actorId: OWNER,
          botId: BOT,
          threadId,
          runId,
          depth: 0,
          initiator: PERSON_INITIATOR,
        }),
        targetFor: async () => ({
          id: "dsh:test",
          ownerUserId: OWNER,
          connectionFile: targetFile,
        }),
        bindings,
        gateway,
        journal,
      };
      agent = new DshRuntimeAgent({
        botId: BOT,
        binding,
        signRun: () => "signed",
        tools: [],
        prompt: () => "You are helpful.",
        connection: {
          provider: "openai",
          baseUrl: "https://api.example.com/v1",
          apiKey: "sk-test",
          model: "gpt-4o",
        },
        modelInfo: async () => ({
          contextWindow: 128_000,
          maxOutputTokens: 4096,
        }),
        fallbacks: async () => [],
        reconnectMaxDurationMs: mode === "timeout" ? 90 : 30_000,
      });

      const input: RunAgentInput = {
        threadId,
        runId,
        state: {},
        messages: [{ id: `u-${randomUUID()}`, role: "user", content: "hi" }],
        tools: [],
        context: [],
      };
      try {
        const startedAt = Date.now();
        const events = await firstValueFrom(agent.run(input).pipe(toArray()));
        const elapsed = Date.now() - startedAt;
        return {
          events,
          elapsed,
          settled: isDshExecutionSettled(agent),
          threadId,
          runId,
        };
      } finally {
        acquireSpy.mockRestore();
      }
    };

    const stopRes = await runScenario("stop");
    expect(stopRes.elapsed).toBeLessThan(3000);
    expect(stopRes.events.some((e) => e.type === EventType.RUN_ERROR)).toBe(
      true,
    );
    expect(stopRes.settled).toBe(false);

    const timeoutRes = await runScenario("timeout");
    expect(timeoutRes.elapsed).toBeLessThan(3000);
    expect(timeoutRes.events.some((e) => e.type === EventType.RUN_ERROR)).toBe(
      true,
    );
    expect(timeoutRes.settled).toBe(true);
    const journalRow = await journal.get(timeoutRes.threadId, timeoutRes.runId);
    expect(journalRow?.status).toBe("interrupted");
  });

  test("P0 #2: Schedule durable suspension ('waiting') clears dedupLedger running state so subsequent runNow is not bricked", async () => {
    const threadId = `thread-sched-wait-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    const journal = createDshRunJournal(dbHandle.db);
    await journal.ensure();

    let callCount = 0;
    const service = createSchedules(dbHandle.db, {
      runTurn: async (input) => {
        callCount += 1;
        if (callCount === 1) {
          const runId = input.runId ?? "";
          await journal.accept({
            thread_id: input.threadId,
            run_id: runId,
            owner_user_id: input.ownerUserId,
            bot_id: input.agentId,
            session_id: `sess-${randomUUID()}`,
            binding_revision: 1,
            generation: "gen-sched",
            baseline: 0,
            input: {
              threadId: input.threadId,
              runId,
              state: {},
              messages: [],
              tools: [],
              context: [],
            },
            initiator: PERSON_INITIATOR,
            request_id: `req-${randomUUID()}`,
          });
          await journal.status(input.threadId, runId, "waiting");
          throw new HeadlessToolSuspension("需要审批", {
            kind: "approval",
            requestId: `req-${randomUUID()}`,
          });
        }
        return { replyText: "第二次执行成功" };
      },
      isSuspension: (err) => err instanceof HeadlessToolSuspension,
      botAvailable: async () => true,
    });
    await service.ensure();

    const created = await service.create({
      owner: OWNER,
      agentId: BOT,
      threadId,
      title: "挂起恢复测试任务",
      instruction: "检查状态",
      when: { repeat: "cron", cron: "0 9 * * *" },
      timezone: "Asia/Shanghai",
    });

    const waitForScheduleRunStatus = async (
      runId: string,
      expected: string,
    ) => {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const [row] = await dbHandle.db.$client.unsafe<{ status: string }[]>(
          "SELECT status FROM chisabot_schedule_runs WHERE id=$1",
          [runId],
        );
        if (row?.status === expected) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(
        `Timed out waiting for schedule run ${runId} to reach status=${expected}`,
      );
    };

    const first = await service.runNow(OWNER, created.id);
    await waitForScheduleRunStatus(first.runId, "waiting");
    expect(service.dedupLedger.isRunning(created.id)).toBe(false);

    const second = await service.runNow(OWNER, created.id);
    await waitForScheduleRunStatus(second.runId, "ok");
    expect(callCount).toBe(2);
    expect(service.dedupLedger.isRunning(created.id)).toBe(false);
  });

  test("P0 #3: capacity.stop clears 'reserved' runs & locks, and failed reserved execution releases reservation", async () => {
    const capacity = createExecutionCapacity(dbHandle.db);

    const threadA = `thread-cap-stop-${randomUUID()}`;
    const runA = `run-cap-stop-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId: threadA,
      userId: OWNER,
      agentId: BOT,
    });
    await capacity.enqueue(threadA, runA, {
      kind: "background",
      initiator: { kind: "routine", id: "schedule:test" },
      input: {
        threadId: threadA,
        runId: runA,
        state: {},
        messages: [],
        tools: [],
        context: [],
      },
    });
    expect(await capacity.claim(OWNER, threadA, runA, false)).toBe("claimed");

    expect(await capacity.stop(threadA, runA)).toBe(true);
    const [runRowA] = await dbHandle.db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [threadA, runA],
    );
    const [threadRowA] = await dbHandle.db.$client.unsafe<
      { run_id: string | null }[]
    >("SELECT run_id FROM chisabot_local_threads WHERE id=$1", [threadA]);
    expect(runRowA?.status).toBe("stopped");
    expect(threadRowA?.run_id).toBeNull();

    const threadB = `thread-cap-fail-${randomUUID()}`;
    const runB = `run-cap-fail-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId: threadB,
      userId: OWNER,
      agentId: BOT,
    });
    await capacity.enqueue(threadB, runB, {
      kind: "background",
      initiator: { kind: "routine", id: "schedule:test" },
      input: {
        threadId: threadB,
        runId: runB,
        state: {},
        messages: [],
        tools: [],
        context: [],
      },
    });
    expect(await capacity.claim(OWNER, threadB, runB, false)).toBe("claimed");

    const badAgent = new DelayedTextAgent(10, "unused");
    badAgent.agentId = "wrong-bot-id";
    await expect(
      firstValueFrom(
        backend.runner
          .run({
            threadId: threadB,
            agent: badAgent,
            input: {
              threadId: threadB,
              runId: runB,
              state: {},
              messages: [
                { id: `u-${randomUUID()}`, role: "user", content: "hi" },
              ],
              tools: [],
              context: [],
            },
            capacityReserved: true,
            join: false,
          })
          .pipe(toArray()),
      ),
    ).rejects.toThrow();

    const [runRowB] = await dbHandle.db.$client.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id=$1 AND run_id=$2",
      [threadB, runB],
    );
    const [threadRowB] = await dbHandle.db.$client.unsafe<
      { run_id: string | null }[]
    >("SELECT run_id FROM chisabot_local_threads WHERE id=$1", [threadB]);
    expect(runRowB?.status).toBe("capacity_wait");
    expect(threadRowB?.run_id).toBeNull();
  });

  test("P1 #4: AgentRunner.resumeAfter clears RESUME_WAIT_MS timeout once prior run finishes so long resumed runs are not aborted", async () => {
    const threadId = `thread-resume-timer-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });

    const capturedResumeTimers = new Set<ReturnType<typeof setTimeout>>();
    const clearedTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === 60_000) capturedResumeTimers.add(handle);
      return handle;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
      id: ReturnType<typeof setTimeout> | undefined,
    ) => {
      if (id !== undefined) clearedTimers.add(id);
      return origClearTimeout(id);
    }) as typeof clearTimeout);

    try {
      let timerClearedDuringRun2 = false;
      const run2Agent = new DelayedTextAgent(60, "second");
      const origRun = run2Agent.run.bind(run2Agent);
      run2Agent.run = (inp) => {
        for (const h of capturedResumeTimers) {
          if (clearedTimers.has(h)) timerClearedDuringRun2 = true;
        }
        return origRun(inp);
      };

      const resumeAfter = (
        backend.runner as unknown as {
          resumeAfter: (
            req: Parameters<typeof backend.runner.run>[0],
            pending: Promise<unknown>,
          ) => Observable<BaseEvent>;
        }
      ).resumeAfter.bind(backend.runner);

      const events2 = await firstValueFrom(
        resumeAfter(
          {
            threadId,
            agent: run2Agent,
            input: {
              threadId,
              runId: `run-2-${randomUUID()}`,
              state: {},
              messages: [
                { id: `u2-${randomUUID()}`, role: "user", content: "two" },
              ],
              tools: [],
              context: [],
            },
            join: false,
          },
          new Promise((r) => origSetTimeout(r, 20)),
        ).pipe(toArray()),
      );

      expect(events2.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
      expect(capturedResumeTimers.size).toBeGreaterThan(0);
      expect(timerClearedDuringRun2).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  test("P1 #5: conversations/routes dispatch() marks command 'failed' and returns 500 when toolsFor rejects", async () => {
    const threadId = `thread-dispatch-fail-${randomUUID()}`;
    const msgId = `msg-dispatch-fail-${randomUUID()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });

    const routes = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => new DelayedTextAgent(10, "ok"),
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => ({
        id: OWNER,
        email: `${OWNER}@example.com`,
        name: OWNER,
        role: "admin",
      }),
      toolsFor: async () => {
        throw new Error("simulated toolsFor failure");
      },
    });

    const res = await routes.request(
      `/api/conversations/${threadId}/commands`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          agentId: BOT,
          input: {
            threadId,
            runId: `run-${randomUUID()}`,
            state: {},
            messages: [{ id: msgId, role: "user", content: "hello" }],
            tools: [],
            context: [],
          },
        }),
      },
    );

    expect(res.status).toBe(500);
    const saved = await backend.commands.get(OWNER, threadId, msgId);
    expect(saved?.status).toBe("failed");
  });

  test("P1 #6: VoiceSession constructor synchronous onClose() neither throws ReferenceError nor leaks user call slot", async () => {
    const voiceService = createVoiceCallService({
      checkReady: async () => ({ asrReady: true, ttsReady: true }),
      resolveTargetChannel: async () => ({ channelId: "chan-voice-1" }),
      transcribe: async () => ({ text: "hi" }),
      synthesizeStream: async function* () {},
      runBotTurn: async () => ({ replyText: "ok" }),
      maxUserCalls: 1,
    });

    const app = voiceService.routes(fakeAuth(OWNER));
    const issueTicket = async () => {
      const res = await app.request("http://localhost:3001/sessions", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:3001",
        },
        body: JSON.stringify({ botId: BOT }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { ticket: string };
      return body.ticket;
    };

    const ticket1 = await issueTicket();
    const upgrade1 = await voiceService.prepareUpgrade(
      new Request("http://localhost:3001/ws", {
        headers: {
          origin: "http://localhost:3001",
          "sec-websocket-protocol": `${VOICE_WS_PROTOCOL_PREFIX}${ticket1}`,
        },
      }),
    );
    expect(upgrade1.ok).toBe(true);
    if (!upgrade1.ok) throw new Error("expected upgrade1 ok");

    const throwingWs: VoiceSocketLike = {
      readyState: 1,
      send: () => {
        throw new Error("socket already closed");
      },
      close: () => {},
      getBufferedAmount: () => 0,
    };

    expect(() =>
      voiceService.handleOpen(throwingWs, upgrade1.data),
    ).not.toThrow();
    expect(voiceService.activeCallCount()).toBe(0);
    expect(() => voiceService.handleClose(upgrade1.data)).not.toThrow();

    const ticket2 = await issueTicket();
    const upgrade2 = await voiceService.prepareUpgrade(
      new Request("http://localhost:3001/ws", {
        headers: {
          origin: "http://localhost:3001",
          "sec-websocket-protocol": `${VOICE_WS_PROTOCOL_PREFIX}${ticket2}`,
        },
      }),
    );
    expect(upgrade2.ok).toBe(true);
    if (upgrade2.ok) voiceService.releaseFailedUpgrade(upgrade2.data);
  });

  test("P1 #7: workflows.cancel() uses atomic transitionRun CAS and never clobbers a concurrently succeeded run", async () => {
    const def: WorkflowDefinition = {
      format: "chisabot.workflow/v1",
      slug: "race-wf",
      name: "Race Workflow",
      description: "Race test",
      icon: "zap",
      bots: [{ key: "writer", name: "Writer" }],
      inputs: [],
      constraints: {},
      steps: [
        {
          id: "step1",
          name: "Step 1",
          bot: "writer",
          prompt: "do it",
          approval: true,
        },
      ],
    };
    const stored: StoredRun = {
      id: "wf-run-race",
      workflowId: "wf-1",
      workflowName: "Race Workflow",
      ownerUserId: OWNER,
      status: "waiting_approval",
      source: "page",
      inputs: {},
      bindings: {},
      definition: def,
      state: {
        tokens: 0,
        stepsRun: 0,
        elapsedMs: 0,
        steps: [
          {
            id: "step1",
            name: "Step 1",
            roleKey: "writer",
            roleName: "Writer",
            botId: BOT,
            botName: "Bot",
            status: "waiting_approval",
            output: "",
            tokens: 0,
            skills: [],
          },
        ],
      },
      output: null,
      error: null,
      startedAt: new Date(),
      finishedAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      resumeTokenHash: null,
      resumeReason: null,
      resumeExpiresAt: null,
    };

    let saveRunCalled = false;
    let transitionAttempted = false;
    const appendedEvents: string[] = [];
    const statusBox: { current: StoredRun["status"] } = {
      current: "waiting_approval",
    };

    const mockStore = {
      getOwnRun: async () => {
        const snapshot = {
          ...stored,
          status: statusBox.current,
          state: structuredClone(stored.state),
        };
        statusBox.current = "succeeded";
        return snapshot;
      },
      saveRun: async () => {
        saveRunCalled = true;
      },
      transitionRun: async (_id: string, from: StoredRun["status"][]) => {
        transitionAttempted = true;
        return from.includes(statusBox.current);
      },
      appendEvent: async (_runId: string, kind: string) => {
        appendedEvents.push(kind);
      },
    } as unknown as WorkflowStore;

    const engine = createWorkflowEngine({
      store: mockStore,
      runTurn: async () => ({ replyText: "ok" }),
      createConversation: async () => ({ channelId: "c", threadId: "t" }),
      deleteConversation: async () => {},
      botInfo: async () => ({ id: BOT, name: "Bot" }),
      librarySkills: async () => [],
    });

    await engine.cancel(OWNER, stored.id);

    expect(transitionAttempted).toBe(true);
    expect(saveRunCalled).toBe(false);
    expect(statusBox.current).toBe("succeeded");
    expect(appendedEvents).toEqual([]);
  });

  test("P1 #8: ResponsibilityEngine lost work-queue lease skips settleRun & finish and keeps processing remaining claimed items", async () => {
    const settledRuns: Array<{ runId: string; status: string }> = [];
    const finishedKeys: string[] = [];
    let item1Renewals = 0;

    const engine = createResponsibilityEngine({
      store: {
        ingestEvent: async () => ({
          eventId: "e",
          duplicate: false,
          runIds: [],
        }),
        beginRun: async (runId) => ({
          runId,
          responsibilityId: `resp-${runId}`,
          ownerUserId: OWNER,
          agentId: BOT,
          channelId: "chan-1",
          threadId: `thread-${runId}`,
          instruction: "check",
          successCriteria: "",
          progress: "",
          eventId: `ev-${runId}`,
          event: { source: "manual", type: "manual", payload: {} },
          continuation: null,
        }),
        settleRun: async (runId, outcome) => {
          settledRuns.push({ runId, status: outcome.status });
        },
      },
      queue: {
        claim: async () => [
          {
            id: "w1",
            kind: "responsibility.run",
            key: "run-1",
            payload: { runId: "run-1" },
            status: "claimed",
            attempts: 1,
            maxAttempts: 2,
            availableAt: new Date(),
            leaseOwner: "worker-a",
            leaseExpiresAt: new Date(Date.now() + 1000),
            lastError: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: "w2",
            kind: "responsibility.run",
            key: "run-2",
            payload: { runId: "run-2" },
            status: "claimed",
            attempts: 1,
            maxAttempts: 2,
            availableAt: new Date(),
            leaseOwner: "worker-a",
            leaseExpiresAt: new Date(Date.now() + 1000),
            lastError: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        renew: async ({ key }) => {
          if (key === "run-1") {
            item1Renewals += 1;
            return item1Renewals === 1;
          }
          return true;
        },
        finish: async ({ key }) => {
          if (key === "run-1") return false;
          finishedKeys.push(key);
          return true;
        },
      },
      runTurn: async ({ runId, signal }) => {
        if (runId === "run-1") {
          await new Promise<void>((_, reject) => {
            const onAbort = () => reject(signal.reason ?? new Error("aborted"));
            if (signal.aborted) onAbort();
            else signal.addEventListener("abort", onAbort, { once: true });
          });
        }
        return { replyText: `done-${runId}` };
      },
    });

    const report = await engine.dispatch({ owner: "worker-a", leaseMs: 1000 });

    expect(settledRuns).toEqual([{ runId: "run-2", status: "succeeded" }]);
    expect(finishedKeys).toEqual(["run-2"]);
    expect(report.succeeded).toEqual(["run-2"]);
    expect(report.failed).toHaveLength(1);
    expect(report.failed[0]?.runId).toBe("run-1");
  });

  test("constructing a conversation backend does not start an unmanaged lock sweep", async () => {
    jest.useFakeTimers();
    try {
      const standalone = await createLocalConversations(dbHandle.db);
      const sweep = spyOn(standalone.client, "sweepExpiredLocks").mockResolvedValue({
        threads: 0,
        runs: 0,
        closed: 0,
      });
      jest.advanceTimersByTime(120_000);
      expect(sweep).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test("P2 #9: sweepExpiredLocks() closes expired interrupted runs via closeInterruptedRun (closing dangling tool calls & appending RUN_ERROR)", async () => {
    const threadId = `thread-sweep-close-${randomUUID()}`;
    const runId = `run-sweep-close-${randomUUID()}`;
    const toolCallId = `tc-${randomUUID()}`;
    const userMsg: Message = {
      id: `u-${randomUUID()}`,
      role: "user",
      content: "run tool",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER,
      agentId: BOT,
    });
    await dbHandle.db.$client.unsafe(
      `UPDATE chisabot_local_threads
       SET run_id = $2, lock_expires_at = now() - interval '5 minutes', messages = $3::text::jsonb
       WHERE id = $1`,
      [threadId, runId, JSON.stringify([userMsg])],
    );
    await dbHandle.db.$client.unsafe(
      `INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'running')`,
      [threadId, runId],
    );
    await dbHandle.db.$client.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, event)
       VALUES ($1, $2, $3::text::jsonb),
              ($1, $2, $4::text::jsonb),
              ($1, $2, $5::text::jsonb)`,
      [
        threadId,
        runId,
        JSON.stringify({ type: EventType.RUN_STARTED, threadId, runId }),
        JSON.stringify({
          type: EventType.TOOL_CALL_START,
          toolCallId,
          toolCallName: "web_fetch",
        }),
        JSON.stringify({ type: EventType.TOOL_CALL_END, toolCallId }),
      ],
    );

    const swept = await backend.client.sweepExpiredLocks();
    expect(swept.runs).toBeGreaterThanOrEqual(1);
    expect(swept.closed).toBeGreaterThanOrEqual(1);

    const events = await dbHandle.db.$client.unsafe<{ event: BaseEvent }[]>(
      "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND run_id=$2 ORDER BY sequence ASC",
      [threadId, runId],
    );
    const types = events.map((row) => row.event.type);
    expect(types).toContain(EventType.TOOL_CALL_RESULT);
    expect(types).toContain(EventType.RUN_ERROR);
  });
});
