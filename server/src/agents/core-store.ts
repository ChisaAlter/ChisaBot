/**
 * 智能体核心引擎配置、回合固定绑定（Execution Pinning）、提交见证与跨核心会话水位持久化层。
 *
 * 所有 SQL 严格兼容 PostgreSQL (pgvector) 与桌面端嵌入式 PGlite，支持重复幂等执行：
 * - 部署默认列允许 NULL 以精确区分第 4 级（显式部署默认）与第 5 级（启动环境默认），并采用按列原子 UPSERT；
 * - 回合固定表持久化 `config_snapshot`，防止续段/恢复沿用旧指纹却跑新配置；
 * - 会话占用与状态流转均带单调 `row_version` 乐观 CAS 及线程租约校验；
 * - 独立 `chisabot_run_commit_witnesses` 固化 `(thread_id, run_id, attempt)` 终态水位见证。
 */

import {
  type BotCoreProfileOverride,
  type CanonicalTargetId,
  type ConcreteCoreEngineTarget,
  type CoreFailureCode,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshSubagentConfig,
  isConcreteCoreEngineTarget,
  isNativeCoreKind,
  type NativeCoreKind,
} from "../../../shared/agent-core";
import type { Database } from "../db/client";
import {
  type CanonicalHistoryWatermark,
  type CoreRunPhase,
  type PinnedRunSnapshot,
  type RunCommitWitnessSnapshot,
  type StoredSessionContinuity,
  validateSessionClaimTransition,
} from "./core-switching-state";

export const GLOBAL_CORE_SETTINGS_ID = "global" as const;

export type SqlUnsafeExecutor = {
  unsafe<T = Record<string, unknown>[]>(
    sqlText: string,
    params?: unknown[],
  ): Promise<T>;
};

export class CoreSessionConflictError extends Error {
  readonly status = 409 as const;
  readonly code: CoreFailureCode = "core_session_lost";

  constructor(
    message = "当前线程会话状态已被并发执行更新或租约已转移，拒绝覆写派发。",
  ) {
    super(message);
    this.name = "CoreSessionConflictError";
  }
}

/** 供 Postgres 启动 ensure() 与 PGlite 初始化复用的幂等核心表 DDL。 */
export const AGENT_CORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS chisabot_agent_core_settings (
  id text PRIMARY KEY,
  deployment_default_core text,
  dsh_subagent_enabled boolean NOT NULL DEFAULT false,
  dsh_subagent_expose_tool boolean NOT NULL DEFAULT true,
  dsh_subagent_description text NOT NULL DEFAULT '${DEFAULT_DSH_SUBAGENT_DESCRIPTION}',
  dsh_subagent_max_depth integer NOT NULL DEFAULT 2,
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chisabot_user_agent_core_prefs (
  owner_user_id text PRIMARY KEY,
  default_core_target text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS chisabot_user_bot_core_overrides (
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  core_target text NOT NULL,
  workspace_root text,
  profile_override text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, bot_id)
);

CREATE INDEX IF NOT EXISTS chisabot_user_bot_core_overrides_target
  ON chisabot_user_bot_core_overrides (owner_user_id, core_target);

CREATE TABLE IF NOT EXISTS chisabot_run_core_bindings (
  run_id text PRIMARY KEY,
  thread_id text NOT NULL,
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  canonical_target text NOT NULL,
  instance_id text,
  config_fingerprint text NOT NULL,
  config_snapshot jsonb,
  attempt integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'admitted',
  task_id text,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chisabot_run_core_bindings_thread
  ON chisabot_run_core_bindings (thread_id, created_at DESC);

CREATE TABLE IF NOT EXISTS chisabot_thread_core_sessions (
  thread_id text NOT NULL,
  owner_user_id text NOT NULL,
  bot_id text NOT NULL,
  canonical_target text NOT NULL,
  external_session_id text,
  dsh_revision integer,
  canonical_message_count integer NOT NULL DEFAULT 0,
  canonical_last_message_id text,
  canonical_prefix_sha256 text NOT NULL,
  truncation_count integer NOT NULL DEFAULT 0,
  config_fingerprint text NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  claimed_by_run_id text,
  claimed_by_attempt integer,
  candidate_session_id text,
  candidate_run_id text,
  candidate_attempt integer,
  candidate_dsh_revision integer,
  row_version integer NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, owner_user_id, bot_id, canonical_target)
);

CREATE TABLE IF NOT EXISTS chisabot_run_commit_witnesses (
  thread_id text NOT NULL,
  run_id text NOT NULL,
  attempt integer NOT NULL,
  canonical_target text NOT NULL,
  config_fingerprint text NOT NULL,
  external_session_id text,
  dsh_revision integer,
  canonical_message_count integer NOT NULL,
  canonical_last_message_id text,
  canonical_prefix_sha256 text NOT NULL,
  truncation_count integer NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (thread_id, run_id, attempt)
);
`;

export const AGENT_CORE_LOCAL_TASKS_ALTER_SQL = `
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS execution_role text NOT NULL DEFAULT 'subagent';
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS parent_run_id text;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS core_attempt integer;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS ancestor_targets jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE chisabot_local_agent_tasks
  ADD COLUMN IF NOT EXISTS pending_input_request_id text;
`;

/** 持久化在 `chisabot_run_core_bindings.config_snapshot` 中的回合级固定配置快照（绝不含敏感密钥）。 */
export type PinnedCoreConfigSnapshot = {
  canonicalTarget: CanonicalTargetId;
  instanceId: string | null;
  environmentId: string | null;
  workspaceRoot: string | null;
  profileOverride: BotCoreProfileOverride | null;
  effectiveProfile: string | null;
  driver: string | null;
  commandPath: string | null;
  model: string | null;
  baseUrl: string | null;
  protocolMode: string | null;
  configFingerprint: string;
};

export type DeploymentCoreSettingsRecord = {
  /** 显式配置的部署级默认（`null` 表示未显式配置，解析时回落第 5 级 `boot_default`）。 */
  configuredDeploymentDefaultCore: NativeCoreKind | null;
  /** 对外展示的有效部署级默认（`configuredDeploymentDefaultCore ?? bootDefaultCore`）。 */
  deploymentDefaultCore: NativeCoreKind;
  dshSubagent: DshSubagentConfig;
  updatedBy: string | null;
  updatedAt: string | null;
};

export type UserBotCoreOverrideRecord = {
  ownerUserId: string;
  botId: string;
  coreTarget: ConcreteCoreEngineTarget;
  workspaceRoot: string | null;
  profileOverride: BotCoreProfileOverride | null;
  updatedAt: string;
};

export type RunCoreBindingRecord = PinnedRunSnapshot & {
  instanceId: string | null;
  configSnapshot: PinnedCoreConfigSnapshot | null;
  taskId: string | null;
  failureCode: CoreFailureCode | null;
  createdAt: string;
  updatedAt: string;
};

export type ThreadCoreSessionRecord = StoredSessionContinuity & {
  threadId: string;
  ownerUserId: string;
  botId: string;
  candidateSessionId: string | null;
  candidateRunId: string | null;
  candidateAttempt: number | null;
  candidateDshRevision: number | null;
  rowVersion: number;
  updatedAt: string;
};

export type RunCommitWitnessRecord = RunCommitWitnessSnapshot & {
  committedAt: string;
};

type SettingsRow = {
  id: string;
  deployment_default_core: string | null;
  dsh_subagent_enabled: boolean;
  dsh_subagent_expose_tool: boolean;
  dsh_subagent_description: string;
  dsh_subagent_max_depth: number;
  updated_by: string | null;
  updated_at: Date | string | null;
};

type UserPrefRow = {
  owner_user_id: string;
  default_core_target: string;
  updated_at: Date | string;
};

type UserBotOverrideRow = {
  owner_user_id: string;
  bot_id: string;
  core_target: string;
  workspace_root: string | null;
  profile_override: string | null;
  updated_at: Date | string;
};

type RunBindingRow = {
  run_id: string;
  thread_id: string;
  owner_user_id: string;
  bot_id: string;
  canonical_target: string;
  instance_id: string | null;
  config_fingerprint: string;
  config_snapshot?: PinnedCoreConfigSnapshot | null;
  attempt: number;
  state: string;
  task_id: string | null;
  failure_code: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

type SessionRow = {
  thread_id: string;
  owner_user_id: string;
  bot_id: string;
  canonical_target: string;
  external_session_id: string | null;
  dsh_revision: number | null;
  canonical_message_count: number;
  canonical_last_message_id: string | null;
  canonical_prefix_sha256: string;
  truncation_count: number;
  config_fingerprint: string;
  status: string;
  claimed_by_run_id: string | null;
  claimed_by_attempt: number | null;
  candidate_session_id: string | null;
  candidate_run_id: string | null;
  candidate_attempt: number | null;
  candidate_dsh_revision: number | null;
  row_version?: number;
  updated_at: Date | string;
};

type WitnessRow = {
  thread_id: string;
  run_id: string;
  attempt: number;
  canonical_target: string;
  config_fingerprint: string;
  external_session_id: string | null;
  dsh_revision: number | null;
  canonical_message_count: number;
  canonical_last_message_id: string | null;
  canonical_prefix_sha256: string;
  truncation_count: number;
  committed_at: Date | string;
};

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null;

function normalizeProfileOverride(
  value: string | null | undefined,
): BotCoreProfileOverride | null {
  return value === "readonly" || value === "workspace" ? value : null;
}

function parseConfigSnapshot(raw: unknown): PinnedCoreConfigSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.canonicalTarget !== "string" ||
    typeof obj.configFingerprint !== "string"
  ) {
    return null;
  }
  return {
    canonicalTarget: obj.canonicalTarget as CanonicalTargetId,
    instanceId: typeof obj.instanceId === "string" ? obj.instanceId : null,
    environmentId:
      typeof obj.environmentId === "string" ? obj.environmentId : null,
    workspaceRoot:
      typeof obj.workspaceRoot === "string" ? obj.workspaceRoot : null,
    profileOverride: normalizeProfileOverride(
      typeof obj.profileOverride === "string" ? obj.profileOverride : null,
    ),
    effectiveProfile:
      typeof obj.effectiveProfile === "string" ? obj.effectiveProfile : null,
    driver: typeof obj.driver === "string" ? obj.driver : null,
    commandPath: typeof obj.commandPath === "string" ? obj.commandPath : null,
    model: typeof obj.model === "string" ? obj.model : null,
    baseUrl: typeof obj.baseUrl === "string" ? obj.baseUrl : null,
    protocolMode:
      typeof obj.protocolMode === "string" ? obj.protocolMode : null,
    configFingerprint: obj.configFingerprint,
  };
}

function toRunBindingRecord(row: RunBindingRow): RunCoreBindingRecord {
  return {
    runId: row.run_id,
    threadId: row.thread_id,
    ownerUserId: row.owner_user_id,
    botId: row.bot_id,
    canonicalTarget: row.canonical_target as CanonicalTargetId,
    instanceId: row.instance_id,
    configFingerprint: row.config_fingerprint,
    configSnapshot: parseConfigSnapshot(row.config_snapshot),
    attempt: Number(row.attempt) || 1,
    state: row.state as CoreRunPhase,
    taskId: row.task_id,
    failureCode: (row.failure_code as CoreFailureCode | null) ?? null,
    createdAt: iso(row.created_at) ?? new Date().toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

function toSessionRecord(row: SessionRow): ThreadCoreSessionRecord {
  const status =
    row.status === "in_flight" || row.status === "invalidated"
      ? row.status
      : "ready";
  return {
    threadId: row.thread_id,
    ownerUserId: row.owner_user_id,
    botId: row.bot_id,
    canonicalTarget: row.canonical_target as CanonicalTargetId,
    externalSessionId: row.external_session_id,
    dshRevision:
      row.dsh_revision !== null && row.dsh_revision !== undefined
        ? Number(row.dsh_revision)
        : null,
    watermark: {
      messageCount: Number(row.canonical_message_count) || 0,
      lastMessageId: row.canonical_last_message_id,
      prefixSha256: row.canonical_prefix_sha256,
      truncationCount: Number(row.truncation_count) || 0,
    },
    configFingerprint: row.config_fingerprint,
    status,
    claimedByRunId: row.claimed_by_run_id,
    claimedByAttempt:
      row.claimed_by_attempt !== null && row.claimed_by_attempt !== undefined
        ? Number(row.claimed_by_attempt)
        : null,
    candidateSessionId: row.candidate_session_id,
    candidateRunId: row.candidate_run_id,
    candidateAttempt:
      row.candidate_attempt !== null && row.candidate_attempt !== undefined
        ? Number(row.candidate_attempt)
        : null,
    candidateDshRevision:
      row.candidate_dsh_revision !== null &&
      row.candidate_dsh_revision !== undefined
        ? Number(row.candidate_dsh_revision)
        : null,
    rowVersion: Math.max(1, Number(row.row_version ?? 1)),
    updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
  };
}

function toWitnessRecord(row: WitnessRow): RunCommitWitnessRecord {
  return {
    threadId: row.thread_id,
    runId: row.run_id,
    attempt: Number(row.attempt) || 1,
    canonicalTarget: row.canonical_target as CanonicalTargetId,
    configFingerprint: row.config_fingerprint,
    externalSessionId: row.external_session_id,
    dshRevision:
      row.dsh_revision !== null && row.dsh_revision !== undefined
        ? Number(row.dsh_revision)
        : null,
    watermark: {
      messageCount: Number(row.canonical_message_count) || 0,
      lastMessageId: row.canonical_last_message_id,
      prefixSha256: row.canonical_prefix_sha256,
      truncationCount: Number(row.truncation_count) || 0,
    },
    committedAt: iso(row.committed_at) ?? new Date().toISOString(),
  };
}

export function createAgentCoreStore(options: {
  database: Database;
  bootDefaultCore: NativeCoreKind;
}) {
  const sql = options.database.$client;
  const bootDefaultCore = options.bootDefaultCore;

  async function runInTx<T>(
    fn: (tx: SqlUnsafeExecutor) => Promise<T>,
  ): Promise<T> {
    if (typeof sql.begin === "function") {
      return sql.begin((tx) => fn(tx as unknown as SqlUnsafeExecutor));
    }
    return fn(sql);
  }

  async function ensure(): Promise<void> {
    await sql.unsafe(AGENT_CORE_SCHEMA_SQL);
    await sql.unsafe(`
      ALTER TABLE chisabot_agent_core_settings
        ALTER COLUMN deployment_default_core DROP NOT NULL;
      ALTER TABLE chisabot_agent_core_settings
        ALTER COLUMN deployment_default_core DROP DEFAULT;
      ALTER TABLE chisabot_run_core_bindings
        ADD COLUMN IF NOT EXISTS config_snapshot jsonb;
      ALTER TABLE chisabot_thread_core_sessions
        ADD COLUMN IF NOT EXISTS candidate_session_id text;
      ALTER TABLE chisabot_thread_core_sessions
        ADD COLUMN IF NOT EXISTS candidate_run_id text;
      ALTER TABLE chisabot_thread_core_sessions
        ADD COLUMN IF NOT EXISTS candidate_attempt integer;
      ALTER TABLE chisabot_thread_core_sessions
        ADD COLUMN IF NOT EXISTS candidate_dsh_revision integer;
      ALTER TABLE chisabot_thread_core_sessions
        ADD COLUMN IF NOT EXISTS row_version integer NOT NULL DEFAULT 1;
    `);
    const [taskTable] = await sql.unsafe<{ tbl: string | null }[]>(
      "SELECT to_regclass('public.chisabot_local_agent_tasks')::text AS tbl",
    );
    if (taskTable?.tbl) {
      await sql.unsafe(AGENT_CORE_LOCAL_TASKS_ALTER_SQL);
    }
  }

  async function getDeploymentSettings(
    executor: SqlUnsafeExecutor = sql,
  ): Promise<DeploymentCoreSettingsRecord> {
    const rows = await executor.unsafe<SettingsRow[]>(
      "SELECT * FROM chisabot_agent_core_settings WHERE id = $1",
      [GLOBAL_CORE_SETTINGS_ID],
    );
    const row = rows[0];
    if (!row) {
      return {
        configuredDeploymentDefaultCore: null,
        deploymentDefaultCore: bootDefaultCore,
        dshSubagent: {
          enabled: false,
          exposeAsTool: true,
          description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
          maxDepth: 2,
        },
        updatedBy: null,
        updatedAt: null,
      };
    }
    const configured = isNativeCoreKind(row.deployment_default_core)
      ? row.deployment_default_core
      : null;
    return {
      configuredDeploymentDefaultCore: configured,
      deploymentDefaultCore: configured ?? bootDefaultCore,
      dshSubagent: {
        enabled: row.dsh_subagent_enabled === true,
        exposeAsTool: row.dsh_subagent_expose_tool !== false,
        description:
          row.dsh_subagent_description?.trim() ||
          DEFAULT_DSH_SUBAGENT_DESCRIPTION,
        maxDepth: Math.min(
          4,
          Math.max(1, Number(row.dsh_subagent_max_depth) || 2),
        ),
      },
      updatedBy: row.updated_by,
      updatedAt: iso(row.updated_at),
    };
  }

  /**
   * 按列原子更新部署设置：
   * - 仅更新本次请求显式传入的字段，绝不先读整行再覆盖，避免两名管理员并发改不同列时互相吞写；
   * - 未显式修改 `deploymentDefaultCore` 时，插入新行保持 `deployment_default_core = NULL`，绝不意外固化启动默认。
   */
  async function saveDeploymentSettings(patch: {
    deploymentDefaultCore?: NativeCoreKind | null;
    dshSubagent?: {
      enabled?: boolean;
      exposeAsTool?: boolean;
      description?: string;
      maxDepth?: number;
    };
    updatedBy: string;
  }): Promise<DeploymentCoreSettingsRecord> {
    const setDefault = patch.deploymentDefaultCore !== undefined;
    const defaultValue =
      patch.deploymentDefaultCore &&
      isNativeCoreKind(patch.deploymentDefaultCore)
        ? patch.deploymentDefaultCore
        : null;

    const setEnabled = patch.dshSubagent?.enabled !== undefined;
    const enabledValue = patch.dshSubagent?.enabled === true;

    const setExpose = patch.dshSubagent?.exposeAsTool !== undefined;
    const exposeValue = patch.dshSubagent?.exposeAsTool !== false;

    const setDesc = patch.dshSubagent?.description !== undefined;
    const descValue =
      patch.dshSubagent?.description?.trim().slice(0, 400) ||
      DEFAULT_DSH_SUBAGENT_DESCRIPTION;

    const setMaxDepth = patch.dshSubagent?.maxDepth !== undefined;
    const maxDepthValue =
      patch.dshSubagent?.maxDepth !== undefined
        ? Math.min(4, Math.max(1, Math.floor(patch.dshSubagent.maxDepth)))
        : 2;

    await sql.unsafe(
      `INSERT INTO chisabot_agent_core_settings (
         id, deployment_default_core, dsh_subagent_enabled, dsh_subagent_expose_tool,
         dsh_subagent_description, dsh_subagent_max_depth, updated_by, updated_at
       ) VALUES (
         $1,
         CASE WHEN $2::boolean THEN $3::text ELSE NULL END,
         CASE WHEN $4::boolean THEN $5::boolean ELSE false END,
         CASE WHEN $6::boolean THEN $7::boolean ELSE true END,
         CASE WHEN $8::boolean THEN $9::text ELSE $10::text END,
         CASE WHEN $11::boolean THEN $12::integer ELSE 2 END,
         $13,
         now()
       )
       ON CONFLICT (id) DO UPDATE SET
         deployment_default_core = CASE
           WHEN $2::boolean THEN $3::text
           ELSE chisabot_agent_core_settings.deployment_default_core
         END,
         dsh_subagent_enabled = CASE
           WHEN $4::boolean THEN $5::boolean
           ELSE chisabot_agent_core_settings.dsh_subagent_enabled
         END,
         dsh_subagent_expose_tool = CASE
           WHEN $6::boolean THEN $7::boolean
           ELSE chisabot_agent_core_settings.dsh_subagent_expose_tool
         END,
         dsh_subagent_description = CASE
           WHEN $8::boolean THEN $9::text
           ELSE chisabot_agent_core_settings.dsh_subagent_description
         END,
         dsh_subagent_max_depth = CASE
           WHEN $11::boolean THEN $12::integer
           ELSE chisabot_agent_core_settings.dsh_subagent_max_depth
         END,
         updated_by = $13,
         updated_at = now()`,
      [
        GLOBAL_CORE_SETTINGS_ID,
        setDefault,
        defaultValue,
        setEnabled,
        enabledValue,
        setExpose,
        exposeValue,
        setDesc,
        descValue,
        DEFAULT_DSH_SUBAGENT_DESCRIPTION,
        setMaxDepth,
        maxDepthValue,
        patch.updatedBy,
      ],
    );
    return getDeploymentSettings();
  }

  async function getUserDefaultCore(
    ownerUserId: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<ConcreteCoreEngineTarget | null> {
    const rows = await executor.unsafe<UserPrefRow[]>(
      "SELECT owner_user_id, default_core_target, updated_at FROM chisabot_user_agent_core_prefs WHERE owner_user_id = $1",
      [ownerUserId],
    );
    const target = rows[0]?.default_core_target;
    return isConcreteCoreEngineTarget(target) ? target : null;
  }

  async function setUserDefaultCore(
    ownerUserId: string,
    target: ConcreteCoreEngineTarget | null,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<ConcreteCoreEngineTarget | null> {
    if (target === null) {
      await executor.unsafe(
        "DELETE FROM chisabot_user_agent_core_prefs WHERE owner_user_id = $1",
        [ownerUserId],
      );
      return null;
    }
    await executor.unsafe(
      `INSERT INTO chisabot_user_agent_core_prefs (owner_user_id, default_core_target, updated_at)
       VALUES ($1, $2, now())
       ON CONFLICT (owner_user_id) DO UPDATE SET
         default_core_target = EXCLUDED.default_core_target,
         updated_at = now()`,
      [ownerUserId, target],
    );
    return target;
  }

  async function getUserBotOverride(
    ownerUserId: string,
    botId: string,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<UserBotCoreOverrideRecord | null> {
    const rows = await executor.unsafe<UserBotOverrideRow[]>(
      "SELECT * FROM chisabot_user_bot_core_overrides WHERE owner_user_id = $1 AND bot_id = $2",
      [ownerUserId, botId],
    );
    const row = rows[0];
    if (!row || !isConcreteCoreEngineTarget(row.core_target)) return null;
    return {
      ownerUserId: row.owner_user_id,
      botId: row.bot_id,
      coreTarget: row.core_target,
      workspaceRoot: row.workspace_root,
      profileOverride: normalizeProfileOverride(row.profile_override),
      updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
    };
  }

  async function listUserBotOverrides(
    ownerUserId: string,
  ): Promise<UserBotCoreOverrideRecord[]> {
    const rows = await sql.unsafe<UserBotOverrideRow[]>(
      "SELECT * FROM chisabot_user_bot_core_overrides WHERE owner_user_id = $1",
      [ownerUserId],
    );
    const result: UserBotCoreOverrideRecord[] = [];
    for (const row of rows) {
      if (!isConcreteCoreEngineTarget(row.core_target)) continue;
      result.push({
        ownerUserId: row.owner_user_id,
        botId: row.bot_id,
        coreTarget: row.core_target,
        workspaceRoot: row.workspace_root,
        profileOverride: normalizeProfileOverride(row.profile_override),
        updatedAt: iso(row.updated_at) ?? new Date().toISOString(),
      });
    }
    return result;
  }

  async function setUserBotOverride(
    input: {
      ownerUserId: string;
      botId: string;
      coreTarget: ConcreteCoreEngineTarget | null;
      workspaceRoot?: string | null;
      profileOverride?: BotCoreProfileOverride | null;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<UserBotCoreOverrideRecord | null> {
    if (input.coreTarget === null) {
      await executor.unsafe(
        "DELETE FROM chisabot_user_bot_core_overrides WHERE owner_user_id = $1 AND bot_id = $2",
        [input.ownerUserId, input.botId],
      );
      return null;
    }
    const existing = await getUserBotOverride(
      input.ownerUserId,
      input.botId,
      executor,
    );
    const nextWorkspace =
      input.workspaceRoot !== undefined
        ? input.workspaceRoot?.trim() || null
        : (existing?.workspaceRoot ?? null);
    const nextProfile =
      input.profileOverride !== undefined
        ? input.profileOverride
        : (existing?.profileOverride ?? null);

    await executor.unsafe(
      `INSERT INTO chisabot_user_bot_core_overrides (
         owner_user_id, bot_id, core_target, workspace_root, profile_override, updated_at
       ) VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (owner_user_id, bot_id) DO UPDATE SET
         core_target = EXCLUDED.core_target,
         workspace_root = EXCLUDED.workspace_root,
         profile_override = EXCLUDED.profile_override,
         updated_at = now()`,
      [
        input.ownerUserId,
        input.botId,
        input.coreTarget,
        nextWorkspace,
        nextProfile,
      ],
    );
    return getUserBotOverride(input.ownerUserId, input.botId, executor);
  }

  // ── Execution Pinning (chisabot_run_core_bindings) ──────────────────────

  async function pinRun(
    input: {
      runId: string;
      threadId: string;
      ownerUserId: string;
      botId: string;
      canonicalTarget: CanonicalTargetId;
      instanceId: string | null;
      configFingerprint: string;
      configSnapshot?: PinnedCoreConfigSnapshot | null;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<RunCoreBindingRecord> {
    // 幂等入队：同 runId 重复提交/恢复时严格返回既有固定目标与配置快照，绝不改写。
    await executor.unsafe(
      `INSERT INTO chisabot_run_core_bindings (
         run_id, thread_id, owner_user_id, bot_id, canonical_target,
         instance_id, config_fingerprint, config_snapshot, attempt, state
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, 1, 'admitted')
       ON CONFLICT (run_id) DO NOTHING`,
      [
        input.runId,
        input.threadId,
        input.ownerUserId,
        input.botId,
        input.canonicalTarget,
        input.instanceId,
        input.configFingerprint,
        input.configSnapshot ? JSON.stringify(input.configSnapshot) : null,
      ],
    );
    const row = await getRunBinding(input.runId, executor);
    if (!row) throw new Error(`Pinned run binding missing: ${input.runId}`);
    return row;
  }

  async function getRunBinding(
    runId: string,
    executor: SqlUnsafeExecutor = sql,
    options?: { forUpdate?: boolean },
  ): Promise<RunCoreBindingRecord | null> {
    const query = options?.forUpdate
      ? "SELECT * FROM chisabot_run_core_bindings WHERE run_id = $1 FOR UPDATE"
      : "SELECT * FROM chisabot_run_core_bindings WHERE run_id = $1";
    const rows = await executor.unsafe<RunBindingRow[]>(query, [runId]);
    return rows[0] ? toRunBindingRecord(rows[0]) : null;
  }

  /**
   * 在同一数据库事务内以 `FOR UPDATE` 锁定指定 `runId` 的核心绑定行，
   * 供 Stop 与 `needs_input` 消费在单一持久化边界上严格串行化。
   */
  async function withLockedRunBinding<T>(
    runId: string,
    fn: (
      binding: RunCoreBindingRecord | null,
      tx: SqlUnsafeExecutor,
    ) => Promise<T>,
  ): Promise<T> {
    return runInTx(async (tx) => {
      const rows = await tx.unsafe<RunBindingRow[]>(
        "SELECT * FROM chisabot_run_core_bindings WHERE run_id = $1 FOR UPDATE",
        [runId],
      );
      const binding = rows[0] ? toRunBindingRecord(rows[0]) : null;
      return fn(binding, tx);
    });
  }

  async function getLatestRunBindingForThread(
    threadId: string,
  ): Promise<RunCoreBindingRecord | null> {
    const rows = await sql.unsafe<RunBindingRow[]>(
      "SELECT * FROM chisabot_run_core_bindings WHERE thread_id = $1 ORDER BY created_at DESC LIMIT 1",
      [threadId],
    );
    return rows[0] ? toRunBindingRecord(rows[0]) : null;
  }

  async function hasActiveDshRuns(): Promise<boolean> {
    const rows = await sql.unsafe<{ run_id: string }[]>(
      `SELECT run_id FROM chisabot_run_core_bindings
       WHERE canonical_target = 'native:dsh'
         AND state IN ('admitted', 'running', 'awaiting_input', 'stopping')
       LIMIT 1`,
    );
    return rows.length > 0;
  }

  /** 重试或恢复同一 run 时单调递增 attempt，保持固定 canonical_target 与 config_snapshot 不变。 */
  async function advanceRunAttempt(
    runId: string,
    expectedAttempt: number,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<RunCoreBindingRecord | null> {
    const rows = await executor.unsafe<RunBindingRow[]>(
      `UPDATE chisabot_run_core_bindings
       SET attempt = attempt + 1,
           state = 'running',
           task_id = NULL,
           failure_code = NULL,
           updated_at = now()
       WHERE run_id = $1
         AND attempt = $2
         AND state IN ('admitted', 'running', 'awaiting_input', 'stopping')
       RETURNING *`,
      [runId, expectedAttempt],
    );
    return rows[0] ? toRunBindingRecord(rows[0]) : null;
  }

  /** CAS 更新当前 attempt 的状态与关联 taskId / failureCode；过期 attempt 绝不能覆写。 */
  async function transitionRunState(
    input: {
      runId: string;
      attempt: number;
      fromStates?: readonly CoreRunPhase[];
      nextState: CoreRunPhase;
      taskId?: string | null;
      failureCode?: CoreFailureCode | null;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<RunCoreBindingRecord | null> {
    const allowed =
      input.fromStates && input.fromStates.length > 0
        ? input.fromStates.join(",")
        : null;
    const rows = await executor.unsafe<RunBindingRow[]>(
      `UPDATE chisabot_run_core_bindings
       SET state = $3,
           task_id = COALESCE($4, task_id),
           failure_code = COALESCE($5, failure_code),
           updated_at = now()
       WHERE run_id = $1
         AND attempt = $2
         AND ($6::text IS NULL OR state = ANY(string_to_array($6, ',')))
       RETURNING *`,
      [
        input.runId,
        input.attempt,
        input.nextState,
        input.taskId ?? null,
        input.failureCode ?? null,
        allowed,
      ],
    );
    return rows[0] ? toRunBindingRecord(rows[0]) : null;
  }

  // ── Thread Session Continuity (chisabot_thread_core_sessions) ───────────

  async function getThreadSession(
    input: {
      threadId: string;
      ownerUserId: string;
      botId: string;
      canonicalTarget: CanonicalTargetId;
    },
    executor: SqlUnsafeExecutor = sql,
    options?: { forUpdate?: boolean },
  ): Promise<ThreadCoreSessionRecord | null> {
    const query = options?.forUpdate
      ? `SELECT * FROM chisabot_thread_core_sessions
         WHERE thread_id = $1 AND owner_user_id = $2 AND bot_id = $3 AND canonical_target = $4
         FOR UPDATE`
      : `SELECT * FROM chisabot_thread_core_sessions
         WHERE thread_id = $1 AND owner_user_id = $2 AND bot_id = $3 AND canonical_target = $4`;
    const rows = await executor.unsafe<SessionRow[]>(query, [
      input.threadId,
      input.ownerUserId,
      input.botId,
      input.canonicalTarget,
    ]);
    return rows[0] ? toSessionRecord(rows[0]) : null;
  }

  /**
   * 在事务内以 `FOR UPDATE` 锁定 `chisabot_local_threads` 行并读取当前租约持有者 `run_id`。
   * 与 `evaluateAndPromoteInTx` 遵守统一全局锁序：
   * `chisabot_local_threads → chisabot_run_core_bindings → chisabot_thread_core_sessions`。
   */
  async function lockAndReadThreadLease(
    tx: SqlUnsafeExecutor,
    threadId: string,
  ): Promise<{
    tableExists: boolean;
    threadExists: boolean;
    runId: string | null;
  }> {
    const [existsRow] = await tx.unsafe<{ exists: boolean }[]>(
      "SELECT to_regclass('public.chisabot_local_threads') IS NOT NULL AS exists",
    );
    if (!existsRow?.exists) {
      return { tableExists: false, threadExists: false, runId: null };
    }
    const rows = await tx.unsafe<{ id: string; run_id: string | null }[]>(
      "SELECT id, run_id FROM chisabot_local_threads WHERE id = $1 FOR UPDATE",
      [threadId],
    );
    const row = rows[0];
    if (!row) {
      return { tableExists: true, threadExists: false, runId: null };
    }
    return {
      tableExists: true,
      threadExists: true,
      runId: typeof row.run_id === "string" && row.run_id ? row.run_id : null,
    };
  }

  /**
   * 原子锁定线程行、固定绑定行与会话行（统一全局锁序 `threads → bindings → sessions`），
   * 严格校验有效租约（非空且匹配 `runId`）、固定绑定代次与乐观版本号 `row_version` 后再占用会话行。
   * 租约为空、租约转移、绑定代次过期或并发改写版本号时，一律抛 `CoreSessionConflictError` 拒绝派发。
   */
  async function claimThreadSession(input: {
    threadId: string;
    ownerUserId: string;
    botId: string;
    canonicalTarget: CanonicalTargetId;
    runId: string;
    attempt: number;
    watermark: CanonicalHistoryWatermark;
    configFingerprint: string;
    dshRevision: number | null;
    externalSessionId: string | null;
    /** 预期当前行版本号；`null` 表示预期尚无会话行，`number` 表示精确 CAS 匹配，`undefined` 仅校验租约与绑定。 */
    expectedRowVersion?: number | null;
    verifyThreadLease?: boolean;
  }): Promise<ThreadCoreSessionRecord> {
    return runInTx(async (tx) => {
      const lease =
        input.verifyThreadLease === false
          ? { tableExists: false, threadExists: false, runId: null }
          : await lockAndReadThreadLease(tx, input.threadId);
      const pinned = await getRunBinding(input.runId, tx, { forUpdate: true });
      const currentRows = await tx.unsafe<SessionRow[]>(
        `SELECT * FROM chisabot_thread_core_sessions
         WHERE thread_id = $1 AND owner_user_id = $2 AND bot_id = $3 AND canonical_target = $4
         FOR UPDATE`,
        [input.threadId, input.ownerUserId, input.botId, input.canonicalTarget],
      );

      const stored = currentRows[0] ? toSessionRecord(currentRows[0]) : null;
      const expectedVersion =
        input.expectedRowVersion !== undefined
          ? input.expectedRowVersion
          : (stored?.rowVersion ?? null);

      const claimVerdict = validateSessionClaimTransition({
        activeThreadRunId: lease.runId,
        requireThreadLease:
          input.verifyThreadLease !== false &&
          lease.tableExists &&
          lease.threadExists,
        pinned,
        stored,
        expectedRowVersion: expectedVersion,
        incomingRunId: input.runId,
        incomingAttempt: input.attempt,
      });
      if (!claimVerdict.allowed) {
        throw new CoreSessionConflictError(
          `会话占用原子校验失败（${claimVerdict.reason}），拒绝覆写或继续派发。`,
        );
      }

      if (expectedVersion === null) {
        const inserted = await tx.unsafe<SessionRow[]>(
          `INSERT INTO chisabot_thread_core_sessions (
             thread_id, owner_user_id, bot_id, canonical_target,
             external_session_id, dsh_revision,
             canonical_message_count, canonical_last_message_id, canonical_prefix_sha256,
             truncation_count, config_fingerprint,
             status, claimed_by_run_id, claimed_by_attempt,
             candidate_session_id, candidate_run_id, candidate_attempt, candidate_dsh_revision,
             row_version, updated_at
           ) VALUES (
             $1, $2, $3, $4,
             $5, $6,
             $7, $8, $9,
             $10, $11,
             'in_flight', $12, $13,
             NULL, NULL, NULL, NULL,
             1, now()
           )
           ON CONFLICT (thread_id, owner_user_id, bot_id, canonical_target) DO NOTHING
           RETURNING *`,
          [
            input.threadId,
            input.ownerUserId,
            input.botId,
            input.canonicalTarget,
            input.externalSessionId,
            input.dshRevision,
            input.watermark.messageCount,
            input.watermark.lastMessageId,
            input.watermark.prefixSha256,
            input.watermark.truncationCount,
            input.configFingerprint,
            input.runId,
            input.attempt,
          ],
        );
        const saved = inserted[0];
        if (!saved) {
          throw new CoreSessionConflictError(
            "并发执行已抢先创建并占用该会话行，拒绝覆写。",
          );
        }
        return toSessionRecord(saved);
      }

      const updated = await tx.unsafe<SessionRow[]>(
        `UPDATE chisabot_thread_core_sessions
         SET external_session_id = $5,
             dsh_revision = $6,
             canonical_message_count = $7,
             canonical_last_message_id = $8,
             canonical_prefix_sha256 = $9,
             truncation_count = $10,
             config_fingerprint = $11,
             status = 'in_flight',
             claimed_by_run_id = $12,
             claimed_by_attempt = $13,
             candidate_session_id = NULL,
             candidate_run_id = NULL,
             candidate_attempt = NULL,
             candidate_dsh_revision = NULL,
             row_version = row_version + 1,
             updated_at = now()
         WHERE thread_id = $1
           AND owner_user_id = $2
           AND bot_id = $3
           AND canonical_target = $4
           AND row_version = $14
         RETURNING *`,
        [
          input.threadId,
          input.ownerUserId,
          input.botId,
          input.canonicalTarget,
          input.externalSessionId,
          input.dshRevision,
          input.watermark.messageCount,
          input.watermark.lastMessageId,
          input.watermark.prefixSha256,
          input.watermark.truncationCount,
          input.configFingerprint,
          input.runId,
          input.attempt,
          expectedVersion,
        ],
      );
      const saved = updated[0];
      if (!saved) {
        throw new CoreSessionConflictError(
          "会话行版本号已变化，拒绝覆盖并发占用的会话状态。",
        );
      }
      return toSessionRecord(saved);
    });
  }

  /**
   * 阶段一（provider 完成但 PG 最终快照尚未见证）：仅记录候选句柄，绝不直接提升为 ready。
   * 仅匹配当前 claimed_by_run_id + claimed_by_attempt 才允许写入，并递增 row_version。
   */
  async function stageCandidateSession(
    input: {
      threadId: string;
      ownerUserId: string;
      botId: string;
      canonicalTarget: CanonicalTargetId;
      runId: string;
      attempt: number;
      candidateSessionId: string | null;
      candidateDshRevision: number | null;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<boolean> {
    const rows = await executor.unsafe<{ thread_id: string }[]>(
      `UPDATE chisabot_thread_core_sessions
       SET candidate_session_id = $7,
           candidate_dsh_revision = $8,
           candidate_run_id = $5,
           candidate_attempt = $6,
           row_version = row_version + 1,
           updated_at = now()
       WHERE thread_id = $1
         AND owner_user_id = $2
         AND bot_id = $3
         AND canonical_target = $4
         AND status = 'in_flight'
         AND claimed_by_run_id = $5
         AND claimed_by_attempt = $6
       RETURNING thread_id`,
      [
        input.threadId,
        input.ownerUserId,
        input.botId,
        input.canonicalTarget,
        input.runId,
        input.attempt,
        input.candidateSessionId,
        input.candidateDshRevision,
      ],
    );
    return rows.length > 0;
  }

  /**
   * 阶段二（PG canonical 终态提交见证已核实）：以 CAS（含可选 row_version）把候选会话提升为 ready。
   */
  async function promoteSessionAfterCommit(
    input: {
      threadId: string;
      ownerUserId: string;
      botId: string;
      canonicalTarget: CanonicalTargetId;
      runId: string;
      attempt: number;
      externalSessionId: string | null;
      dshRevision: number | null;
      committedWatermark: CanonicalHistoryWatermark;
      configFingerprint: string;
      expectedRowVersion?: number;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<boolean> {
    const rows = await executor.unsafe<{ thread_id: string }[]>(
      `UPDATE chisabot_thread_core_sessions
       SET external_session_id = $7,
           dsh_revision = $8,
           canonical_message_count = $9,
           canonical_last_message_id = $10,
           canonical_prefix_sha256 = $11,
           truncation_count = $12,
           config_fingerprint = $13,
           status = 'ready',
           claimed_by_run_id = NULL,
           claimed_by_attempt = NULL,
           candidate_session_id = NULL,
           candidate_run_id = NULL,
           candidate_attempt = NULL,
           candidate_dsh_revision = NULL,
           row_version = row_version + 1,
           updated_at = now()
       WHERE thread_id = $1
         AND owner_user_id = $2
         AND bot_id = $3
         AND canonical_target = $4
         AND status = 'in_flight'
         AND claimed_by_run_id = $5
         AND claimed_by_attempt = $6
         AND ($14::integer IS NULL OR row_version = $14::integer)
       RETURNING thread_id`,
      [
        input.threadId,
        input.ownerUserId,
        input.botId,
        input.canonicalTarget,
        input.runId,
        input.attempt,
        input.externalSessionId,
        input.dshRevision,
        input.committedWatermark.messageCount,
        input.committedWatermark.lastMessageId,
        input.committedWatermark.prefixSha256,
        input.committedWatermark.truncationCount,
        input.configFingerprint,
        input.expectedRowVersion ?? null,
      ],
    );
    return rows.length > 0;
  }

  /** 取消、失败、远端状态未知或换核时显式失效会话缓存，确保后续强制按 PG 历史冷重建。 */
  async function invalidateThreadSession(
    input: {
      threadId: string;
      ownerUserId: string;
      botId: string;
      canonicalTarget: CanonicalTargetId;
      onlyIfRunId?: string;
      onlyIfAttempt?: number;
      expectedRowVersion?: number;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<void> {
    if (input.onlyIfRunId && input.onlyIfAttempt !== undefined) {
      await executor.unsafe(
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
         WHERE thread_id = $1
           AND owner_user_id = $2
           AND bot_id = $3
           AND canonical_target = $4
           AND claimed_by_run_id = $5
           AND claimed_by_attempt = $6
           AND ($7::integer IS NULL OR row_version = $7::integer)`,
        [
          input.threadId,
          input.ownerUserId,
          input.botId,
          input.canonicalTarget,
          input.onlyIfRunId,
          input.onlyIfAttempt,
          input.expectedRowVersion ?? null,
        ],
      );
      return;
    }
    await executor.unsafe(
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
       WHERE thread_id = $1
         AND owner_user_id = $2
         AND bot_id = $3
         AND canonical_target = $4
         AND ($5::integer IS NULL OR row_version = $5::integer)`,
      [
        input.threadId,
        input.ownerUserId,
        input.botId,
        input.canonicalTarget,
        input.expectedRowVersion ?? null,
      ],
    );
  }

  /** 使该线程除指定目标之外的所有旧引擎缓存失效（跨核心提交时保持水位清晰）。 */
  async function invalidateOtherEngineSessions(
    input: {
      threadId: string;
      ownerUserId: string;
      botId: string;
      keepCanonicalTarget: CanonicalTargetId;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<void> {
    await executor.unsafe(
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
       WHERE thread_id = $1
         AND owner_user_id = $2
         AND bot_id = $3
         AND canonical_target <> $4
         AND status <> 'invalidated'`,
      [
        input.threadId,
        input.ownerUserId,
        input.botId,
        input.keepCanonicalTarget,
      ],
    );
  }

  // ── Commit Witnesses (chisabot_run_commit_witnesses) ────────────────────

  async function recordRunCommitWitness(
    input: RunCommitWitnessSnapshot,
    executor: SqlUnsafeExecutor = sql,
  ): Promise<RunCommitWitnessRecord> {
    await executor.unsafe(
      `INSERT INTO chisabot_run_commit_witnesses (
         thread_id, run_id, attempt, canonical_target, config_fingerprint,
         external_session_id, dsh_revision,
         canonical_message_count, canonical_last_message_id, canonical_prefix_sha256,
         truncation_count
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (thread_id, run_id, attempt) DO NOTHING`,
      [
        input.threadId,
        input.runId,
        input.attempt,
        input.canonicalTarget,
        input.configFingerprint,
        input.externalSessionId,
        input.dshRevision,
        input.watermark.messageCount,
        input.watermark.lastMessageId,
        input.watermark.prefixSha256,
        input.watermark.truncationCount,
      ],
    );
    const saved = await getRunCommitWitness(
      {
        threadId: input.threadId,
        runId: input.runId,
        attempt: input.attempt,
      },
      executor,
    );
    if (!saved) {
      throw new Error(
        `Commit witness missing after insert: ${input.threadId}:${input.runId}:${input.attempt}`,
      );
    }
    return saved;
  }

  async function getRunCommitWitness(
    input: {
      threadId: string;
      runId: string;
      attempt: number;
    },
    executor: SqlUnsafeExecutor = sql,
  ): Promise<RunCommitWitnessRecord | null> {
    const rows = await executor.unsafe<WitnessRow[]>(
      `SELECT * FROM chisabot_run_commit_witnesses
       WHERE thread_id = $1 AND run_id = $2 AND attempt = $3`,
      [input.threadId, input.runId, input.attempt],
    );
    return rows[0] ? toWitnessRecord(rows[0]) : null;
  }

  /** 获取该线程在 DSH 绑定表中已使用过的最大 revision（辅助单调 revision 分配）。 */
  async function maxRecordedDshRevision(threadId: string): Promise<number> {
    const [sessionRow] = await sql.unsafe<{ rev: number | null }[]>(
      `SELECT MAX(dsh_revision)::integer AS rev
       FROM chisabot_thread_core_sessions
       WHERE thread_id = $1 AND canonical_target = 'native:dsh'`,
      [threadId],
    );
    return Number(sessionRow?.rev ?? 0);
  }

  return {
    ensure,
    runInTx,
    getDeploymentSettings,
    saveDeploymentSettings,
    getUserDefaultCore,
    setUserDefaultCore,
    getUserBotOverride,
    listUserBotOverrides,
    setUserBotOverride,
    pinRun,
    getRunBinding,
    withLockedRunBinding,
    getLatestRunBindingForThread,
    hasActiveDshRuns,
    advanceRunAttempt,
    transitionRunState,
    getThreadSession,
    claimThreadSession,
    stageCandidateSession,
    promoteSessionAfterCommit,
    invalidateThreadSession,
    invalidateOtherEngineSessions,
    recordRunCommitWitness,
    getRunCommitWitness,
    maxRecordedDshRevision,
  };
}

export type AgentCoreStore = ReturnType<typeof createAgentCoreStore>;
