import type { Message } from "@ag-ui/client";
import {
  type RuntimeInstanceSpec,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import {
  ACTIVE_LOCAL_TASK,
  type AgentProfile,
  effectiveRoots,
  ISOLATION_INFO,
  type Isolation,
  isInsideRoots,
  type LlmContentPart,
  type LlmMessage,
  LOCAL_AGENT_INFO,
  LOCAL_AGENT_RESULT_MARKER,
  type LocalAgentContinueMessage,
  type LocalAgentDiff,
  type LocalAgentKind,
  type LocalAgentLine,
  type LocalAgentRunMessage,
  type LocalAgentTaskStatus,
  type LocalAgentTaskView,
  MAX_LOCAL_AGENT_WAIT_MS,
  narrowerProfile,
} from "../../../shared/local-agents";
import type { CoreRunPhase } from "../agents/core-switching-state";
import type { CoreTaskStreamEvent } from "../agents/provider-core-runtime";
import {
  connectionLanguageModel,
  type RuntimeModelConnection,
} from "../conversation-runtime";
import {
  BACKGROUND_CAPACITY,
  backgroundCount,
  executionDeadline,
  lockBackgroundAccount,
  reportCapacityState,
} from "../conversations/capacity";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import { toIsoString as iso } from "../lib/runtime-helpers";
import type { LocalRunControl } from "../local-conversations";
import type { ThreadInbox } from "../thread-inbox";
import type { TurnRunner } from "../turns/types";
import { markUntrusted } from "../untrusted-content";
import { AgentInstanceConfigCorruptError } from "./instances-store";
import {
  BUILTIN_TOOLS,
  buildFrozenInstanceSnapshot,
  CARD_LINES,
  clip,
  effectiveProfile,
  type LiveTaskState,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  MAX_TASK_EVENT_BUFFER,
  MAX_TERMINAL_EVENT_CACHE,
  RESULT_LIMIT,
  STORED_LINES,
  TASK_TIMEOUT_MS,
  type TaskRow,
} from "./runtime-registry";

export type PinLockRow = {
  run_id: string;
  state: CoreRunPhase;
  attempt: number;
  canonical_target: string;
  config_fingerprint?: string | null;
};

/** 父回合已被明确停止、取消或失败（需级联拦截或中止所有关联执行）。 */
export function isPinAbortedOrStopping(state: string): boolean {
  return state === "stopping" || state === "cancelled" || state === "failed";
}

/** 父回合已不再处于活动期（含正常 `completed`；用于核心 attempt 自身及新任务接纳）。 */
export function isPinStoppedOrTerminal(state: string): boolean {
  return isPinAbortedOrStopping(state) || state === "completed";
}

export type LocalAgentTaskStoreDeps = {
  registry: LocalAgentRuntimeRegistry;
  inbox?: ThreadInbox;
  control?: LocalRunControl;
  deliverTurn?: TurnRunner;
  agentOfThread?: (threadId: string) => Promise<string | null>;
  resolveConnectionForAgent?: (
    agentId: string,
  ) => Promise<RuntimeModelConnection>;
  /** 测试用：替换模型调用。 */
  generate?: (input: {
    agentId: string;
    system: string;
    messages: LlmMessage[];
    signal: AbortSignal;
  }) => Promise<LlmContentPart[]>;
  timeoutMs?: number;
};

export type LocalAgentTaskStore = ReturnType<typeof createLocalAgentTaskStore>;

/**
 * 本地智能体任务表存储、视图映射、事件流缓冲/重放订阅、全局锁序事务辅助、
 * 内置 agent 模型代调、容量排队派发与重启恢复模块。
 */
export function createLocalAgentTaskStore(deps: LocalAgentTaskStoreDeps) {
  const { registry } = deps;
  const {
    sql,
    deviceStore,
    instancesStore,
    settingsFor,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    resolveTargetDevice,
  } = registry;

  const timeoutMs = deps.timeoutMs ?? TASK_TIMEOUT_MS;

  const live = new Map<string, LiveTaskState>();
  const taskEventSubscribers = new Map<
    string,
    Set<(event: CoreTaskStreamEvent) => void>
  >();
  const recentTerminalEventLogs = new Map<string, CoreTaskStreamEvent[]>();
  const consumedInputRequests = new Set<string>();
  const modelCalls = new Map<
    string,
    { controller: AbortController; done: Promise<unknown> }
  >();
  const waiters = new Map<string, Set<(row: TaskRow) => void>>();
  const deliveredInline = new Set<string>();
  const pendingApply = new Map<string, (error: string | null) => void>();

  function notifyTaskWaiters(row: TaskRow) {
    const set = waiters.get(row.id);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(row);
      } catch {}
    }
  }

  async function ensureSchema() {
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_local_agent_tasks (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        device_id text NOT NULL,
        device_name text NOT NULL DEFAULT '',
        agent_id text NOT NULL,
        bot_name text,
        thread_id text,
        agent text NOT NULL,
        title text NOT NULL,
        task text NOT NULL,
        profile text NOT NULL,
        isolation text NOT NULL,
        network boolean NOT NULL DEFAULT true,
        cwd text,
        status text NOT NULL,
        step text,
        transcript jsonb NOT NULL DEFAULT '[]'::jsonb,
        line_count integer NOT NULL DEFAULT 0,
        summary text,
        diff jsonb,
        error text,
        llm_calls integer NOT NULL DEFAULT 0,
        result_message_id text,
        created_at timestamptz NOT NULL DEFAULT now(),
        started_at timestamptz,
        finished_at timestamptz,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS chisabot_local_agent_tasks_thread ON chisabot_local_agent_tasks (thread_id, created_at);
      CREATE INDEX IF NOT EXISTS chisabot_local_agent_tasks_device ON chisabot_local_agent_tasks (device_id, created_at);
    `);
    await sql.unsafe(`DO $$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='chisabot_local_agent_tasks'::regclass AND attname='capacity_active' AND NOT attisdropped) THEN
        ALTER TABLE chisabot_local_agent_tasks ADD COLUMN capacity_active boolean NOT NULL DEFAULT false;
        UPDATE chisabot_local_agent_tasks SET capacity_active=true WHERE status IN ('starting','running');
      END IF;
    END $$`);
    await sql.unsafe(`
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS instance_name text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS environment_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS parent_task_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS invocation_mode text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS session_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS turn_count integer NOT NULL DEFAULT 1;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS pending_input jsonb;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS execution_role text NOT NULL DEFAULT 'subagent';
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS parent_run_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS core_attempt integer;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS ancestor_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS pending_input_request_id text;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS strict_resume boolean NOT NULL DEFAULT false;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS effective_max_depth integer;
      ALTER TABLE chisabot_local_agent_tasks ADD COLUMN IF NOT EXISTS dispatch_intent jsonb;
    `);
  }

  /**
   * 单任务控制面串行互斥锁（序列化 `answerPendingInput` / `stopAttempt` / `stop`，
   * 即使在无真实 PostgreSQL 行锁的轻量测试/mock 环境下也彻底消除答复发包与 Stop 的交错窗口）。
   */
  const taskControlLocks = new Map<string, Promise<void>>();
  async function withTaskControlLock<T>(
    taskId: string,
    work: () => Promise<T>,
  ): Promise<T> {
    const prev = taskControlLocks.get(taskId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => gate);
    taskControlLocks.set(taskId, tail);
    await prev.catch(() => {});
    try {
      return await work();
    } finally {
      release();
      if (taskControlLocks.get(taskId) === tail) {
        taskControlLocks.delete(taskId);
      }
    }
  }

  const runInTx = async <T>(
    work: (tx: Pick<Database["$client"], "unsafe">) => Promise<T>,
  ): Promise<T> => {
    if (typeof sql.begin === "function") {
      return sql.begin((tx) => work(tx));
    }
    return work(sql);
  };

  async function lockAndReadParentPinTx(
    tx: Pick<Database["$client"], "unsafe">,
    runId: string | null | undefined,
  ): Promise<PinLockRow | null> {
    if (!runId) return null;
    const [present] = await tx.unsafe<{ exists: boolean }[]>(
      "SELECT to_regclass('public.chisabot_run_core_bindings') IS NOT NULL AS exists",
    );
    if (!present?.exists) return null;
    const [pin] = await tx.unsafe<PinLockRow[]>(
      "SELECT run_id, state, attempt, canonical_target, config_fingerprint FROM chisabot_run_core_bindings WHERE run_id = $1 FOR UPDATE",
      [runId],
    );
    return pin ?? null;
  }

  /**
   * 全局统一行锁顺序（根治 PostgreSQL AB/BA 死锁）：
   * 1. `chisabot_run_core_bindings`（`parentRunId`）— FIRST
   * 2. `chisabot_local_agent_tasks`（`parentTaskId`，祖先任务）— SECOND
   * 3. `chisabot_local_agent_tasks`（`taskId`，当前任务）— THIRD
   * 全部事务（接纳、发包、`agent_needs_input`、`answerPendingInput`、`stopAttempt`、`stop`、`continueTask`）
   * 必须严格遵守该层级锁序。
   */
  async function lockExecutionChainTx(
    tx: Pick<Database["$client"], "unsafe">,
    input: {
      parentRunId?: string | null;
      parentTaskId?: string | null;
      taskId?: string | null;
    },
  ): Promise<{
    pin: PinLockRow | null;
    parentTask: TaskRow | null;
    task: TaskRow | null;
  }> {
    const pin = await lockAndReadParentPinTx(tx, input.parentRunId);
    let parentTask: TaskRow | null = null;
    if (input.parentTaskId && input.parentTaskId !== input.taskId) {
      const [p] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_local_agent_tasks WHERE id = $1 FOR UPDATE",
        [input.parentTaskId],
      );
      parentTask = p ?? null;
    }
    let task: TaskRow | null = null;
    if (input.taskId) {
      const [t] = await tx.unsafe<TaskRow[]>(
        "SELECT * FROM chisabot_local_agent_tasks WHERE id = $1 FOR UPDATE",
        [input.taskId],
      );
      task = t ?? null;
    }
    return { pin, parentTask, task };
  }

  async function assertParentChainActiveTx(
    tx: Pick<Database["$client"], "unsafe">,
    input: {
      parentRunId?: string | null;
      expectedAttempt?: number;
      parentTaskId?: string | null;
      allowCompletedParentPin?: boolean;
    },
  ): Promise<PinLockRow | null> {
    const { pin, parentTask } = await lockExecutionChainTx(tx, {
      parentRunId: input.parentRunId,
      parentTaskId: input.parentTaskId,
    });
    if (pin) {
      const rejected = input.allowCompletedParentPin
        ? isPinAbortedOrStopping(pin.state)
        : isPinStoppedOrTerminal(pin.state);
      if (rejected) {
        throw new LocalAgentError(
          "父回合已停止或已结束，拒绝接纳新的子任务或核心派发。",
          409,
          "core_cancelled",
        );
      }
      if (
        input.expectedAttempt !== undefined &&
        Number(pin.attempt) !== input.expectedAttempt
      ) {
        throw new LocalAgentError(
          "核心回合 attempt 已过期，拒绝派发。",
          409,
          "core_cancelled",
        );
      }
    }
    if (input.parentTaskId) {
      if (
        !parentTask ||
        !ACTIVE_LOCAL_TASK.includes(parentTask.status as LocalAgentTaskStatus)
      ) {
        throw new LocalAgentError(
          "父子代理任务已停止或已结束，拒绝派生新的子任务。",
          409,
          "core_cancelled",
        );
      }
    }
    return pin;
  }

  /** A task this service just wrote or claimed; its row going missing is a broken invariant. */
  async function savedTaskRow(id: string) {
    const row = await taskRow(id);
    if (!row) throw new Error("本机任务记录已不存在。");
    return row;
  }

  async function taskRow(id: string) {
    return (
      (
        await sql.unsafe<TaskRow[]>(
          "SELECT * FROM chisabot_local_agent_tasks WHERE id = $1",
          [id],
        )
      )[0] ?? null
    );
  }

  function view(
    row: TaskRow,
    full = false,
  ): LocalAgentTaskView & { task?: string; transcript?: LocalAgentLine[] } {
    const state = live.get(row.id);
    const lines = state ? state.lines : (row.transcript ?? []);
    return {
      id: row.id,
      deviceId: row.device_id,
      deviceName: row.device_name,
      environmentId: row.environment_id ?? row.device_id,
      instanceId: row.instance_id ?? null,
      instanceName: row.instance_name ?? null,
      parentTaskId: row.parent_task_id ?? null,
      depth: Number(row.depth ?? 0),
      invocationMode:
        row.invocation_mode === "wait" ||
        row.invocation_mode === "async" ||
        row.invocation_mode === "direct"
          ? row.invocation_mode
          : undefined,
      agent: row.agent as LocalAgentKind,
      title: row.title,
      profile: row.profile as AgentProfile,
      isolation: row.isolation as Isolation,
      network: row.network,
      cwd: row.cwd,
      status: row.status,
      step: state?.step ?? row.step,
      lines: lines.slice(-CARD_LINES),
      lineCount: state ? state.count : row.line_count,
      summary: row.summary,
      diff: row.diff
        ? {
            ...row.diff,
            patch: full
              ? row.diff.patch
              : row.diff.patch
                ? clip(row.diff.patch, 6000)
                : undefined,
          }
        : null,
      error: row.error,
      approvalId: state?.approvalId ?? null,
      approvalSummary: state?.approvalSummary ?? null,
      pendingInput: state?.pendingInput ?? row.pending_input ?? null,
      sessionId: state?.sessionId ?? row.session_id ?? null,
      turnCount: Number(row.turn_count ?? 1),
      continuable:
        row.status === "needs_input" ||
        (Boolean(row.started_at) &&
          (row.status === "done" ||
            row.status === "failed" ||
            row.status === "cancelled")),
      resultMessageId: row.result_message_id,
      createdAt: iso(row.created_at),
      startedAt: iso(row.started_at),
      finishedAt: iso(row.finished_at),
      ...(full ? { task: row.task, transcript: lines } : {}),
    };
  }

  function liveOf(id: string): LiveTaskState {
    let state = live.get(id);
    if (!state) {
      state = {
        lines: [],
        count: 0,
        step: null,
        approvalId: null,
        approvalSummary: null,
        pendingInput: null,
        sessionId: null,
        revision: 0,
        events: [],
        nextEventSeq: 1,
      };
      live.set(id, state);
    }
    return state;
  }

  function rememberTerminalEventLog(id: string, events: CoreTaskStreamEvent[]) {
    recentTerminalEventLogs.delete(id);
    recentTerminalEventLogs.set(id, events.slice(-MAX_TASK_EVENT_BUFFER));
    while (recentTerminalEventLogs.size > MAX_TERMINAL_EVENT_CACHE) {
      const oldestKey = recentTerminalEventLogs.keys().next().value;
      if (!oldestKey) break;
      recentTerminalEventLogs.delete(oldestKey);
    }
  }

  function emitTaskStreamEvent(
    id: string,
    payload:
      | Omit<Extract<CoreTaskStreamEvent, { type: "started" }>, "seq" | "at">
      | Omit<Extract<CoreTaskStreamEvent, { type: "text" }>, "seq" | "at">
      | Omit<Extract<CoreTaskStreamEvent, { type: "tool" }>, "seq" | "at">
      | Omit<
          Extract<
            CoreTaskStreamEvent,
            { type: "status" | "stderr" | "approval" | "question" }
          >,
          "seq" | "at"
        >
      | Omit<
          Extract<CoreTaskStreamEvent, { type: "session_resume_failed" }>,
          "seq" | "at"
        >
      | Omit<
          Extract<CoreTaskStreamEvent, { type: "needs_input" }>,
          "seq" | "at"
        >
      | Omit<
          Extract<CoreTaskStreamEvent, { type: "input_answered" }>,
          "seq" | "at"
        >
      | Omit<Extract<CoreTaskStreamEvent, { type: "terminal" }>, "seq" | "at">,
  ): CoreTaskStreamEvent {
    const state = liveOf(id);
    const event = {
      ...payload,
      seq: state.nextEventSeq++,
      at: new Date().toISOString(),
    } as CoreTaskStreamEvent;
    state.events.push(event);
    if (state.events.length > MAX_TASK_EVENT_BUFFER) {
      state.events.splice(0, state.events.length - MAX_TASK_EVENT_BUFFER);
    }
    const subs = taskEventSubscribers.get(id);
    if (subs && subs.size > 0) {
      for (const fn of [...subs]) {
        try {
          fn(event);
        } catch {}
      }
    }
    return event;
  }

  /**
   * 订阅指定任务的有序事件流：同步执行有界重放并原子切入实时流，
   * 即使首包或终态先于订阅到达，也不会漏事件或串流。
   */
  function subscribeTaskEvents(
    taskId: string,
    subOptions: {
      afterSeq?: number;
      onEvent: (event: CoreTaskStreamEvent) => void;
    },
  ): () => void {
    const afterSeq = Math.max(0, Math.floor(subOptions.afterSeq ?? 0));
    let lastDeliveredSeq = afterSeq;
    let sawTerminal = false;
    let closed = false;

    const deliver = (event: CoreTaskStreamEvent) => {
      if (closed || event.seq <= lastDeliveredSeq) return;
      lastDeliveredSeq = event.seq;
      if (event.type === "terminal") sawTerminal = true;
      try {
        subOptions.onEvent(event);
      } catch {}
    };

    // 先原子挂载实时订阅器，再同步重放当前已缓冲事件；序号去重保证零遗漏、零重复。
    let set = taskEventSubscribers.get(taskId);
    if (!set) {
      set = new Set();
      taskEventSubscribers.set(taskId, set);
    }
    set.add(deliver);

    const buffered =
      live.get(taskId)?.events ?? recentTerminalEventLogs.get(taskId) ?? [];
    for (const event of buffered) {
      deliver(event);
    }

    if (!sawTerminal && !live.has(taskId)) {
      void taskRow(taskId)
        .then((row) => {
          if (closed || sawTerminal || !row) return;
          if (!ACTIVE_LOCAL_TASK.includes(row.status)) {
            deliver({
              seq: lastDeliveredSeq + 1,
              at: iso(row.finished_at) ?? new Date().toISOString(),
              type: "terminal",
              status: row.status as "done" | "failed" | "cancelled",
              summary: row.summary,
              error: row.error,
              diff: row.diff,
              sessionId: row.session_id ?? null,
            });
          }
        })
        .catch(() => {});
    }

    return () => {
      closed = true;
      const cur = taskEventSubscribers.get(taskId);
      if (cur) {
        cur.delete(deliver);
        if (cur.size === 0) taskEventSubscribers.delete(taskId);
      }
    };
  }

  function scheduleFlush(id: string) {
    const state = live.get(id);
    if (!state || state.flush) return;
    state.flush = setTimeout(() => {
      state.flush = undefined;
      void sql
        .unsafe(
          "UPDATE chisabot_local_agent_tasks SET transcript = $2::text::jsonb, line_count = $3, step = $4, updated_at = now() WHERE id = $1",
          [
            id,
            JSON.stringify(state.lines.slice(-STORED_LINES)),
            state.count,
            state.step,
          ],
        )
        .catch(() => {});
    }, 700);
    state.flush.unref?.();
  }

  function pushLine(
    id: string,
    kind: LocalAgentLine["kind"],
    text: string,
    step?: string | null,
  ) {
    const state = liveOf(id);
    state.lines.push({
      at: new Date().toISOString(),
      kind,
      text: clip(String(text), 2000),
    });
    if (state.lines.length > STORED_LINES)
      state.lines.splice(0, state.lines.length - STORED_LINES);
    state.count++;
    state.revision++;
    if (step) state.step = clip(step, 200);
    scheduleFlush(id);
  }

  async function setStatus(
    id: string,
    status: LocalAgentTaskStatus,
    extra: Record<string, unknown> = {},
  ) {
    const sets = ["status = $2", "updated_at = now()"];
    const params: unknown[] = [id, status];
    for (const [key, value] of Object.entries(extra)) {
      params.push(value);
      sets.push(
        `${key} = $${params.length}${key === "diff" || key === "pending_input" ? "::text::jsonb" : ""}`,
      );
    }
    const rows = await sql.unsafe<TaskRow[]>(
      `UPDATE chisabot_local_agent_tasks SET ${sets.join(", ")} WHERE id = $1 RETURNING *`,
      params as never[],
    );
    const updated = rows[0];
    if (updated) {
      liveOf(id).revision++;
      notifyTaskWaiters(updated);
    }
  }

  function diffLine(diff: LocalAgentDiff | null | undefined) {
    if (!diff?.files.length) return "没有改动文件。";
    const names = diff.files
      .slice(0, 8)
      .map((f) => f.path)
      .join("、");
    return `改动：${diff.files.length} 个文件（+${diff.added} −${diff.removed}）：${names}${diff.files.length > 8 ? " 等" : ""}。${
      diff.pending
        ? "改动在一次性副本里，还没回到原文件夹——用户可以在任务卡片上点「应用改动」或「放弃」。"
        : ""
    }`;
  }

  /** 结果回到原对话（同后台任务 §38.2）。 */
  async function deliver(row: TaskRow) {
    if (!row.thread_id || !deps.inbox || !deps.control || !deps.deliverTurn)
      return;
    const messageId = `local-agent-result-${row.id}`;
    const agentLabel =
      row.instance_name ||
      LOCAL_AGENT_INFO[row.agent as LocalAgentKind]?.label ||
      row.agent;
    const statusZh =
      row.status === "done"
        ? "已完成"
        : row.status === "cancelled"
          ? "已停止"
          : "没有完成";
    const body =
      row.status === "done"
        ? row.summary || "（没有文字结果）"
        : [row.error, row.summary].filter(Boolean).join("\n\n") ||
          "（没有说明原因）";
    const untrustedBody = markUntrusted(
      `${clip(body, RESULT_LIMIT)}\n\n${diffLine(row.diff)}`,
      `local-agent-result:${row.instance_id ?? row.agent}`,
    );
    const content = `${LOCAL_AGENT_RESULT_MARKER}${row.id}:${row.status}⟧\n本地 agent「${agentLabel}」在「${row.device_name}」上${statusZh}：${clip(row.title, 80)}\n\n${untrustedBody}`;
    const message = { id: messageId, role: "user", content } as Message;
    await sql.unsafe(
      "UPDATE chisabot_local_agent_tasks SET result_message_id = $2 WHERE id = $1",
      [row.id, messageId],
    );
    const inbox = deps.inbox;
    const threadId = row.thread_id;
    const enqueue = () =>
      inbox.enqueue({
        threadId,
        ownerUserId: row.owner_user_id,
        message,
        kind: "worker_result",
      });
    if (deps.control.isActive(row.thread_id)) {
      await enqueue();
      if (deps.control.isActive(row.thread_id)) return;
    }
    const agentId = (await deps.agentOfThread?.(row.thread_id)) ?? row.agent_id;
    try {
      await deps.inbox.withdraw(row.thread_id, messageId);
      await deps.deliverTurn({
        ownerUserId: row.owner_user_id,
        routineId: `local-agent:${row.id}`,
        agentId,
        threadId: row.thread_id,
        instruction: content,
        initiator: { kind: "routine", id: `local-agent:${row.id}` },
        userMessage: message,
        forwardedProps: {
          chisabotWorkerDelivery: { id: row.id },
          chisabotLocalAgentDelivery: { id: row.id },
        },
      });
    } catch (error) {
      console.warn(
        JSON.stringify({
          type: "local-agent-delivery-queued",
          task: row.id,
          reason: reasonWithoutStatement(error),
        }),
      );
      await sql
        .unsafe(
          "UPDATE chisabot_thread_inbox SET status = 'queued', updated_at = now() WHERE thread_id = $1 AND id = $2",
          [row.thread_id, messageId],
        )
        .catch(() => {});
      await enqueue().catch(() => {});
    }
  }

  async function finish(
    id: string,
    status: "done" | "failed" | "cancelled",
    fields: {
      summary?: string | null;
      error?: string | null;
      diff?: LocalAgentDiff | null;
      sessionId?: string | null;
      deviceConfirmed?: boolean;
      requestDeviceStop?: string;
    },
  ) {
    const model = modelCalls.get(id);
    model?.controller.abort(new Error("本地 agent 任务已停止。"));
    const state = live.get(id);
    if (state?.flush) clearTimeout(state.flush);
    if (state?.timer) clearTimeout(state.timer);
    state?.deadline?.cancel();
    const rows = await sql.unsafe<TaskRow[]>(
      `UPDATE chisabot_local_agent_tasks SET status = $2, summary = $3, error = $4, diff = coalesce($5::text::jsonb, diff), finished_at = now(), updated_at = now(),
         transcript = coalesce($6::text::jsonb, transcript), line_count = coalesce($7, line_count), step = NULL, pending_input = NULL, pending_input_request_id = NULL,
         session_id = coalesce($9, session_id),
         capacity_active = CASE WHEN $8 THEN false ELSE capacity_active END
       WHERE id = $1 AND status IN ('pending_approval','starting','running','needs_input') RETURNING *`,
      [
        id,
        status,
        fields.summary ?? null,
        fields.error ?? null,
        fields.diff ? JSON.stringify(fields.diff) : null,
        state ? JSON.stringify(state.lines.slice(-STORED_LINES)) : null,
        state ? state.count : null,
        fields.deviceConfirmed === true && !model,
        fields.sessionId ?? state?.sessionId ?? null,
      ],
    );
    // Order Stop after the durable transition, serialized with dispatch's final row lock.
    // Otherwise an unknown-task Stop can overtake the first agent_run and be lost by old nodes.
    if (fields.requestDeviceStop)
      sendToEnvironment(fields.requestDeviceStop, {
        type: "agent_stop",
        taskId: id,
      });
    const row = rows[0] ?? null;
    if (row || state) {
      const terminalEvent = emitTaskStreamEvent(id, {
        type: "terminal",
        status,
        summary: row?.summary ?? fields.summary ?? null,
        error: row?.error ?? fields.error ?? null,
        diff: row?.diff ?? fields.diff ?? null,
        sessionId:
          row?.session_id ?? fields.sessionId ?? state?.sessionId ?? null,
        ...(state?.resumeFailed ? { resumeFailed: true } : {}),
        ...(state?.promptSubmitted !== undefined
          ? { promptSubmitted: state.promptSubmitted }
          : {}),
        ...(fields.deviceConfirmed !== undefined
          ? { deviceConfirmed: fields.deviceConfirmed }
          : {}),
      });
      const finalEvents = live.get(id)?.events ?? [terminalEvent];
      rememberTerminalEventLog(id, finalEvents);
    }
    live.delete(id);
    if (fields.deviceConfirmed && (model || !row)) {
      if (model) await model.done.catch(() => {});
      await sql.unsafe(
        "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1 AND status IN ('done','failed','cancelled')",
        [id],
      );
    }
    if (row) {
      notifyTaskWaiters(row);
      const label =
        row.instance_name ||
        LOCAL_AGENT_INFO[row.agent as LocalAgentKind]?.label ||
        row.agent;
      await deviceStore
        .audit({
          deviceId: row.device_id,
          ownerUserId: row.owner_user_id,
          actorType: "bot",
          actorId: row.agent_id,
          actorName: row.bot_name,
          action: "local_agent_done",
          summary: clip(
            `${label}：${row.title}${row.diff?.files.length ? `（${row.diff.files.length} 个文件 +${row.diff.added} −${row.diff.removed}）` : ""}`,
            400,
          ),
          outcome:
            status === "done"
              ? "succeeded"
              : status === "cancelled"
                ? "cancelled"
                : "failed",
          detail: row.error,
          durationMs: row.started_at
            ? Date.now() - new Date(row.started_at).getTime()
            : null,
        })
        .catch(() => {});
      // execution_role = 'core' 严禁触发 deliverTurn() 写回 worker 站内消息，唯一出口是对应 runId 的 AG-UI 流。
      if (
        row.execution_role !== "core" &&
        !deliveredInline.has(id) &&
        !row.parent_task_id
      ) {
        await deliver(row).catch((error) =>
          console.warn("local agent delivery failed", error),
        );
      }
      deliveredInline.delete(id);
    }
    return row;
  }

  async function generate(
    row: TaskRow,
    system: string,
    messages: LlmMessage[],
    signal: AbortSignal,
  ): Promise<LlmContentPart[]> {
    if (deps.generate)
      return deps.generate({
        agentId: row.agent_id,
        system,
        messages,
        signal,
      });
    if (!deps.resolveConnectionForAgent)
      throw new Error("服务器没有配置模型。");
    const connection = await deps.resolveConnectionForAgent(row.agent_id);
    const model = connectionLanguageModel(connection.model, connection.apiKey);
    const prompt: unknown[] = [{ role: "system", content: system }];
    for (const m of messages) {
      if (m.role === "user")
        prompt.push({
          role: "user",
          content: [{ type: "text", text: String(m.text ?? "") }],
        });
      else if (m.role === "assistant")
        prompt.push({
          role: "assistant",
          content: (m.content ?? []).map((part) => {
            if (part.type === "text") return { type: "text", text: part.text };
            let input: unknown = {};
            try {
              input = JSON.parse(part.input || "{}");
            } catch {}
            return {
              type: "tool-call",
              toolCallId: part.toolCallId,
              toolName: part.toolName,
              input,
            };
          }),
        });
      else if (m.role === "tool")
        prompt.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: m.toolCallId,
              toolName: m.toolName,
              output: { type: "text", value: String(m.output ?? "") },
            },
          ],
        });
    }
    const result = await model.doGenerate({
      prompt,
      tools: BUILTIN_TOOLS.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
      maxOutputTokens: 8192,
      abortSignal: signal,
    } as never);
    const parts: LlmContentPart[] = [];
    for (const part of result.content as Array<{
      type: string;
      text?: string;
      toolCallId?: string;
      toolName?: string;
      input?: unknown;
    }>) {
      if (part.type === "text" && part.text)
        parts.push({ type: "text", text: part.text });
      else if (part.type === "tool-call")
        parts.push({
          type: "tool-call",
          toolCallId: String(part.toolCallId),
          toolName: String(part.toolName),
          input:
            typeof part.input === "string"
              ? part.input
              : JSON.stringify(part.input ?? {}),
        });
    }
    return parts;
  }

  async function claimDeviceCapacity(
    row: TaskRow,
    status: "starting" | "running",
  ): Promise<boolean> {
    let waiting = false;
    for (;;) {
      const claimed = await sql.begin(async (tx) => {
        await lockBackgroundAccount(tx, row.owner_user_id);
        const [current] = await tx.unsafe<
          { status: string; capacity_active: boolean }[]
        >(
          "SELECT status,capacity_active FROM chisabot_local_agent_tasks WHERE id=$1 FOR UPDATE",
          [row.id],
        );
        if (
          !current ||
          !ACTIVE_LOCAL_TASK.includes(current.status as LocalAgentTaskStatus)
        )
          return "stopped";
        if (current.capacity_active) return "stopped"; // Another dispatcher already owns this row.
        if (
          !row.parent_task_id &&
          (await backgroundCount(tx, row.owner_user_id)) >= BACKGROUND_CAPACITY
        )
          return "waiting";
        await tx.unsafe(
          "UPDATE chisabot_local_agent_tasks SET capacity_active=true,status=$2,step='正在执行',updated_at=now() WHERE id=$1",
          [row.id, status],
        );
        return "claimed";
      });
      if (claimed === "stopped") return false;
      if (claimed === "claimed") {
        liveOf(row.id).step = "正在执行";
        reportCapacityState("admitted");
        return true;
      }
      if (!waiting) {
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET step='等待后台执行位',updated_at=now() WHERE id=$1 AND NOT capacity_active",
          [row.id],
        );
        liveOf(row.id).step = "等待后台执行位";
        pushLine(row.id, "status", "后台执行位已满，任务已保留并排队。");
        reportCapacityState("waiting");
        waiting = true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  /** A queued row is already authorized but has never been dispatched; recovery reuses it. */
  async function dispatchQueued(
    row: TaskRow,
    supplied?: LocalAgentRunMessage | LocalAgentContinueMessage,
  ) {
    const state = liveOf(row.id);
    if (state.dispatching) return;
    state.dispatching = true;
    try {
      if (!(await claimDeviceCapacity(row, "starting"))) return;
      const device = await resolveTargetDevice(
        row.owner_user_id,
        row.device_id,
      );
      if (
        !device ||
        device.paused ||
        device.revoked ||
        !isEnvironmentOnline(row.device_id)
      ) {
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1",
          [row.id],
        );
        await finish(row.id, "failed", {
          error: "等待执行位期间电脑停止、离线或被撤销，任务没有发出。",
        });
        return;
      }
      const settings = await settingsFor(row.device_id);
      const roots = effectiveRoots(settings, device.allowedRoots);
      if (
        narrowerProfile(
          effectiveProfile(settings, device),
          row.profile as AgentProfile,
        ) !== row.profile ||
        (row.profile !== "full" &&
          !isInsideRoots(row.cwd ?? "", roots, device.platform))
      ) {
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1",
          [row.id],
        );
        await finish(row.id, "failed", {
          error: "设备权限或允许目录已更改，原任务没有发出。",
        });
        return;
      }
      const failRecovery = async (errorMsg: string) => {
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1",
          [row.id],
        );
        await finish(row.id, "failed", {
          error: errorMsg,
          deviceConfirmed: true,
        });
      };
      const intent = row.dispatch_intent ?? null;
      const grant = !supplied
        ? await instancesStore.getBotGrant(row.owner_user_id, row.agent_id)
        : null;
      let recoveredInstance: RuntimeInstanceSpec | undefined;
      if (!supplied) {
        // 先检查父核心 pin 是否已进入停止/终态，避免已停止回合被误标为 failed 而非 cancelled。
        if (row.execution_role === "core" && row.parent_run_id) {
          const pinStatus = await runInTx(async (tx) => {
            const pin = await lockAndReadParentPinTx(tx, row.parent_run_id);
            if (!pin) return null;
            if (isPinStoppedOrTerminal(pin.state)) return "parent_stopped";
            if (
              row.core_attempt !== null &&
              row.core_attempt !== undefined &&
              Number(pin.attempt) !== Number(row.core_attempt)
            ) {
              return "parent_stopped";
            }
            return "ok";
          });
          if (pinStatus === "parent_stopped") {
            await sql.unsafe(
              "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1",
              [row.id],
            );
            await finish(row.id, "cancelled", {
              error: "所属核心回合或父任务已停止，未派发挂起任务。",
              deviceConfirmed: true,
            });
            return;
          }
        }
        // 旧版排队核心行缺少严格续接与配置快照证据时，拒绝盲目重放。
        if (
          row.execution_role === "core" &&
          intent?.hasStrictResumeEvidence !== true
        ) {
          await failRecovery(
            "旧版排队核心任务缺少严格续接与冻结配置快照证据，重启后拒绝重放。",
          );
          return;
        }
        if (row.instance_id) {
          const instRow = await instancesStore.getRow(
            row.owner_user_id,
            row.instance_id,
          );
          if (!instRow) {
            await failRecovery(
              "原任务绑定的智能体实例已被删除，拒绝在缺失实例配置下重放任务。",
            );
            return;
          }
          if (!instRow.enabled) {
            await failRecovery(
              `智能体实例「${instRow.name}」当前已禁用，原排队任务没有发出。`,
            );
            return;
          }
          if (instRow.environment_id !== row.device_id) {
            await failRecovery(
              `智能体实例「${instRow.name}」已迁移至其他运行环境，原排队任务没有发出。`,
            );
            return;
          }
          if (
            instRow.environment_id === SERVER_ENVIRONMENT_ID &&
            !(await serverHostAllowedFor(row.owner_user_id))
          ) {
            await failRecovery(
              "服务器本机智能体授权已收回，原排队任务没有发出。",
            );
            return;
          }
          if (row.execution_role === "core") {
            if (instRow.allow_as_core !== true) {
              await failRecovery(
                `智能体实例「${instRow.name}」已关闭核心引擎角色，原排队任务没有发出。`,
              );
              return;
            }
          } else {
            if (instRow.allow_as_subagent === false) {
              await failRecovery(
                `智能体实例「${instRow.name}」已关闭子代理角色，原排队任务没有发出。`,
              );
              return;
            }
            if (
              grant &&
              (grant.mode === "none" ||
                (grant.mode === "selected" &&
                  !grant.instanceIds.includes(instRow.id)))
            ) {
              await failRecovery(
                `当前机器人对子代理「${instRow.name}」的授权已收回，原排队任务没有发出。`,
              );
              return;
            }
          }
          if (
            instRow.config?.maxProfile &&
            narrowerProfile(
              row.profile as AgentProfile,
              instRow.config.maxProfile,
            ) !== row.profile
          ) {
            await failRecovery(
              `智能体实例「${instRow.name}」的最大权限档位已收窄，原排队任务没有发出。`,
            );
            return;
          }
          const liveSnapshot = buildFrozenInstanceSnapshot(instRow);
          if (intent?.frozenInstance) {
            if (
              liveSnapshot.configDigest !== intent.frozenInstance.configDigest
            ) {
              await failRecovery(
                `智能体实例「${instRow.name}」的执行配置已变更，与排队时冻结版本不符，拒绝重放。`,
              );
              return;
            }
          } else if (row.execution_role === "core") {
            await failRecovery(
              "核心排队任务缺少冻结实例配置快照，重启后拒绝重放。",
            );
            return;
          }
          try {
            recoveredInstance = await instancesStore.toRuntimeSpec(instRow);
          } catch (err) {
            await failRecovery(
              err instanceof AgentInstanceConfigCorruptError
                ? err.message
                : "无法解密智能体实例运行时配置，原排队任务没有发出。",
            );
            return;
          }
        }
      }
      const rowDepth = Number(row.depth ?? 0);
      const effectiveMaxDepth =
        typeof row.effective_max_depth === "number"
          ? row.effective_max_depth
          : typeof intent?.effectiveMaxDepth === "number"
            ? intent.effectiveMaxDepth
            : (grant?.maxDepth ?? 2);
      const persistedStrictResume =
        row.strict_resume === true || intent?.strictResume === true;
      const persistedResumeSessionId =
        typeof intent?.resumeSessionId === "string" &&
        intent.resumeSessionId.trim()
          ? intent.resumeSessionId.trim()
          : row.session_id?.trim() || null;
      const persistedTimeoutMs =
        typeof intent?.timeoutMs === "number" && intent.timeoutMs > 0
          ? intent.timeoutMs
          : timeoutMs;
      let run:
        | (LocalAgentRunMessage & {
            sessionId?: string | null;
            strictResume?: boolean;
          })
        | LocalAgentContinueMessage;
      if (supplied) {
        run = { ...supplied, roots };
      } else {
        if (!row.cwd) {
          await failRecovery("设备权限或允许目录已更改，原任务没有发出。");
          return;
        }
        if (persistedStrictResume && !persistedResumeSessionId) {
          await failRecovery(
            "严格续接任务缺少持久化会话标识，拒绝退化为新建会话。",
          );
          return;
        }
        run = {
          type: "agent_run",
          taskId: row.id,
          agent: row.agent as LocalAgentKind,
          prompt: row.task,
          cwd: row.cwd,
          profile: row.profile as AgentProfile,
          isolation: row.isolation as Isolation,
          network: row.network,
          roots,
          skipPermissions:
            row.profile === "full" ||
            ISOLATION_INFO[row.isolation as Isolation].sandbox ||
            Boolean(
              row.instance_id &&
                ISOLATION_INFO[row.isolation as Isolation].disposable,
            ),
          builtinModel: settings.builtinModel,
          containerImage: settings.containerImage,
          timeoutMs: persistedTimeoutMs,
          ...(recoveredInstance ? { instance: recoveredInstance } : {}),
          ...(persistedResumeSessionId
            ? { sessionId: persistedResumeSessionId }
            : {}),
          ...(persistedStrictResume ? { strictResume: true } : {}),
          ...(grant
            ? {
                subagentBridge: {
                  enabled:
                    grant.allowNestedSubagents && rowDepth < effectiveMaxDepth,
                  depth: rowDepth,
                  maxDepth: effectiveMaxDepth,
                },
              }
            : {}),
        };
      }
      const dispatched = await runInTx(async (tx) => {
        // 严格遵守全局统一锁序：pin -> parentTask -> task（杜绝锁序反转死锁）
        const {
          pin,
          parentTask,
          task: current,
        } = await lockExecutionChainTx(tx, {
          parentRunId: row.parent_run_id ?? null,
          parentTaskId: row.parent_task_id ?? null,
          taskId: row.id,
        });
        if (
          !current ||
          !ACTIVE_LOCAL_TASK.includes(current.status as LocalAgentTaskStatus) ||
          !current.capacity_active
        )
          return "stopped";
        // 在最终发包前核验父绑定与父任务状态：
        // - `execution_role === 'core'` 拒绝 stopping/cancelled/failed/completed、attempt 或指纹失配；
        // - 已接纳的子代理任务仅在父回合被中止（stopping/cancelled/failed）时取消，放行正常 completed！
        if (current.parent_run_id) {
          if (pin) {
            const blocked =
              current.execution_role === "core"
                ? isPinStoppedOrTerminal(pin.state)
                : isPinAbortedOrStopping(pin.state);
            if (blocked) return "parent_stopped";
            if (current.execution_role === "core") {
              if (
                current.core_attempt !== null &&
                current.core_attempt !== undefined &&
                Number(pin.attempt) !== Number(current.core_attempt)
              ) {
                return "parent_stopped";
              }
              if (
                intent?.expectedConfigFingerprint &&
                pin.config_fingerprint &&
                pin.config_fingerprint !== intent.expectedConfigFingerprint
              ) {
                return "config_drifted";
              }
            }
          } else if (current.execution_role === "core" && !supplied) {
            // 核心恢复场景若 pin 已不存在，不得盲目重放。
            const [hasTable] = await tx.unsafe<{ exists: boolean }[]>(
              "SELECT to_regclass('public.chisabot_run_core_bindings') IS NOT NULL AS exists",
            );
            if (hasTable?.exists) return "parent_stopped";
          }
        }
        if (current.parent_task_id) {
          if (
            !parentTask ||
            parentTask.status === "cancelled" ||
            parentTask.status === "failed"
          ) {
            return "parent_stopped";
          }
        }
        return sendToEnvironment(
          row.device_id,
          run as unknown as { type: string } & Record<string, unknown>,
        )
          ? "sent"
          : "offline";
      });
      if (dispatched !== "sent") {
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET capacity_active=false WHERE id=$1",
          [row.id],
        );
        if (dispatched === "stopped") return;
        if (dispatched === "config_drifted") {
          await finish(row.id, "failed", {
            error: "所属核心回合的固定配置指纹已变更，拒绝重放排队任务。",
            deviceConfirmed: true,
          });
          return;
        }
        if (dispatched === "parent_stopped") {
          await finish(row.id, "cancelled", {
            error: "所属核心回合或父任务已停止，未派发挂起任务。",
            deviceConfirmed: true,
          });
          return;
        }
        await finish(row.id, "failed", {
          error: "宿主离线，没能把任务发过去。",
        });
        return;
      }
      state.deadline = executionDeadline(timeoutMs + 60_000, () => {
        sendToEnvironment(row.device_id, {
          type: "agent_stop",
          taskId: row.id,
        });
        void finish(row.id, "failed", {
          error: `超过 ${Math.round(timeoutMs / 60_000)} 分钟没有结束，已请求停止；设备确认前保留执行位。`,
        });
      });
    } finally {
      state.dispatching = false;
    }
  }

  /** Never resend an already dispatched task. Its device receipt releases uncertain occupancy. */
  async function recover(): Promise<number> {
    const rows = await sql.unsafe<{ id: string }[]>(
      `UPDATE chisabot_local_agent_tasks SET status = 'failed', pending_input = NULL, error = CASE WHEN capacity_active
         THEN '服务重启，已请求停止原设备任务；设备确认前保留执行位，请先核对设备结果。'
         ELSE '服务重启，原审批已失效，任务没有继续。' END, finished_at = now(), updated_at = now()
       WHERE status IN ('pending_approval','running','needs_input') OR (status='starting' AND capacity_active) RETURNING id`,
    );
    for (const row of await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE capacity_active AND status='failed'",
    ))
      sendToEnvironment(row.device_id, { type: "agent_stop", taskId: row.id });
    for (const row of await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE status='starting' AND NOT capacity_active",
    )) {
      void dispatchQueued(row).catch((error) =>
        console.warn(
          "local agent capacity recovery pending",
          reasonWithoutStatement(error),
        ),
      );
    }
    return rows.length;
  }

  async function owned(actorId: string, id: string) {
    const row = await taskRow(id);
    if (!row || row.owner_user_id !== actorId)
      throw new LocalAgentError("没有这个任务。", 404);
    return row;
  }

  /** 支持按 taskId 或 sessionId 解析本人拥有的任务（用于多轮续接 / thread/resume）。 */
  async function ownedByTaskOrSession(
    actorId: string,
    input: { taskId?: string; sessionId?: string },
  ): Promise<TaskRow> {
    const tid = input.taskId?.trim();
    if (tid) return owned(actorId, tid);
    const sid = input.sessionId?.trim();
    if (!sid) {
      throw new LocalAgentError("需要提供 taskId 或 sessionId。", 400);
    }
    const rows = await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND session_id = $2 ORDER BY created_at DESC LIMIT 1",
      [actorId, sid],
    );
    const found = rows[0];
    if (!found) {
      throw new LocalAgentError(`找不到会话 ${sid} 对应的任务。`, 404);
    }
    return found;
  }

  /**
   * 阻塞长轮询等待任务状态或输出发生变化（上限 MAX_LOCAL_AGENT_WAIT_MS = 30s），
   * 避免主 Bot 频繁空转轮询消耗轮次。
   */
  async function waitForStatusChange(
    actorId: string,
    id: string,
    rawWaitMs = 0,
    full = false,
  ): Promise<
    LocalAgentTaskView & { task?: string; transcript?: LocalAgentLine[] }
  > {
    const initialRow = await owned(actorId, id);
    const waitMs = Math.min(
      MAX_LOCAL_AGENT_WAIT_MS,
      Math.max(0, Math.floor(Number(rawWaitMs) || 0)),
    );
    if (
      waitMs <= 0 ||
      (initialRow.status !== "starting" && initialRow.status !== "running")
    ) {
      return view(initialRow, full);
    }
    const baselineStatus = initialRow.status;
    const baselineState = live.get(id);
    const baselineRevision = baselineState?.revision ?? 0;

    const latestRow = await new Promise<TaskRow>((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        const set = waiters.get(id);
        if (set) {
          set.delete(onUpdate);
          if (set.size === 0) waiters.delete(id);
        }
      };
      const done = (row: TaskRow) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(row);
      };
      const onUpdate = (updated: TaskRow) => {
        const currentRev = live.get(id)?.revision ?? 0;
        if (
          updated.status !== baselineStatus ||
          currentRev !== baselineRevision ||
          !ACTIVE_LOCAL_TASK.includes(updated.status)
        ) {
          done(updated);
        }
      };
      const timer = setTimeout(() => {
        void taskRow(id)
          .then((cur) => done(cur ?? initialRow))
          .catch(() => done(initialRow));
      }, waitMs);
      timer.unref?.();

      let set = waiters.get(id);
      if (!set) {
        set = new Set();
        waiters.set(id, set);
      }
      set.add(onUpdate);

      // 二次检查，避免注册前状态或输出已经变化
      void taskRow(id).then((cur) => {
        if (cur) onUpdate(cur);
      });
    });

    return view(latestRow, full);
  }

  async function applyChanges(actorId: string, id: string, discard: boolean) {
    const row = await owned(actorId, id);
    if (
      row.device_id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(actorId))
    )
      throw new LocalAgentError("服务器本机智能体当前只对管理员开放。", 403);
    if (!row.diff?.pending)
      throw new LocalAgentError(
        discard ? "没有要放弃的改动。" : "没有待应用的改动。",
      );
    if (!isEnvironmentOnline(row.device_id))
      throw new LocalAgentError(
        `「${row.device_name}」现在离线，改动还在那台电脑的临时目录里。`,
        409,
      );
    const result = await new Promise<string | null>((resolve) => {
      const timer = setTimeout(() => {
        pendingApply.delete(id);
        resolve("宿主没有及时回应。");
      }, 60_000);
      pendingApply.set(id, (error) => {
        clearTimeout(timer);
        pendingApply.delete(id);
        resolve(error);
      });
      if (
        !sendToEnvironment(row.device_id, {
          type: discard ? "agent_discard" : "agent_apply",
          taskId: id,
        })
      ) {
        clearTimeout(timer);
        pendingApply.delete(id);
        resolve("宿主离线。");
      }
    });
    const device = await resolveTargetDevice(row.owner_user_id, row.device_id);
    if (device)
      await deviceStore
        .audit({
          deviceId: row.device_id,
          ownerUserId: row.owner_user_id,
          actorType: "user",
          actorId,
          actorName: null,
          action: discard ? "local_agent_discard" : "local_agent_apply",
          summary: clip(`${row.title}：${row.diff.files.length} 个文件`, 300),
          outcome: result ? "failed" : "succeeded",
          detail: result,
          durationMs: null,
        })
        .catch(() => {});
    if (result) throw new LocalAgentError(result, 409);
    return view(await savedTaskRow(id));
  }

  async function forThread(actorId: string, threadId: string) {
    const rows = await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE thread_id = $1 AND owner_user_id = $2 ORDER BY created_at ASC LIMIT 50",
      [threadId, actorId],
    );
    return rows.map((row) => view(row));
  }

  async function forDevice(actorId: string, deviceId: string) {
    const rows = await sql.unsafe<TaskRow[]>(
      "SELECT * FROM chisabot_local_agent_tasks WHERE device_id = $1 AND owner_user_id = $2 ORDER BY created_at DESC LIMIT 20",
      [deviceId, actorId],
    );
    return rows.map((row) => view(row));
  }

  return {
    timeoutMs,
    live,
    consumedInputRequests,
    modelCalls,
    waiters,
    deliveredInline,
    pendingApply,
    ensureSchema,
    withTaskControlLock,
    runInTx,
    lockAndReadParentPinTx,
    lockExecutionChainTx,
    assertParentChainActiveTx,
    taskRow,
    savedTaskRow,
    owned,
    ownedByTaskOrSession,
    view,
    liveOf,
    notifyTaskWaiters,
    emitTaskStreamEvent,
    subscribeTaskEvents,
    pushLine,
    setStatus,
    finish,
    generate,
    claimDeviceCapacity,
    dispatchQueued,
    recover,
    waitForStatusChange,
    applyChanges,
    forThread,
    forDevice,
  };
}
