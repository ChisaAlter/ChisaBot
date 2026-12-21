import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type Message,
  type RunAgentInput,
} from "@ag-ui/client";
import type { LanguageModel } from "ai";
import { firstValueFrom, Observable, toArray } from "rxjs";
import type { TriageExecutionPhase } from "../../shared/interaction-protocol";
import { ClassicRuntimeAgent } from "../src/agents/classic-runtime";
import { createConfirmationResumer } from "../src/conversations/confirmation-resume";
import {
  type ActiveTurnTriageContext,
  type DemoteActiveTurnInput,
  type DemoteActiveTurnResult,
  MID_TURN_CONTROL_PROTOCOL,
  type MidTurnControlCapability,
  type MidTurnControlParticipant,
  readMidTurnControl,
} from "../src/conversations/mid-turn-control";
import { createDshToolGateway } from "../src/conversations/tool-gateway";
import { createToolOperationStore } from "../src/conversations/tool-operations";
import { createPgliteDatabase } from "../src/db/pglite-client";
import {
  createLocalConversations,
  type LocalConversationBackend,
} from "../src/local-conversations";
import type { PostgresAgentRunner } from "../src/local-conversations/agent-runner";
import type {
  ServerQueuedTurnDispatchInput,
  ThreadRouteWorkers,
} from "../src/local-conversations/route-context";
import type {
  CreateStagingDemotedWorkerInput,
  StagingWorkerRecord,
} from "../src/workers/types";

const OWNER_ID = "user-handoff-test";
const BOT_ID = "bot-handoff-test";

type ControllableRunHandle = {
  agent: AbstractAgent;
  started: Promise<void>;
  setPhase: (phase: TriageExecutionPhase) => void;
  setWorkspaceLockKey: (key: string | null) => void;
  emitDelta: (text: string) => void;
  finish: () => void;
  fail: (message: string) => void;
  abortCount: () => number;
  demoteCalls: DemoteActiveTurnInput[];
};

function makeControllableAgent(options?: {
  phase?: TriageExecutionPhase;
  workspaceLockKey?: string | null;
  autoFinishOnDemote?: boolean;
  rejectDemote?: boolean;
}): ControllableRunHandle {
  let phase: TriageExecutionPhase = options?.phase ?? "model_streaming";
  let workspaceLockKey: string | null = options?.workspaceLockKey ?? null;
  let aborted = 0;
  let runInvocation = 0;
  let resolveStarted = () => {};
  let finishFn: (() => void) | null = null;
  let failFn: ((message: string) => void) | null = null;
  let deltaFn: ((text: string) => void) | null = null;
  let partialText = "";
  const demoteCalls: DemoteActiveTurnInput[] = [];
  const started = new Promise<void>((resolve) => {
    resolveStarted = resolve;
  });

  class ControllableAgent
    extends AbstractAgent
    implements MidTurnControlParticipant
  {
    private activeRunId = "";
    private startedAtMs = Date.now();
    private lastEventAtMs = Date.now();
    private hasChunk = false;

    constructor() {
      super({ agentId: BOT_ID });
    }

    readonly [MID_TURN_CONTROL_PROTOCOL] = (): MidTurnControlCapability => ({
      kernel: "classic",
      inspectExecutionPhase: () => phase,
      inspectActiveContext: (): Partial<ActiveTurnTriageContext> => ({
        runId: this.activeRunId,
        phase,
        kernel: "classic",
        partialOutputExcerpt: partialText,
        elapsedMs: Math.max(0, Date.now() - this.startedAtMs),
        msSinceLastEvent: Math.max(0, Date.now() - this.lastEventAtMs),
        msSinceAttemptStart: Math.max(0, Date.now() - this.startedAtMs),
        hasEmittedFirstChunkInAttempt: this.hasChunk,
        workspaceLockKey,
      }),
      demoteActiveTurn: async (
        input: DemoteActiveTurnInput,
      ): Promise<DemoteActiveTurnResult> => {
        demoteCalls.push(input);
        if (options?.rejectDemote) {
          return { accepted: false, reason: "forced_reject" };
        }
        if (options?.autoFinishOnDemote !== false) {
          queueMicrotask(() => finishFn?.());
        }
        return {
          accepted: true,
          mode: "snapshot_handoff",
          deferredToSafeBoundary: false,
          visiblePartialText: partialText,
        };
      },
    });

    override abortRun() {
      aborted += 1;
      finishFn?.();
    }

    override run(input: RunAgentInput): Observable<BaseEvent> {
      runInvocation += 1;
      const invocation = runInvocation;
      this.activeRunId = input.runId;
      this.startedAtMs = Date.now();
      this.lastEventAtMs = Date.now();
      return new Observable<BaseEvent>((subscriber) => {
        let closed = false;
        const msgId = `asst-${input.runId}-${invocation}`;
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
        deltaFn = (text: string) => {
          if (closed) return;
          this.hasChunk = true;
          this.lastEventAtMs = Date.now();
          partialText += text;
          subscriber.next({
            type: EventType.TEXT_MESSAGE_CONTENT,
            messageId: msgId,
            delta: text,
          } as BaseEvent);
        };
        finishFn = () => {
          if (closed) return;
          closed = true;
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
        };
        failFn = (message: string) => {
          if (closed) return;
          closed = true;
          subscriber.next({
            type: EventType.RUN_ERROR,
            message,
          } as BaseEvent);
          subscriber.complete();
        };
        deltaFn(invocation === 1 ? "开始分析目标任务…" : "已按新指令继续处理");
        if (invocation === 1) {
          resolveStarted();
        } else {
          queueMicrotask(() => finishFn?.());
        }
        return () => {
          closed = true;
        };
      });
    }

    override clone(): AbstractAgent {
      return new ControllableAgent();
    }
  }

  return {
    agent: new ControllableAgent(),
    started,
    setPhase: (next) => {
      phase = next;
    },
    setWorkspaceLockKey: (key) => {
      workspaceLockKey = key;
    },
    emitDelta: (text) => deltaFn?.(text),
    finish: () => finishFn?.(),
    fail: (msg) => failFn?.(msg),
    abortCount: () => aborted,
    demoteCalls,
  };
}

describe("Busy-Send Smart Handoff Runtime, MID_TURN_CONTROL_PROTOCOL & Overrides (Wave 2)", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let backend: LocalConversationBackend;
  let dispatchedTurns: ServerQueuedTurnDispatchInput[] = [];
  let stagedWorkers: StagingWorkerRecord[] = [];
  let activatedWorkerIds: string[] = [];
  let discardedWorkers: Array<{ workerId: string; reason: string }> = [];
  let startedWorkers: Array<{ id: string; title: string; task: string; dispatchKey?: string | null }> = [];
  let cancelledWorkerIds: string[] = [];
  let pumpCount = 0;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
    backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
    const fakeWorkers: ThreadRouteWorkers = {
      async list() {
        return [];
      },
      async start(input) {
        const id = `wk-started-${startedWorkers.length + 1}`;
        startedWorkers.push({
          id,
          title: input.title,
          task: input.task,
          dispatchKey: input.dispatchKey,
        });
        return { id, title: input.title, status: "queued" };
      },
      async createStagingDemotedWorker(
        input: CreateStagingDemotedWorkerInput,
      ): Promise<StagingWorkerRecord> {
        const record: StagingWorkerRecord = {
          id: `wk-staged-${stagedWorkers.length + 1}`,
          ownerUserId: input.ownerUserId,
          parentThreadId: input.parentThreadId,
          agentId: input.agentId,
          threadId: `worker-th-${stagedWorkers.length + 1}`,
          title: input.title,
          status: "staging",
          originKind: "demoted_turn",
          demotedFromRunId: input.demotedFromRunId,
          demotedByMessageId: input.demotedByMessageId,
          demotionMode: input.demotionMode,
          handoffContext: input.handoffContext ?? null,
          adoptedDshSessionId: input.adoptedDshSessionId ?? null,
          adoptedLocalAgentTaskId: input.adoptedLocalAgentTaskId ?? null,
          adoptedToolOpId: input.adoptedToolOpId ?? null,
          adoptedConfirmId: input.adoptedConfirmId ?? null,
        };
        stagedWorkers.push(record);
        return record;
      },
      async updateStagingDemotedWorker(workerId, patch) {
        const found = stagedWorkers.find((w) => w.id === workerId);
        if (!found) return null;
        if (patch.demotionMode) found.demotionMode = patch.demotionMode;
        if (patch.handoffContext !== undefined)
          found.handoffContext = patch.handoffContext;
        return found;
      },
      async activateStagingWorkerInTx(_tx, workerId) {
        activatedWorkerIds.push(workerId);
        return { id: workerId };
      },
      async discardStagingWorker(workerId, reason = "demote_aborted") {
        discardedWorkers.push({ workerId, reason });
        return true;
      },
      pump() {
        pumpCount += 1;
      },
      async steer() {},
      async cancel(_threadId, workerId) {
        cancelledWorkerIds.push(workerId);
        return { cancelled: true, status: "cancelled", irreversible: false };
      },
    };
    backend.setWorkers(fakeWorkers as unknown as Parameters<LocalConversationBackend["setWorkers"]>[0]);
    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  async function postInbox(threadId: string, body: unknown) {
    const res = await backend.handle(
      new Request(`http://localhost/api/conversations/threads/${threadId}/inbox`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      OWNER_ID,
    );
    if (!res) throw new Error("POST /inbox not handled");
    return {
      status: res.status,
      json: (await res.json()) as Record<string, unknown>,
    };
  }

  async function patchInbox(threadId: string, body: unknown) {
    const res = await backend.handle(
      new Request(`http://localhost/api/conversations/threads/${threadId}/inbox`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      OWNER_ID,
    );
    if (!res) throw new Error("PATCH /inbox not handled");
    return {
      status: res.status,
      json: (await res.json()) as Record<string, unknown>,
    };
  }

  test("MID_TURN_CONTROL_PROTOCOL prevents Classic write_tool mid-turn abort while allowing model_streaming cut", async () => {
    const threadId = `th-write-guard-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeControllableAgent({ phase: "write_tool" });
    expect(readMidTurnControl(ctrl.agent)?.kernel).toBe("classic");

    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-write-guard",
            messages: [{ id: "u-w1", role: "user", content: "写文件任务" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const runner = backend.runner as PostgresAgentRunner;
    // During write_tool: steerActive MUST NOT abortRun (LangGraph zero-orphan-tool-use invariant!)
    const steerDuringWrite = await runner.steerActive(threadId, {
      id: "u-steer-write",
      role: "user",
      content: "改用中文写",
    });
    expect(steerDuringWrite.action).toBe("queued");
    expect(ctrl.abortCount()).toBe(0);

    // Once phase switches back to model_streaming: steerActive cuts immediately!
    ctrl.setPhase("model_streaming");
    const steerDuringStream = await runner.steerActive(
      threadId,
      {
        id: "u-steer-stream",
        role: "user",
        content: "停一下，改成英文",
      },
      { forceCut: true },
    );
    expect(steerDuringStream.action).toBe("segment-cut");
    expect(ctrl.abortCount()).toBe(1);

    ctrl.finish();
    await runPromise;
  });

  test("pendingHandoffs 5s bridge keeps runner.connect() attached seamlessly across turn handoff", async () => {
    const threadId = `th-bridge-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const nextRunId = `run-bridged-${Date.now()}`;
    (backend.runner as PostgresAgentRunner).registerPendingHandoff(
      threadId,
      nextRunId,
    );

    // connect() called BEFORE Run B starts — must wait on pendingHandoffs rather than returning null!
    const eventsPromise = firstValueFrom(
      backend.runner.connect({ threadId }).pipe(toArray()),
    );

    // Start Run B 40ms later
    const ctrl = makeControllableAgent();
    const timer = setTimeout(() => {
      const sub = backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: nextRunId,
            messages: [{ id: "u-b", role: "user", content: "新回合 B" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .subscribe({ error: () => {} });
      void ctrl.started.then(() => {
        ctrl.finish();
        setTimeout(() => sub.unsubscribe(), 30);
      });
    }, 40);

    const events = await eventsPromise;
    clearTimeout(timer);
    expect(
      events.some(
        (e) =>
          e.type === EventType.RUN_STARTED &&
          (e as { runId?: unknown }).runId === nextRunId,
      ),
    ).toBe(true);
    expect(events.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
  });

  test("P0 coreSessionLedger runs strictly before P10 queue drain, and chisabot.queue.draining precedes RUN_FINISHED", async () => {
    dispatchedTurns = [];
    const threadId = `th-priority-drain-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    const callOrder: string[] = [];
    const unsubscribeP0 = backend.addRunCommittedListener(
      ({ threadId: tid }) => {
        if (tid === threadId) callOrder.push("P0:coreSessionLedger");
      },
      { priority: 0 },
    );
    let resolveDrain = () => {};
    const drained = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });
    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
      if (input.threadId === threadId) {
        callOrder.push("P10:drainNextQueuedTurn");
        resolveDrain();
      }
    });

    const ctrl = makeControllableAgent();
    const eventsPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-a-drain",
            messages: [{ id: "u-a1", role: "user", content: "第一轮" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    // Enqueue 1 item in queue mode while Run A is active
    const enqueued = await postInbox(threadId, {
      id: "q-next",
      text: "下一轮排队任务",
      mode: "queue",
    });
    expect(enqueued.status).toBe(200);

    ctrl.finish();
    const events = await eventsPromise;
    await drained;
    unsubscribeP0();
    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
    });

    // chisabot.queue.draining MUST appear strictly BEFORE RUN_FINISHED!
    const drainingIdx = events.findIndex(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as { name?: unknown }).name === "chisabot.queue.draining",
    );
    const finishedIdx = events.findIndex(
      (e) => e.type === EventType.RUN_FINISHED,
    );
    expect(drainingIdx).toBeGreaterThanOrEqual(0);
    expect(finishedIdx).toBeGreaterThan(drainingIdx);
    expect(callOrder).toEqual([
      "P0:coreSessionLedger",
      "P10:drainNextQueuedTurn",
    ]);
    expect(dispatchedTurns.at(-1)?.commandId).toBe("q-next");
  });

  test("smart mode status_check replies with live statusSnapshot, emits chisabot.turn.status_reply, and leaves transcript & active run untouched", async () => {
    const threadId = `th-smart-status-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const observed: BaseEvent[] = [];
    const unobserve = backend.control.observe(threadId, (event) => {
      observed.push(event);
    });
    const ctrl = makeControllableAgent({ phase: "read_tool" });
    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-status-a",
            messages: [{ id: "u-sa", role: "user", content: "分析代码库" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const res = await postInbox(threadId, {
      id: "u-ping",
      text: "你卡住了吗？",
      mode: "smart",
    });
    expect(res.status).toBe(200);
    expect(res.json.committedAction).toBe("status_replied");
    expect(res.json.overrideEligible).toBe(false);
    expect(
      (res.json.statusSnapshot as { phase?: string } | undefined)?.phase,
    ).toBe("read_tool");
    expect(ctrl.abortCount()).toBe(0);

    // Live SSE event emitted with nested statusSnapshot + text (D1 wire contract)
    const statusEvent = observed.find(
      (e) =>
        e.type === EventType.CUSTOM &&
        (e as { name?: unknown }).name === "chisabot.turn.status_reply",
    ) as { value?: Record<string, unknown> } | undefined;
    expect(statusEvent).toBeDefined();
    expect(statusEvent?.value?.text).toBe("你卡住了吗？");
    expect(
      (statusEvent?.value?.statusSnapshot as { phase?: string } | undefined)
        ?.phase,
    ).toBe("read_tool");

    // Zero transcript pollution!
    const [row] = await handle.db.$client.unsafe<{ messages: Message[] }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    expect((row?.messages ?? []).some((m) => m.id === "u-ping")).toBe(false);

    ctrl.finish();
    await runPromise;
    unobserve();
  });

  test("smart mode demote_current_to_background commits atomic two-phase worker activation, launches Run B, and supports stop_demoted_worker", async () => {
    dispatchedTurns = [];
    stagedWorkers = [];
    activatedWorkerIds = [];
    cancelledWorkerIds = [];
    pumpCount = 0;

    const threadId = `th-smart-demote-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    let resolveLaunchB = () => {};
    const launchedB = new Promise<void>((resolve) => {
      resolveLaunchB = resolve;
    });
    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
      if (input.threadId === threadId && input.commandId === "u-demote-b") {
        resolveLaunchB();
      }
    });

    const ctrl = makeControllableAgent({ phase: "model_streaming" });
    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-demote-a",
            messages: [
              { id: "u-demote-a", role: "user", content: "写一份详细的架构报告" },
            ],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const res = await postInbox(threadId, {
      id: "u-demote-b",
      text: "先把这个放后台，帮我查一下明天的日程",
      mode: "smart",
    });
    expect(res.status).toBe(200);
    expect(res.json.committedAction).toBe("demoted_current_to_background");
    expect(res.json.overrideEligible).toBe(true);
    expect(res.json.overrideAction).toBe("stop_demoted_worker");
    const workerId = String(res.json.workerId);
    expect(workerId).toBe("wk-staged-1");
    // D2 wire contract: canonical DTO fields & public status (never leak 'staging')
    expect(res.json.fromRunId).toBe("run-demote-a");
    expect(res.json.fromMessageId).toBe("u-demote-a");
    expect(res.json.demotedWorkerId).toBe(workerId);
    expect(typeof res.json.workerTitle).toBe("string");
    expect(res.json.demotedTaskTitle).toBe(res.json.workerTitle);
    expect(
      (res.json.demotedWorker as { status?: string } | undefined)?.status,
    ).toBe("queued");
    const triageObj = res.json.triage as Record<string, unknown> | undefined;
    expect(triageObj?.fromRunId).toBe("run-demote-a");
    expect(triageObj?.fromMessageId).toBe("u-demote-a");
    expect(triageObj?.demotedWorkerId).toBe(workerId);
    expect(triageObj?.demotedTaskTitle).toBe(res.json.workerTitle);

    const runAEvents = await runPromise;
    await launchedB;

    // Calm exit: chisabot.turn.handoff + RUN_FINISHED, ZERO RUN_ERROR!
    expect(runAEvents.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect(runAEvents.some((e) => e.type === EventType.RUN_FINISHED)).toBe(true);
    expect(
      runAEvents.some(
        (e) =>
          e.type === EventType.CUSTOM &&
          (e as { name?: unknown }).name === "chisabot.turn.handoff",
      ),
    ).toBe(true);

    // Atomic DB status: chisabot_local_runs = 'demoted' + demoted_to_worker_id set
    const [runRow] = await handle.db.$client.unsafe<
      { status: string; demoted_to_worker_id: string | null }[]
    >(
      "SELECT status, demoted_to_worker_id FROM chisabot_local_runs WHERE thread_id = $1 AND run_id = $2",
      [threadId, "run-demote-a"],
    );
    expect(runRow?.status).toBe("demoted");
    expect(runRow?.demoted_to_worker_id).toBe(workerId);

    // Staged worker activated in tx & pumped + Run B dispatched!
    expect(activatedWorkerIds).toContain(workerId);
    expect(pumpCount).toBeGreaterThanOrEqual(1);
    expect(dispatchedTurns.at(-1)?.commandId).toBe("u-demote-b");
    expect(dispatchedTurns.at(-1)?.runId).toBe(String(res.json.nextRunId));

    // One-click override: stop_demoted_worker
    const stopped = await patchInbox(threadId, {
      id: "u-demote-b",
      action: "triage_override",
      override: "stop_demoted_worker",
    });
    expect(stopped.status).toBe(200);
    expect(stopped.json.committedAction).toBe("cancelled");
    expect(cancelledWorkerIds).toContain(workerId);

    backend.setServerTurnDispatcher(async (input) => {
      dispatchedTurns.push(input);
    });
  });

  test("smart mode interrupt_steer saves 15s DemoteSnapshot, blocks restore on HTTP 409 workspace_conflict, and succeeds once lock released", async () => {
    startedWorkers = [];
    const threadId = `th-smart-restore-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });

    // Inject low-confidence interrupt_steer classifier so restore_interrupted_to_background override is eligible
    backend.setTriageClassifier(async () => ({
      status: "revision",
      action: "interrupt_steer",
      subIntent: "revision",
      confidence: 0.62,
      rationaleZh: "不确定是否要修改原任务，先直接处理",
    }));

    const ctrl = makeControllableAgent({
      phase: "model_streaming",
      workspaceLockKey: "device:dev-1:cwd:/repo",
    });
    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-restore-a",
            messages: [
              { id: "u-ra", role: "user", content: "重构整个认证模块并跑测试" },
            ],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const steered = await postInbox(threadId, {
      id: "u-rb",
      text: "顺便看一下登录页样式",
      mode: "smart",
    });
    expect(steered.status).toBe(200);
    expect(steered.json.committedAction).toBe("steer_cut");
    expect(steered.json.overrideEligible).toBe(true);
    expect(steered.json.overrideAction).toBe(
      "restore_interrupted_to_background",
    );
    // D2 wire contract: interrupt_steer exposes fromRunId + fromMessageId
    expect(steered.json.fromRunId).toBe("run-restore-a");
    expect(steered.json.fromMessageId).toBe("u-ra");
    const steerTriage = steered.json.triage as
      | Record<string, unknown>
      | undefined;
    expect(steerTriage?.fromRunId).toBe("run-restore-a");
    expect(steerTriage?.fromMessageId).toBe("u-ra");

    ctrl.finish();
    await runPromise;
    backend.setTriageClassifier(undefined);

    // Foreground Run B holds conflicting workspace write lock -> MUST return HTTP 409 workspace_conflict!
    const lockAttempt = backend.resourceLocks.tryAcquireWrite({
      resourceKey: "device:dev-1:cwd:/repo",
      ownerId: "run-b-foreground",
      ownerKind: "main_run",
      threadId,
    });
    expect(lockAttempt.acquired).toBe(true);
    const conflictRes = await patchInbox(threadId, {
      id: "u-rb",
      action: "triage_override",
      override: "restore_interrupted_to_background",
    });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.json.code).toBe("workspace_conflict");
    expect(startedWorkers.length).toBe(0);

    // Release foreground lock -> retry succeeds & spawns Worker A with idempotent dispatchKey!
    if (lockAttempt.acquired) lockAttempt.lease.release();
    const restored = await patchInbox(threadId, {
      id: "u-rb",
      action: "triage_override",
      override: "restore_interrupted_to_background",
    });
    expect(restored.status).toBe(200);
    expect(restored.json.committedAction).toBe("demoted_current_to_background");
    expect(startedWorkers.length).toBe(1);
    expect(startedWorkers[0]?.dispatchKey).toBe(
      `demote:${threadId}:run-restore-a`,
    );
  });

  test("demote rejection discards staging worker cleanly and falls back to interrupt_steer", async () => {
    discardedWorkers = [];
    const threadId = `th-demote-reject-${Date.now()}`;
    await backend.client.getOrCreateThread({
      threadId,
      userId: OWNER_ID,
      agentId: BOT_ID,
    });
    const ctrl = makeControllableAgent({
      phase: "model_streaming",
      rejectDemote: true,
    });
    const runPromise = firstValueFrom(
      backend.runner
        .run({
          threadId,
          agent: ctrl.agent,
          input: {
            threadId,
            runId: "run-reject-a",
            messages: [{ id: "u-reja", role: "user", content: "生成周报" }],
            state: {},
            tools: [],
            context: [],
            forwardedProps: {},
          },
        })
        .pipe(toArray()),
    );
    await ctrl.started;

    const res = await postInbox(threadId, {
      id: "u-rejb",
      text: "先把这个放后台，帮我算一下数据",
      mode: "smart",
    });
    expect(res.status).toBe(200);
    expect(res.json.committedAction).toBe("steer_cut");
    expect(discardedWorkers.length).toBe(1);
    expect(discardedWorkers[0]?.reason).toBe("forced_reject");

    ctrl.finish();
    await runPromise;
  });

  test("D3 startup wiring smoke: DSH tool gateway transfers resourceLocks & confirmation resumer accepts onDemotedWorkerWake", async () => {
    const operations = createToolOperationStore(handle.db);
    await operations.ensure();
    const gateway = createDshToolGateway(operations, undefined, {
      database: handle.db,
      resourceLocks: backend.resourceLocks,
    });
    const resourceKey = `computer:env-smoke-${Date.now()}:fs`;
    const lockAttempt = backend.resourceLocks.tryAcquireWrite({
      resourceKey,
      ownerId: "run-smoke-a",
      ownerKind: "main_run",
      threadId: "th-smoke-d3",
    });
    expect(lockAttempt.acquired).toBe(true);

    let resolveExec = (_value: string) => {};
    const execPromise = new Promise<string>((resolve) => {
      resolveExec = resolve;
    });
    const unregister = gateway.registerInFlightWriteOp({
      operationId: "op-smoke-1",
      runId: "run-smoke-a",
      threadId: "th-smoke-d3",
      toolName: "write_file",
      toolCallId: "tc-smoke-1",
      promise: execPromise.then((content) => ({
        status: "completed" as const,
        content,
      })),
      resourceKey,
    });

    const adopted = await gateway.adoptInFlightWriteOp(
      "op-smoke-1",
      "wk-smoke-1",
      { resourceKey },
    );
    expect(adopted.adopted).toBe(true);
    expect(
      backend.resourceLocks.checkConflicts([resourceKey], "probe-owner")[0]
        ?.ownerId,
    ).toBe("wk-smoke-1");

    resolveExec("write ok");
    const outcome = await gateway.awaitAdoptedWriteOp("op-smoke-1");
    expect(outcome?.content).toBe("write ok");
    unregister();
    backend.resourceLocks.releaseByOwner("wk-smoke-1");

    // Verify createConfirmationResumer accepts onDemotedWorkerWake cleanly
    const woken: string[] = [];
    const resumer = createConfirmationResumer({
      database: handle.db,
      backend,
      confirmations: {
        durableDecision: async () => null,
      } as unknown as Parameters<typeof createConfirmationResumer>[0]["confirmations"],
      buildAgentFor: async () => makeControllableAgent().agent,
      runTurn: async () => ({
        runId: "r",
        threadId: "t",
        replyText: "",
        events: [],
      }),
      onDemotedWorkerWake: async ({ workerId }) => {
        woken.push(workerId);
      },
    });
    expect(typeof resumer).toBe("function");
    expect(woken).toEqual([]);
  });

  test("recordStatusCheck binds run_id and list() hides status_check once run leaves running state", async () => {
    const threadId = `th-status-scope-${crypto.randomUUID()}`;
    await handle.db.$client.unsafe(
      "INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages, state) VALUES ($1, $2, $3, '[]'::jsonb, '{}'::jsonb)",
      [threadId, OWNER_ID, BOT_ID],
    );
    await handle.db.$client.unsafe(
      "INSERT INTO chisabot_local_runs (thread_id, run_id, status) VALUES ($1, $2, 'running')",
      [threadId, "run-status-1"],
    );

    await backend.inbox.recordStatusCheck({
      threadId,
      ownerUserId: OWNER_ID,
      runId: "run-status-1",
      message: { id: "msg-st-1", role: "user", content: "你卡住了？" } as Message,
      statusSnapshot: {
        phase: "model_streaming",
        activeTools: [],
        elapsedMs: 2_000,
        msSinceLastEvent: 500,
        suspectedStall: false,
      },
    });

    const whileRunning = await backend.inbox.list(threadId);
    expect(whileRunning.some((item) => item.id === "msg-st-1")).toBe(true);

    await handle.db.$client.unsafe(
      "UPDATE chisabot_local_runs SET status = 'finished', finished_at = now() WHERE thread_id = $1 AND run_id = $2",
      [threadId, "run-status-1"],
    );
    const afterFinished = await backend.inbox.list(threadId);
    expect(afterFinished.some((item) => item.id === "msg-st-1")).toBe(false);
  });

  test("ClassicRuntimeAgent.demoteActiveTurn exits cleanly without emitting RUN_ERROR", async () => {
    const mockModel = {
      specificationVersion: "v3",
      provider: "mock",
      modelId: "mock-demote",
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error("unused");
      },
      doStream: async ({ abortSignal }: { abortSignal?: AbortSignal }) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue({ type: "text-start", id: "t-1" });
            controller.enqueue({ type: "text-delta", id: "t-1", delta: "正在输出" });
            const onAbort = () => {
              controller.enqueue({ type: "abort" });
              controller.close();
            };
            if (abortSignal?.aborted) {
              onAbort();
              return;
            }
            abortSignal?.addEventListener("abort", onAbort, { once: true });
          },
        });
        return { stream };
      },
    } as unknown as LanguageModel;

    const classic = new ClassicRuntimeAgent({ model: mockModel });
    const events: BaseEvent[] = [];
    const done = new Promise<void>((resolve, reject) => {
      classic
        .run({
          threadId: "th-classic-demote",
          runId: "run-classic-demote",
          messages: [{ id: "u-1", role: "user", content: "写报告" }],
          tools: [],
          context: [],
          state: {},
          forwardedProps: {},
        } as RunAgentInput)
        .subscribe({
          next: (event) => {
            events.push(event);
            if (event.type === EventType.TEXT_MESSAGE_CONTENT) {
              const ctl = readMidTurnControl(classic);
              void ctl?.demoteActiveTurn?.({
                workerId: "w-classic-1",
                replacedByMessageId: "u-2",
              });
            }
          },
          error: reject,
          complete: resolve,
        });
    });

    await done;
    expect(events.some((e) => e.type === EventType.RUN_ERROR)).toBe(false);
    expect(events.some((e) => e.type === EventType.TEXT_MESSAGE_CONTENT)).toBe(
      true,
    );
  });
});
