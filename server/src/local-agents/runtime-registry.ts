import { createHash } from "node:crypto";
import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
  type CoreFailureCode,
  type DshPassiveHealthView,
  type DshSubagentConfig,
} from "../../../shared/agent-core";
import {
  type AgentDriverConfig,
  type AgentDriverKind,
  type AgentInstanceView,
  type AgentProbeState,
  type AntigravityInstallJobView,
  type AntigravityInstallStage,
  type AntigravityLoginSessionView,
  type AntigravityLoginStage,
  type AntigravityRuntimeStatus,
  type BotSubagentCatalogItem,
  canUseServerHost,
  isAgentDriverKind,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import { isMobilePlatform } from "../../../shared/devices";
import {
  AGENT_PROFILES,
  type AgentProfile,
  type BuiltinModel,
  DEFAULT_CONTAINER_IMAGE,
  type DeviceAgentDetection,
  type DeviceAgentSettings,
  defaultAgentSettings,
  effectiveRoots,
  ISOLATIONS,
  type Isolation,
  LOCAL_AGENT_KINDS,
  type LocalAgentDiff,
  type LocalAgentKind,
  type LocalAgentLine,
  type LocalAgentPendingInput,
  type LocalAgentTaskStatus,
} from "../../../shared/local-agents";
import type { AgentCoreLocalAgentsBridge } from "../agents/core-engine-service";
import {
  type DshSubagentRunner,
  wrapSubagentOutputForParent,
} from "../agents/dsh-subagent-runner";
import type { CoreTaskStreamEvent } from "../agents/provider-core-runtime";
import type { TargetEnvironmentSnapshot } from "../agents/target-catalog";
import type { AuditInitiator } from "../audit";
import type { ChisaBotRole } from "../auth/roles";
import { readLocalAgentLimits } from "../config";
import type { executionDeadline } from "../conversations/capacity";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import type { DeviceHub } from "../devices/hub";
import {
  type DeviceRecord,
  type DeviceStore,
  fullAccessActive,
} from "../devices/store";
import { toIsoString as iso } from "../lib/runtime-helpers";
import { markUntrusted } from "../untrusted-content";
import { createAgentInstancesStore, type InstanceRow } from "./instances-store";
import {
  buildServerDeviceRecord,
  createServerAgentHost,
  parseEnvServerRoots,
  type ServerAgentHost,
} from "./server-host";

export const LOCAL_AGENT_LIMITS = readLocalAgentLimits();
export const TASK_TIMEOUT_MS = LOCAL_AGENT_LIMITS.timeoutMs;
export const PER_DEVICE_ACTIVE = 2;
export const PER_USER_ACTIVE = 4;
export const STORED_LINES = 1500;
export const CARD_LINES = 40;
export const LLM_CALLS_PER_TASK = LOCAL_AGENT_LIMITS.llmCalls;
export const RESULT_LIMIT = 6000;
export const RUNTIME_STATUS_TIMEOUT_MS = 12_000;
export const RUNTIME_LOGOUT_TIMEOUT_MS = 15_000;
export const INSTALL_JOB_TIMEOUT_MS = 15 * 60_000;
export const LOGIN_SESSION_TIMEOUT_MS = 10 * 60_000;
export const MAX_INSTALL_JOBS = 100;
export const MAX_LOGIN_SESSIONS = 200;
export const MAX_TASK_EVENT_BUFFER = 2000;
export const MAX_TERMINAL_EVENT_CACHE = 128;
export const NEEDS_INPUT_TIMEOUT_MS = 10 * 60_000;

export const ANTIGRAVITY_INSTALL_STAGES: ReadonlySet<AntigravityInstallStage> =
  new Set(["checking", "downloading", "verifying", "extracting", "activating"]);
export const ANTIGRAVITY_LOGIN_STAGES: ReadonlySet<AntigravityLoginStage> =
  new Set(["starting", "awaiting_auth", "submitting", "verifying"]);
export const SERVER_DIRECT_NODE_MESSAGE_TYPES = new Set([
  "agents_detected",
  "agent_probe_result",
  "agent_runtime_status_result",
  "agent_runtime_install_progress",
  "agent_runtime_install_result",
  "agent_runtime_login_event",
  "agent_runtime_login_result",
  "agent_runtime_logout_result",
]);

/** 内置 agent 的工具（和 pc/src/agent-runtime/builtin.js 的 TOOLS 一致；工具在电脑上执行，这里只给模型看定义）。 */
export const BUILTIN_TOOLS: Array<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> = [
  {
    name: "list_files",
    description: "列出目录（相对工作目录，默认工作目录本身）。",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      "读取文本文件。offset/limit 按行（从 1 开始），默认读前 400 行。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        offset: { type: "integer" },
        limit: { type: "integer" },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
  {
    name: "write_file",
    description: "新建或整个覆盖一个文件。",
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "edit_file",
    description:
      "把文件里的 old_string 换成 new_string（old_string 必须唯一，除非 replace_all）。",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        old_string: { type: "string" },
        new_string: { type: "string" },
        replace_all: { type: "boolean" },
      },
      required: ["path", "old_string", "new_string"],
      additionalProperties: false,
    },
  },
  {
    name: "search",
    description:
      "在工作目录里按正则搜索文件内容（跳过 .git、node_modules），最多 200 条。glob 例如 *.ts。",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string" },
        glob: { type: "string" },
      },
      required: ["pattern"],
      additionalProperties: false,
    },
  },
  {
    name: "run",
    description:
      "在工作目录里运行一条命令（Windows 是 PowerShell，其它是 sh），默认 120 秒超时。",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_sec: { type: "integer" },
      },
      required: ["command"],
      additionalProperties: false,
    },
  },
  {
    name: "ask_user",
    description:
      "当任务存在关键歧义或需要用户拍板决策时，向用户发送结构化追问卡并等待用户答复后继续执行。",
    parameters: {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              header: { type: "string" },
              question: { type: "string" },
              options: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    label: { type: "string" },
                    description: { type: "string" },
                  },
                  required: ["label"],
                  additionalProperties: false,
                },
              },
              allowMultiple: { type: "boolean" },
            },
            required: ["id", "question"],
            additionalProperties: false,
          },
        },
      },
      required: ["questions"],
      additionalProperties: false,
    },
  },
];

export type SettingsRow = {
  device_id: string;
  owner_user_id: string;
  profile: string;
  workspace_roots: string[] | null;
  network: boolean;
  isolation: string;
  default_agent: string;
  builtin_model: BuiltinModel | null;
  container_image: string | null;
  detected: DeviceAgentDetection | null;
  member_access?: boolean | null;
  updated_at: Date | string | null;
};

export type FrozenInstanceConfigSnapshot = {
  id: string;
  slug: string;
  name: string;
  driver: AgentDriverKind;
  environmentId: string;
  config: AgentDriverConfig;
  /** 不含任何秘密环境变量的配置规范摘要，供重启恢复校验配置漂移。 */
  configDigest: string;
  updatedAt: string | null;
};

export type TaskDispatchIntent = {
  resumeSessionId?: string | null;
  strictResume?: boolean;
  timeoutMs?: number;
  effectiveMaxDepth?: number;
  inheritedToolNames?: string[] | null;
  initiator?: AuditInitiator | null;
  /** 标记该行已由新版落库并包含严格续接/冻结配置证据，用于识别旧版缺证据排队行。 */
  hasStrictResumeEvidence?: boolean;
  /** 冻结的非敏感实例配置快照（绝不含明文 env 秘密）。 */
  frozenInstance?: FrozenInstanceConfigSnapshot | null;
  /** 核心回合绑定的预期 config_fingerprint，重放时与父 pin 再次核对。 */
  expectedConfigFingerprint?: string | null;
};

export type TaskRow = {
  id: string;
  owner_user_id: string;
  device_id: string;
  device_name: string;
  agent_id: string;
  bot_name: string | null;
  thread_id: string | null;
  agent: string;
  instance_id?: string | null;
  instance_name?: string | null;
  environment_id?: string | null;
  parent_task_id?: string | null;
  depth?: number;
  invocation_mode?: string | null;
  title: string;
  task: string;
  profile: string;
  isolation: string;
  network: boolean;
  cwd: string | null;
  status: LocalAgentTaskStatus;
  step: string | null;
  transcript: LocalAgentLine[] | null;
  line_count: number;
  summary: string | null;
  diff: LocalAgentDiff | null;
  error: string | null;
  llm_calls: number;
  result_message_id: string | null;
  created_at: Date | string;
  started_at: Date | string | null;
  finished_at: Date | string | null;
  capacity_active: boolean;
  session_id?: string | null;
  turn_count?: number | null;
  pending_input?: LocalAgentPendingInput | null;
  execution_role?: "subagent" | "core" | string | null;
  parent_run_id?: string | null;
  core_attempt?: number | null;
  ancestor_targets?: CanonicalTargetId[] | null;
  pending_input_request_id?: string | null;
  strict_resume?: boolean | null;
  effective_max_depth?: number | null;
  dispatch_intent?: TaskDispatchIntent | null;
};

export type LiveTaskState = {
  lines: LocalAgentLine[];
  count: number;
  step: string | null;
  flush?: ReturnType<typeof setTimeout>;
  approvalId: string | null;
  approvalSummary: string | null;
  pendingInput: LocalAgentPendingInput | null;
  sessionId: string | null;
  revision: number;
  timer?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof executionDeadline>;
  dispatching?: boolean;
  events: CoreTaskStreamEvent[];
  nextEventSeq: number;
  resumeFailed?: boolean;
  promptSubmitted?: boolean;
  unknownRemoteState?: boolean;
};

export type RuntimeStatusResult = {
  ok: boolean;
  status?: AntigravityRuntimeStatus;
  error?: string;
};

export type RuntimeLogoutResult = {
  ok: boolean;
  homePath?: string | null;
  message?: string | null;
  error?: string | null;
};

export type StoredInstallJob = {
  view: AntigravityInstallJobView;
  ownerUserId: string;
  timer?: ReturnType<typeof setTimeout>;
  finalizing?: boolean;
};

export type StoredLoginSession = {
  view: AntigravityLoginSessionView;
  ownerUserId: string;
  timer?: ReturnType<typeof setTimeout>;
  finalizing?: boolean;
};

export type StartInput = {
  ownerUserId: string;
  botId: string;
  botName: string | null;
  threadId: string | null;
  device?: string;
  agent?: LocalAgentKind;
  instance?: string;
  parentTaskId?: string | null;
  parentRunId?: string | null;
  parentDepth?: number;
  parentAncestors?: readonly CanonicalTargetId[];
  ancestorMaxDepths?: readonly number[];
  parentInitiator?: AuditInitiator | null;
  parentAllowedToolNames?: readonly string[] | null;
  depth?: number;
  invocationMode?: "wait" | "async" | "direct";
  bypassBotGrant?: boolean;
  task: string;
  title?: string;
  cwd?: string;
  profile?: AgentProfile;
  isolation?: Isolation;
  network?: boolean;
};

export type LocalAgentCoreContext = {
  dshSubagentRunner?: DshSubagentRunner | null;
  getDshSubagentConfig?: () => Promise<DshSubagentConfig>;
  getDshHealthPassive?: (actorId?: string) => Promise<DshPassiveHealthView>;
  getEffectiveBotCanonicalTarget?: (
    actor: { id: string; role: ChisaBotRole },
    botId: string,
  ) => Promise<CanonicalTargetId | null>;
  listSubagentTargetsForBot?: (
    actor: { id: string; role: ChisaBotRole },
    botId: string,
    opts?: { includeDisabledDsh?: boolean },
  ) => Promise<BotSubagentCatalogItem[]>;
  getPinnedRunTarget?: (runId: string) => Promise<CanonicalTargetId | null>;
};

export class LocalAgentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 503 = 400,
    readonly code?: CoreFailureCode,
  ) {
    super(message);
    this.name = "LocalAgentError";
  }
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export function buildFrozenInstanceSnapshot(
  row: InstanceRow,
): FrozenInstanceConfigSnapshot {
  const driver: AgentDriverKind = isAgentDriverKind(row.driver)
    ? row.driver
    : "custom";
  const config = row.config ?? {};
  const digest = createHash("sha256")
    .update(
      canonicalJson({
        id: row.id,
        driver,
        environmentId: row.environment_id,
        config,
      }),
    )
    .digest("hex");
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    driver,
    environmentId: row.environment_id,
    config,
    configDigest: digest,
    updatedAt:
      row.updated_at instanceof Date
        ? row.updated_at.toISOString()
        : typeof row.updated_at === "string"
          ? row.updated_at
          : null,
  };
}

export function wrapPendingInputForModel(
  pending: LocalAgentPendingInput | null | undefined,
  source: string,
): LocalAgentPendingInput | null {
  if (!pending) return null;
  return {
    reqId: pending.reqId,
    askedAt: pending.askedAt,
    questions: pending.questions.map((q) => ({
      ...q,
      ...(q.header
        ? { header: markUntrusted(q.header, `${source}:question-header`) }
        : {}),
      question: markUntrusted(q.question, `${source}:question`),
      ...(q.options
        ? {
            options: q.options.map((opt) => ({
              label: markUntrusted(opt.label, `${source}:option-label`),
              ...(opt.description
                ? {
                    description: markUntrusted(
                      opt.description,
                      `${source}:option-description`,
                    ),
                  }
                : {}),
            })),
          }
        : {}),
    })),
  };
}

export function wrapSubagentRecentForModel(
  lines: readonly LocalAgentLine[],
  source: string,
): string[] {
  return lines.map((line) => markUntrusted(line.text, `${source}:log`));
}

export function wrapSubagentErrorForModel(
  error: string | null | undefined,
  source: string,
): string | null {
  return wrapSubagentOutputForParent(error, `${source}:error`);
}

export function wrapSubagentStepForModel(
  step: string | null | undefined,
  source: string,
): string | null {
  return wrapSubagentOutputForParent(step, `${source}:step`);
}

export const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

export function isDshSubagentRef(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed === BUILTIN_DSH_TARGET_ID ||
    trimmed === "native:dsh" ||
    trimmed === "dsh" ||
    trimmed === "agent_dsh"
  );
}

export function parseAncestorsColumn(raw: unknown): CanonicalTargetId[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CanonicalTargetId =>
      typeof item === "string" &&
      (item === "native:dsh" ||
        item === "native:builtin" ||
        item.startsWith("instance:")),
  );
}

export function sanitizeDiff(diff: LocalAgentDiff): LocalAgentDiff {
  const files = Array.isArray(diff.files)
    ? diff.files.slice(0, 300).map((f) => ({
        path: clip(String(f.path ?? ""), 400),
        added: Number(f.added) || 0,
        removed: Number(f.removed) || 0,
        status:
          f.status === "added" || f.status === "deleted"
            ? f.status
            : ("modified" as const),
      }))
    : [];
  return {
    files,
    added: Number(diff.added) || 0,
    removed: Number(diff.removed) || 0,
    pending: diff.pending === true && files.length > 0,
    applied: false,
    ...(typeof diff.patch === "string" && diff.patch
      ? { patch: clip(diff.patch, 24_000) }
      : {}),
  };
}

export function serverAllowedRoots(settings: DeviceAgentSettings): string[] {
  return [...new Set([...parseEnvServerRoots(), ...settings.workspaceRoots])];
}

/**
 * 实际生效的档位：设备的「完全访问」（ADR-0009，有时限，只能在 设置 → 设备 → 权限 打开）开着时是完全访问，
 * 否则是这里存的 只读 / 工作区（存的 full 是旧数据，按工作区算）。
 */
export function effectiveProfile(
  settings: DeviceAgentSettings,
  record: DeviceRecord,
): AgentProfile {
  if (fullAccessActive(record)) return "full";
  return settings.profile === "full" ? "workspace" : settings.profile;
}

export function settingsFromRow(
  deviceId: string,
  row: SettingsRow | undefined,
): DeviceAgentSettings {
  const base = defaultAgentSettings(deviceId);
  if (!row) return base;
  return {
    deviceId,
    profile: (AGENT_PROFILES as readonly string[]).includes(row.profile)
      ? (row.profile as AgentProfile)
      : base.profile,
    workspaceRoots: Array.isArray(row.workspace_roots)
      ? row.workspace_roots.filter((r) => typeof r === "string")
      : [],
    network: row.network !== false,
    isolation: (ISOLATIONS as readonly string[]).includes(row.isolation)
      ? (row.isolation as Isolation)
      : base.isolation,
    defaultAgent: (LOCAL_AGENT_KINDS as readonly string[]).includes(
      row.default_agent,
    )
      ? (row.default_agent as LocalAgentKind)
      : base.defaultAgent,
    builtinModel:
      row.builtin_model &&
      (row.builtin_model.kind === "server" ||
        row.builtin_model.kind === "local")
        ? row.builtin_model
        : base.builtinModel,
    containerImage: row.container_image || DEFAULT_CONTAINER_IMAGE,
    detected: row.detected ?? null,
    memberAccess: row.member_access === true,
    saved: true,
    updatedAt: iso(row.updated_at),
  };
}

export type ServerHostMessage = { type: string } & Record<string, unknown>;

export type LocalAgentRuntimeRegistryOptions = {
  database: Database;
  hub: DeviceHub;
  deviceStore: Pick<DeviceStore, "get" | "forOwner" | "audit">;
  encryptionKey?: string;
  /** 是否启用服务端本机智能体宿主（environmentId = "server"）。 */
  enableServerHost?: boolean;
  /** 测试用：直接注入宿主实例（给了就不再按 enableServerHost 自建）。 */
  serverHost?: ServerAgentHost | null;
  /** 测试用：自定义 serverHost 工厂，直连服务内部的 serverHost onMessage 分发链。 */
  serverHostFactory?: (options: {
    onMessage: (message: ServerHostMessage) => void;
  }) => ServerAgentHost;
  /** 测试用：托管运行时状态查询超时（默认 12000ms）。 */
  runtimeStatusTimeoutMs?: number;
  /** 测试用：托管运行时退出登录超时（默认 15000ms）。 */
  runtimeLogoutTimeoutMs?: number;
  /**
   * 判定用户角色的唯一入口（默认按 user_roles 表解析）。返回 null / 抛错时按非管理员处理。
   * 生产接线传与运行时一致的解析（含 dev actor），测试注入常量。
   */
  roleForUser?: (userId: string) => Promise<ChisaBotRole | null>;
};

export type LocalAgentRuntimeRegistry = ReturnType<
  typeof createLocalAgentRuntimeRegistry
>;

/**
 * 本地智能体下层基础运行时注册表：
 * 统一承载环境可见性、服务器宿主访问判定、设备/宿主在线通信、实例存储与 `AgentCoreLocalAgentsBridge`，
 * 允许 `core-engine-service` 直接依赖下层 registry，彻底消除 `attachCoreContext` 双向晚绑定。
 */
export function createLocalAgentRuntimeRegistry(
  options: LocalAgentRuntimeRegistryOptions,
) {
  const { database, hub, deviceStore } = options;
  const sql = database.$client;
  const settingsCache = new Map<string, DeviceAgentSettings>();

  const probePending = new Map<
    string,
    (probe: Omit<AgentProbeState, "checkedAt">) => void
  >();
  const runtimeStatusPending = new Map<
    string,
    { environmentId: string; resolve: (res: RuntimeStatusResult) => void }
  >();
  const runtimeLogoutPending = new Map<
    string,
    { environmentId: string; resolve: (res: RuntimeLogoutResult) => void }
  >();
  const installJobsByEnv = new Map<string, StoredInstallJob>();
  const installJobEnvById = new Map<string, string>();
  const loginSessionsByInstance = new Map<string, StoredLoginSession>();
  const loginSessionInstanceById = new Map<string, string>();

  const runtimeStatusTimeoutMs =
    options.runtimeStatusTimeoutMs ?? RUNTIME_STATUS_TIMEOUT_MS;
  const runtimeLogoutTimeoutMs =
    options.runtimeLogoutTimeoutMs ?? RUNTIME_LOGOUT_TIMEOUT_MS;

  const roleForUser =
    options.roleForUser ??
    (async (userId: string): Promise<ChisaBotRole | null> => {
      const rows = await sql.unsafe<{ role: string }[]>(
        "SELECT role FROM user_roles WHERE user_id = $1",
        [userId],
      );
      const roles = rows.map((r) => r.role);
      return roles.includes("admin")
        ? "admin"
        : roles.includes("user")
          ? "user"
          : null;
    });

  let serverHostMessageHandler: ((message: ServerHostMessage) => void) | null =
    null;
  const bufferedServerMessages: ServerHostMessage[] = [];

  const dispatchServerHostMessage = (message: ServerHostMessage) => {
    if (serverHostMessageHandler) {
      serverHostMessageHandler(message);
      return;
    }
    if (bufferedServerMessages.length < 256) {
      bufferedServerMessages.push(message);
    }
  };

  function setServerHostMessageHandler(
    handler: (message: ServerHostMessage) => void,
  ) {
    serverHostMessageHandler = handler;
    if (bufferedServerMessages.length > 0) {
      const queued = bufferedServerMessages.splice(0);
      for (const msg of queued) {
        handler(msg);
      }
    }
  }

  const serverHost: ServerAgentHost | null =
    options.serverHost !== undefined
      ? options.serverHost
      : options.serverHostFactory
        ? options.serverHostFactory({ onMessage: dispatchServerHostMessage })
        : options.enableServerHost
          ? createServerAgentHost({ onMessage: dispatchServerHostMessage })
          : null;

  function pruneInstallJobs() {
    while (installJobsByEnv.size > MAX_INSTALL_JOBS) {
      let evictKey: string | null = null;
      for (const [envId, entry] of installJobsByEnv) {
        if (entry.view.status !== "running") {
          evictKey = envId;
          break;
        }
      }
      if (!evictKey) {
        evictKey = installJobsByEnv.keys().next().value ?? null;
      }
      if (!evictKey) break;
      const evicted = installJobsByEnv.get(evictKey);
      if (evicted) {
        if (evicted.timer) clearTimeout(evicted.timer);
        installJobEnvById.delete(evicted.view.jobId);
      }
      installJobsByEnv.delete(evictKey);
    }
  }

  function pruneLoginSessions() {
    while (loginSessionsByInstance.size > MAX_LOGIN_SESSIONS) {
      let evictKey: string | null = null;
      for (const [instId, entry] of loginSessionsByInstance) {
        if (
          entry.view.status !== "running" &&
          entry.view.status !== "awaiting_auth"
        ) {
          evictKey = instId;
          break;
        }
      }
      if (!evictKey) {
        evictKey = loginSessionsByInstance.keys().next().value ?? null;
      }
      if (!evictKey) break;
      const evicted = loginSessionsByInstance.get(evictKey);
      if (evicted) {
        if (evicted.timer) clearTimeout(evicted.timer);
        loginSessionInstanceById.delete(evicted.view.sessionId);
      }
      loginSessionsByInstance.delete(evictKey);
    }
  }

  function isEnvironmentOnline(environmentId: string): boolean {
    if (environmentId === SERVER_ENVIRONMENT_ID) return Boolean(serverHost);
    return hub.isOnline(environmentId);
  }

  function sendToEnvironment(
    environmentId: string,
    message: ServerHostMessage,
  ): boolean {
    if (environmentId === SERVER_ENVIRONMENT_ID) {
      return serverHost ? serverHost.sendRaw(message) : false;
    }
    return hub.sendRaw(environmentId, message);
  }

  function clearLoginSessionForInstance(
    instanceId: string,
    cancelOnNode: boolean,
  ) {
    const existing = loginSessionsByInstance.get(instanceId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    if (
      cancelOnNode &&
      (existing.view.status === "running" ||
        existing.view.status === "awaiting_auth")
    ) {
      sendToEnvironment(existing.view.environmentId, {
        type: "agent_runtime_login_cancel",
        sessionId: existing.view.sessionId,
      });
    }
    loginSessionInstanceById.delete(existing.view.sessionId);
    loginSessionsByInstance.delete(instanceId);
  }

  function cleanupEnvironmentRuntimeState(environmentId: string) {
    for (const [reqId, pending] of [...runtimeStatusPending]) {
      if (pending.environmentId !== environmentId) continue;
      runtimeStatusPending.delete(reqId);
      pending.resolve({ ok: false, error: "目标运行环境已移除或离线。" });
    }
    for (const [reqId, pending] of [...runtimeLogoutPending]) {
      if (pending.environmentId !== environmentId) continue;
      runtimeLogoutPending.delete(reqId);
      pending.resolve({ ok: false, error: "目标运行环境已移除或离线。" });
    }
    const job = installJobsByEnv.get(environmentId);
    if (job) {
      if (job.timer) clearTimeout(job.timer);
      installJobEnvById.delete(job.view.jobId);
      installJobsByEnv.delete(environmentId);
    }
    for (const [instId, session] of [...loginSessionsByInstance]) {
      if (session.view.environmentId !== environmentId) continue;
      if (session.timer) clearTimeout(session.timer);
      loginSessionInstanceById.delete(session.view.sessionId);
      loginSessionsByInstance.delete(instId);
    }
  }

  async function settingsFor(deviceId: string): Promise<DeviceAgentSettings> {
    const cached = settingsCache.get(deviceId);
    if (cached) return cached;
    const rows = await sql.unsafe<SettingsRow[]>(
      "SELECT * FROM chisabot_device_agent_settings WHERE device_id = $1",
      [deviceId],
    );
    const settings = settingsFromRow(deviceId, rows[0]);
    settingsCache.set(deviceId, settings);
    return settings;
  }

  async function writeSettings(
    device: DeviceRecord,
    settings: DeviceAgentSettings,
  ) {
    await sql.unsafe(
      `INSERT INTO chisabot_device_agent_settings (device_id, owner_user_id, profile, workspace_roots, network, isolation, default_agent, builtin_model, container_image, detected, member_access, updated_at)
       VALUES ($1, $2, $3, $4::text::jsonb, $5, $6, $7, $8::text::jsonb, $9, $10::text::jsonb, $11, now())
       ON CONFLICT (device_id) DO UPDATE SET owner_user_id = EXCLUDED.owner_user_id, profile = EXCLUDED.profile, workspace_roots = EXCLUDED.workspace_roots,
         network = EXCLUDED.network, isolation = EXCLUDED.isolation, default_agent = EXCLUDED.default_agent, builtin_model = EXCLUDED.builtin_model,
         container_image = EXCLUDED.container_image, detected = EXCLUDED.detected, member_access = EXCLUDED.member_access, updated_at = now()`,
      [
        device.id,
        device.ownerUserId,
        settings.profile,
        JSON.stringify(settings.workspaceRoots),
        settings.network,
        settings.isolation,
        settings.defaultAgent,
        JSON.stringify(settings.builtinModel),
        settings.containerImage,
        settings.detected ? JSON.stringify(settings.detected) : null,
        settings.memberAccess,
      ],
    );
    settingsCache.delete(device.id);
  }

  /**
   * 服务器本机环境的统一访问判定：canUseServerHost 是唯一真相源——管理员恒可，
   * 普通用户只有部署级 memberAccess 开着才可（角色解析失败按无权限处理）。
   * 读、授权与每个执行入口都要过它，不信任授权时刻的快照。
   */
  async function serverHostAllowedFor(userId: string): Promise<boolean> {
    if (!serverHost) return false;
    let role: ChisaBotRole | null = null;
    try {
      role = await roleForUser(userId);
    } catch {
      role = null;
    }
    return canUseServerHost(
      { role },
      (await settingsFor(SERVER_ENVIRONMENT_ID)).memberAccess,
    );
  }

  /** 实例可见性跟着环境走：没有服务器本机访问权的人，列表里不该出现它的实例。 */
  async function visibleInstances<T extends { environmentId: string }>(
    userId: string,
    instances: T[],
  ): Promise<T[]> {
    return (await serverHostAllowedFor(userId))
      ? instances
      : instances.filter((i) => i.environmentId !== SERVER_ENVIRONMENT_ID);
  }

  async function resolveTargetDevice(
    ownerUserId: string,
    environmentId: string,
  ): Promise<DeviceRecord | null> {
    if (environmentId === SERVER_ENVIRONMENT_ID) {
      if (!(await serverHostAllowedFor(ownerUserId))) return null;
      const sSettings = await settingsFor(SERVER_ENVIRONMENT_ID);
      return buildServerDeviceRecord(
        ownerUserId,
        serverAllowedRoots(sSettings),
      );
    }
    const dev = await deviceStore.get(environmentId);
    if (!dev || dev.ownerUserId !== ownerUserId || dev.revoked) return null;
    return dev;
  }

  const instancesStore = createAgentInstancesStore({
    database,
    encryptionKey: options.encryptionKey,
    resolveEnvMeta: async (ownerUserId, environmentId) => {
      if (environmentId === SERVER_ENVIRONMENT_ID) {
        return { name: "服务器本机", online: Boolean(serverHost) };
      }
      const dev = await deviceStore.get(environmentId);
      if (!dev || dev.ownerUserId !== ownerUserId || dev.revoked) {
        return { name: environmentId, online: false };
      }
      return { name: dev.name, online: hub.isOnline(dev.id) };
    },
  });

  /** 面向调用方的实例列表：按环境可见性过滤。 */
  async function listInstances(
    actorId: string,
    environmentId?: string,
  ): Promise<AgentInstanceView[]> {
    return visibleInstances(
      actorId,
      await instancesStore.listInstances(actorId, environmentId),
    );
  }

  /** 供 `AgentCoreEngineService` 使用的只读环境/实例桥（统一走 `canUseServerHost` / `visibleInstances`）。 */
  function createCoreAgentsBridge(): AgentCoreLocalAgentsBridge {
    const buildEnvironmentSnapshots = async (
      ownerUserId: string,
    ): Promise<Map<string, TargetEnvironmentSnapshot>> => {
      const map = new Map<string, TargetEnvironmentSnapshot>();
      if (await serverHostAllowedFor(ownerUserId)) {
        const sSettings = await settingsFor(SERVER_ENVIRONMENT_ID);
        const sRoots = serverAllowedRoots(sSettings);
        const sRecord = buildServerDeviceRecord(ownerUserId, sRoots);
        map.set(SERVER_ENVIRONMENT_ID, {
          id: SERVER_ENVIRONMENT_ID,
          name: "服务器本机",
          online: Boolean(serverHost),
          paused: false,
          shellCapability: "allow",
          effectiveRoots: sRoots,
          profile: effectiveProfile(sSettings, sRecord),
          platform: process.platform,
        });
      }
      const devices = await deviceStore.forOwner(ownerUserId);
      for (const dev of devices) {
        if (isMobilePlatform(dev.platform) || dev.revoked) continue;
        const dSettings = await settingsFor(dev.id);
        map.set(dev.id, {
          id: dev.id,
          name: dev.name,
          online: hub.isOnline(dev.id),
          paused: dev.paused,
          shellCapability: dev.capabilities.shell,
          effectiveRoots: effectiveRoots(dSettings, dev.allowedRoots),
          profile: effectiveProfile(dSettings, dev),
          platform: dev.platform,
        });
      }
      return map;
    };

    return {
      listVisibleInstances: async (actor) => listInstances(actor.id),
      getVisibleInstanceSummariesByIds: async (actor, instanceIds) => {
        if (!instanceIds.length) return [];
        const summaries = await instancesStore.getSummariesByIds(
          actor.id,
          instanceIds,
        );
        const allowServer = await serverHostAllowedFor(actor.id);
        return allowServer
          ? summaries
          : summaries.filter(
              (item) => item.environmentId !== SERVER_ENVIRONMENT_ID,
            );
      },
      getVisibleInstancesByIds: async (actor, instanceIds) => {
        if (!instanceIds.length) return [];
        const rows = await instancesStore.getRowsByIds(actor.id, instanceIds);
        const views = await Promise.all(
          rows.map((row) => instancesStore.toView(row)),
        );
        return visibleInstances(actor.id, views);
      },
      listEnvironments: async (actor) => buildEnvironmentSnapshots(actor.id),
      getVisibleInstance: async (actor, instanceId, executor) => {
        const row = await instancesStore.getRow(
          actor.id,
          instanceId,
          executor as Parameters<typeof instancesStore.getRow>[2],
        );
        if (!row) return null;
        if (
          row.environment_id === SERVER_ENVIRONMENT_ID &&
          !(await serverHostAllowedFor(actor.id))
        ) {
          return null;
        }
        const [instance, envDecryptable, envs] = await Promise.all([
          instancesStore.toView(row),
          instancesStore.verifyEnvDecryptable(row),
          buildEnvironmentSnapshots(actor.id),
        ]);
        return {
          instance,
          environment: envs.get(row.environment_id) ?? null,
          envDecryptable,
        };
      },
      verifyInstanceDecryptable: async (ownerUserId, instanceId) => {
        const row = await instancesStore.getRow(ownerUserId, instanceId);
        if (!row) return false;
        return instancesStore.verifyEnvDecryptable(row);
      },
    };
  }

  async function ensureSchema() {
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_device_agent_settings (
        device_id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        profile text NOT NULL DEFAULT 'workspace',
        workspace_roots jsonb NOT NULL DEFAULT '[]'::jsonb,
        network boolean NOT NULL DEFAULT true,
        isolation text NOT NULL DEFAULT 'worktree',
        default_agent text NOT NULL DEFAULT 'builtin',
        builtin_model jsonb,
        container_image text,
        detected jsonb,
        member_access boolean NOT NULL DEFAULT false,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      ALTER TABLE chisabot_device_agent_settings ADD COLUMN IF NOT EXISTS member_access boolean NOT NULL DEFAULT false;
    `);
    await instancesStore.ensure();
  }

  function triggerServerHostDetect() {
    if (serverHost) {
      void serverHost.detect().catch((err) => {
        console.warn(
          "server host initial detect failed",
          reasonWithoutStatement(err),
        );
      });
    }
  }

  async function ensure() {
    await ensureSchema();
    triggerServerHostDetect();
  }

  return {
    database,
    sql,
    hub,
    deviceStore,
    serverHost,
    settingsCache,
    instancesStore,
    probePending,
    runtimeStatusPending,
    runtimeLogoutPending,
    installJobsByEnv,
    installJobEnvById,
    loginSessionsByInstance,
    loginSessionInstanceById,
    runtimeStatusTimeoutMs,
    runtimeLogoutTimeoutMs,
    roleForUser,
    setServerHostMessageHandler,
    pruneInstallJobs,
    pruneLoginSessions,
    clearLoginSessionForInstance,
    cleanupEnvironmentRuntimeState,
    settingsFor,
    writeSettings,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    visibleInstances,
    resolveTargetDevice,
    listInstances,
    createCoreAgentsBridge,
    ensureSchema,
    triggerServerHostDetect,
    ensure,
  };
}
