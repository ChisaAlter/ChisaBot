/**
 * 跨核心会话续接账本（Canonical Watermark + Atomic Commit Witness + Shared Promotion Guard）。
 *
 * 唯一事实源是 PostgreSQL / PGlite 中已持久化的 canonical 对话历史（`chisabot_local_threads.messages`
 * 与 `chisabot_local_runs`）。本模块保证：
 * 1. 所有提升路径（即时 `confirmRunCommitted` 与延迟 `reconcilePendingPromotion`）均在单一数据库事务内
 *    读取固定绑定、会话行、持久化 `(thread, run, attempt)` 见证与当前截断代次，并调用与形式化证明共享的
 *    `evaluateSessionPromotion()` 守卫，绝不把截断后的新历史错配给旧候选会话；
 * 2. 占用会话前经 `claimThreadSession()` 原子核对线程租约、绑定代次与 `row_version`，防止旧执行过期复活覆盖新执行；
 * 3. 任何取消、失租、异常或旧 attempt 晚到均无法污染可续接会话缓存。
 */

import { createHash } from "node:crypto";
import type { Message } from "@ag-ui/client";
import type { CanonicalTargetId } from "../../../shared/agent-core";
import type { Database } from "../db/client";
import {
  type AgentCoreStore,
  CoreSessionConflictError,
  type RunCommitWitnessRecord,
  type SqlUnsafeExecutor,
  type ThreadCoreSessionRecord,
} from "./core-store";
import {
  type CanonicalHistoryWatermark,
  decideSessionReuseOrFresh,
  evaluateSessionPromotion,
  type SessionReuseDecision,
} from "./core-switching-state";

export { CoreSessionConflictError };

type WatermarkMessageLike = Pick<Message, "id" | "role"> & {
  content?: unknown;
  toolCalls?: unknown;
  toolCallId?: string;
  name?: string;
};

function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableSerialize(item)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableSerialize(v)}`).join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function normalizeMessageForDigest(
  msg: WatermarkMessageLike,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {
    id: typeof msg.id === "string" ? msg.id : "",
    role: typeof msg.role === "string" ? msg.role : "",
    content: msg.content ?? null,
  };
  if (msg.toolCalls !== undefined) normalized.toolCalls = msg.toolCalls;
  if (msg.toolCallId !== undefined) normalized.toolCallId = msg.toolCallId;
  if (msg.name !== undefined) normalized.name = msg.name;
  return normalized;
}

/**
 * 过滤掉运行时注入或历史遗留的 `role === "system"` 消息，确保与 `cross-core-context.ts` 的
 * `splitPriorAndCurrentTurn` / `priorCanonicalMessages` 保持完全一致的 canonical 历史前缀口径。
 */
export function filterCanonicalWatermarkMessages<
  T extends WatermarkMessageLike,
>(messages: readonly T[]): T[] {
  return messages.filter((msg) => msg.role !== "system");
}

/**
 * 计算 canonical 历史前缀的确定性水位摘要。
 * 同一序列在任意节点计算结果完全一致；任意一条非 system 消息新增、修改、截断或跨核心插入都会改变摘要。
 */
export function computeCanonicalWatermark(
  messages: readonly WatermarkMessageLike[],
  truncationCount: number,
): CanonicalHistoryWatermark {
  const canonical = filterCanonicalWatermarkMessages(messages);
  const hash = createHash("sha256");
  hash.update(`trunc:${Math.max(0, Math.floor(truncationCount))}\n`);
  for (const msg of canonical) {
    hash.update(stableSerialize(normalizeMessageForDigest(msg)));
    hash.update("\n");
  }
  const last =
    canonical.length > 0 ? canonical[canonical.length - 1] : undefined;
  return {
    messageCount: canonical.length,
    lastMessageId: typeof last?.id === "string" && last.id ? last.id : null,
    prefixSha256: hash.digest("hex"),
    truncationCount: Math.max(0, Math.floor(truncationCount)),
  };
}

/**
 * 计算影响会话语义的配置指纹（严禁包含明文密钥或敏感 env 值）。
 * 只要引擎目标、宿主、工作区、权限档位、驱动命令或模型标识改变，即自动触发冷重建。
 */
export function computeCoreConfigFingerprint(input: {
  canonicalTarget: CanonicalTargetId;
  environmentId?: string | null;
  workspaceRoot?: string | null;
  profile?: string | null;
  driver?: string | null;
  commandPath?: string | null;
  model?: string | null;
  baseUrl?: string | null;
  protocolMode?: string | null;
  systemPromptSha256?: string | null;
}): string {
  return createHash("sha256")
    .update(
      stableSerialize({
        target: input.canonicalTarget,
        env: input.environmentId ?? null,
        cwd: input.workspaceRoot ?? null,
        profile: input.profile ?? null,
        driver: input.driver ?? null,
        cmd: input.commandPath ?? null,
        model: input.model ?? null,
        baseUrl: input.baseUrl ?? null,
        proto: input.protocolMode ?? null,
        prompt: input.systemPromptSha256 ?? null,
      }),
    )
    .digest("hex");
}

export type PreparedTurnSession = {
  decision: SessionReuseDecision;
  watermark: CanonicalHistoryWatermark;
  claimedSession: ThreadCoreSessionRecord;
  /** 仅当 `decision.action === "resume"` 且为外部引擎时非空。 */
  resumeSessionId: string | null;
  /** 仅当 `canonicalTarget === "native:dsh"` 时非空。 */
  dshRevision: number | null;
};

export function createCoreSessionLedger(options: {
  database: Database;
  store: AgentCoreStore;
}) {
  const sql = options.database.$client;
  const { store } = options;

  async function tableExists(
    tableName: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<boolean> {
    const [row] = await executor.unsafe<{ exists: boolean }[]>(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [`public.${tableName}`],
    );
    return Boolean(row?.exists);
  }

  async function readTruncationCount(
    threadId: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<number> {
    if (!(await tableExists("chisabot_thread_truncations", executor))) {
      return 0;
    }
    const [row] = await executor.unsafe<{ n: number }[]>(
      "SELECT count(*)::integer AS n FROM chisabot_thread_truncations WHERE thread_id = $1",
      [threadId],
    );
    return Math.max(0, Number(row?.n ?? 0));
  }

  /** 查询 `chisabot_local_runs` 确认指定 run 是否已完成 PG canonical 终态提交。 */
  async function isRunCanonicallyCommitted(
    threadId: string,
    runId: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<boolean> {
    if (!(await tableExists("chisabot_local_runs", executor))) {
      return false;
    }
    const [row] = await executor.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_local_runs WHERE thread_id = $1 AND run_id = $2",
      [threadId, runId],
    );
    return row?.status === "finished";
  }

  /** 读取当前线程在 `chisabot_local_threads` 已持久化的 canonical 消息数组。 */
  async function readPersistedThreadMessages(
    threadId: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<WatermarkMessageLike[] | null> {
    if (!(await tableExists("chisabot_local_threads", executor))) {
      return null;
    }
    const [row] = await executor.unsafe<{ messages: unknown }[]>(
      "SELECT messages FROM chisabot_local_threads WHERE id = $1",
      [threadId],
    );
    if (!row || !Array.isArray(row.messages)) return null;
    return row.messages as WatermarkMessageLike[];
  }

  /**
   * 在已持有 `chisabot_local_threads FOR UPDATE` 锁的事务内，读取或受控捕获 `(thread, run, attempt)` 见证：
   * - 优先返回已持久化的提交见证（且由外层事务持有线程行锁与绑定行锁防并发截断）；
   * - 仅在 `allowCaptureWitness === true`（即时终态确认）时允许从当前线程快照捕获，并严格核验：
   *   1) 线程租约未被更晚的下一轮次 B 接管（`run_id IS NULL OR run_id = input.runId`）；
   *   2) `chisabot_local_runs` 中 `input.runId` 为 `finished`，且为该线程所有状态中的最新一轮，无任何活跃并发轮次；
   *   3) 截断代次与会话占用时严格一致；
   *   4) 线程消息非空且尾消息不为 `user`（防止将下一轮 B 刚写入的用户消息快照错记为 A 的见证）。
   * - 延迟对账（`reconcilePendingPromotion`）一律 `allowCaptureWitness: false`，绝不从后续轮次快照伪造旧回合见证！
   */
  async function resolveCommitWitnessInLockedTx(
    tx: SqlUnsafeExecutor,
    input: {
      threadId: string;
      runId: string;
      attempt: number;
      session: ThreadCoreSessionRecord;
      currentTruncationCount: number;
      allowCaptureWitness: boolean;
      lockedThreadRow: {
        runId: string | null;
        messages: WatermarkMessageLike[] | null;
      } | null;
    },
  ): Promise<RunCommitWitnessRecord | null> {
    const existingWitness = await store.getRunCommitWitness(
      {
        threadId: input.threadId,
        runId: input.runId,
        attempt: input.attempt,
      },
      tx,
    );
    if (existingWitness) return existingWitness;
    if (!input.allowCaptureWitness) return null;

    if (
      !input.lockedThreadRow?.messages ||
      !(await tableExists("chisabot_local_runs", tx))
    ) {
      return null;
    }

    // 若下一轮次 B 已持有线程租约，说明线程快照可能已混入 B 的输入，严禁捕获为 A 的见证。
    if (
      input.lockedThreadRow.runId !== null &&
      input.lockedThreadRow.runId !== input.runId
    ) {
      return null;
    }

    // 截断代次发生变化时严禁以截断后快照记为旧回合见证。
    if (
      input.currentTruncationCount !== input.session.watermark.truncationCount
    ) {
      return null;
    }

    const committed = await isRunCanonicallyCommitted(
      input.threadId,
      input.runId,
      tx,
    );
    if (!committed) return null;

    // 校验该线程所有状态下的最新 run 必须就是本 runId，且不存在任何其他活跃/排队中的新轮次。
    const [latestAnyRun] = await tx.unsafe<
      { run_id: string; status: string }[]
    >(
      `SELECT run_id, status FROM chisabot_local_runs
       WHERE thread_id = $1
       ORDER BY created_at DESC, run_id DESC
       LIMIT 1`,
      [input.threadId],
    );
    if (
      !latestAnyRun ||
      latestAnyRun.run_id !== input.runId ||
      latestAnyRun.status !== "finished"
    ) {
      return null;
    }
    const [otherActive] = await tx.unsafe<{ n: number }[]>(
      `SELECT count(*)::integer AS n FROM chisabot_local_runs
       WHERE thread_id = $1
         AND run_id <> $2
         AND status IN ('running', 'reserved', 'capacity_wait')`,
      [input.threadId, input.runId],
    );
    if (Number(otherActive?.n ?? 0) > 0) {
      return null;
    }

    const canonicalMessages = filterCanonicalWatermarkMessages(
      input.lockedThreadRow.messages,
    );
    if (canonicalMessages.length === 0) {
      return null;
    }
    const tailMsg = canonicalMessages[canonicalMessages.length - 1];
    if (tailMsg?.role === "user") {
      // 下一轮次 B 在执行前会先写入用户消息；尾消息为 user 时绝不把该快照当成 A 的终态见证。
      return null;
    }

    const watermark = computeCanonicalWatermark(
      canonicalMessages,
      input.currentTruncationCount,
    );
    return store.recordRunCommitWitness(
      {
        threadId: input.threadId,
        runId: input.runId,
        attempt: input.attempt,
        canonicalTarget: input.session.canonicalTarget,
        configFingerprint: input.session.configFingerprint,
        externalSessionId:
          input.session.candidateSessionId ?? input.session.externalSessionId,
        dshRevision:
          input.session.candidateDshRevision ?? input.session.dshRevision,
        watermark,
      },
      tx,
    );
  }

  /**
   * 显式在终态持久化时刻写入精确到 `(thread, run, attempt)` 的提交见证（支持复用调用方提交事务 `executor`）。
   */
  async function recordCommitWitness(
    input: {
      threadId: string;
      runId: string;
      attempt: number;
      canonicalTarget: CanonicalTargetId;
      configFingerprint: string;
      externalSessionId: string | null;
      dshRevision: number | null;
      messages: readonly WatermarkMessageLike[];
      truncationCount?: number;
    },
    executor?: SqlUnsafeExecutor,
  ): Promise<RunCommitWitnessRecord> {
    const exec = executor ?? sql;
    const trunc =
      input.truncationCount ??
      (await readTruncationCount(input.threadId, exec));
    const watermark = computeCanonicalWatermark(input.messages, trunc);
    return store.recordRunCommitWitness(
      {
        threadId: input.threadId,
        runId: input.runId,
        attempt: input.attempt,
        canonicalTarget: input.canonicalTarget,
        configFingerprint: input.configFingerprint,
        externalSessionId: input.externalSessionId,
        dshRevision: input.dshRevision,
        watermark,
      },
      exec,
    );
  }

  /**
   * 统一原子提升核心（被 `confirmRunCommitted` 与 `reconcilePendingPromotion` 共同调用）：
   * 严格按全局锁序 `chisabot_local_threads FOR UPDATE → chisabot_run_core_bindings FOR UPDATE →
   * chisabot_thread_core_sessions FOR UPDATE` 锁定全部状态（即使已有提交见证也绝不跳过线程锁与绑定锁），
   * 再调用共享生产守卫 `evaluateSessionPromotion()` 并带 `expectedRowVersion` CAS 提交。
   */
  async function evaluateAndPromoteInTx(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    expectedConfigFingerprint?: string;
    allowCaptureWitness: boolean;
    invalidateWhenMissingWitness: boolean;
  }): Promise<{
    promoted: boolean;
    session: ThreadCoreSessionRecord | null;
  }> {
    return store.runInTx(async (tx) => {
      // Lock 1: 始终先锁线程行（串行化并发截断与下一轮 B 写入，即使已有持久化见证也不跳过）。
      let lockedThreadRow: {
        runId: string | null;
        messages: WatermarkMessageLike[] | null;
      } | null = null;
      if (await tableExists("chisabot_local_threads", tx)) {
        const rows = await tx.unsafe<
          { run_id: string | null; messages: unknown }[]
        >(
          "SELECT run_id, messages FROM chisabot_local_threads WHERE id = $1 FOR UPDATE",
          [input.threadId],
        );
        const row = rows[0];
        if (row) {
          lockedThreadRow = {
            runId:
              typeof row.run_id === "string" && row.run_id ? row.run_id : null,
            messages: Array.isArray(row.messages)
              ? (row.messages as WatermarkMessageLike[])
              : null,
          };
        }
      }

      // Lock 2: 锁定固定绑定行（防止并发 attempt 推进或停止切换状态）。
      const pinned = await store.getRunBinding(input.runId, tx, {
        forUpdate: true,
      });

      // Lock 3: 锁定目标会话行。
      const session = await store.getThreadSession(
        {
          threadId: input.threadId,
          ownerUserId: input.ownerUserId,
          botId: input.botId,
          canonicalTarget: input.canonicalTarget,
        },
        tx,
        { forUpdate: true },
      );

      if (session?.status !== "in_flight") {
        return { promoted: false, session };
      }

      const currentTruncationCount = await readTruncationCount(
        input.threadId,
        tx,
      );

      const witness =
        session.claimedByRunId === input.runId &&
        session.claimedByAttempt === input.attempt &&
        session.candidateRunId === input.runId &&
        session.candidateAttempt === input.attempt
          ? await resolveCommitWitnessInLockedTx(tx, {
              threadId: input.threadId,
              runId: input.runId,
              attempt: input.attempt,
              session,
              currentTruncationCount,
              allowCaptureWitness: input.allowCaptureWitness,
              lockedThreadRow,
            })
          : null;

      const decision = evaluateSessionPromotion({
        pinned,
        session,
        witness,
        currentTruncationCount,
        incomingRunId: input.runId,
        incomingAttempt: input.attempt,
        expectedConfigFingerprint: input.expectedConfigFingerprint,
        allowCompletedPin: true,
      });

      if (decision.allowed) {
        const promoted = await store.promoteSessionAfterCommit(
          {
            threadId: input.threadId,
            ownerUserId: input.ownerUserId,
            botId: input.botId,
            canonicalTarget: input.canonicalTarget,
            runId: input.runId,
            attempt: input.attempt,
            externalSessionId: decision.externalSessionId,
            dshRevision: decision.dshRevision,
            committedWatermark: decision.promotedWatermark,
            configFingerprint: decision.configFingerprint,
            expectedRowVersion: session.rowVersion,
          },
          tx,
        );
        if (promoted) {
          await store.invalidateOtherEngineSessions(
            {
              threadId: input.threadId,
              ownerUserId: input.ownerUserId,
              botId: input.botId,
              keepCanonicalTarget: input.canonicalTarget,
            },
            tx,
          );
        }
        const refreshed = await store.getThreadSession(
          {
            threadId: input.threadId,
            ownerUserId: input.ownerUserId,
            botId: input.botId,
            canonicalTarget: input.canonicalTarget,
          },
          tx,
        );
        return { promoted, session: refreshed };
      }

      if (
        decision.shouldInvalidate ||
        (input.invalidateWhenMissingWitness &&
          decision.reason === "missing_witness")
      ) {
        await store.invalidateThreadSession(
          {
            threadId: input.threadId,
            ownerUserId: input.ownerUserId,
            botId: input.botId,
            canonicalTarget: input.canonicalTarget,
            onlyIfRunId: session.claimedByRunId ?? undefined,
            onlyIfAttempt: session.claimedByAttempt ?? undefined,
            expectedRowVersion: session.rowVersion,
          },
          tx,
        );
      }
      const refreshed = await store.getThreadSession(
        {
          threadId: input.threadId,
          ownerUserId: input.ownerUserId,
          botId: input.botId,
          canonicalTarget: input.canonicalTarget,
        },
        tx,
      );
      return { promoted: false, session: refreshed };
    });
  }

  /**
   * 在持有线程租约进入下一轮前，核对上一次处于 `in_flight` 的候选会话：
   * 仅基于持久化 `(thread, run, attempt)` 见证 + `evaluateSessionPromotion()` 提升，
   * 绝不拿下一轮入参水位直接替旧候选背书！
   */
  async function reconcilePendingPromotion(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    preTurnWatermark?: CanonicalHistoryWatermark;
  }): Promise<ThreadCoreSessionRecord | null> {
    const existing = await store.getThreadSession({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
    });
    if (existing?.status !== "in_flight") return existing;

    const candidateRunId = existing.candidateRunId;
    const candidateAttempt = existing.candidateAttempt;
    if (
      !candidateRunId ||
      candidateAttempt === null ||
      existing.claimedByRunId !== candidateRunId ||
      existing.claimedByAttempt !== candidateAttempt
    ) {
      await store.invalidateThreadSession({
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        canonicalTarget: input.canonicalTarget,
        expectedRowVersion: existing.rowVersion,
      });
      return store.getThreadSession({
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        canonicalTarget: input.canonicalTarget,
      });
    }

    const outcome = await evaluateAndPromoteInTx({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      runId: candidateRunId,
      attempt: candidateAttempt,
      // 延迟对账发生在下一轮次开始之后，严禁从后续线程快照补建旧回合见证，仅认可已持久化的提交见证！
      allowCaptureWitness: false,
      invalidateWhenMissingWitness: true,
    });
    return outcome.session;
  }

  /**
   * 为即将执行的回合核验续接条件并以带版本号 + 租约校验的 CAS 占用会话行。
   * `priorMessages` 必须是本轮新增用户消息**之前**已持久化的 canonical 历史前缀。
   */
  async function prepareSessionForTurn(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    priorMessages: readonly WatermarkMessageLike[];
    configFingerprint: string;
    verifyThreadLease?: boolean;
  }): Promise<PreparedTurnSession> {
    const truncationCount = await readTruncationCount(input.threadId);
    const watermark = computeCanonicalWatermark(
      input.priorMessages,
      truncationCount,
    );

    const reconciled = await reconcilePendingPromotion({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      preTurnWatermark: watermark,
    });

    const decision = decideSessionReuseOrFresh({
      target: input.canonicalTarget,
      stored: reconciled,
      currentWatermark: watermark,
      currentConfigFingerprint: input.configFingerprint,
    });

    let dshRevision: number | null = null;
    if (input.canonicalTarget === "native:dsh") {
      if (decision.action === "resume" && decision.dshRevision !== null) {
        dshRevision = decision.dshRevision;
      } else {
        const maxRev = await store.maxRecordedDshRevision(input.threadId);
        dshRevision =
          Math.max(
            maxRev,
            decision.action === "fresh"
              ? (decision.nextDshRevision ?? 1) - 1
              : 0,
            truncationCount,
          ) + 1;
      }
    }

    const resumeSessionId =
      decision.action === "resume" ? decision.externalSessionId : null;

    const claimedSession = await store.claimThreadSession({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      runId: input.runId,
      attempt: input.attempt,
      watermark,
      configFingerprint: input.configFingerprint,
      dshRevision,
      externalSessionId: resumeSessionId,
      expectedRowVersion: reconciled ? reconciled.rowVersion : null,
      verifyThreadLease: input.verifyThreadLease ?? true,
    });

    return {
      decision,
      watermark,
      claimedSession,
      resumeSessionId,
      dshRevision,
    };
  }

  /**
   * 阶段一：底层 provider / DSH 完成执行并即将发出 `RUN_FINISHED` 时登记候选句柄。
   * 仅匹配当前 `(runId, attempt)` 的占用者，过期 attempt 静默拒绝。
   */
  async function stageRunCompletion(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    externalSessionId: string | null;
    dshRevision: number | null;
  }): Promise<boolean> {
    return store.stageCandidateSession({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      runId: input.runId,
      attempt: input.attempt,
      candidateSessionId: input.externalSessionId,
      candidateDshRevision: input.dshRevision,
    });
  }

  /**
   * 阶段二：在单一原子事务内校验 `(thread, run, attempt)` 提交见证、固定绑定代次与截断代次，
   * 经共享守卫 `evaluateSessionPromotion()` 通过后才将候选提升为 `ready`。
   */
  async function confirmRunCommitted(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    configFingerprint: string;
  }): Promise<boolean> {
    const outcome = await evaluateAndPromoteInTx({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      runId: input.runId,
      attempt: input.attempt,
      expectedConfigFingerprint: input.configFingerprint,
      allowCaptureWitness: true,
      invalidateWhenMissingWitness: false,
    });
    return outcome.promoted;
  }

  /** 回合停止、报错、超时或远端状态未知时立即失效本次占用的会话，阻止后续续接。 */
  async function abortRunSession(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
  }): Promise<void> {
    await store.invalidateThreadSession({
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      onlyIfRunId: input.runId,
      onlyIfAttempt: input.attempt,
    });
  }

  /**
   * 供 `DshRuntimeBinding.revisionFor` 使用：
   * 返回当前线程应使用的 DSH 绑定 revision，确保在经历 `dsh → 外部/builtin → dsh` 后
   * revision 单调递增，从而自动触发 `DshRuntimeAgent` 内置 `migrationContext()`。
   */
  async function resolveDshRevisionForThread(input: {
    threadId: string;
    ownerUserId?: string;
    botId?: string;
  }): Promise<number> {
    const [truncationCount, maxRecorded] = await Promise.all([
      readTruncationCount(input.threadId),
      store.maxRecordedDshRevision(input.threadId),
    ]);
    if (input.ownerUserId && input.botId) {
      const session = await store.getThreadSession({
        threadId: input.threadId,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        canonicalTarget: "native:dsh",
      });
      if (session?.dshRevision && session.dshRevision >= 1) {
        return Math.max(session.dshRevision, truncationCount + 1);
      }
    }
    return Math.max(maxRecorded, truncationCount + 1);
  }

  type PendingPostCommitPromotion = {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    configFingerprint: string;
    onPromoted?: () => void;
    expireTimer: ReturnType<typeof setTimeout>;
  };

  const pendingPromotions = new Map<string, PendingPostCommitPromotion>();
  const promotionKey = (threadId: string, runId: string) =>
    `${threadId}\0${runId}`;

  async function executePromotion(
    task: Omit<PendingPostCommitPromotion, "expireTimer">,
  ): Promise<boolean> {
    const promoted = await confirmRunCommitted({
      threadId: task.threadId,
      ownerUserId: task.ownerUserId,
      botId: task.botId,
      canonicalTarget: task.canonicalTarget,
      runId: task.runId,
      attempt: task.attempt,
      configFingerprint: task.configFingerprint,
    }).catch(() => false);
    if (promoted) {
      task.onPromoted?.();
    }
    return promoted;
  }

  /**
   * 注册显式 post-commit 提升钩子（取代固定延迟盲轮询）：
   * 若 canonical run 在注册时已落库为 `finished`，立即触发一次提交见证提升；
   * 否则等待 `notifyRunCanonicallyCommitted({ threadId, runId })` 精准触发。
   */
  function registerPostCommitPromotion(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    configFingerprint: string;
    onPromoted?: () => void;
    ttlMs?: number;
  }): void {
    const key = promotionKey(input.threadId, input.runId);
    const existing = pendingPromotions.get(key);
    if (existing) clearTimeout(existing.expireTimer);
    const expireTimer = setTimeout(() => {
      pendingPromotions.delete(key);
    }, input.ttlMs ?? 60_000);
    expireTimer.unref?.();
    const task: PendingPostCommitPromotion = {
      threadId: input.threadId,
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      canonicalTarget: input.canonicalTarget,
      runId: input.runId,
      attempt: input.attempt,
      configFingerprint: input.configFingerprint,
      onPromoted: input.onPromoted,
      expireTimer,
    };
    pendingPromotions.set(key, task);
    void isRunCanonicallyCommitted(input.threadId, input.runId)
      .then((alreadyCommitted) => {
        if (!alreadyCommitted) return;
        const current = pendingPromotions.get(key);
        if (current !== task) return;
        pendingPromotions.delete(key);
        clearTimeout(task.expireTimer);
        return executePromotion(task);
      })
      .catch(() => {});
  }

  /** 由 canonical runner 在 `chisabot_local_runs` 提交 `finished` 并释放租约后显式调用。 */
  function notifyRunCanonicallyCommitted(event: {
    threadId: string;
    runId: string;
  }): void {
    const key = promotionKey(event.threadId, event.runId);
    const task = pendingPromotions.get(key);
    if (!task) return;
    pendingPromotions.delete(key);
    clearTimeout(task.expireTimer);
    void executePromotion(task);
  }

  return {
    readTruncationCount,
    isRunCanonicallyCommitted,
    readPersistedThreadMessages,
    recordCommitWitness,
    reconcilePendingPromotion,
    prepareSessionForTurn,
    stageRunCompletion,
    confirmRunCommitted,
    abortRunSession,
    resolveDshRevisionForThread,
    registerPostCommitPromotion,
    notifyRunCanonicallyCommitted,
  };
}

export type CoreSessionLedger = ReturnType<typeof createCoreSessionLedger>;
