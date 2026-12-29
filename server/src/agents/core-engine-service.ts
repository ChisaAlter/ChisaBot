/**
 * 智能体核心引擎解析与治理服务（Bot Core Engine Service）。
 *
 * 职责：
 * 1. 全局设置与个人默认读写（多用户零越权：部署级默认仅允许原生 `dsh | builtin`，按列原子更新不吞并发写，
 *    未显式配置部署默认时保留 NULL 以精确区分第 4 级与第 5 级）；
 * 2. 按 Bot 核心引擎读写（先完成作用域鉴权再落库；共享原生覆盖与个人覆盖清理在同一事务内执行，
 *    沿用 `agents -> agentProfiles FOR UPDATE` 锁序且保留 `override.model`，被拒 403 零删改个人记录）；
 * 3. 入队即固定（`prepareAdmissionPin` + `commitAdmissionPin`）与回合执行解析（`resolveForTurn`）：支持嵌入入队同一数据库事务，
 *    持久化 `config_snapshot`；续段/恢复沿用固定快照并实时复核授权，若底层配置已漂移失效则 fail-closed 明确拒绝；
 * 4. 批量轻量摘要（`summarizeBotsForActor`）：先批量解析目标，仅按实际命中的实例 ID 批量读取摘要与健康态，
 *    对未命中外部实例的 Bot 零实例查询、零环境变量解密；
 * 5. 被动/主动 DSH 健康分离与环境工作区写能力 `canConfigureWorkspace` 透传。
 */

import { join, resolve } from "node:path";
import { sql as drizzleSql, eq, inArray } from "drizzle-orm";
import {
  type BotCoreEngineStateView,
  type BotCoreProfileOverride,
  type BotCoreSummaryView,
  type CanonicalTargetId,
  type ConcreteCoreEngineTarget,
  type CoreEngineReadiness,
  type CoreFailureCode,
  type CoreResolutionSource,
  type DshPassiveHealthView,
  fromCanonicalTargetId,
  type GlobalAgentCoreSettingsView,
  isConcreteCoreEngineTarget,
  isCoreEngineTarget,
  isNativeCoreKind,
  type NativeCoreKind,
  parseInstanceIdFromTarget,
  portableCoreOverrideFromValue,
  toCanonicalTargetId,
  type UnifiedEngineCatalogItem,
  type UnifiedEngineDriver,
  type UpdateBotCoreInput,
  type UpdateGlobalAgentCoreInput,
} from "../../../shared/agent-core";
import {
  type AgentInstanceView,
  type BotSubagentCatalogItem,
  instanceAllowsCore,
} from "../../../shared/agent-providers";
import { isInsideRoots } from "../../../shared/local-agents";
import { asRecord } from "../../../shared/record-guards";
import type { AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import { readDshMaintenanceRoot } from "../config";
import { loadDshTargets } from "../conversations/runtime-targets";
import type { Database } from "../db/client";
import { agentProfiles, agents } from "../db/schema";
import { logger } from "../lib/logger";
import {
  type CoreSessionLedger,
  computeCoreConfigFingerprint,
} from "./core-session-ledger";
import type {
  AgentCoreStore,
  PinnedCoreConfigSnapshot,
  RunCoreBindingRecord,
  SqlUnsafeExecutor,
  UserBotCoreOverrideRecord,
} from "./core-store";
import {
  evaluateCoreAdmissionError,
  resolveEffectiveCoreTarget,
} from "./core-switching-state";
import {
  acquireVerifiedDshHost,
  releaseDshSessionAndClient,
  sendDshStop,
} from "./dsh-session-executor";
import type { AgentProfileStore } from "./profile-store";
import type { AgentActor, AgentProfile } from "./profile-types";
import {
  buildSubagentTargetsCatalog,
  buildUnifiedEngineCatalog,
  canActorConfigureEnvironmentWorkspace,
  evaluateDshReadiness,
  evaluateInstanceCoreReadiness,
  formatPublicCoreReadinessMessage,
  type TargetEnvironmentSnapshot,
  type TargetInstanceSummaryLike,
} from "./target-catalog";

export class AgentCoreError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 503,
    readonly code?: CoreFailureCode,
  ) {
    super(message);
    this.name = "AgentCoreError";
  }
}

export type AgentCoreLocalAgentsBridge = {
  listVisibleInstances(actor: AgentActor): Promise<AgentInstanceView[]>;
  getVisibleInstance(
    actor: AgentActor,
    instanceId: string,
    executor?: SqlUnsafeExecutor,
  ): Promise<{
    instance: AgentInstanceView;
    environment: TargetEnvironmentSnapshot | null;
    envDecryptable: boolean;
  } | null>;
  /**
   * 推荐：按实际命中的实例 ID 批量读取仅投影摘要列的轻量 DTO（不查 `env_vars`、零解密、零明文迁移写入），
   * 供 `summarizeBotsForActor` 使用。
   */
  getVisibleInstanceSummariesByIds?(
    actor: AgentActor,
    instanceIds: readonly string[],
  ): Promise<TargetInstanceSummaryLike[]>;
  /** 兼容降级：按 ID 批量读取完整实例视图（当 `getVisibleInstanceSummariesByIds` 未提供时回退）。 */
  getVisibleInstancesByIds?(
    actor: AgentActor,
    instanceIds: readonly string[],
  ): Promise<AgentInstanceView[]>;
  listEnvironments(
    actor: AgentActor,
  ): Promise<ReadonlyMap<string, TargetEnvironmentSnapshot>>;
  verifyInstanceDecryptable?(
    ownerUserId: string,
    instanceId: string,
  ): Promise<boolean>;
};

export type DshHealthBridge = {
  inspectPassive(actorId?: string): Promise<DshPassiveHealthView>;
  probeActive(actorId: string): Promise<DshPassiveHealthView>;
};

export type PreparedAdmissionPin = {
  pinInput: {
    runId: string;
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    instanceId: string | null;
    configFingerprint: string;
    configSnapshot: PinnedCoreConfigSnapshot;
  };
  target: ConcreteCoreEngineTarget;
  canonicalTarget: CanonicalTargetId;
  kind: "dsh" | "builtin" | "instance";
  source: CoreResolutionSource;
  instance: AgentInstanceView | null;
  environment: TargetEnvironmentSnapshot | null;
  workspaceRoot: string | null;
  profileOverride: BotCoreProfileOverride | null;
  /** 固绑解析出的最终执行权限档位（重入时直接沿用快照，绝不按实时环境重算）。 */
  effectiveProfile: string | null;
  configFingerprint: string;
  configSnapshot: PinnedCoreConfigSnapshot;
};

export type ResolvedTurnCore = {
  binding: RunCoreBindingRecord;
  reusedPin: boolean;
  target: ConcreteCoreEngineTarget;
  canonicalTarget: CanonicalTargetId;
  kind: "dsh" | "builtin" | "instance";
  source: CoreResolutionSource;
  instance: AgentInstanceView | null;
  environment: TargetEnvironmentSnapshot | null;
  workspaceRoot: string | null;
  profileOverride: BotCoreProfileOverride | null;
  /** 固绑解析出的最终执行权限档位（重入时直接沿用快照，绝不按实时环境重算）。 */
  effectiveProfile: string | null;
  configFingerprint: string;
  configSnapshot: PinnedCoreConfigSnapshot | null;
};

export type CreateAgentCoreEngineServiceOptions = {
  database: Database;
  store: AgentCoreStore;
  ledger: CoreSessionLedger;
  profiles: AgentProfileStore;
  bootDefaultCore: NativeCoreKind;
  desktopLocal: boolean;
  dshHealth: DshHealthBridge;
  localAgents?: AgentCoreLocalAgentsBridge;
  auditStore?: AuditStore;
};

function canManageBotProfile(
  actor: AgentActor,
  profile: AgentProfile,
): boolean {
  return (
    profile.deletedAt === null &&
    (actor.role === "admin" ||
      (!profile.systemOwned && profile.ownerUserId === actor.id))
  );
}

function nativeEngineMeta(kind: NativeCoreKind): {
  name: string;
  driver: UnifiedEngineDriver;
  modelMode: "chisabot_catalog";
} {
  return kind === "dsh"
    ? {
        name: "DSH 执行内核",
        driver: "dsh",
        modelMode: "chisabot_catalog",
      }
    : {
        name: "ChisaBot 内置",
        driver: "classic",
        modelMode: "chisabot_catalog",
      };
}

function validateWorkspaceInsideEnvironment(
  workspaceRoot: string,
  env: TargetEnvironmentSnapshot | null,
): void {
  if (!env || env.profile === "full") return;
  if (env.effectiveRoots.length === 0) {
    throw new AgentCoreError(
      `运行环境「${env.name}」尚未授权工作区文件夹，无法绑定该工作目录。`,
      409,
      "core_workspace_required",
    );
  }
  if (
    !isInsideRoots(workspaceRoot, env.effectiveRoots, env.platform ?? undefined)
  ) {
    throw new AgentCoreError(
      `指定工作目录不在运行环境「${env.name}」允许的工作区范围内。`,
      409,
      "core_workspace_required",
    );
  }
}

const PROFILE_PRIVILEGE_RANK: Readonly<Record<string, number>> = {
  readonly: 1,
  workspace: 2,
  full: 3,
};

function profileExceedsCeiling(
  pinnedProfile: string | null | undefined,
  ceilingProfile: string | null | undefined,
): boolean {
  if (!pinnedProfile || !ceilingProfile) return false;
  const pinnedRank = PROFILE_PRIVILEGE_RANK[pinnedProfile];
  const ceilingRank = PROFILE_PRIVILEGE_RANK[ceilingProfile];
  if (pinnedRank === undefined || ceilingRank === undefined) return false;
  return pinnedRank > ceilingRank;
}

function pinnedInstanceConfigMatchesLive(
  snapshot: PinnedCoreConfigSnapshot,
  liveInstance: TargetInstanceSummaryLike,
): boolean {
  const norm = (val: string | null | undefined): string | null =>
    typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
  if (snapshot.environmentId !== liveInstance.environmentId) return false;
  if (snapshot.driver !== liveInstance.driver) return false;
  if (norm(snapshot.commandPath) !== norm(liveInstance.config?.commandPath)) {
    return false;
  }
  if (norm(snapshot.model) !== norm(liveInstance.config?.model)) return false;
  if (norm(snapshot.baseUrl) !== norm(liveInstance.config?.baseUrl)) {
    return false;
  }
  if (norm(snapshot.protocolMode) !== norm(liveInstance.config?.protocolMode)) {
    return false;
  }
  // 实例级 maxProfile 收紧到低于已固定档位时，拒绝沿用旧快照。
  if (
    profileExceedsCeiling(
      snapshot.effectiveProfile,
      liveInstance.config?.maxProfile,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * 派发边界与重入共用的固定配置快照校验器（单一真相源）：
 * - 校验实时实例执行字段（环境、驱动、命令、模型、网关、协议、实例上限）与 `snapshot` 完全一致；
 * - 实时复核工作区边界、环境权限上限与核心就绪/解密状态；任何漂移或收紧一律 fail-closed 抛 `AgentCoreError`。
 */
export function assertPinnedCoreSnapshotMatchesLive(input: {
  snapshot: PinnedCoreConfigSnapshot;
  liveInstance: TargetInstanceSummaryLike;
  liveEnvironment: TargetEnvironmentSnapshot | null;
  envDecryptable: boolean;
}): void {
  const { snapshot, liveInstance, liveEnvironment, envDecryptable } = input;
  if (!pinnedInstanceConfigMatchesLive(snapshot, liveInstance)) {
    throw new AgentCoreError(
      "该回合固定的智能体实例配置已变更或失效，请重新发起新一轮对话。",
      409,
      "core_config_corrupt",
    );
  }
  if (
    profileExceedsCeiling(snapshot.effectiveProfile, liveEnvironment?.profile)
  ) {
    throw new AgentCoreError(
      "目标运行环境的权限档位已收紧，低于该回合已固定的执行档位，请重新发起新一轮对话。",
      403,
      "core_forbidden",
    );
  }
  if (snapshot.workspaceRoot?.trim()) {
    validateWorkspaceInsideEnvironment(
      snapshot.workspaceRoot.trim(),
      liveEnvironment,
    );
  }
  const readiness = evaluateInstanceCoreReadiness({
    instance: liveInstance,
    environment: liveEnvironment,
    envDecryptable,
    workspaceRootOverride: snapshot.workspaceRoot,
  });
  const verdict = evaluateCoreAdmissionError(readiness);
  if (!verdict.ok) {
    throw new AgentCoreError(
      verdict.message,
      verdict.code === "core_forbidden" ? 403 : 409,
      verdict.code,
    );
  }
}

export type ProviderCoreStopBridge = {
  stopAttempt(input: {
    ownerUserId: string;
    taskId: string;
    reason?: string;
    graceMs?: number;
  }): Promise<{
    confirmed: boolean;
    unknownRemoteState: boolean;
    status: string;
  }>;
  stopChildrenForParentRun?(parentRunId: string): Promise<number>;
};

const providerCoreStopBridges = new Map<string, ProviderCoreStopBridge>();

/** 外部提供方运行时在进程内登记停止能力，供核心切换/DSH 切回时真正停止旧 provider 任务。 */
export function registerProviderCoreStopBridge(
  ownerUserId: string,
  bridge: ProviderCoreStopBridge,
): void {
  providerCoreStopBridges.set(ownerUserId, bridge);
}

export function getProviderCoreStopBridge(
  ownerUserId: string,
): ProviderCoreStopBridge | undefined {
  return providerCoreStopBridges.get(ownerUserId);
}

async function resolveDshTargetForOwner(ownerUserId: string): Promise<{
  id: string;
  ownerUserId: string;
  connectionFile: string;
}> {
  const targetsFile = process.env.CHISABOT_DSH_TARGETS_FILE?.trim();
  if (targetsFile) {
    const targetFor = await loadDshTargets(targetsFile);
    return targetFor(ownerUserId);
  }
  const root = readDshMaintenanceRoot();
  if (!root) throw new Error("DSH runtime is not configured.");
  const folder = Buffer.from(ownerUserId, "utf8").toString("base64url");
  return {
    id: `managed:${folder}`,
    ownerUserId,
    connectionFile: join(resolve(root), folder, "connection.json"),
  };
}

/**
 * 真正停止一个已退役的 DSH 会话：向 Host 发送 stop（取消在途工作）并尝试 release 归还连接。
 * 仅把数据库行标成 invalidated 不会让 Host 里的旧会话停止干活，因此切换核心/提供方时必须调用。
 */
export async function stopRetiredDshSession(input: {
  ownerUserId: string;
  sessionId: string;
  runId: string;
  timeoutMs?: number;
  acquireHost?: typeof acquireVerifiedDshHost;
  stop?: typeof sendDshStop;
  release?: typeof releaseDshSessionAndClient;
}): Promise<{ stopped: boolean; released: boolean; error?: string }> {
  const acquire = input.acquireHost ?? acquireVerifiedDshHost;
  const stop = input.stop ?? sendDshStop;
  const release = input.release ?? releaseDshSessionAndClient;
  try {
    const target = await resolveDshTargetForOwner(input.ownerUserId);
    const host = await acquire({ target, actorId: input.ownerUserId });
    const stopped = await stop({
      client: host.client,
      sessionId: input.sessionId,
      runId: input.runId,
      timeoutMs: input.timeoutMs,
    });
    const released = await release({
      client: host.client,
      endpoint: host.endpoint,
      sessionId: input.sessionId,
      runId: input.runId,
      settled: true,
      aborted: false,
      releaseTimeoutMs: input.timeoutMs,
    });
    return { stopped, released: released.released };
  } catch (error) {
    return {
      stopped: false,
      released: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export type RetireOtherEngineSessionsInput = {
  runInTx: <T>(fn: (tx: SqlUnsafeExecutor) => Promise<T>) => Promise<T>;
  ownerUserId: string;
  botId: string;
  threadId?: string;
  keepCanonicalTarget?: CanonicalTargetId | null;
  keepRunId?: string | null;
  keepDshSessionId?: string | null;
  retiredDshSessionIds?: readonly string[];
  localAgents?: ProviderCoreStopBridge | null;
  stopDshSession?: (input: {
    ownerUserId: string;
    sessionId: string;
    runId: string;
    timeoutMs?: number;
  }) => Promise<{ stopped: boolean; error?: string }>;
  reason?: string;
  graceMs?: number;
  timeoutMs?: number;
};

export type RetireOtherEngineSessionsResult = {
  stoppedProviderTasks: number;
  stoppedDshSessions: number;
  failed: number;
  invalidatedSessions: number;
};

/**
 * 切换核心/提供方时把旧会话真正停掉，而不是只在数据库里标 inactive：
 * 1. 停止该线程/机器人下仍活跃的外部 provider core 任务（execution_role='core'）；
 * 2. 向 DSH Host 发送 stop 停止旧 DSH 会话；
 * 3. 最后才把其他目标的会话缓存行标成 invalidated。
 */
export async function retireOtherEngineSessions(
  input: RetireOtherEngineSessionsInput,
): Promise<RetireOtherEngineSessionsResult> {
  const result: RetireOtherEngineSessionsResult = {
    stoppedProviderTasks: 0,
    stoppedDshSessions: 0,
    failed: 0,
    invalidatedSessions: 0,
  };
  const threadFilter = input.threadId ?? null;
  const tasks = await input
    .runInTx(async (tx) => {
      try {
        return await tx.unsafe<{ id: string; thread_id: string }[]>(
          `SELECT id, thread_id FROM chisabot_local_agent_tasks
           WHERE owner_user_id = $1 AND agent_id = $2
             AND execution_role = 'core'
             AND status IN ('starting','running','needs_input','stopping')
             AND ($3::text IS NULL OR thread_id = $3)
             AND ($4::text IS NULL OR parent_run_id <> $4)`,
          [
            input.ownerUserId,
            input.botId,
            threadFilter,
            input.keepRunId ?? null,
          ],
        );
      } catch {
        return [];
      }
    })
    .catch(() => []);

  const dshSessions = await input
    .runInTx(async (tx) => {
      try {
        if (input.retiredDshSessionIds !== undefined) {
          return input.retiredDshSessionIds
            .filter((sessionId) => sessionId !== input.keepDshSessionId)
            .map((sessionId) => ({
              thread_id: input.threadId ?? "",
              session_id: sessionId,
            }));
        }
        if (input.keepCanonicalTarget === "native:dsh") return [];
        const rows = await tx.unsafe<
          { thread_id: string; external_session_id: string | null }[]
        >(
          `SELECT thread_id, external_session_id FROM chisabot_thread_core_sessions
           WHERE owner_user_id = $1 AND bot_id = $2
             AND canonical_target = 'native:dsh'
             AND external_session_id IS NOT NULL
             AND status <> 'invalidated'
             AND ($3::text IS NULL OR thread_id = $3)`,
          [input.ownerUserId, input.botId, threadFilter],
        );
        return rows
          .filter(
            (row) =>
              row.external_session_id &&
              row.external_session_id !== input.keepDshSessionId,
          )
          .map((row) => ({
            thread_id: row.thread_id,
            session_id: row.external_session_id as string,
          }));
      } catch {
        return [];
      }
    })
    .catch(() => []);

  const dshTargets: { threadId: string; sessionId: string; runId: string }[] =
    [];
  for (const session of dshSessions) {
    const runId = await input
      .runInTx(async (tx) => {
        try {
          const [dshRun] = await tx.unsafe<{ run_id: string }[]>(
            `SELECT run_id FROM chisabot_dsh_runs
             WHERE thread_id = $1 AND session_id = $2
             ORDER BY updated_at DESC LIMIT 1`,
            [session.thread_id, session.session_id],
          );
          if (dshRun?.run_id) return dshRun.run_id;
          const [witness] = await tx.unsafe<{ run_id: string }[]>(
            `SELECT run_id FROM chisabot_run_commit_witnesses
             WHERE thread_id = $1 AND external_session_id = $2
             ORDER BY committed_at DESC LIMIT 1`,
            [session.thread_id, session.session_id],
          );
          return witness?.run_id ?? null;
        } catch {
          return null;
        }
      })
      .catch(() => null);
    if (runId) {
      dshTargets.push({
        threadId: session.thread_id,
        sessionId: session.session_id,
        runId,
      });
    } else {
      result.failed += 1;
    }
  }

  const bridge = input.localAgents ?? getProviderCoreStopBridge(input.ownerUserId);
  for (const task of tasks) {
    if (!bridge) {
      result.failed += 1;
      continue;
    }
    try {
      const stopped = await bridge.stopAttempt({
        ownerUserId: input.ownerUserId,
        taskId: task.id,
        reason: input.reason ?? "已切换智能体核心，旧会话已停止。",
        ...(input.graceMs !== undefined ? { graceMs: input.graceMs } : {}),
      });
      if (
        stopped.confirmed ||
        stopped.status === "cancelled" ||
        stopped.status === "failed" ||
        stopped.status === "done"
      ) {
        result.stoppedProviderTasks += 1;
      } else {
        result.failed += 1;
      }
    } catch {
      result.failed += 1;
    }
  }

  const stopDsh = input.stopDshSession ?? stopRetiredDshSession;
  for (const target of dshTargets) {
    try {
      const stopped = await stopDsh({
        ownerUserId: input.ownerUserId,
        sessionId: target.sessionId,
        runId: target.runId,
        ...(input.timeoutMs !== undefined
          ? { timeoutMs: input.timeoutMs }
          : {}),
      });
      if (stopped.stopped) result.stoppedDshSessions += 1;
      else result.failed += 1;
    } catch {
      result.failed += 1;
    }
  }

  if (input.keepCanonicalTarget) {
    result.invalidatedSessions = await input
      .runInTx(async (tx) => {
        try {
          const rows = await tx.unsafe<{ thread_id: string }[]>(
            `UPDATE chisabot_thread_core_sessions
             SET status = 'invalidated',
                 claimed_by_run_id = NULL,
                 claimed_by_attempt = NULL,
                 candidate_session_id = NULL,
                 candidate_run_id = NULL,
                 candidate_attempt = NULL,
                 candidate_dsh_revision = NULL,
                 row_version = row_version + 1,
                 updated_at = now()
             WHERE owner_user_id = $1 AND bot_id = $2
               AND canonical_target <> $3
               AND status <> 'invalidated'
               AND ($4::text IS NULL OR thread_id = $4)
             RETURNING thread_id`,
            [
              input.ownerUserId,
              input.botId,
              input.keepCanonicalTarget,
              threadFilter,
            ],
          );
          return rows.length;
        } catch {
          return 0;
        }
      })
      .catch(() => 0);
  }

  return result;
}

export function createAgentCoreEngineService(
  options: CreateAgentCoreEngineServiceOptions,
) {
  const {
    database,
    store,
    ledger,
    profiles,
    bootDefaultCore,
    desktopLocal,
    dshHealth,
    localAgents,
    auditStore,
  } = options;

  async function loadActorInstanceContext(
    actor: AgentActor,
    opts?: { checkDecryptable?: boolean },
  ): Promise<{
    instances: AgentInstanceView[];
    environments: ReadonlyMap<string, TargetEnvironmentSnapshot>;
    corruptInstanceIds: Set<string>;
  }> {
    if (!localAgents) {
      return {
        instances: [],
        environments: new Map(),
        corruptInstanceIds: new Set(),
      };
    }
    const [instances, environments] = await Promise.all([
      localAgents.listVisibleInstances(actor),
      localAgents.listEnvironments(actor),
    ]);
    const corruptInstanceIds = new Set<string>();
    if (
      opts?.checkDecryptable !== false &&
      localAgents.verifyInstanceDecryptable
    ) {
      await Promise.all(
        instances.map(async (inst) => {
          const ok = await localAgents
            .verifyInstanceDecryptable?.(actor.id, inst.id)
            .catch(() => true);
          if (ok === false) corruptInstanceIds.add(inst.id);
        }),
      );
    }
    return { instances, environments, corruptInstanceIds };
  }

  async function readPortableOverridesByBotIds(
    botIds: readonly string[],
    executor?: SqlUnsafeExecutor,
  ): Promise<Map<string, { type: string; portable: NativeCoreKind | null }>> {
    const map = new Map<
      string,
      { type: string; portable: NativeCoreKind | null }
    >();
    if (botIds.length === 0) return map;
    if (executor) {
      const rows = await executor.unsafe<
        { id: string; type: string; override: unknown }[]
      >(
        "SELECT id, type, override FROM agents WHERE id IN (SELECT jsonb_array_elements_text($1::text::jsonb))",
        [JSON.stringify([...botIds])],
      );
      for (const row of rows) {
        map.set(row.id, {
          type: row.type,
          portable: portableCoreOverrideFromValue(row.override),
        });
      }
      return map;
    }
    const rows = await database
      .select({
        id: agents.id,
        type: agents.type,
        override: agents.override,
      })
      .from(agents)
      .where(inArray(agents.id, [...botIds]));
    for (const row of rows) {
      map.set(row.id, {
        type: row.type,
        portable: portableCoreOverrideFromValue(row.override),
      });
    }
    return map;
  }

  async function computeBoundBotCounts(
    actor: AgentActor,
    configuredDeploymentDefault: NativeCoreKind | null,
    userDefault: ConcreteCoreEngineTarget | null,
    userBotOverrides: readonly UserBotCoreOverrideRecord[],
  ): Promise<Map<ConcreteCoreEngineTarget, number>> {
    const counts = new Map<ConcreteCoreEngineTarget, number>();
    const visibleBots = await profiles.list(actor, false).catch(() => []);
    if (visibleBots.length === 0) return counts;
    const overrideByBot = new Map(userBotOverrides.map((o) => [o.botId, o]));
    const dbMeta = await readPortableOverridesByBotIds(
      visibleBots.map((b) => b.id),
    );
    for (const bot of visibleBots) {
      const row = dbMeta.get(bot.id);
      if (row && row.type !== "built_in") continue;
      const resolved = resolveEffectiveCoreTarget({
        userBotOverride: overrideByBot.get(bot.id)?.coreTarget ?? null,
        botPortableDefault: row?.portable ?? null,
        userPersonalDefault: userDefault,
        deploymentDefault: configuredDeploymentDefault,
        bootDefault: bootDefaultCore,
      });
      counts.set(resolved.target, (counts.get(resolved.target) ?? 0) + 1);
    }
    return counts;
  }

  function resolveEnginePresentation<
    TInst extends TargetInstanceSummaryLike = AgentInstanceView,
  >(input: {
    target: ConcreteCoreEngineTarget;
    actorRole?: string | null;
    dshHealth?: DshPassiveHealthView | null;
    instancesById: ReadonlyMap<string, TInst>;
    environments: ReadonlyMap<string, TargetEnvironmentSnapshot>;
    corruptInstanceIds: ReadonlySet<string>;
    workspaceRootOverride?: string | null;
  }): {
    name: string;
    driver: UnifiedEngineDriver;
    modelMode: "chisabot_catalog" | "provider_managed";
    providerModelLabel: string | null;
    readiness: CoreEngineReadiness;
    instance: TInst | null;
    environment: TargetEnvironmentSnapshot | null;
    workspaceEnvironmentId: string | null;
    canConfigureWorkspace: boolean;
  } {
    if (input.target === "dsh") {
      const meta = nativeEngineMeta("dsh");
      return {
        ...meta,
        providerModelLabel: null,
        readiness: input.dshHealth
          ? evaluateDshReadiness(input.dshHealth)
          : {
              status: "standby",
              ready: true,
              message: "DSH 就绪（首次执行时按需启动）",
            },
        instance: null,
        environment: null,
        workspaceEnvironmentId: null,
        canConfigureWorkspace: false,
      };
    }
    if (input.target === "builtin") {
      const meta = nativeEngineMeta("builtin");
      return {
        ...meta,
        providerModelLabel: null,
        readiness: {
          status: "ready",
          ready: true,
          message: "ChisaBot 内置循环始终就绪",
        },
        instance: null,
        environment: null,
        workspaceEnvironmentId: null,
        canConfigureWorkspace: false,
      };
    }
    const instanceId = parseInstanceIdFromTarget(input.target);
    const instance = instanceId
      ? (input.instancesById.get(instanceId) ?? null)
      : null;
    if (!instance) {
      return {
        name: "已失效的智能体实例",
        driver: "custom",
        modelMode: "provider_managed",
        providerModelLabel: null,
        readiness: {
          status: "unavailable",
          ready: false,
          code: "core_instance_missing",
          message: formatPublicCoreReadinessMessage("core_instance_missing"),
          action: "open_provider_settings",
        },
        instance: null,
        environment: null,
        workspaceEnvironmentId: null,
        canConfigureWorkspace: false,
      };
    }
    const environment = input.environments.get(instance.environmentId) ?? null;
    const providerModelLabel =
      instance.config?.model?.trim() ||
      (Array.isArray(instance.probe?.models) && instance.probe.models.length > 0
        ? (instance.probe.models[0] ?? null)
        : null);
    return {
      name: instance.name,
      driver: instance.driver,
      modelMode: "provider_managed",
      providerModelLabel,
      readiness: evaluateInstanceCoreReadiness({
        instance,
        environment,
        envDecryptable: !input.corruptInstanceIds.has(instance.id),
        workspaceRootOverride: input.workspaceRootOverride,
      }),
      instance,
      environment,
      workspaceEnvironmentId: instance.environmentId,
      canConfigureWorkspace: canActorConfigureEnvironmentWorkspace(
        input.actorRole,
        instance.environmentId,
        environment,
      ),
    };
  }

  async function validateSelectableExternalInstance(
    actor: AgentActor,
    instanceId: string,
    workspaceRoot?: string | null,
  ): Promise<{
    instance: AgentInstanceView;
    environment: TargetEnvironmentSnapshot | null;
  }> {
    if (!localAgents) {
      throw new AgentCoreError(
        "当前部署未启用外部智能体实例管理。",
        503,
        "core_offline",
      );
    }
    const found = await localAgents.getVisibleInstance(actor, instanceId);
    if (!found) {
      throw new AgentCoreError(
        formatPublicCoreReadinessMessage("core_instance_missing"),
        404,
        "core_instance_missing",
      );
    }
    if (!found.envDecryptable) {
      throw new AgentCoreError(
        formatPublicCoreReadinessMessage("core_config_corrupt"),
        409,
        "core_config_corrupt",
      );
    }
    if (!found.instance.enabled) {
      throw new AgentCoreError(
        `智能体实例「${found.instance.name}」已禁用，请先在设置中启用。`,
        409,
        "core_forbidden",
      );
    }
    if (!instanceAllowsCore(found.instance)) {
      throw new AgentCoreError(
        `智能体实例「${found.instance.name}」尚未开启「作为 Bot 核心」开关。`,
        409,
        "core_forbidden",
      );
    }
    if (workspaceRoot?.trim()) {
      validateWorkspaceInsideEnvironment(
        workspaceRoot.trim(),
        found.environment,
      );
    }
    return {
      instance: found.instance,
      environment: found.environment,
    };
  }

  async function getGlobalSettings(
    actor: AgentActor,
  ): Promise<GlobalAgentCoreSettingsView> {
    const [deployment, personalDefault, userBotOverrides, dsh, actorCtx] =
      await Promise.all([
        store.getDeploymentSettings(),
        store.getUserDefaultCore(actor.id),
        store.listUserBotOverrides(actor.id),
        dshHealth.inspectPassive(actor.id),
        loadActorInstanceContext(actor),
      ]);

    const effectiveDefault: ConcreteCoreEngineTarget =
      personalDefault ?? deployment.deploymentDefaultCore;
    const boundBotCounts = await computeBoundBotCounts(
      actor,
      deployment.configuredDeploymentDefaultCore,
      personalDefault,
      userBotOverrides,
    );
    const engines = buildUnifiedEngineCatalog({
      defaultCore: effectiveDefault,
      dshHealth: dsh,
      dshSubagent: deployment.dshSubagent,
      instances: actorCtx.instances,
      environments: actorCtx.environments,
      boundBotCounts,
      corruptInstanceIds: actorCtx.corruptInstanceIds,
      actorRole: actor.role,
    });

    return {
      defaultCore: effectiveDefault,
      personalDefaultCore: personalDefault,
      deploymentDefaultCore: deployment.deploymentDefaultCore,
      failurePolicy: "fail_closed",
      canManageDeployment: actor.role === "admin",
      desktopLocal,
      dshHealth: dsh,
      dshSubagent: deployment.dshSubagent,
      engines,
    };
  }

  async function retireSessionsForBot(
    actor: AgentActor,
    agentId: string,
    keepCanonicalTarget: CanonicalTargetId,
    reason: string,
  ): Promise<void> {
    try {
      const result = await retireOtherEngineSessions({
        runInTx: store.runInTx,
        ownerUserId: actor.id,
        botId: agentId,
        keepCanonicalTarget,
        localAgents: getProviderCoreStopBridge(actor.id),
        reason,
        timeoutMs: 3_000,
      });
      if (result.failed > 0) {
        logger.warn(
          JSON.stringify({
            type: "agent-core-retire-sessions-incomplete",
            ownerUserId: actor.id,
            botId: agentId,
            ...result,
          }),
        );
      }
    } catch (error) {
      logger.warn(
        JSON.stringify({
          type: "agent-core-retire-sessions-failed",
          ownerUserId: actor.id,
          botId: agentId,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  async function retireActorBotSessions(actor: AgentActor): Promise<void> {
    let botIds: string[] = [];
    try {
      const rows = await database.$client.unsafe<{ bot_id: string }[]>(
        `SELECT DISTINCT bot_id FROM chisabot_thread_core_sessions
         WHERE owner_user_id = $1`,
        [actor.id],
      );
      botIds = rows.map((row) => row.bot_id);
    } catch {
      return;
    }
    for (const botId of botIds) {
      try {
        const state = await getBotCore(actor, botId);
        await retireSessionsForBot(
          actor,
          botId,
          toCanonicalTargetId(state.effectiveTarget),
          "已切换默认智能体核心，旧会话已停止。",
        );
      } catch {
        // Bot may have been deleted or be unreadable; its sessions are still invalidated lazily.
      }
    }
  }

  async function updateGlobalSettings(
    actor: AgentActor,
    input: UpdateGlobalAgentCoreInput,
  ): Promise<GlobalAgentCoreSettingsView> {
    const scope = input.scope ?? "auto";

    if (input.dshSubagent !== undefined && actor.role !== "admin") {
      throw new AgentCoreError(
        "仅管理员可修改 DSH 子代理的全局开关与配置。",
        403,
        "core_forbidden",
      );
    }

    let deploymentDefaultToWrite: NativeCoreKind | undefined;
    let shouldClearPersonalDefault = false;
    let personalDefaultToWrite: ConcreteCoreEngineTarget | undefined;

    if (input.defaultCore !== undefined) {
      if (!isCoreEngineTarget(input.defaultCore)) {
        throw new AgentCoreError("无效的核心引擎标识。", 400);
      }
      if (input.defaultCore === "default") {
        shouldClearPersonalDefault = true;
      } else if (isNativeCoreKind(input.defaultCore)) {
        const writeDeployment =
          scope === "deployment" ||
          (scope === "auto" && actor.role === "admin");
        if (writeDeployment) {
          if (actor.role !== "admin") {
            throw new AgentCoreError(
              "仅管理员可修改部署级全局默认核心。",
              403,
              "core_forbidden",
            );
          }
          deploymentDefaultToWrite = input.defaultCore;
          // 管理员切部署默认时同步清掉其个人默认，避免个人旧覆盖遮蔽新部署默认。
          shouldClearPersonalDefault = true;
        } else {
          personalDefaultToWrite = input.defaultCore;
        }
      } else {
        if (scope === "deployment") {
          throw new AgentCoreError(
            "部署级全局默认核心仅支持原生内核（DSH / ChisaBot 内置），个人智能体实例不能设为跨用户全站默认。",
            400,
            "core_forbidden",
          );
        }
        const instanceId = parseInstanceIdFromTarget(input.defaultCore);
        if (!instanceId) {
          throw new AgentCoreError("无效的外部智能体实例标识。", 400);
        }
        await validateSelectableExternalInstance(actor, instanceId);
        personalDefaultToWrite = input.defaultCore;
      }
    }

    // 单次原子列级保存部署设置（只写传入字段，绝不吞并发修改或固化 bootDefault）。
    if (
      deploymentDefaultToWrite !== undefined ||
      input.dshSubagent !== undefined
    ) {
      await store.saveDeploymentSettings({
        ...(deploymentDefaultToWrite !== undefined
          ? { deploymentDefaultCore: deploymentDefaultToWrite }
          : {}),
        ...(input.dshSubagent !== undefined
          ? { dshSubagent: input.dshSubagent }
          : {}),
        updatedBy: actor.id,
      });
    }

    if (shouldClearPersonalDefault) {
      await store.setUserDefaultCore(actor.id, null);
    } else if (personalDefaultToWrite !== undefined) {
      await store.setUserDefaultCore(actor.id, personalDefaultToWrite);
    }

    if (
      shouldClearPersonalDefault ||
      personalDefaultToWrite !== undefined ||
      deploymentDefaultToWrite !== undefined
    ) {
      await retireActorBotSessions(actor);
    }

    if (auditStore) {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "agent_core_settings",
        targetId: scope === "personal" ? actor.id : "global",
        actorUserId: actor.id,
        payload: {
          scope,
          ...(input.defaultCore !== undefined
            ? { defaultCore: input.defaultCore }
            : {}),
          ...(input.dshSubagent !== undefined
            ? { dshSubagent: input.dshSubagent }
            : {}),
        },
      }).catch(() => {});
    }

    return getGlobalSettings(actor);
  }

  async function probeDsh(actor: AgentActor): Promise<DshPassiveHealthView> {
    if (!desktopLocal && actor.role !== "admin") {
      throw new AgentCoreError(
        "仅管理员或桌面本机模式可主动探测并拉起 DSH 运行时。",
        403,
        "core_forbidden",
      );
    }
    return dshHealth.probeActive(actor.id);
  }

  async function getBotCore(
    actor: AgentActor,
    agentId: string,
  ): Promise<BotCoreEngineStateView> {
    const profile = await profiles.get(actor, agentId);
    if (!profile) {
      throw new AgentCoreError("找不到此机器人。", 404);
    }
    const [agentRow] = await database
      .select({ type: agents.type, override: agents.override })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!agentRow) {
      throw new AgentCoreError("找不到此机器人。", 404);
    }
    const canManageBot = canManageBotProfile(actor, profile);
    if (agentRow.type !== "built_in") {
      return {
        agentId,
        available: false,
        canManageBot: false,
        canSetPersonalOverride: false,
        configuredTarget: "default",
        resolvedSource: "boot_default",
        effectiveTarget: bootDefaultCore,
        effectiveName: "外部 AG-UI 服务",
        effectiveDriver: "custom",
        modelMode: "provider_managed",
        providerModelLabel: null,
        workspaceRoot: null,
        workspaceEnvironmentId: null,
        canConfigureWorkspace: false,
        canProbeDsh: false,
        profileOverride: null,
        readiness: {
          status: "unavailable",
          ready: false,
          message: "此机器人由外部 AG-UI 服务托管，核心引擎请在外部服务中配置。",
        },
        options: [],
      };
    }

    const [deployment, personalDefault, userBotOverride, dsh, actorCtx] =
      await Promise.all([
        store.getDeploymentSettings(),
        store.getUserDefaultCore(actor.id),
        store.getUserBotOverride(actor.id, agentId),
        dshHealth.inspectPassive(actor.id),
        loadActorInstanceContext(actor),
      ]);

    const botPortableDefault = portableCoreOverrideFromValue(agentRow.override);
    const resolved = resolveEffectiveCoreTarget({
      userBotOverride: userBotOverride?.coreTarget ?? null,
      botPortableDefault,
      userPersonalDefault: personalDefault,
      deploymentDefault: deployment.configuredDeploymentDefaultCore,
      bootDefault: bootDefaultCore,
    });

    const instancesById = new Map(actorCtx.instances.map((i) => [i.id, i]));
    const presented = resolveEnginePresentation({
      target: resolved.target,
      actorRole: actor.role,
      dshHealth: dsh,
      instancesById,
      environments: actorCtx.environments,
      corruptInstanceIds: actorCtx.corruptInstanceIds,
      workspaceRootOverride: userBotOverride?.workspaceRoot ?? null,
    });

    const allCatalog = buildUnifiedEngineCatalog({
      defaultCore: personalDefault ?? deployment.deploymentDefaultCore,
      dshHealth: dsh,
      dshSubagent: deployment.dshSubagent,
      instances: actorCtx.instances,
      environments: actorCtx.environments,
      boundBotCounts: new Map(),
      corruptInstanceIds: actorCtx.corruptInstanceIds,
      actorRole: actor.role,
    });

    const selectableOptions: UnifiedEngineCatalogItem[] = allCatalog.filter(
      (item) =>
        item.kind === "native" ||
        (item.enabled && item.allowAsCore) ||
        item.target === resolved.target,
    );

    return {
      agentId,
      available: true,
      canManageBot,
      canSetPersonalOverride: profile.deletedAt === null,
      configuredTarget: resolved.configuredTarget,
      resolvedSource: resolved.source,
      effectiveTarget: resolved.target,
      effectiveName: presented.name,
      effectiveDriver: presented.driver,
      modelMode: presented.modelMode,
      providerModelLabel: presented.providerModelLabel,
      workspaceRoot: userBotOverride?.workspaceRoot ?? null,
      workspaceEnvironmentId: presented.workspaceEnvironmentId,
      canConfigureWorkspace: presented.canConfigureWorkspace,
      canProbeDsh: desktopLocal || actor.role === "admin",
      profileOverride: userBotOverride?.profileOverride ?? null,
      readiness: presented.readiness,
      options: selectableOptions,
    };
  }

  /**
   * 同一事务内先校验共享 Bot 管理权限（沿用 `agents -> agentProfiles FOR UPDATE` 锁序），
   * 再同时更新 `agents.override.coreEngine` 并（可选）清理该操作人的个人 Bot 覆盖；
   * 任何 403/404/409 拒绝都会完整回滚，绝不产生部分删改。
   */
  async function writeBotPortableOverrideAtomic(
    actor: AgentActor,
    agentId: string,
    mode: NativeCoreKind | null,
    opts: { clearPersonalOverride: boolean },
  ): Promise<void> {
    await database.transaction(async (transaction) => {
      await transaction
        .select({ id: agents.id })
        .from(agents)
        .where(eq(agents.id, agentId))
        .for("update");
      await transaction
        .select({ id: agentProfiles.agentId })
        .from(agentProfiles)
        .where(eq(agentProfiles.agentId, agentId))
        .for("update");

      const profile = await profiles.getWithin(transaction, actor, agentId);
      if (!profile) throw new AgentCoreError("找不到此机器人。", 404);
      if (!canManageBotProfile(actor, profile)) {
        throw new AgentCoreError(
          "您无权修改此机器人的共享默认核心，可改设个人覆盖。",
          403,
          "core_forbidden",
        );
      }
      const [row] = await transaction
        .select({ type: agents.type, override: agents.override })
        .from(agents)
        .where(eq(agents.id, agentId));
      if (row?.type !== "built_in") {
        throw new AgentCoreError(
          "此机器人在外部 AG-UI 服务运行，不能修改核心引擎。",
          409,
        );
      }
      const nextOverride = { ...asRecord(row.override) };
      if (mode === null) {
        delete nextOverride.coreEngine;
      } else {
        nextOverride.coreEngine = { mode };
      }
      await transaction
        .update(agents)
        .set({ override: nextOverride, updatedAt: new Date() })
        .where(eq(agents.id, agentId));

      if (opts.clearPersonalOverride) {
        await transaction.execute(
          drizzleSql`DELETE FROM chisabot_user_bot_core_overrides WHERE owner_user_id = ${actor.id} AND bot_id = ${agentId}`,
        );
      }
    });
  }

  async function setBotCore(
    actor: AgentActor,
    agentId: string,
    input: UpdateBotCoreInput,
  ): Promise<BotCoreEngineStateView> {
    if (!isCoreEngineTarget(input.target)) {
      throw new AgentCoreError("无效的核心引擎标识。", 400);
    }
    const initial = await profiles.get(actor, agentId);
    if (!initial) {
      throw new AgentCoreError("找不到此机器人。", 404);
    }
    const [initialRow] = await database
      .select({ type: agents.type })
      .from(agents)
      .where(eq(agents.id, agentId));
    if (!initialRow) {
      throw new AgentCoreError("找不到此机器人。", 404);
    }
    if (initialRow.type !== "built_in") {
      throw new AgentCoreError(
        "此机器人在外部 AG-UI 服务运行，不能修改核心引擎。",
        409,
      );
    }

    const canManage = canManageBotProfile(actor, initial);
    const scope = input.scope ?? "auto";

    // 先做作用域前置鉴权，绝不在 403 路径下误删个人覆盖！
    if (scope === "bot" && !canManage) {
      throw new AgentCoreError(
        "您无权修改此机器人的共享默认核心，可改设个人覆盖。",
        403,
        "core_forbidden",
      );
    }

    if (input.target === "default") {
      if (scope === "bot" || (scope === "auto" && canManage)) {
        // 共享覆盖与个人覆盖清理在同一事务内执行，确保权限并发变化时零半截写入。
        await writeBotPortableOverrideAtomic(actor, agentId, null, {
          clearPersonalOverride: true,
        });
      } else {
        await store.setUserBotOverride({
          ownerUserId: actor.id,
          botId: agentId,
          coreTarget: null,
        });
      }
    } else if (isNativeCoreKind(input.target)) {
      const hasPersonalRuntimeTweaks =
        input.workspaceRoot !== undefined ||
        input.profileOverride !== undefined;
      const writePortable =
        scope === "bot" ||
        (scope === "auto" && canManage && !hasPersonalRuntimeTweaks);
      if (writePortable) {
        await writeBotPortableOverrideAtomic(actor, agentId, input.target, {
          clearPersonalOverride: true,
        });
      } else {
        await store.setUserBotOverride({
          ownerUserId: actor.id,
          botId: agentId,
          coreTarget: input.target,
          workspaceRoot: input.workspaceRoot,
          profileOverride: input.profileOverride,
        });
      }
    } else {
      if (scope === "bot") {
        throw new AgentCoreError(
          "共享机器人默认核心仅支持原生内核（DSH / ChisaBot 内置），个人实例仅可保存为您的个人核心覆盖。",
          400,
          "core_forbidden",
        );
      }
      const instanceId = parseInstanceIdFromTarget(input.target);
      if (!instanceId) {
        throw new AgentCoreError("无效的外部智能体实例标识。", 400);
      }
      await validateSelectableExternalInstance(
        actor,
        instanceId,
        input.workspaceRoot,
      );
      await store.setUserBotOverride({
        ownerUserId: actor.id,
        botId: agentId,
        coreTarget: input.target,
        workspaceRoot: input.workspaceRoot,
        profileOverride: input.profileOverride,
      });
    }

    if (auditStore) {
      await recordAuditEvent(auditStore, {
        eventType: "configuration.changed",
        targetType: "agent",
        targetId: agentId,
        actorUserId: actor.id,
        payload: {
          change: "bot_core_engine_updated",
          target: input.target,
          scope,
        },
      }).catch(() => {});
    }

    const state = await getBotCore(actor, agentId);
    await retireSessionsForBot(
      actor,
      agentId,
      toCanonicalTargetId(state.effectiveTarget),
      "已切换智能体核心，旧会话已停止。",
    );
    return state;
  }

  /**
   * 批量读取多个 Bot 的轻量核心引擎摘要（零 N+1、零无关实例查询、零环境变量解密）：
   * 1. 先批量解析所有内置 Bot 的生效目标；
   * 2. 仅当至少一个 Bot 命中 `dsh` 时才调用被动 DSH 检查；
   * 3. 仅按实际命中的 `instance:<id>` 集合批量加载实例摘要与环境快照，不读未命中实例、不解密任何 env_vars。
   */
  async function summarizeBotsForActor(
    actor: AgentActor,
    bots: readonly { id: string; builtIn: boolean }[],
  ): Promise<Map<string, BotCoreSummaryView>> {
    const result = new Map<string, BotCoreSummaryView>();
    const builtInIds = bots.filter((b) => b.builtIn).map((b) => b.id);
    if (builtInIds.length === 0) return result;

    const [deployment, personalDefault, userBotOverrides, dbMeta] =
      await Promise.all([
        store.getDeploymentSettings(),
        store.getUserDefaultCore(actor.id),
        store.listUserBotOverrides(actor.id),
        readPortableOverridesByBotIds(builtInIds),
      ]);

    const overrideByBot = new Map(userBotOverrides.map((o) => [o.botId, o]));
    const resolvedByBot: Array<{
      botId: string;
      resolved: ReturnType<typeof resolveEffectiveCoreTarget>;
      workspaceRoot: string | null;
    }> = [];
    let needsDsh = false;
    const referencedInstanceIds = new Set<string>();

    for (const botId of builtInIds) {
      const row = dbMeta.get(botId);
      if (row?.type !== "built_in") continue;
      const userOv = overrideByBot.get(botId);
      const resolved = resolveEffectiveCoreTarget({
        userBotOverride: userOv?.coreTarget ?? null,
        botPortableDefault: row.portable ?? null,
        userPersonalDefault: personalDefault,
        deploymentDefault: deployment.configuredDeploymentDefaultCore,
        bootDefault: bootDefaultCore,
      });
      if (resolved.target === "dsh") {
        needsDsh = true;
      } else {
        const instId = parseInstanceIdFromTarget(resolved.target);
        if (instId) referencedInstanceIds.add(instId);
      }
      resolvedByBot.push({
        botId,
        resolved,
        workspaceRoot: userOv?.workspaceRoot ?? null,
      });
    }

    if (resolvedByBot.length === 0) return result;

    const dshPromise = needsDsh
      ? dshHealth.inspectPassive(actor.id)
      : Promise.resolve(null);

    let instancesById = new Map<string, TargetInstanceSummaryLike>();
    let environments: ReadonlyMap<string, TargetEnvironmentSnapshot> =
      new Map();

    if (referencedInstanceIds.size > 0 && localAgents) {
      const idList = [...referencedInstanceIds];
      const [loadedInstances, loadedEnvs] = await Promise.all([
        localAgents.getVisibleInstanceSummariesByIds
          ? localAgents.getVisibleInstanceSummariesByIds(actor, idList)
          : localAgents.getVisibleInstancesByIds
            ? localAgents.getVisibleInstancesByIds(actor, idList)
            : localAgents
                .listVisibleInstances(actor)
                .then((all) =>
                  all.filter((inst) => referencedInstanceIds.has(inst.id)),
                ),
        localAgents.listEnvironments(actor),
      ]);
      instancesById = new Map(loadedInstances.map((i) => [i.id, i]));
      environments = loadedEnvs;
    }

    const dsh = await dshPromise;
    const emptyCorrupt = new Set<string>();

    for (const entry of resolvedByBot) {
      const presented = resolveEnginePresentation({
        target: entry.resolved.target,
        actorRole: actor.role,
        dshHealth: dsh,
        instancesById,
        environments,
        corruptInstanceIds: emptyCorrupt,
        workspaceRootOverride: entry.workspaceRoot,
      });
      result.set(entry.botId, {
        configuredTarget: entry.resolved.configuredTarget,
        effectiveTarget: entry.resolved.target,
        effectiveName: presented.name,
        effectiveDriver: presented.driver,
        modelMode: presented.modelMode,
        readinessStatus: presented.readiness.status,
      });
    }
    return result;
  }

  /**
   * 派生指定 Bot 的统一子代理目录（供 `local-agents/service.ts` 复用，含 `builtin:dsh` 与 `isCurrentBotCore`）。
   */
  async function listSubagentTargetsForBot(
    actor: AgentActor,
    botId: string,
    opts?: { includeDisabledDsh?: boolean },
  ): Promise<BotSubagentCatalogItem[]> {
    const [
      deployment,
      personalDefault,
      userBotOverride,
      dbMeta,
      dsh,
      actorCtx,
    ] = await Promise.all([
      store.getDeploymentSettings(),
      store.getUserDefaultCore(actor.id),
      store.getUserBotOverride(actor.id, botId),
      readPortableOverridesByBotIds([botId]),
      dshHealth.inspectPassive(actor.id),
      loadActorInstanceContext(actor, { checkDecryptable: false }),
    ]);
    const resolved = resolveEffectiveCoreTarget({
      userBotOverride: userBotOverride?.coreTarget ?? null,
      botPortableDefault: dbMeta.get(botId)?.portable ?? null,
      userPersonalDefault: personalDefault,
      deploymentDefault: deployment.configuredDeploymentDefaultCore,
      bootDefault: bootDefaultCore,
    });
    return buildSubagentTargetsCatalog({
      dshHealth: dsh,
      dshSubagent: deployment.dshSubagent,
      instances: actorCtx.instances,
      effectiveBotCanonicalTarget: resolved.canonicalId,
      includeDisabledDsh: opts?.includeDisabledDsh,
    });
  }

  /**
   * 事务外统一预解析回合核心目标、配置快照与实时准入（供 `prepareAdmissionPin` / `resolveForTurn` 共用）：
   * - 严禁在外部数据库事务内调用本函数（PGlite 单连接模式下会与外层事务互相等待死锁）；
   *   事务内固定请务必使用 `prepareAdmissionPin`（事务外）+ `commitAdmissionPin(prepared, tx)`（事务内单 SQL）。
   * - 若 `runId` 已在 `chisabot_run_core_bindings` 存在，绝不重算默认配置或权限档位，严格沿用已固定的
   *   `config_snapshot`（含 `effectiveProfile`/`workspaceRoot`/`model`），并通过 `assertPinnedCoreSnapshotMatchesLive`
   *   实时复核现行授权与工作区边界；任何底层实例漂移或权限收紧一律 fail-closed 拒绝。
   */
  async function evaluateTurnCoreOutsideTx(input: {
    actor: AgentActor;
    botId: string;
    threadId: string;
    runId: string;
    systemPromptSha256?: string | null;
    skipIfRemoteAgUi: boolean;
  }): Promise<PreparedAdmissionPin | null> {
    const [existingPin, deployment, personalDefault, userBotOverride, dbMeta] =
      await Promise.all([
        store.getRunBinding(input.runId),
        store.getDeploymentSettings(),
        store.getUserDefaultCore(input.actor.id),
        store.getUserBotOverride(input.actor.id, input.botId),
        readPortableOverridesByBotIds([input.botId]),
      ]);

    const botRow = dbMeta.get(input.botId);
    if (input.skipIfRemoteAgUi && botRow && botRow.type !== "built_in") {
      return null;
    }

    if (existingPin && existingPin.ownerUserId !== input.actor.id) {
      throw new AgentCoreError(
        "当前执行绑定归属不匹配，拒绝接管该回合。",
        403,
        "core_forbidden",
      );
    }

    const resolved = existingPin
      ? {
          target: fromCanonicalTargetId(existingPin.canonicalTarget),
          canonicalId: existingPin.canonicalTarget,
          source: "user_bot_override" as CoreResolutionSource,
        }
      : resolveEffectiveCoreTarget({
          userBotOverride: userBotOverride?.coreTarget ?? null,
          botPortableDefault: botRow?.portable ?? null,
          userPersonalDefault: personalDefault,
          deploymentDefault: deployment.configuredDeploymentDefaultCore,
          bootDefault: bootDefaultCore,
        });

    if (resolved.target === "dsh") {
      const dsh = await dshHealth.inspectPassive(input.actor.id);
      const readiness = evaluateDshReadiness(dsh);
      const verdict = evaluateCoreAdmissionError(readiness);
      if (!verdict.ok) {
        throw new AgentCoreError(verdict.message, 409, verdict.code);
      }
      const configFingerprint =
        existingPin?.configFingerprint ??
        computeCoreConfigFingerprint({
          canonicalTarget: "native:dsh",
          systemPromptSha256: input.systemPromptSha256 ?? null,
        });
      const configSnapshot: PinnedCoreConfigSnapshot =
        existingPin?.configSnapshot ?? {
          canonicalTarget: "native:dsh",
          instanceId: null,
          environmentId: null,
          workspaceRoot: null,
          profileOverride: null,
          effectiveProfile: null,
          driver: "dsh",
          commandPath: null,
          model: null,
          baseUrl: null,
          protocolMode: null,
          configFingerprint,
        };
      return {
        pinInput: {
          runId: input.runId,
          threadId: input.threadId,
          ownerUserId: input.actor.id,
          botId: input.botId,
          canonicalTarget: "native:dsh",
          instanceId: null,
          configFingerprint,
          configSnapshot,
        },
        target: "dsh",
        canonicalTarget: "native:dsh",
        kind: "dsh",
        source: resolved.source,
        instance: null,
        environment: null,
        workspaceRoot: null,
        profileOverride: null,
        effectiveProfile: null,
        configFingerprint,
        configSnapshot,
      };
    }

    if (resolved.target === "builtin") {
      const configFingerprint =
        existingPin?.configFingerprint ??
        computeCoreConfigFingerprint({
          canonicalTarget: "native:builtin",
          systemPromptSha256: input.systemPromptSha256 ?? null,
        });
      const configSnapshot: PinnedCoreConfigSnapshot =
        existingPin?.configSnapshot ?? {
          canonicalTarget: "native:builtin",
          instanceId: null,
          environmentId: null,
          workspaceRoot: null,
          profileOverride: null,
          effectiveProfile: null,
          driver: "classic",
          commandPath: null,
          model: null,
          baseUrl: null,
          protocolMode: null,
          configFingerprint,
        };
      return {
        pinInput: {
          runId: input.runId,
          threadId: input.threadId,
          ownerUserId: input.actor.id,
          botId: input.botId,
          canonicalTarget: "native:builtin",
          instanceId: null,
          configFingerprint,
          configSnapshot,
        },
        target: "builtin",
        canonicalTarget: "native:builtin",
        kind: "builtin",
        source: resolved.source,
        instance: null,
        environment: null,
        workspaceRoot: null,
        profileOverride: null,
        effectiveProfile: null,
        configFingerprint,
        configSnapshot,
      };
    }

    // 外部智能体核心 instance:<id>
    const instanceId = parseInstanceIdFromTarget(resolved.target);
    if (!instanceId || !localAgents) {
      throw new AgentCoreError(
        formatPublicCoreReadinessMessage("core_instance_missing"),
        409,
        "core_instance_missing",
      );
    }
    const found = await localAgents.getVisibleInstance(input.actor, instanceId);
    if (!found) {
      throw new AgentCoreError(
        formatPublicCoreReadinessMessage("core_instance_missing"),
        409,
        "core_instance_missing",
      );
    }

    const pinnedSnapshot = existingPin?.configSnapshot ?? null;
    let effectiveWorkspaceRoot: string | null;
    let effectiveProfileOverride: BotCoreProfileOverride | null;
    let effectiveProfile: string | null;

    if (existingPin && pinnedSnapshot) {
      // 重入 / 续段 / 恢复：严格复用固定快照校验实时实例、环境权限上限与工作区边界，绝不按实时环境重算档位。
      assertPinnedCoreSnapshotMatchesLive({
        snapshot: pinnedSnapshot,
        liveInstance: found.instance,
        liveEnvironment: found.environment,
        envDecryptable: found.envDecryptable,
      });
      effectiveWorkspaceRoot = pinnedSnapshot.workspaceRoot;
      effectiveProfileOverride = pinnedSnapshot.profileOverride;
      effectiveProfile = pinnedSnapshot.effectiveProfile;
    } else {
      effectiveWorkspaceRoot =
        userBotOverride?.workspaceRoot?.trim() ||
        found.environment?.effectiveRoots[0] ||
        null;
      effectiveProfileOverride = userBotOverride?.profileOverride ?? null;
      if (effectiveWorkspaceRoot?.trim()) {
        validateWorkspaceInsideEnvironment(
          effectiveWorkspaceRoot.trim(),
          found.environment,
        );
      }
      const readiness = evaluateInstanceCoreReadiness({
        instance: found.instance,
        environment: found.environment,
        envDecryptable: found.envDecryptable,
        workspaceRootOverride: effectiveWorkspaceRoot,
      });
      const verdict = evaluateCoreAdmissionError(readiness);
      if (!verdict.ok) {
        throw new AgentCoreError(
          verdict.message,
          verdict.code === "core_forbidden" ? 403 : 409,
          verdict.code,
        );
      }
      effectiveProfile =
        effectiveProfileOverride ??
        found.instance.config?.maxProfile ??
        found.environment?.profile ??
        null;
    }

    const configFingerprint =
      existingPin?.configFingerprint ??
      computeCoreConfigFingerprint({
        canonicalTarget: resolved.canonicalId,
        environmentId: found.instance.environmentId,
        workspaceRoot: effectiveWorkspaceRoot,
        profile: effectiveProfile,
        driver: found.instance.driver,
        commandPath: found.instance.config?.commandPath ?? null,
        model: found.instance.config?.model ?? null,
        baseUrl: found.instance.config?.baseUrl ?? null,
        protocolMode: found.instance.config?.protocolMode ?? null,
        systemPromptSha256: input.systemPromptSha256 ?? null,
      });

    const configSnapshot: PinnedCoreConfigSnapshot = pinnedSnapshot ?? {
      canonicalTarget: resolved.canonicalId,
      instanceId,
      environmentId: found.instance.environmentId,
      workspaceRoot: effectiveWorkspaceRoot,
      profileOverride: effectiveProfileOverride,
      effectiveProfile,
      driver: found.instance.driver,
      commandPath: found.instance.config?.commandPath ?? null,
      model: found.instance.config?.model ?? null,
      baseUrl: found.instance.config?.baseUrl ?? null,
      protocolMode: found.instance.config?.protocolMode ?? null,
      configFingerprint,
    };

    return {
      pinInput: {
        runId: input.runId,
        threadId: input.threadId,
        ownerUserId: input.actor.id,
        botId: input.botId,
        canonicalTarget: resolved.canonicalId,
        instanceId,
        configFingerprint,
        configSnapshot,
      },
      target: resolved.target,
      canonicalTarget: resolved.canonicalId,
      kind: "instance",
      source: resolved.source,
      instance: found.instance,
      environment: found.environment,
      workspaceRoot: effectiveWorkspaceRoot,
      profileOverride: effectiveProfileOverride,
      effectiveProfile,
      configFingerprint,
      configSnapshot,
    };
  }

  /**
   * 事务外预解析入队固定计划（返回 `null` 表示 `remote_ag_ui` 外部 Bot）：
   * 供 `capacity.ts` / `conversations/commands.ts` / `routes.ts` 在开启入队事务前完成实例与环境只读核验，
   * 再于入队事务内调用 `commitAdmissionPin(prepared, tx)` 单条 SQL 落库（PG/PGlite 均零死锁）。
   */
  async function prepareAdmissionPin(input: {
    actor: AgentActor;
    botId: string;
    threadId: string;
    runId: string;
    systemPromptSha256?: string | null;
  }): Promise<PreparedAdmissionPin | null> {
    return evaluateTurnCoreOutsideTx({
      ...input,
      skipIfRemoteAgUi: true,
    });
  }

  /**
   * 将 `prepareAdmissionPin` 的结果在调用方入队事务内以单条幂等 SQL 持久化固定。
   * 仅执行针对 `chisabot_run_core_bindings` 的纯 SQL（零跨连接查询），可在 PGlite 单连接事务中安全调用。
   * 支持通过 `options.runId` 绑定命令入队事务刚生成的权威 `runId`。
   */
  async function commitAdmissionPin(
    prepared: PreparedAdmissionPin,
    executor?: SqlUnsafeExecutor,
    options?: { runId?: string },
  ): Promise<ResolvedTurnCore> {
    const authoritativeRunId =
      options?.runId?.trim() || prepared.pinInput.runId;
    const existingPin = await store.getRunBinding(authoritativeRunId, executor);
    const binding =
      existingPin ??
      (await store.pinRun(
        {
          ...prepared.pinInput,
          runId: authoritativeRunId,
        },
        executor,
      ));
    const finalSnapshot = binding.configSnapshot ?? prepared.configSnapshot;
    return {
      binding,
      reusedPin: Boolean(existingPin),
      target: prepared.target,
      canonicalTarget: prepared.canonicalTarget,
      kind: prepared.kind,
      source: prepared.source,
      instance: prepared.instance,
      environment: prepared.environment,
      workspaceRoot: finalSnapshot.workspaceRoot,
      profileOverride: finalSnapshot.profileOverride,
      effectiveProfile: finalSnapshot.effectiveProfile,
      configFingerprint: binding.configFingerprint,
      configSnapshot: finalSnapshot,
    };
  }

  /**
   * 回合执行目标解析与固定（Execution Pinning）：
   * 复用 `evaluateTurnCoreOutsideTx` + `commitAdmissionPin`，严禁在外部事务内调用。
   */
  async function resolveForTurn(input: {
    actor: AgentActor;
    botId: string;
    threadId: string;
    runId: string;
    systemPromptSha256?: string | null;
  }): Promise<ResolvedTurnCore> {
    const prepared = await evaluateTurnCoreOutsideTx({
      ...input,
      skipIfRemoteAgUi: false,
    });
    if (!prepared) {
      throw new AgentCoreError(
        "无法解析当前回合的核心引擎配置。",
        409,
        "core_instance_missing",
      );
    }
    return commitAdmissionPin(prepared);
  }

  return {
    store,
    ledger,
    getGlobalSettings,
    updateGlobalSettings,
    probeDsh,
    getBotCore,
    setBotCore,
    summarizeBotsForActor,
    listSubagentTargetsForBot,
    prepareAdmissionPin,
    commitAdmissionPin,
    resolveForTurn,
    getPinnedRun: (runId: string) => store.getRunBinding(runId),
    hasActiveDshRuns: () => store.hasActiveDshRuns(),
    isDshDeploymentDefault: async () =>
      (await store.getDeploymentSettings()).deploymentDefaultCore === "dsh",
    getDshSubagentConfig: async () =>
      (await store.getDeploymentSettings()).dshSubagent,
    isConcreteTarget: isConcreteCoreEngineTarget,
    toCanonicalTargetId,
  };
}

export type AgentCoreEngineService = ReturnType<
  typeof createAgentCoreEngineService
>;
