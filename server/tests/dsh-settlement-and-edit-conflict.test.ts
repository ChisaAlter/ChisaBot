import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import { EMPTY, lastValueFrom, toArray } from "rxjs";
import type {
  DshBindingInput,
  DshEvent,
  DshHostClient,
} from "../../runtime/dsh/src/client.mjs";
import { defaultScenarioRoute } from "../../shared/model-scenario-routing";
import { createAgentCoreEngineService } from "../src/agents/core-engine-service";
import { CoreRoutedAgent } from "../src/agents/core-routed-agent";
import { createCoreSessionLedger } from "../src/agents/core-session-ledger";
import { createAgentCoreStore } from "../src/agents/core-store";
import {
  DshRuntimeAgent,
  type DshRuntimeBinding,
} from "../src/agents/dsh-runtime";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { withRequestTiming } from "../src/agents/run-timing";
import type { AgentCoreRuntime } from "../src/conversation-runtime";
import { createConversationBindings } from "../src/conversations/bindings";
import { sharedDshClientPool } from "../src/conversations/dsh-client-pool";
import { isDshExecutionSettled } from "../src/conversations/dsh-settlement-kernel";
import { recoverConversations } from "../src/conversations/recovery";
import { createDshRunJournal } from "../src/conversations/run-journal";
import { createDshToolGateway } from "../src/conversations/tool-gateway";
import { createToolOperationStore } from "../src/conversations/tool-operations";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { agents } from "../src/db/schema";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import { truncateThread } from "../src/thread-truncate";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-dsh-test";
const BOT_ID = "bot-xingling";
const GENERATION = "gen-test-1";

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

class NoopBuiltinAgent extends AbstractAgent {
  constructor(agentId: string) {
    super({ agentId, description: "Noop builtin" });
  }
  run(): typeof EMPTY {
    return EMPTY;
  }
  override clone(): NoopBuiltinAgent {
    return new NoopBuiltinAgent(this.agentId ?? BOT_ID);
  }
}

type FakeSessionState = {
  sessionId: string;
  runId: string;
  events: DshEvent[];
  acceptedRequests: Set<string>;
  turn: number;
  active: boolean;
  stopped: boolean;
};

class FakeDshHost {
  lastPrimary?: DshBindingInput["model"]["primary"];
  readonly sessions = new Map<string, FakeSessionState>();
  disconnectAfterPrompt = false;
  failHealthProbe = false;
  stopCalls = 0;
  onPrompt?: (text: string, turn: number) => Promise<void>;
  onBeforeDisconnectThrow?: () => Promise<void>;
  replyForPrompt: (text: string, turn: number) => string = (text, turn) =>
    `你好！已收到第 ${turn} 轮消息：${text}`;

  createClient(options?: {
    disconnectAfterPrompt?: boolean;
    failHealthProbe?: boolean;
    failStop?: boolean;
  }): DshHostClient {
    const host = this;
    const clientDisconnect = options?.disconnectAfterPrompt ?? false;
    const clientFailHealth = options?.failHealthProbe ?? false;
    const clientFailStop = options?.failStop ?? false;
    const waitListeners = new Map<string, Array<() => void>>();
    let closed = false;

    const notifyWaiters = (sessionId: string) => {
      const sessionWaiters = waitListeners.get(sessionId);
      if (sessionWaiters) {
        waitListeners.delete(sessionId);
        for (const fn of sessionWaiters) fn();
      }
    };

    const healthSnapshot = () => ({
      protocol: 1,
      generation: GENERATION,
      ownerUserId: OWNER_ID,
      sessions: [...host.sessions.values()].map((s) => ({
        sessionId: s.sessionId,
        runId: s.runId,
        state: s.active ? "running" : "idle",
        stopped: s.stopped,
      })),
    });

    let eventsAfterCalls = 0;
    const fake = {
      lastHealth: healthSnapshot(),
      get isConnected() {
        return !closed;
      },
      async close() {
        closed = true;
      },
      async health() {
        if (clientFailHealth || host.failHealthProbe) {
          throw new Error("DSH host unreachable");
        }
        const h = healthSnapshot();
        fake.lastHealth = h;
        return h;
      },
      async bind(binding: DshBindingInput) {
        host.lastPrimary = binding.model.primary;
        const existing = host.sessions.get(binding.sessionId);
        if (existing) {
          existing.runId = binding.runId;
          existing.stopped = false;
        } else {
          host.sessions.set(binding.sessionId, {
            sessionId: binding.sessionId,
            runId: binding.runId,
            events: [],
            acceptedRequests: new Set(),
            turn: 0,
            active: false,
            stopped: false,
          });
        }
        return { ok: true };
      },
      async reattach(binding: { sessionId: string; runId: string }) {
        const existing = host.sessions.get(binding.sessionId);
        if (existing) {
          existing.runId = binding.runId;
        }
        return { ok: true };
      },
      async receipt(sessionId: string, _runId: string, requestId: string) {
        const session = host.sessions.get(sessionId);
        return {
          accepted: Boolean(session?.acceptedRequests.has(requestId)),
        };
      },
      async prompt(request: {
        sessionId: string;
        requestId: string;
        content: Array<{ type: string; text?: string }>;
      }) {
        const session = host.sessions.get(request.sessionId);
        if (!session) throw new Error("Unknown DSH session");
        session.acceptedRequests.add(request.requestId);
        session.turn += 1;
        const turn = session.turn;
        const userText = request.content
          .filter((p) => p.type === "text" && typeof p.text === "string")
          .map((p) => p.text)
          .join("\n");

        if (host.onPrompt) {
          await host.onPrompt(userText, turn);
        }

        const nextSeq = session.events.length;
        const reply = host.replyForPrompt(userText, turn);
        session.events.push(
          {
            seq: nextSeq,
            type: "user/message",
            data: {
              turn,
              source: { kind: "rpc", rpcId: request.requestId },
            },
          } as unknown as DshEvent,
          {
            seq: nextSeq + 1,
            type: "assistant/message",
            data: {
              turn,
              step: 0,
              message: { content: [{ type: "text", text: reply }] },
            },
          } as unknown as DshEvent,
          {
            seq: nextSeq + 2,
            type: "turn/end",
            data: { turn, reason: { kind: "completed" } },
          } as unknown as DshEvent,
        );
        session.active = false;
        if (clientDisconnect || host.disconnectAfterPrompt) {
          closed = true;
        }
        notifyWaiters(request.sessionId);
        return { accepted: true };
      },
      async eventsAfter(sessionId: string, afterSeq = -1, throughSeq?: number) {
        eventsAfterCalls += 1;
        if (
          (clientDisconnect || host.disconnectAfterPrompt) &&
          eventsAfterCalls > 1
        ) {
          if (host.onBeforeDisconnectThrow) {
            await host.onBeforeDisconnectThrow();
          }
          throw new Error("DSH host disconnected after prompt submission");
        }
        const session = host.sessions.get(sessionId);
        const all = session?.events ?? [];
        const maxSeq =
          throughSeq !== undefined
            ? Math.min(throughSeq, all.length - 1)
            : all.length - 1;
        const records = all
          .filter((e) => e.seq > afterSeq && e.seq <= maxSeq)
          .map((event) => ({ event }));
        return { records, cursor: maxSeq };
      },
      follow(sessionId: string, signal: AbortSignal) {
        return {
          async *[Symbol.asyncIterator]() {
            const session = host.sessions.get(sessionId);
            const cursor = (session?.events.length ?? 0) - 1;
            yield {
              type: "snapshot" as const,
              cursor,
              assistantStream: null,
            };
            await new Promise<void>((resolveWait) => {
              if (signal.aborted) {
                resolveWait();
                return;
              }
              signal.addEventListener("abort", () => resolveWait(), {
                once: true,
              });
            });
          },
        };
      },
      async wait(sessionId: string, options?: { afterSeq?: number }) {
        const session = host.sessions.get(sessionId);
        const afterSeq = options?.afterSeq ?? -1;
        const hasNew = (session?.events.length ?? 0) - 1 > afterSeq;
        if (!hasNew) {
          await new Promise<void>((resolveWait) => {
            const list = waitListeners.get(sessionId) ?? [];
            list.push(resolveWait);
            waitListeners.set(sessionId, list);
            const fallback = setTimeout(resolveWait, 200);
            fallback.unref?.();
          });
        }
        return { reason: "idle" };
      },
      async stop(sessionId: string) {
        if (clientFailStop) {
          throw new Error("DSH host unreachable on stop");
        }
        host.stopCalls += 1;
        const session = host.sessions.get(sessionId);
        if (session) {
          session.stopped = true;
          session.active = false;
        }
        return { accepted: true };
      },
      async release() {
        return { released: true };
      },
    };
    return fake as unknown as DshHostClient;
  }
}

async function waitForCondition(
  predicate: () => Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolveWait) => {
      const t = setTimeout(resolveWait, 20);
      t.unref?.();
    });
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

describe("DSH normal settlement, recovery reconciliation, and genuine edit-conflict rejection", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  let backend!: LocalConversationBackend;
  let coreStore!: ReturnType<typeof createAgentCoreStore>;
  let coreLedger!: ReturnType<typeof createCoreSessionLedger>;
  let coreEngineService!: ReturnType<typeof createAgentCoreEngineService>;
  let journal!: ReturnType<typeof createDshRunJournal>;
  let bindings!: ReturnType<typeof createConversationBindings>;
  let gateway!: ReturnType<typeof createDshToolGateway>;
  let connectionFile = "";
  let endpoint = "";
  let fakeHost!: FakeDshHost;

  const actor: AgentActor = {
    id: OWNER_ID,
    role: "admin",
  };

  function makeDshBinding(): DshRuntimeBinding {
    return {
      toolGatewayUrl: "http://127.0.0.1:0/api/dsh",
      readRun: (assertion) => {
        if (typeof assertion !== "string") return null;
        const parsed = JSON.parse(assertion) as {
          actorId: string;
          botId: string;
          threadId: string;
          runId: string;
        };
        return {
          ...parsed,
          depth: 0,
          initiator: { kind: "person" as const },
        };
      },
      targetFor: async (actorId) => ({
        id: "dsh-test-target",
        ownerUserId: actorId,
        connectionFile,
      }),
      bindings,
      gateway,
      journal,
      coreSessionLedger: coreLedger,
      coreStore,
      revisionFor: async (threadId) =>
        (await coreLedger.readTruncationCount(threadId)) + 1,
    };
  }

  function makeCoreRoutedAgent(effort: "medium" | "default" = "default"): CoreRoutedAgent {
    const dshBinding = makeDshBinding();
    const runtime: AgentCoreRuntime = {
      coreEngineService,
      dshBinding,
      actorFor: async () => actor,
    };
    const signRun = (input: RunAgentInput) =>
      JSON.stringify({
        actorId: OWNER_ID,
        botId: BOT_ID,
        threadId: input.threadId,
        runId: input.runId,
      });
    const whole = new NoopBuiltinAgent(BOT_ID);
    return new CoreRoutedAgent({
      botId: BOT_ID,
      botName: "星灵",
      runtime,
      whole,
      builtinAgent: whole,
      signRun,
      prepareInput: async (input) => input,
      systemPromptPreview: () => "You are Xingling.",
      buildDshAgent: async (binding, coreMeta) =>
        new DshRuntimeAgent({
          botId: BOT_ID,
          binding,
          signRun,
          tools: [],
          prompt: () => "You are Xingling.",
          connection: {
            provider: "openai",
            baseUrl: "https://mock.example.invalid/v1",
            apiKey: "test-key",
            model: "test-model",
          },
          modelInfo: async () => ({
            contextWindow: 128_000,
            maxOutputTokens: 8_000,
            supportsImages: false,
          }),
          fallbacks: async () => [],
          scenarioFor: async () => ({ ...defaultScenarioRoute(), effort }),
          ...(coreMeta ? coreMeta : {}),
        }),
    });
  }

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-dsh-settle-"));
    endpoint = `http://127.0.0.1:19999/?token=dsh-settle-${Date.now()}`;
    connectionFile = join(tempRoot, "dsh-connection.json");
    writeFileSync(connectionFile, JSON.stringify({ endpoint }), "utf8");

    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    const db = handle.db;
    await ensureAllRuntimeTables(db.$client);
    await db.insert(agents).values({
      id: BOT_ID,
      name: "星灵",
      type: "built_in",
      configuration: { systemPrompt: "You are Xingling." },
    });

    backend = await createLocalConversations(db);
    bindings = createConversationBindings(db);
    await bindings.ensure();
    journal = createDshRunJournal(db);
    await journal.ensure();
    const operations = createToolOperationStore(db);
    await operations.ensure();
    gateway = createDshToolGateway(operations, journal);

    coreStore = createAgentCoreStore({
      database: db,
      bootDefaultCore: "dsh",
    });
    await coreStore.ensure();
    coreLedger = createCoreSessionLedger({
      database: db,
      store: coreStore,
    });

    const profileStoreStub = {
      get: async () => ({
        id: BOT_ID,
        name: "星灵",
        title: "星灵",
        roleDescription: "Assistant",
        systemOwned: true,
        ownerUserId: null,
        deletedAt: null,
      }),
      list: async () => [],
    } as unknown as AgentProfileStore;

    coreEngineService = createAgentCoreEngineService({
      database: db,
      store: coreStore,
      ledger: coreLedger,
      profiles: profileStoreStub,
      bootDefaultCore: "dsh",
      desktopLocal: true,
      dshHealth: {
        inspectPassive: async () => ({
          status: "ready",
          nodeVersion: "v22.0.0",
          nodeSupported: true,
          runtimeEntryFound: true,
          running: true,
          checkedAt: new Date().toISOString(),
        }),
        probeActive: async () => ({
          status: "ready",
          nodeVersion: "v22.0.0",
          nodeSupported: true,
          runtimeEntryFound: true,
          running: true,
          checkedAt: new Date().toISOString(),
        }),
      },
    });

    backend.setRunCommittedListener((event) => {
      coreLedger.notifyRunCanonicallyCommitted(event);
    });
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  let endpointSeq = 0;
  function useHostClient(client: DshHostClient): string {
    endpointSeq += 1;
    const nextEndpoint = `http://127.0.0.1:19999/?token=dsh-settle-${Date.now()}-${endpointSeq}`;
    endpoint = nextEndpoint;
    writeFileSync(
      connectionFile,
      JSON.stringify({ endpoint: nextEndpoint }),
      "utf8",
    );
    sharedDshClientPool.release(nextEndpoint, client);
    return nextEndpoint;
  }

  test("an admitted retry of a paused turn reuses its parent and leaves effort mapping to the proxy", async () => {
    if (!handle) throw new Error("DB not initialized");
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());
    const threadId = `th-retry-${Date.now()}`;
    const messages: Message[] = [{ id: "question", role: "user", content: "你好" }];
    await backend.client.getOrCreateThread({ threadId, userId: OWNER_ID, agentId: BOT_ID });
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      [threadId, JSON.stringify(messages)],
    );
    await backend.inbox.pause(threadId);
    const { revision } = await truncateThread(handle.db, {
      threadId, ownerUserId: OWNER_ID, fromMessageId: "question", mode: "regenerate",
    });
    const { record } = await backend.commands.accept(OWNER_ID, BOT_ID, {
      threadId, runId: "retry", messages, tools: [], context: [], state: {},
      forwardedProps: { chisabotRegenerateRevision: revision },
    });
    const agent = makeCoreRoutedAgent("medium");
    const pin = await agent.prepareAdmissionPin({ actorId: OWNER_ID, threadId, runId: record.run_id });
    if (pin) await coreEngineService.commitAdmissionPin(pin);
    const events = await lastValueFrom(
      backend.runner.run({ threadId, agent, input: record.input }).pipe(toArray()),
    );
    expect(events.some((event) => event.type === EventType.RUN_FINISHED)).toBe(true);
    expect(await backend.inbox.isPaused(threadId)).toBe(false);
    expect(fakeHost.lastPrimary?.model).toBe("test-model");
    expect(fakeHost.lastPrimary?.reasoningEffort).toBeUndefined();
  }, 20_000);

  test("restarting after accepting a regenerate on a paused thread recovers the accepted command instead of rejecting 409", async () => {
    if (!handle) throw new Error("DB not initialized");
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());
    const threadId = `th-retry-recover-${Date.now()}`;
    const messages: Message[] = [{ id: "question", role: "user", content: "你好" }];
    await backend.client.getOrCreateThread({ threadId, userId: OWNER_ID, agentId: BOT_ID });
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      [threadId, JSON.stringify(messages)],
    );
    await backend.inbox.pause(threadId);
    const { revision } = await truncateThread(handle.db, {
      threadId, ownerUserId: OWNER_ID, fromMessageId: "question", mode: "regenerate",
    });
    const { record } = await backend.commands.accept(OWNER_ID, BOT_ID, {
      threadId, runId: `retry-recover-${Date.now()}`, messages, tools: [], context: [], state: {},
      forwardedProps: { chisabotRegenerateRevision: revision },
    });
    const agent = makeCoreRoutedAgent();
    const pin = await agent.prepareAdmissionPin({ actorId: OWNER_ID, threadId, runId: record.run_id });
    if (pin) await coreEngineService.commitAdmissionPin(pin);
    // Simulate recoverPendingConversations replaying an accepted command after restart
    // (before executeRun reached startExplicitTurn or created a DSH journal row).
    const events = await lastValueFrom(
      backend.runner
        .run({ threadId, agent, input: record.input, recover: true, join: false })
        .pipe(toArray()),
    );
    expect(events.some((event) => event.type === EventType.RUN_FINISHED)).toBe(true);
    expect(await backend.inbox.isPaused(threadId)).toBe(false);

    // A stopped regenerate command replayed under recover=true (even with no DSH journal row)
    // must still be blocked when the inbox is paused.
    const stoppedThreadId = `th-retry-stopped-${Date.now()}`;
    await backend.client.getOrCreateThread({ threadId: stoppedThreadId, userId: OWNER_ID, agentId: BOT_ID });
    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_threads SET messages=$2::text::jsonb WHERE id=$1",
      [stoppedThreadId, JSON.stringify(messages)],
    );
    await backend.inbox.pause(stoppedThreadId);
    const { revision: stoppedRev } = await truncateThread(handle.db, {
      threadId: stoppedThreadId, ownerUserId: OWNER_ID, fromMessageId: "question", mode: "regenerate",
    });
    const { record: stoppedRecord } = await backend.commands.accept(OWNER_ID, BOT_ID, {
      threadId: stoppedThreadId, runId: `retry-stopped-${Date.now()}`, messages, tools: [], context: [], state: {},
      forwardedProps: { chisabotRegenerateRevision: stoppedRev },
    });
    await backend.commands.status(stoppedThreadId, stoppedRecord.run_id, "stopped");
    const stoppedEvents = await lastValueFrom(
      backend.runner
        .run({ threadId: stoppedThreadId, agent: makeCoreRoutedAgent(), input: stoppedRecord.input, recover: true, join: false })
        .pipe(toArray()),
    );
    expect(stoppedEvents.some((event) => event.type === EventType.RUN_FINISHED)).toBe(false);
    expect(
      stoppedEvents.some(
        (event) =>
          event.type === EventType.RUN_ERROR &&
          String((event as { message?: unknown }).message ?? "").includes("保留的消息已暂停"),
      ),
    ).toBe(true);
    expect(await backend.inbox.isPaused(stoppedThreadId)).toBe(true);
  }, 20_000);

  test("normal send via CoreRoutedAgent settles chisabot_dsh_runs immediately and recovery sweep never emits false edit error", async () => {
    if (!handle) throw new Error("DB not initialized");
    const sql = handle.db.$client;
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());

    const threadId = `th-normal-${Date.now()}`;
    const runId = `run-normal-${Date.now()}`;
    const userMsg: Message = {
      id: `msg-user-${Date.now()}`,
      role: "user",
      content: "你好啊星灵",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = makeCoreRoutedAgent();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [userMsg],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const preparedPin = await agent.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId,
    });
    expect(preparedPin).not.toBeNull();
    if (preparedPin) {
      await coreEngineService.commitAdmissionPin(preparedPin);
    }

    const log = spyOn(console, "info");
    try {
      const events = await withRequestTiming(
        () =>
          lastValueFrom(backend.runner.run({ threadId, agent, input }).pipe(toArray())),
        performance.now() - 500,
      );
      expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
      expect(events.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
      const timings = log.mock.calls
        .map(([line]) => line)
        .filter((line) => typeof line === "string" && line.startsWith('{"type":"run-timing"'))
        .map((line) => JSON.parse(line))
        .filter((event) => event.runId === runId);
      expect(timings).toHaveLength(1);
      expect(timings[0]).toMatchObject({
        outcome: "finished",
        assembleMs: expect.any(Number),
        prepareMs: expect.any(Number),
        remoteStartMs: expect.any(Number),
      });
      expect(timings[0].queueMs).toBeGreaterThanOrEqual(500);
      expect(timings[0].firstTextMs).toBeGreaterThanOrEqual(timings[0].queueMs);
      expect(timings[0].totalMs).toBeGreaterThanOrEqual(timings[0].firstTextMs);
      expect(JSON.stringify(timings)).not.toContain(userMsg.content);
    } finally {
      log.mockRestore();
    }

    // CoreRoutedAgent must preserve executionSettled after stream completion so runner settles chisabot_dsh_runs.
    expect(isDshExecutionSettled(agent)).toBe(true);
    expect(isDshExecutionSettled(agent.clone())).toBe(false);
    const dshRow = await journal.get(threadId, runId);
    expect(dshRow?.status).toBe("settled");

    // Wait for post-commit promotion to complete chisabot_run_core_bindings.state = 'completed'.
    await waitForCondition(async () => {
      const pin = await coreStore.getRunBinding(runId);
      return pin?.state === "completed";
    });

    // connect() must immediately observe completion with RUN_FINISHED (no pending hang, no RUN_ERROR).
    const connectEvents = await lastValueFrom(
      backend.runner
        .connect({ threadId, agentId: BOT_ID, runId })
        .pipe(toArray()),
    );
    expect(connectEvents.some((e) => e.type === EventType.RUN_FINISHED)).toBe(
      true,
    );
    expect(connectEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(
      false,
    );

    // Triggering the periodic recovery sweep must be a complete no-op (never emits "这段对话已被编辑...").
    let buildCalls = 0;
    await recoverConversations({
      backend,
      journal,
      coreStore,
      buildAgentFor: async () => {
        buildCalls += 1;
        return makeCoreRoutedAgent();
      },
    });
    expect(buildCalls).toBe(0);

    const errorRows = await sql.unsafe<{ event: BaseEvent }[]>(
      "SELECT event FROM chisabot_local_events WHERE thread_id=$1 AND event->>'type'='RUN_ERROR'",
      [threadId],
    );
    expect(errorRows).toHaveLength(0);

    // Sending a second normal message in the same thread must also succeed cleanly and reuse the session.
    const runId2 = `run-normal-2-${Date.now()}`;
    const userMsg2: Message = {
      id: `msg-user-2-${Date.now()}`,
      role: "user",
      content: "帮我总结一下今天安排",
    };
    const agent2 = makeCoreRoutedAgent();
    const [threadRow] = await sql.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    const input2: RunAgentInput = {
      threadId,
      runId: runId2,
      state: {},
      messages: [...(threadRow?.messages ?? []), userMsg2],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin2 = await agent2.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId: runId2,
    });
    if (pin2) await coreEngineService.commitAdmissionPin(pin2);

    const events2 = await lastValueFrom(
      backend.runner
        .run({ threadId, agent: agent2, input: input2 })
        .pipe(toArray()),
    );
    expect(events2.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
    expect(events2.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect((await journal.get(threadId, runId2))?.status).toBe("settled");
  }, 20_000);

  test("crash-window reconciliation settles already-finished projecting DSH runs without false edit-conflict error, while preserving genuine uncommitted projecting recovery", async () => {
    if (!handle) throw new Error("DB not initialized");
    const sql = handle.db.$client;
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());

    const threadId = `th-crash-reconcile-${Date.now()}`;
    const runId = `run-crash-reconcile-${Date.now()}`;
    const userMsg: Message = {
      id: `msg-crash-${Date.now()}`,
      role: "user",
      content: "测试崩溃窗口对账",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = makeCoreRoutedAgent();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [userMsg],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin = await agent.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId,
    });
    if (pin) await coreEngineService.commitAdmissionPin(pin);

    await lastValueFrom(
      backend.runner.run({ threadId, agent, input }).pipe(toArray()),
    );
    await waitForCondition(async () => {
      const p = await coreStore.getRunBinding(runId);
      return p?.state === "completed";
    });

    // Simulate a crash that happened right after chisabot_local_runs='finished' + RUN_FINISHED,
    // leaving chisabot_dsh_runs stuck at 'projecting'.
    await sql.unsafe(
      "UPDATE chisabot_dsh_runs SET status='projecting' WHERE thread_id=$1 AND run_id=$2",
      [threadId, runId],
    );

    let buildCalls = 0;
    await recoverConversations({
      backend,
      journal,
      coreStore,
      buildAgentFor: async () => {
        buildCalls += 1;
        return makeCoreRoutedAgent();
      },
    });
    expect(buildCalls).toBe(0);
    expect((await journal.get(threadId, runId))?.status).toBe("settled");

    // Negative check: an uncommitted 'projecting' run (chisabot_local_runs still 'running')
    // MUST NOT be falsely marked settled by journal.reconcileSettled().
    const threadUncommitted = `th-uncommitted-${Date.now()}`;
    const runUncommitted = `run-uncommitted-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId: threadUncommitted,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    await sql.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1,$2,'running')",
      [threadUncommitted, runUncommitted],
    );
    await journal.accept({
      thread_id: threadUncommitted,
      run_id: runUncommitted,
      owner_user_id: OWNER_ID,
      bot_id: BOT_ID,
      session_id: `sess-uncommitted-${Date.now()}`,
      binding_revision: 1,
      generation: GENERATION,
      baseline: -1,
      input: {
        threadId: threadUncommitted,
        runId: runUncommitted,
        state: {},
        messages: [{ id: "m-uncommitted", role: "user", content: "hi" }],
        tools: [],
        context: [],
        forwardedProps: {},
      },
      initiator: { kind: "person" },
      request_id: "m-uncommitted",
    });
    await journal.status(threadUncommitted, runUncommitted, "projecting");
    await journal.reconcileSettled();
    expect((await journal.get(threadUncommitted, runUncommitted))?.status).toBe(
      "projecting",
    );
    // Clean up synthetic pending row so later sweeps stay isolated.
    await journal.status(threadUncommitted, runUncommitted, "interrupted");
  }, 20_000);

  test("genuine conversation edit/truncate still rejects stale old-version DSH recovery with edit-conflict error", async () => {
    if (!handle) throw new Error("DB not initialized");
    const sql = handle.db.$client;
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());

    const threadId = `th-real-edit-${Date.now()}`;
    const run1 = `run-real-edit-1-${Date.now()}`;
    const msg1: Message = {
      id: `msg-edit-1-${Date.now()}`,
      role: "user",
      content: "第一轮问题",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent1 = makeCoreRoutedAgent();
    const input1: RunAgentInput = {
      threadId,
      runId: run1,
      state: {},
      messages: [msg1],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin1 = await agent1.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId: run1,
    });
    if (pin1) await coreEngineService.commitAdmissionPin(pin1);

    await lastValueFrom(
      backend.runner
        .run({ threadId, agent: agent1, input: input1 })
        .pipe(toArray()),
    );
    expect((await journal.get(threadId, run1))?.status).toBe("settled");

    // Second turn so we can perform a real user edit on msg2 while msg1 remains in history.
    const run2 = `run-real-edit-2-${Date.now()}`;
    const msg2: Message = {
      id: `msg-edit-2-${Date.now()}`,
      role: "user",
      content: "准备被编辑的第二轮问题",
    };
    const [threadBefore2] = await sql.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    const agent2 = makeCoreRoutedAgent();
    const input2: RunAgentInput = {
      threadId,
      runId: run2,
      state: {},
      messages: [...(threadBefore2?.messages ?? []), msg2],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin2 = await agent2.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId: run2,
    });
    if (pin2) await coreEngineService.commitAdmissionPin(pin2);
    await lastValueFrom(
      backend.runner
        .run({ threadId, agent: agent2, input: input2 })
        .pipe(toArray()),
    );

    // Perform a real user edit/truncate from msg2: bumps truncation count and revokes active DSH binding.
    await truncateThread(handle.db, {
      threadId,
      ownerUserId: OWNER_ID,
      fromMessageId: msg2.id,
      mode: "edit",
    });

    // Approval continuation check must refuse old-version binding after edit.
    const refusal = await journal.continuationRefusal(threadId, run1);
    expect(refusal).toBe("这段对话已被编辑，旧版本的批准不能继续执行。");

    // Simulate an uncommitted pre-edit stale run attempt for run1 (holding pre-edit revision/session).
    await sql.unsafe(
      "UPDATE chisabot_local_runs SET status='running', finished_at=NULL WHERE thread_id=$1 AND run_id=$2",
      [threadId, run1],
    );
    await sql.unsafe(
      "UPDATE chisabot_dsh_runs SET status='observing', stop_requested=false WHERE thread_id=$1 AND run_id=$2",
      [threadId, run1],
    );
    useHostClient(fakeHost.createClient());
    const staleAgent = makeCoreRoutedAgent();
    const staleEvents = await lastValueFrom(
      backend.runner
        .run({ threadId, agent: staleAgent, input: input1, recover: true })
        .pipe(toArray()),
    );
    const errEvent = staleEvents.find(
      (e): e is BaseEvent & { message?: string } =>
        e.type === EventType.RUN_ERROR,
    );
    expect(errEvent?.message).toBe(
      "这段对话已被编辑，旧版本的执行不能写入当前对话。",
    );
    expect((await journal.get(threadId, run1))?.status).toBe("interrupted");
  }, 20_000);

  test("transient mid-turn observer disconnect leaves run recoverable without poisoning runPin to failed", async () => {
    if (!handle) throw new Error("DB not initialized");
    fakeHost = new FakeDshHost();
    useHostClient(
      fakeHost.createClient({
        disconnectAfterPrompt: true,
        failHealthProbe: true,
      }),
    );

    const threadId = `th-disconnect-${Date.now()}`;
    const runId = `run-disconnect-${Date.now()}`;
    const userMsg: Message = {
      id: `msg-disconnect-${Date.now()}`,
      role: "user",
      content: "断线恢复测试",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = makeCoreRoutedAgent();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [userMsg],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin = await agent.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId,
    });
    if (pin) await coreEngineService.commitAdmissionPin(pin);

    const firstAttemptEvents = await lastValueFrom(
      backend.runner.run({ threadId, agent, input }).pipe(toArray()),
    );
    expect(firstAttemptEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(
      true,
    );
    // Execution did NOT settle (host was unreachable after prompt submission).
    expect(isDshExecutionSettled(agent)).toBe(false);
    expect((await journal.get(threadId, runId))?.status).toBe("observing");
    // Crucial: runPin must remain non-terminal ('running'), NOT poisoned to 'failed'.
    expect((await coreStore.getRunBinding(runId))?.state).toBe("running");

    // Host becomes reachable again; recovery must complete cleanly without edit-conflict error.
    useHostClient(fakeHost.createClient());
    const recoveryAgent = makeCoreRoutedAgent();
    const recoveryEvents = await lastValueFrom(
      backend.runner
        .run({ threadId, agent: recoveryAgent, input, recover: true })
        .pipe(toArray()),
    );
    expect(
      recoveryEvents.filter((e) => e.type === EventType.RUN_ERROR),
    ).toEqual([]);
    expect(recoveryEvents.some((e) => e.type === EventType.RUN_FINISHED)).toBe(
      true,
    );
    expect((await journal.get(threadId, runId))?.status).toBe("settled");
    await waitForCondition(async () => {
      const updatedPin = await coreStore.getRunBinding(runId);
      return updatedPin?.state === "completed";
    });
  }, 20_000);

  test("same-run multi-segment continuation preserves DSH binding revision/session and settles cleanly", async () => {
    if (!handle) throw new Error("DB not initialized");
    const sql = handle.db.$client;
    fakeHost = new FakeDshHost();
    useHostClient(fakeHost.createClient());

    const threadId = `th-multiseg-${Date.now()}`;
    const runId = `run-multiseg-${Date.now()}`;
    const msg1: Message = {
      id: `msg-seg1-${Date.now()}`,
      role: "user",
      content: "第一段消息",
    };
    const msg2: Message = {
      id: `msg-seg2-${Date.now()}`,
      role: "user",
      content: "第二段追加消息",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = makeCoreRoutedAgent();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [msg1],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin = await agent.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId,
    });
    if (pin) await coreEngineService.commitAdmissionPin(pin);

    // Enqueue a follow-up inbox item right after segment 0 submits its prompt so the runner
    // enters segment 1 on the same runId and CoreRoutedAgent.
    let enqueuedFollowup = false;
    fakeHost.onPrompt = async (_text, turn) => {
      if (turn === 1 && !enqueuedFollowup) {
        enqueuedFollowup = true;
        await sql.unsafe(
          `INSERT INTO chisabot_thread_inbox (id, thread_id, owner_user_id, message, status, kind, delivery_mode)
           VALUES ($1, $2, $3, $4::text::jsonb, 'queued', 'message', 'queue')`,
          [msg2.id, threadId, OWNER_ID, JSON.stringify(msg2)],
        );
      }
    };

    const events = await lastValueFrom(
      backend.runner.run({ threadId, agent, input }).pipe(toArray()),
    );
    expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
    expect(events.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect((await journal.get(threadId, runId))?.status).toBe("settled");

    const [threadRow] = await sql.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id=$1",
      [threadId],
    );
    const assistantTexts = (threadRow?.messages ?? [])
      .filter((m) => m.role === "assistant")
      .map((m) => (typeof m.content === "string" ? m.content : ""));
    expect(assistantTexts.length).toBeGreaterThanOrEqual(2);
    expect(assistantTexts.some((t) => t.includes("第二段追加消息"))).toBe(true);
  }, 20_000);

  test("stop requested during mid-turn disconnect keeps runPin in stopping so recovery delivers stop without false edit-conflict error", async () => {
    if (!handle) throw new Error("DB not initialized");
    fakeHost = new FakeDshHost();
    useHostClient(
      fakeHost.createClient({
        disconnectAfterPrompt: true,
        failHealthProbe: true,
        failStop: true,
      }),
    );

    const threadId = `th-stop-disconnect-${Date.now()}`;
    const runId = `run-stop-disconnect-${Date.now()}`;
    const userMsg: Message = {
      id: `msg-stop-disconnect-${Date.now()}`,
      role: "user",
      content: "断线期间点击停止",
    };

    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const agent = makeCoreRoutedAgent();
    const input: RunAgentInput = {
      threadId,
      runId,
      state: {},
      messages: [userMsg],
      tools: [],
      context: [],
      forwardedProps: {},
    };
    const pin = await agent.prepareAdmissionPin({
      actorId: OWNER_ID,
      threadId,
      runId,
    });
    if (pin) await coreEngineService.commitAdmissionPin(pin);

    // Request Stop right as the DSH host disconnects after prompt submission.
    fakeHost.onBeforeDisconnectThrow = async () => {
      await journal.stop(threadId, runId);
      agent.abortRun();
    };

    await lastValueFrom(
      backend.runner.run({ threadId, agent, input }).pipe(toArray()),
    );
    // Unsettled stop-during-disconnect must NOT mark runPin terminal 'cancelled' prematurely.
    expect(isDshExecutionSettled(agent)).toBe(false);
    const pendingRow = await journal.get(threadId, runId);
    expect(pendingRow?.status).toBe("observing");
    expect(pendingRow?.stop_requested).toBe(true);
    expect((await coreStore.getRunBinding(runId))?.state).toBe("stopping");

    // Host comes back online: recovery must deliver stop to host and settle cleanly as cancelled
    // without falsely emitting "这段对话已被编辑，旧版本的执行不能写入当前对话。".
    fakeHost.onBeforeDisconnectThrow = undefined;
    useHostClient(fakeHost.createClient());
    const recoveryAgent = makeCoreRoutedAgent();
    const recoveryEvents = await lastValueFrom(
      backend.runner
        .run({ threadId, agent: recoveryAgent, input, recover: true })
        .pipe(toArray()),
    );
    expect(fakeHost.stopCalls).toBeGreaterThanOrEqual(1);
    const errEvent = recoveryEvents.find(
      (e): e is BaseEvent & { code?: string; message?: string } =>
        e.type === EventType.RUN_ERROR,
    );
    expect(errEvent?.code).toBe("DSH_RUN_CANCELLED");
    expect(errEvent?.message).not.toContain("这段对话已被编辑");
    expect((await journal.get(threadId, runId))?.status).toBe("settled");
    expect((await coreStore.getRunBinding(runId))?.state).toBe("cancelled");
  }, 20_000);
});
