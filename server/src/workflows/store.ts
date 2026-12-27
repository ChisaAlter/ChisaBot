/**
 * 工作流和运行的读写。所有读取都按 owner 过滤：别人的工作流和运行对你来说不存在（管理员也一样，
 * 运行里有别人的输入和产出）。
 */
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, lt, sql } from "drizzle-orm";
import type {
  WorkflowDefinition,
  WorkflowRunStatus,
  WorkflowStepState,
} from "../../../shared/workflows";
import type { Database } from "../db/client";
import { workflowRunEvents, workflowRuns, workflows } from "../db/schema";

export type StoredWorkflow = {
  id: string;
  ownerUserId: string;
  definition: WorkflowDefinition;
  origin: string | null;
  createdAt: Date;
  updatedAt: Date;
};

export type RunSource = "page" | "chat" | "routine" | "api";

export type RunState = {
  steps: WorkflowStepState[];
  tokens: number;
  stepsRun: number;
  /** 实际运行用掉的毫秒数（不含等待审批）。 */
  elapsedMs: number;
  /** 单步重试模式：仅执行该步骤并立即结束本次运行，不重置也不执行下游阶段。 */
  singleStepId?: string;
};

export type StoredRun = {
  id: string;
  ownerUserId: string;
  workflowId: string;
  workflowName: string;
  definition: WorkflowDefinition;
  inputs: Record<string, string | number | boolean>;
  bindings: Record<string, string>;
  status: WorkflowRunStatus;
  source: RunSource;
  state: RunState;
  output: string | null;
  error: string | null;
  stepMode?: string;
  resumeTokenHash?: string | null;
  resumeReason?: string | null;
  resumeExpiresAt?: Date | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  updatedAt: Date;
};

type RunMutableFields = Partial<
  Pick<
    StoredRun,
    | "status"
    | "state"
    | "bindings"
    | "output"
    | "error"
    | "startedAt"
    | "finishedAt"
    | "resumeTokenHash"
    | "resumeReason"
    | "resumeExpiresAt"
  >
>;

export type RunEvent = {
  id: string;
  runId: string;
  at: Date;
  kind: string;
  stepId: string | null;
  message: string;
  data: Record<string, unknown> | null;
};

export type RunEventInput = Pick<RunEvent, "kind" | "message"> &
  Partial<Pick<RunEvent, "stepId" | "data">>;

function asRun(row: typeof workflowRuns.$inferSelect): StoredRun {
  return {
    ...row,
    definition: row.definition as unknown as WorkflowDefinition,
    inputs: row.inputs as StoredRun["inputs"],
    bindings: row.bindings as StoredRun["bindings"],
    status: row.status as WorkflowRunStatus,
    source: row.source as RunSource,
    state: row.state as unknown as RunState,
  };
}

function asWorkflow(row: typeof workflows.$inferSelect): StoredWorkflow {
  return {
    id: row.id,
    ownerUserId: row.ownerUserId,
    definition: row.definition as unknown as WorkflowDefinition,
    origin: row.origin,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

let eventCounter = 0;
/** 按时间可排序的 id：同一毫秒里的事件也保持写入顺序。 */
function eventId() {
  eventCounter = (eventCounter + 1) % 1_000_000;
  return `wfe_${Date.now().toString(36).padStart(9, "0")}${eventCounter.toString(36).padStart(4, "0")}${randomUUID().slice(0, 6)}`;
}

export function createWorkflowStore(database: Database) {
  const json = (value: unknown) => value as Record<string, unknown>;
  return {
    async list(ownerUserId: string): Promise<StoredWorkflow[]> {
      const rows = await database
        .select()
        .from(workflows)
        .where(eq(workflows.ownerUserId, ownerUserId))
        .orderBy(desc(workflows.updatedAt));
      return rows.map(asWorkflow);
    },
    async get(ownerUserId: string, id: string): Promise<StoredWorkflow | null> {
      const [row] = await database
        .select()
        .from(workflows)
        .where(
          and(eq(workflows.id, id), eq(workflows.ownerUserId, ownerUserId)),
        );
      return row ? asWorkflow(row) : null;
    },
    async create(
      ownerUserId: string,
      definition: WorkflowDefinition,
      origin: string | null,
    ): Promise<StoredWorkflow> {
      const id = `wf_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      const [row] = await database
        .insert(workflows)
        .values({
          id,
          ownerUserId,
          slug: definition.slug,
          name: definition.name,
          definition: json(definition),
          origin,
        })
        .returning();
      if (!row) throw new Error("工作流创建后没有返回记录。");
      return asWorkflow(row);
    },
    async update(
      ownerUserId: string,
      id: string,
      definition: WorkflowDefinition,
    ): Promise<StoredWorkflow | null> {
      const [row] = await database
        .update(workflows)
        .set({
          slug: definition.slug,
          name: definition.name,
          definition: json(definition),
          updatedAt: new Date(),
        })
        .where(
          and(eq(workflows.id, id), eq(workflows.ownerUserId, ownerUserId)),
        )
        .returning();
      return row ? asWorkflow(row) : null;
    },
    async remove(ownerUserId: string, id: string): Promise<boolean> {
      const rows = await database
        .delete(workflows)
        .where(
          and(eq(workflows.id, id), eq(workflows.ownerUserId, ownerUserId)),
        )
        .returning({ id: workflows.id });
      return rows.length > 0;
    },

    /**
     * 新建运行，但这个人进行中（queued / running）的运行已经有 maxActive 个时不建、返回 null。
     * 计数和插入在同一个事务里，并按 owner 加事务级 advisory 锁：并发启动也不会突破上限（S5）。
     */
    async createRunWithinLimit(
      input: {
        ownerUserId: string;
        workflowId: string;
        definition: WorkflowDefinition;
        inputs: StoredRun["inputs"];
        bindings: StoredRun["bindings"];
        source: RunSource;
        state: RunState;
      },
      maxActive: number,
    ): Promise<StoredRun | null> {
      const id = `wfr_${randomUUID().replace(/-/g, "").slice(0, 20)}`;
      return database.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext(${`workflow:runs:${input.ownerUserId}`}))`,
        );
        if (Number.isFinite(maxActive)) {
          const [count] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(workflowRuns)
            .where(
              and(
                eq(workflowRuns.ownerUserId, input.ownerUserId),
                inArray(workflowRuns.status, ["queued", "running"]),
              ),
            );
          if (Number(count?.n ?? 0) >= maxActive) return null;
        }
        const [row] = await tx
          .insert(workflowRuns)
          .values({
            id,
            ownerUserId: input.ownerUserId,
            workflowId: input.workflowId,
            workflowName: input.definition.name,
            definition: json(input.definition),
            inputs: json(input.inputs),
            bindings: json(input.bindings),
            status: "queued",
            source: input.source,
            state: json(input.state),
          })
          .returning();
        if (!row) throw new Error("工作流运行创建后没有返回记录。");
        return asRun(row);
      });
    },
    async getRun(id: string): Promise<StoredRun | null> {
      const [row] = await database
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.id, id));
      return row ? asRun(row) : null;
    },
    async getOwnRun(
      ownerUserId: string,
      id: string,
    ): Promise<StoredRun | null> {
      const [row] = await database
        .select()
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.id, id),
            eq(workflowRuns.ownerUserId, ownerUserId),
          ),
        );
      return row ? asRun(row) : null;
    },
    async listRuns(ownerUserId: string, limit = 20): Promise<StoredRun[]> {
      const rows = await database
        .select()
        .from(workflowRuns)
        .where(eq(workflowRuns.ownerUserId, ownerUserId))
        .orderBy(desc(workflowRuns.createdAt))
        .limit(Math.min(Math.max(limit, 1), 100));
      return rows.map(asRun);
    },
    async countActive(ownerUserId: string): Promise<number> {
      const [row] = await database
        .select({ n: sql<number>`count(*)::int` })
        .from(workflowRuns)
        .where(
          and(
            eq(workflowRuns.ownerUserId, ownerUserId),
            inArray(workflowRuns.status, ["queued", "running"]),
          ),
        );
      return Number(row?.n ?? 0);
    },
    async saveRun(
      id: string,
      patch: RunMutableFields,
      noticeEvent?: RunEventInput,
    ): Promise<void> {
      const values = {
        ...(patch.status ? { status: patch.status } : {}),
        ...(patch.state ? { state: json(patch.state) } : {}),
        ...(patch.bindings ? { bindings: json(patch.bindings) } : {}),
        ...(patch.output !== undefined ? { output: patch.output } : {}),
        ...(patch.error !== undefined ? { error: patch.error } : {}),
        ...(patch.startedAt !== undefined
          ? { startedAt: patch.startedAt }
          : {}),
        ...(patch.finishedAt !== undefined
          ? { finishedAt: patch.finishedAt }
          : {}),
        ...(patch.resumeTokenHash !== undefined
          ? { resumeTokenHash: patch.resumeTokenHash }
          : {}),
        ...(patch.resumeReason !== undefined
          ? { resumeReason: patch.resumeReason }
          : {}),
        ...(patch.resumeExpiresAt !== undefined
          ? { resumeExpiresAt: patch.resumeExpiresAt }
          : {}),
        updatedAt: new Date(),
      };
      if (!noticeEvent) {
        await database
          .update(workflowRuns)
          .set(values)
          .where(eq(workflowRuns.id, id));
        return;
      }
      // Notification recovery reads events: the state and its notice must commit together.
      await database.transaction(async (tx) => {
        await tx
          .update(workflowRuns)
          .set(values)
          .where(eq(workflowRuns.id, id));
        await tx.insert(workflowRunEvents).values({
          id: eventId(),
          runId: id,
          kind: noticeEvent.kind,
          message: noticeEvent.message,
          stepId: noticeEvent.stepId ?? null,
          data: noticeEvent.data ? json(noticeEvent.data) : null,
        });
      });
    },
    /**
     * 条件更新（CAS）：只有当前状态还在 from 里才写入，返回是否写成功。并发的两次审批只有一个能过。
     */
    async transitionRun(
      id: string,
      from: WorkflowRunStatus[],
      patch: Pick<StoredRun, "status"> & RunMutableFields,
    ): Promise<boolean> {
      const rows = await database
        .update(workflowRuns)
        .set({
          status: patch.status,
          ...(patch.state ? { state: json(patch.state) } : {}),
          ...(patch.bindings ? { bindings: json(patch.bindings) } : {}),
          ...(patch.output !== undefined ? { output: patch.output } : {}),
          ...(patch.error !== undefined ? { error: patch.error } : {}),
          ...(patch.startedAt !== undefined
            ? { startedAt: patch.startedAt }
            : {}),
          ...(patch.finishedAt !== undefined
            ? { finishedAt: patch.finishedAt }
            : {}),
          ...(patch.resumeTokenHash !== undefined
            ? { resumeTokenHash: patch.resumeTokenHash }
            : {}),
          ...(patch.resumeReason !== undefined
            ? { resumeReason: patch.resumeReason }
            : {}),
          ...(patch.resumeExpiresAt !== undefined
            ? { resumeExpiresAt: patch.resumeExpiresAt }
            : {}),
          updatedAt: new Date(),
        })
        .where(and(eq(workflowRuns.id, id), inArray(workflowRuns.status, from)))
        .returning({ id: workflowRuns.id });
      return rows.length > 0;
    },
    /**
     * 原子单次消费恢复令牌（CAS）：仅在处于 waiting_approval、tokenHash 匹配且未过期时更新状态并清零令牌字段。
     */
    async consumeResumeToken(
      runId: string,
      tokenHash: string,
      nextPatch: Pick<StoredRun, "status"> &
        Partial<
          Pick<
            StoredRun,
            | "state"
            | "bindings"
            | "output"
            | "error"
            | "startedAt"
            | "finishedAt"
          >
        >,
    ): Promise<boolean> {
      if (!tokenHash) return false;
      const rows = await database
        .update(workflowRuns)
        .set({
          status: nextPatch.status,
          ...(nextPatch.state ? { state: json(nextPatch.state) } : {}),
          ...(nextPatch.bindings ? { bindings: json(nextPatch.bindings) } : {}),
          ...(nextPatch.output !== undefined
            ? { output: nextPatch.output }
            : {}),
          ...(nextPatch.error !== undefined ? { error: nextPatch.error } : {}),
          ...(nextPatch.startedAt !== undefined
            ? { startedAt: nextPatch.startedAt }
            : {}),
          ...(nextPatch.finishedAt !== undefined
            ? { finishedAt: nextPatch.finishedAt }
            : {}),
          resumeTokenHash: null,
          resumeReason: null,
          resumeExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(workflowRuns.id, runId),
            eq(workflowRuns.status, "waiting_approval"),
            eq(workflowRuns.resumeTokenHash, tokenHash),
            sql`(${workflowRuns.resumeExpiresAt} IS NULL OR ${workflowRuns.resumeExpiresAt} > now())`,
          ),
        )
        .returning({ id: workflowRuns.id });
      return rows.length > 0;
    },
    /**
     * 原子占位：queued → running，抢到的才执行；返回抢到后的运行，没抢到返回 null。
     * 边界（docs/queue-and-scheduling.md）：这是运行编排的占位，不是通用队列；心跳与恢复自管。
     */
    async claimRun(id: string): Promise<StoredRun | null> {
      const [row] = await database
        .update(workflowRuns)
        .set({ status: "running", updatedAt: new Date() })
        .where(and(eq(workflowRuns.id, id), eq(workflowRuns.status, "queued")))
        .returning();
      return row ? asRun(row) : null;
    },
    /** 心跳：正在跑的运行定期刷新 updated_at，别的容器开机恢复时据此判断它还活着。 */
    async touchRun(id: string): Promise<void> {
      await database
        .update(workflowRuns)
        .set({ updatedAt: new Date() })
        .where(
          and(eq(workflowRuns.id, id), eq(workflowRuns.status, "running")),
        );
    },
    /**
     * 开机恢复：只有心跳早于 staleBefore 的进行中运行才标失败（条件更新），
     * 部署重叠时另一个容器正在跑、心跳新鲜的运行不受影响。返回是否标了。
     */
    async failStaleRun(
      id: string,
      staleBefore: Date,
      patch: Pick<StoredRun, "state" | "error" | "finishedAt">,
      noticeEvent?: RunEventInput,
    ): Promise<boolean> {
      return database.transaction(async (tx) => {
        const rows = await tx
          .update(workflowRuns)
          .set({
            status: "failed",
            state: json(patch.state),
            error: patch.error,
            finishedAt: patch.finishedAt,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(workflowRuns.id, id),
              inArray(workflowRuns.status, ["queued", "running"]),
              lt(workflowRuns.updatedAt, staleBefore),
            ),
          )
          .returning({ id: workflowRuns.id });
        if (rows.length > 0 && noticeEvent) {
          await tx.insert(workflowRunEvents).values({
            id: eventId(),
            runId: id,
            kind: noticeEvent.kind,
            message: noticeEvent.message,
            stepId: noticeEvent.stepId ?? null,
            data: noticeEvent.data ? json(noticeEvent.data) : null,
          });
        }
        return rows.length > 0;
      });
    },
    async deleteRun(ownerUserId: string, id: string): Promise<boolean> {
      const rows = await database
        .delete(workflowRuns)
        .where(
          and(
            eq(workflowRuns.id, id),
            eq(workflowRuns.ownerUserId, ownerUserId),
          ),
        )
        .returning({ id: workflowRuns.id });
      return rows.length > 0;
    },
    /** 启动时：上次进程里还在跑的运行没有人会把它跑完了。 */
    async interruptedRuns(): Promise<StoredRun[]> {
      const rows = await database
        .select()
        .from(workflowRuns)
        .where(inArray(workflowRuns.status, ["queued", "running"]));
      return rows.map(asRun);
    },

    async addEvent(
      runId: string,
      kind: string,
      message: string,
      stepId?: string | null,
      data?: Record<string, unknown>,
    ) {
      await database.insert(workflowRunEvents).values({
        id: eventId(),
        runId,
        kind,
        stepId: stepId ?? null,
        message,
        data: data ? json(data) : null,
      });
    },
    async events(runId: string): Promise<RunEvent[]> {
      const rows = await database
        .select()
        .from(workflowRunEvents)
        .where(eq(workflowRunEvents.runId, runId))
        .orderBy(workflowRunEvents.id)
        .limit(500);
      return rows.map((row) => ({
        ...row,
        data: (row.data as Record<string, unknown> | null) ?? null,
      }));
    },
  };
}

export type WorkflowStore = ReturnType<typeof createWorkflowStore>;
