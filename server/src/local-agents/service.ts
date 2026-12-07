import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { Message } from "@ag-ui/client";
import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
  type CoreFailureCode,
  canonicalTargetFromSubagentId,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshPassiveHealthView,
  type DshSubagentConfig,
} from "../../../shared/agent-core";
import {
  AGENT_DRIVER_KINDS,
  AGENT_DRIVER_SPECS,
  AGENT_PROVIDER_PRESETS,
  type AgentDriverConfig,
  type AgentDriverKind,
  type AgentEnvironmentSummary,
  type AgentInstanceView,
  type AgentProbeState,
  type AntigravityInstallJobView,
  type AntigravityInstallStage,
  type AntigravityLoginSessionView,
  type AntigravityLoginStage,
  type AntigravityRuntimeStatus,
  agentToolName,
  BOT_AGENT_GRANT_MODES,
  type BotAgentGrant,
  type BotSubagentCatalogItem,
  canUseServerHost,
  instanceAllowsSubagent,
  isAgentDriverKind,
  type RuntimeInstanceSpec,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import {
  type DeviceOperation,
  isMobilePlatform,
} from "../../../shared/devices";
import {
  ACTIVE_LOCAL_TASK,
  AGENT_PROFILES,
  type AgentProfile,
  type BuiltinModel,
  DEFAULT_CONTAINER_IMAGE,
  type DeviceAgentDetection,
  type DeviceAgentSettings,
  defaultAgentSettings,
  effectiveRoots,
  ISOLATION_INFO,
  ISOLATIONS,
  type Isolation,
  isAgentProfile,
  isInsideRoots,
  type LlmContentPart,
  type LlmMessage,
  LOCAL_AGENT_INFO,
  LOCAL_AGENT_KINDS,
  LOCAL_AGENT_MESSAGE_TYPES,
  LOCAL_AGENT_RESULT_MARKER,
  type LocalAgentContinueMessage,
  type LocalAgentDiff,
  type LocalAgentKind,
  type LocalAgentLine,
  type LocalAgentPendingInput,
  type LocalAgentQuestion,
  type LocalAgentRunMessage,
  type LocalAgentTaskStatus,
  type LocalAgentTaskView,
  MAX_LOCAL_AGENT_WAIT_MS,
  narrowerProfile,
  PROFILE_INFO,
  profileAllows,
  profileLine,
} from "../../../shared/local-agents";
import {
  AgentCoreError,
  type AgentCoreLocalAgentsBridge,
  assertPinnedCoreSnapshotMatchesLive,
} from "../agents/core-engine-service";
import {
  type CoreRunPhase,
  decideSubagentDelegation,
  validatePendingInputAnswer,
} from "../agents/core-switching-state";
import {
  DshSubagentError,
  type DshSubagentRunner,
  wrapSubagentOutputForParent,
} from "../agents/dsh-subagent-runner";
import type {
  CoreTaskStreamEvent,
  DispatchCoreAttemptInput,
  DispatchCoreAttemptResult,
  StopCoreAttemptResult,
} from "../agents/provider-core-runtime";
import {
  buildSubagentTargetsCatalog,
  sanitizePublicAgentProbe,
  type TargetEnvironmentSnapshot,
} from "../agents/target-catalog";
import type { AuditInitiator } from "../audit";
import type { AppVariables } from "../auth/guards";
import type { ChisaBotRole } from "../auth/roles";
import { readLocalAgentLimits } from "../config";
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
import type { DeviceHub } from "../devices/hub";
import {
  type DeviceRecord,
  type DeviceStore,
  fullAccessActive,
} from "../devices/store";
import { resolveDevice } from "../devices/tools";
import { toIsoString as iso } from "../lib/runtime-helpers";
import type { LocalRunControl } from "../local-conversations";
import { type GrantedTool, REFUSAL_MARKER } from "../plugins/tools";
import type { ThreadInbox } from "../thread-inbox";
import type { TurnRunner } from "../turns/types";
import { markUntrusted } from "../untrusted-content";
import { listAcpRegistryEntries } from "./acp-registry";
import {
  AgentInstanceConfigCorruptError,
  AgentInstanceValidationError,
  createAgentInstancesStore,
  type InstanceRow,
} from "./instances-store";
import {
  buildServerDeviceRecord,
  createServerAgentHost,
  parseEnvServerRoots,
  type ServerAgentHost,
} from "./server-host";

/**
 * 本地 agent 与权限档位（docs/local-agents.md，DESIGN.md「本地 agent」）。
 *
 * - 权限档位：每台设备一个（只读 / 工作区 / 完全访问），挂在设备 hub 上（{@link LocalAgentService.extension}）：
 *   云端机器人的 device_* 调用如果在档位之外，能力是「允许」也改成先审批。档位只收紧、从不放宽。
 * - 本地 agent 任务：机器人用 device_agent_run 把一整件事交给电脑上的 agent。启动先审批（除非完全访问 +
 *   命令行「允许」），电脑上的进度一行行流回来，存进 chisabot_local_agent_tasks；聊天里画成任务卡片（停止、
 *   改动列表、应用 / 放弃改动）；结束时结果作为一条消息回到原对话（同后台任务 §38 的交付）。
 * - 内置 agent 的模型调用由这里代调（用这个机器人的模型连接，密钥不出服务器），每个任务有调用次数上限。
 */

const LOCAL_AGENT_LIMITS = readLocalAgentLimits();
const TASK_TIMEOUT_MS = LOCAL_AGENT_LIMITS.timeoutMs;
const PER_DEVICE_ACTIVE = 2;
const PER_USER_ACTIVE = 4;
const STORED_LINES = 1500;
const CARD_LINES = 40;
const LLM_CALLS_PER_TASK = LOCAL_AGENT_LIMITS.llmCalls;
const RESULT_LIMIT = 6000;
const RUNTIME_STATUS_TIMEOUT_MS = 12_000;
const RUNTIME_LOGOUT_TIMEOUT_MS = 15_000;
const INSTALL_JOB_TIMEOUT_MS = 15 * 60_000;
const LOGIN_SESSION_TIMEOUT_MS = 10 * 60_000;
const MAX_INSTALL_JOBS = 100;
const MAX_LOGIN_SESSIONS = 200;

const ANTIGRAVITY_INSTALL_STAGES: ReadonlySet<AntigravityInstallStage> =
  new Set(["checking", "downloading", "verifying", "extracting", "activating"]);
const ANTIGRAVITY_LOGIN_STAGES: ReadonlySet<AntigravityLoginStage> = new Set([
  "starting",
  "awaiting_auth",
  "submitting",
  "verifying",
]);
const SERVER_DIRECT_NODE_MESSAGE_TYPES = new Set([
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

type SettingsRow = {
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

type FrozenInstanceConfigSnapshot = {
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

type TaskDispatchIntent = {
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

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

function buildFrozenInstanceSnapshot(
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

type TaskRow = {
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

function wrapPendingInputForModel(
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

function wrapSubagentRecentForModel(
  lines: readonly LocalAgentLine[],
  source: string,
): string[] {
  return lines.map((line) => markUntrusted(line.text, `${source}:log`));
}

function wrapSubagentErrorForModel(
  error: string | null | undefined,
  source: string,
): string | null {
  return wrapSubagentOutputForParent(error, `${source}:error`);
}

function wrapSubagentStepForModel(
  step: string | null | undefined,
  source: string,
): string | null {
  return wrapSubagentOutputForParent(step, `${source}:step`);
}

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

const MAX_TASK_EVENT_BUFFER = 2000;
const MAX_TERMINAL_EVENT_CACHE = 128;
const NEEDS_INPUT_TIMEOUT_MS = 10 * 60_000;

function isDshSubagentRef(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const trimmed = raw.trim().toLowerCase();
  return (
    trimmed === BUILTIN_DSH_TARGET_ID ||
    trimmed === "native:dsh" ||
    trimmed === "dsh" ||
    trimmed === "agent_dsh"
  );
}

function parseAncestorsColumn(raw: unknown): CanonicalTargetId[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item): item is CanonicalTargetId =>
      typeof item === "string" &&
      (item === "native:dsh" ||
        item === "native:builtin" ||
        item.startsWith("instance:")),
  );
}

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

export type LocalAgentServiceOptions = {
  database: Database;
  hub: DeviceHub;
  deviceStore: Pick<DeviceStore, "get" | "forOwner" | "audit">;
  encryptionKey?: string;
  /** 一键授权默认沙箱工作区的基准数据目录（如 `<localDataDir>`，由配置层注入）。 */
  defaultWorkspaceBaseDir?: string;
  /** 可选：需要严格禁止默认工作区落入或重叠的额外敏感根目录（如 DB/profile 真实路径）。 */
  excludedWorkspaceRoots?: readonly string[];
  /** 可选注入核心引擎与 DSH 子代理上下文（也可通过 `attachCoreContext` 延迟挂载）。 */
  coreContext?: LocalAgentCoreContext;
  /** 是否启用服务端本机智能体宿主（environmentId = "server"）。 */
  enableServerHost?: boolean;
  /** 测试用：直接注入宿主实例（给了就不再按 enableServerHost 自建）。 */
  serverHost?: ServerAgentHost | null;
  /** 测试用：自定义 serverHost 工厂，直连服务内部的 serverHost onMessage 分发链。 */
  serverHostFactory?: (options: {
    onMessage: (message: { type: string } & Record<string, unknown>) => void;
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
  /** 校验 botId 是不是这个用户可访问的机器人（PUT grants 用；未提供时不校验）。 */
  botAccessible?: (actorId: string, botId: string) => Promise<boolean>;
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

export type LocalAgentService = ReturnType<typeof createLocalAgentService>;

export function createLocalAgentService(options: LocalAgentServiceOptions) {
  const { database, hub, deviceStore } = options;
  const sql = database.$client;
  const settingsCache = new Map<string, DeviceAgentSettings>();
  let coreContext: LocalAgentCoreContext = { ...(options.coreContext ?? {}) };
  function attachCoreContext(patch: LocalAgentCoreContext) {
    coreContext = { ...coreContext, ...patch };
  }
  type Live = {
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
  const live = new Map<string, Live>();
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
  const probePending = new Map<
    string,
    (probe: Omit<AgentProbeState, "checkedAt">) => void
  >();
  type RuntimeStatusResult = {
    ok: boolean;
    status?: AntigravityRuntimeStatus;
    error?: string;
  };
  type RuntimeLogoutResult = {
    ok: boolean;
    homePath?: string | null;
    message?: string | null;
    error?: string | null;
  };
  type StoredInstallJob = {
    view: AntigravityInstallJobView;
    ownerUserId: string;
    timer?: ReturnType<typeof setTimeout>;
    finalizing?: boolean;
  };
  type StoredLoginSession = {
    view: AntigravityLoginSessionView;
    ownerUserId: string;
    timer?: ReturnType<typeof setTimeout>;
    finalizing?: boolean;
  };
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
  const waiters = new Map<string, Set<(row: TaskRow) => void>>();
  const deliveredInline = new Set<string>();
  const timeoutMs = options.timeoutMs ?? TASK_TIMEOUT_MS;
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

  const onServerHostMessage = (
    message: { type: string } & Record<string, unknown>,
  ) => {
    void (async () => {
      if (SERVER_DIRECT_NODE_MESSAGE_TYPES.has(message.type)) {
        await handleNodeMessage(
          buildServerDeviceRecord("system", parseEnvServerRoots()),
          message,
        );
        return;
      }
      const taskId = String(message.taskId ?? "");
      const row = taskId ? await taskRow(taskId) : null;
      const sSettings = await settingsFor(SERVER_ENVIRONMENT_ID);
      const roots = serverAllowedRoots(sSettings);
      await handleNodeMessage(
        buildServerDeviceRecord(row?.owner_user_id ?? "system", roots),
        message,
      );
    })().catch((err) => {
      console.warn("server host message error", reasonWithoutStatement(err));
    });
  };

  const serverHost: ServerAgentHost | null =
    options.serverHost !== undefined
      ? options.serverHost
      : options.serverHostFactory
        ? options.serverHostFactory({ onMessage: onServerHostMessage })
        : options.enableServerHost
          ? createServerAgentHost({ onMessage: onServerHostMessage })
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

  async function reprobeEnvironmentAntigravityInstances(
    environmentId: string,
  ): Promise<void> {
    const rows = await sql.unsafe<{ id: string; owner_user_id: string }[]>(
      "SELECT id, owner_user_id FROM chisabot_agent_instances WHERE environment_id = $1 AND driver = $2",
      [environmentId, "antigravity"],
    );
    await Promise.allSettled(
      rows.map((row) => probeInstance(row.owner_user_id, row.id)),
    );
  }

  function serverAllowedRoots(settings: DeviceAgentSettings): string[] {
    return [...new Set([...parseEnvServerRoots(), ...settings.workspaceRoots])];
  }

  function isEnvironmentOnline(environmentId: string): boolean {
    if (environmentId === SERVER_ENVIRONMENT_ID) return Boolean(serverHost);
    return hub.isOnline(environmentId);
  }

  function sendToEnvironment(
    environmentId: string,
    message: { type: string } & Record<string, unknown>,
  ): boolean {
    if (environmentId === SERVER_ENVIRONMENT_ID) {
      return serverHost ? serverHost.sendRaw(message) : false;
    }
    return hub.sendRaw(environmentId, message);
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

  function notifyTaskWaiters(row: TaskRow) {
    const set = waiters.get(row.id);
    if (!set || set.size === 0) return;
    for (const fn of [...set]) {
      try {
        fn(row);
      } catch {}
    }
  }

  async function ensure() {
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
      ALTER TABLE chisabot_device_agent_settings ADD COLUMN IF NOT EXISTS member_access boolean NOT NULL DEFAULT false;
    `);
    await instancesStore.ensure();
    if (serverHost) {
      void serverHost.detect().catch((err) => {
        console.warn(
          "server host initial detect failed",
          reasonWithoutStatement(err),
        );
      });
    }
  }

  type PinLockRow = {
    run_id: string;
    state: CoreRunPhase;
    attempt: number;
    canonical_target: string;
    config_fingerprint?: string | null;
  };

  /** 父回合已被明确停止、取消或失败（需级联拦截或中止所有关联执行）。 */
  function isPinAbortedOrStopping(state: string): boolean {
    return state === "stopping" || state === "cancelled" || state === "failed";
  }

  /** 父回合已不再处于活动期（含正常 `completed`；用于核心 attempt 自身及新任务接纳）。 */
  function isPinStoppedOrTerminal(state: string): boolean {
    return isPinAbortedOrStopping(state) || state === "completed";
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

  // ── 设置 ──────────────────────────────────────────────────────────────

  function fromRow(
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

  async function settingsFor(deviceId: string): Promise<DeviceAgentSettings> {
    const cached = settingsCache.get(deviceId);
    if (cached) return cached;
    const rows = await sql.unsafe<SettingsRow[]>(
      "SELECT * FROM chisabot_device_agent_settings WHERE device_id = $1",
      [deviceId],
    );
    const settings = fromRow(deviceId, rows[0]);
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

  const settingsPatch = z
    .object({
      profile: z.enum(AGENT_PROFILES).optional(),
      workspaceRoots: z.array(z.string().min(1).max(1000)).max(20).optional(),
      network: z.boolean().optional(),
      isolation: z.enum(ISOLATIONS).optional(),
      defaultAgent: z.enum(LOCAL_AGENT_KINDS).optional(),
      builtinModel: z
        .union([
          z.object({ kind: z.literal("server") }),
          z.object({
            kind: z.literal("local"),
            baseUrl: z.string().url().max(500),
            model: z.string().min(1).max(200),
          }),
        ])
        .optional(),
      containerImage: z
        .string()
        .min(1)
        .max(200)
        .regex(/^[\w./:@-]+$/u, "镜像名只能有字母、数字和 ./:@-")
        .optional(),
      memberAccess: z.boolean().optional(),
    })
    .strict();

  /** 只有用户自己（网页 / 手机 / PC 里的网页）能改档位；机器人没有改档位的工具。 */
  async function saveSettings(
    actorId: string,
    deviceId: string,
    patch: z.infer<typeof settingsPatch>,
  ) {
    let device: DeviceRecord;
    if (deviceId === SERVER_ENVIRONMENT_ID) {
      if (!serverHost)
        throw new LocalAgentError("当前部署未启用服务器本机智能体宿主。", 400);
      device = buildServerDeviceRecord("system", parseEnvServerRoots());
    } else {
      const found = await deviceStore.get(deviceId);
      if (!found || found.ownerUserId !== actorId)
        throw new LocalAgentError("没有这台设备。", 404);
      if (isMobilePlatform(found.platform))
        throw new LocalAgentError("手机不能运行本地 agent。", 400);
      device = found;
    }
    if (patch.profile === "full")
      throw new LocalAgentError(
        "「完全访问」在 设置 → 设备 → 权限 里打开（有时限，到期自动回到这里选的档位）。",
        400,
      );
    const before = await settingsFor(deviceId);
    const next: DeviceAgentSettings = {
      ...before,
      ...patch,
      // memberAccess 只对服务器本机环境有意义；普通设备行不写这个键。
      memberAccess:
        deviceId === SERVER_ENVIRONMENT_ID
          ? (patch.memberAccess ?? before.memberAccess)
          : before.memberAccess,
      saved: true,
    } as DeviceAgentSettings;
    await writeSettings(device, next);
    const changes: string[] = [];
    if (before.memberAccess !== next.memberAccess)
      changes.push(
        next.memberAccess
          ? "服务器本机智能体：放开给普通用户"
          : "服务器本机智能体：仅管理员可用",
      );
    if (before.profile !== next.profile)
      changes.push(
        `档位：${PROFILE_INFO[before.profile].label} → ${PROFILE_INFO[next.profile].label}`,
      );
    if (before.isolation !== next.isolation)
      changes.push(`隔离：${ISOLATION_INFO[next.isolation].label}`);
    if (before.network !== next.network)
      changes.push(next.network ? "本地 agent 可以联网" : "本地 agent 断网");
    if (before.defaultAgent !== next.defaultAgent)
      changes.push(`默认 agent：${LOCAL_AGENT_INFO[next.defaultAgent].label}`);
    if (before.workspaceRoots.join("|") !== next.workspaceRoots.join("|"))
      changes.push(
        `工作区文件夹：${next.workspaceRoots.length || "沿用允许的文件夹"}`,
      );
    if (
      JSON.stringify(before.builtinModel) !== JSON.stringify(next.builtinModel)
    )
      changes.push(
        `内置 agent 模型：${next.builtinModel.kind === "server" ? "服务器" : `本地 ${next.builtinModel.model}`}`,
      );
    if (changes.length)
      await deviceStore
        .audit({
          deviceId,
          ownerUserId: device.ownerUserId,
          actorType: "user",
          actorId,
          actorName: null,
          action: "agent_profile_changed",
          summary: changes.join("；"),
          outcome: "succeeded",
          detail: null,
          durationMs: null,
        })
        .catch(() => {});
    return settingsFor(deviceId);
  }

  /**
   * 实际生效的档位：设备的「完全访问」（ADR-0009，有时限，只能在 设置 → 设备 → 权限 打开）开着时是完全访问，
   * 否则是这里存的 只读 / 工作区（存的 full 是旧数据，按工作区算）。
   */
  function effectiveProfile(
    settings: DeviceAgentSettings,
    record: DeviceRecord,
  ): AgentProfile {
    if (fullAccessActive(record)) return "full";
    return settings.profile === "full" ? "workspace" : settings.profile;
  }

  // ── 设备 hub 扩展 ─────────────────────────────────────────────────────

  const extension = {
    async onHello(record: DeviceRecord) {
      if (!isMobilePlatform(record.platform))
        hub.sendRaw(record.id, { type: "agent_detect" });
      for (const row of await sql.unsafe<{ id: string }[]>(
        "SELECT id FROM chisabot_local_agent_tasks WHERE device_id=$1 AND capacity_active AND status IN ('failed','cancelled')",
        [record.id],
      ))
        hub.sendRaw(record.id, { type: "agent_stop", taskId: row.id });
    },
    async gate(
      record: DeviceRecord,
      operation: DeviceOperation,
      args: Record<string, unknown>,
    ) {
      const settings = await settingsFor(record.id);
      const profile = effectiveProfile(settings, record);
      const verdict = profileAllows(
        profile,
        operation,
        args,
        effectiveRoots(settings, record.allowedRoots),
        record.platform,
      );
      return verdict.inside
        ? null
        : `${verdict.reason ?? "档位之外"}，档位「${PROFILE_INFO[profile].label}」`;
    },
    async onMessage(
      record: DeviceRecord,
      message: { type: string } & Record<string, unknown>,
    ) {
      if (!LOCAL_AGENT_MESSAGE_TYPES.has(message.type)) return;
      await handleNodeMessage(record, message);
    },
  };

  // ── 任务 ──────────────────────────────────────────────────────────────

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

  function liveOf(id: string): Live {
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
    if (
      !row.thread_id ||
      !options.inbox ||
      !options.control ||
      !options.deliverTurn
    )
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
    const inbox = options.inbox;
    const threadId = row.thread_id;
    const enqueue = () =>
      inbox.enqueue({
        threadId,
        ownerUserId: row.owner_user_id,
        message,
        kind: "worker_result",
      });
    if (options.control.isActive(row.thread_id)) {
      await enqueue();
      if (options.control.isActive(row.thread_id)) return;
    }
    const agentId =
      (await options.agentOfThread?.(row.thread_id)) ?? row.agent_id;
    try {
      await options.inbox.withdraw(row.thread_id, messageId);
      await options.deliverTurn({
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

  async function generate(
    row: TaskRow,
    system: string,
    messages: LlmMessage[],
    signal: AbortSignal,
  ): Promise<LlmContentPart[]> {
    if (options.generate)
      return options.generate({
        agentId: row.agent_id,
        system,
        messages,
        signal,
      });
    if (!options.resolveConnectionForAgent)
      throw new Error("服务器没有配置模型。");
    const connection = await options.resolveConnectionForAgent(row.agent_id);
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

  async function handleNodeMessage(
    record: DeviceRecord,
    message: { type: string } & Record<string, unknown>,
  ) {
    if (message.type === "agent_probe_result") {
      const reqId = String(message.reqId ?? "");
      const pending = probePending.get(reqId);
      if (pending && message.probe && typeof message.probe === "object") {
        probePending.delete(reqId);
        pending(message.probe as Omit<AgentProbeState, "checkedAt">);
      }
      return;
    }
    if (message.type === "agent_runtime_status_result") {
      const reqId = String(message.reqId ?? "");
      const pending = runtimeStatusPending.get(reqId);
      if (pending && pending.environmentId === record.id) {
        runtimeStatusPending.delete(reqId);
        pending.resolve({
          ok: message.ok === true,
          status:
            message.status && typeof message.status === "object"
              ? (message.status as AntigravityRuntimeStatus)
              : undefined,
          error:
            typeof message.error === "string" && message.error.trim()
              ? clip(message.error.trim(), 500)
              : undefined,
        });
      }
      return;
    }
    if (message.type === "agent_runtime_logout_result") {
      const reqId = String(message.reqId ?? "");
      const pending = runtimeLogoutPending.get(reqId);
      if (pending && pending.environmentId === record.id) {
        runtimeLogoutPending.delete(reqId);
        pending.resolve({
          ok: message.ok === true,
          homePath:
            typeof message.homePath === "string"
              ? clip(message.homePath, 600)
              : null,
          message:
            typeof message.message === "string"
              ? clip(message.message, 500)
              : null,
          error:
            typeof message.error === "string" && message.error.trim()
              ? clip(message.error.trim(), 500)
              : null,
        });
      }
      return;
    }
    if (message.type === "agent_runtime_install_progress") {
      const jobId = String(message.jobId ?? "");
      const envId = installJobEnvById.get(jobId);
      if (!envId || envId !== record.id) return;
      const stored = installJobsByEnv.get(envId);
      if (
        !stored ||
        stored.view.jobId !== jobId ||
        stored.view.status !== "running" ||
        stored.finalizing
      )
        return;
      if (
        typeof message.stage === "string" &&
        ANTIGRAVITY_INSTALL_STAGES.has(message.stage as AntigravityInstallStage)
      ) {
        stored.view.stage = message.stage as AntigravityInstallStage;
      }
      if (message.percent === null) {
        stored.view.percent = null;
      } else if (
        typeof message.percent === "number" &&
        Number.isFinite(message.percent)
      ) {
        stored.view.percent = Math.max(
          0,
          Math.min(100, Math.round(message.percent)),
        );
      }
      if (
        typeof message.downloadedBytes === "number" &&
        Number.isFinite(message.downloadedBytes) &&
        message.downloadedBytes >= 0
      ) {
        stored.view.downloadedBytes = Math.floor(message.downloadedBytes);
      }
      if (message.totalBytes === null) {
        stored.view.totalBytes = null;
      } else if (
        typeof message.totalBytes === "number" &&
        Number.isFinite(message.totalBytes) &&
        message.totalBytes >= 0
      ) {
        stored.view.totalBytes = Math.floor(message.totalBytes);
      }
      if (message.message === null) {
        stored.view.message = null;
      } else if (typeof message.message === "string") {
        stored.view.message = clip(message.message, 400);
      }
      stored.view.updatedAt = new Date().toISOString();
      return;
    }
    if (message.type === "agent_runtime_install_result") {
      const jobId = String(message.jobId ?? "");
      const envId = installJobEnvById.get(jobId);
      if (!envId || envId !== record.id) return;
      const stored = installJobsByEnv.get(envId);
      if (
        !stored ||
        stored.view.jobId !== jobId ||
        stored.view.status !== "running" ||
        stored.finalizing
      )
        return;
      const ok = message.ok === true;
      const cancelled = message.cancelled === true;
      const nowIso = new Date().toISOString();
      const statusObj =
        message.status && typeof message.status === "object"
          ? (message.status as AntigravityRuntimeStatus)
          : null;
      const resolvedVersion =
        typeof message.version === "string" && message.version.trim()
          ? clip(message.version.trim(), 80)
          : typeof statusObj?.managedVersion === "string" &&
              statusObj.managedVersion.trim()
            ? clip(statusObj.managedVersion.trim(), 80)
            : stored.view.version;
      const resolvedBinaryPath =
        typeof message.binaryPath === "string" && message.binaryPath.trim()
          ? clip(message.binaryPath.trim(), 600)
          : typeof statusObj?.managedBinaryPath === "string" &&
              statusObj.managedBinaryPath.trim()
            ? clip(statusObj.managedBinaryPath.trim(), 600)
            : stored.view.binaryPath;
      stored.view.version = resolvedVersion;
      stored.view.binaryPath = resolvedBinaryPath;
      if (ok) {
        // 先保持 running 等待异步重探写库完毕再切 succeeded，避免前端轮询过早读到旧 probe 缓存，同时不阻塞 handleNodeMessage
        stored.finalizing = true;
        stored.view.percent = 100;
        stored.view.stage = "activating";
        stored.view.message = "正在刷新实例检测状态…";
        stored.view.error = null;
        stored.view.updatedAt = nowIso;
        void reprobeEnvironmentAntigravityInstances(record.id)
          .catch(() => {})
          .finally(() => {
            const latest = installJobsByEnv.get(envId);
            if (
              !latest ||
              latest.view.jobId !== jobId ||
              latest.view.status !== "running"
            )
              return;
            if (latest.timer) {
              clearTimeout(latest.timer);
              latest.timer = undefined;
            }
            const doneAt = new Date().toISOString();
            latest.finalizing = false;
            latest.view.status = "succeeded";
            latest.view.stage = "activating";
            latest.view.percent = 100;
            latest.view.message = "安装完成";
            latest.view.error = null;
            latest.view.updatedAt = doneAt;
            latest.view.finishedAt = doneAt;
          });
        return;
      }
      if (stored.timer) {
        clearTimeout(stored.timer);
        stored.timer = undefined;
      }
      stored.view.status = cancelled ? "cancelled" : "failed";
      stored.view.error =
        typeof message.error === "string" && message.error.trim()
          ? clip(message.error.trim(), 500)
          : cancelled
            ? "安装已取消。"
            : "安装失败。";
      stored.view.updatedAt = nowIso;
      stored.view.finishedAt = nowIso;
      return;
    }
    if (message.type === "agent_runtime_login_event") {
      const sessionId = String(message.sessionId ?? "");
      const instanceId = loginSessionInstanceById.get(sessionId);
      if (!instanceId) return;
      const stored = loginSessionsByInstance.get(instanceId);
      if (
        !stored ||
        stored.view.sessionId !== sessionId ||
        stored.view.environmentId !== record.id ||
        stored.finalizing
      )
        return;
      if (
        stored.view.status !== "running" &&
        stored.view.status !== "awaiting_auth"
      )
        return;
      if (
        typeof message.stage === "string" &&
        ANTIGRAVITY_LOGIN_STAGES.has(message.stage as AntigravityLoginStage)
      ) {
        stored.view.stage = message.stage as AntigravityLoginStage;
      }
      let receivedAuthUrl = false;
      if (message.authUrl === null) {
        stored.view.authUrl = null;
      } else if (
        typeof message.authUrl === "string" &&
        message.authUrl.trim()
      ) {
        // 严禁将敏感 authUrl 写入任何服务端日志
        stored.view.authUrl = message.authUrl.trim().slice(0, 4096);
        receivedAuthUrl = true;
      }
      if (message.userCode === null) {
        stored.view.userCode = null;
      } else if (
        typeof message.userCode === "string" &&
        message.userCode.trim()
      ) {
        stored.view.userCode = clip(message.userCode.trim(), 120);
      }
      if (message.message === null) {
        stored.view.message = null;
      } else if (typeof message.message === "string") {
        stored.view.message = clip(message.message, 400);
      }
      if (
        stored.view.stage === "awaiting_auth" ||
        (receivedAuthUrl &&
          stored.view.stage !== "submitting" &&
          stored.view.stage !== "verifying")
      ) {
        stored.view.status = "awaiting_auth";
      } else if (
        stored.view.stage === "submitting" ||
        stored.view.stage === "verifying"
      ) {
        stored.view.status = "running";
      }
      stored.view.updatedAt = new Date().toISOString();
      return;
    }
    if (message.type === "agent_runtime_login_result") {
      const sessionId = String(message.sessionId ?? "");
      const instanceId = loginSessionInstanceById.get(sessionId);
      if (!instanceId) return;
      const stored = loginSessionsByInstance.get(instanceId);
      if (
        !stored ||
        stored.view.sessionId !== sessionId ||
        stored.view.environmentId !== record.id ||
        stored.finalizing
      )
        return;
      if (
        stored.view.status !== "running" &&
        stored.view.status !== "awaiting_auth"
      )
        return;
      const ok = message.ok === true;
      const cancelled = message.cancelled === true;
      const nowIso = new Date().toISOString();
      stored.view.authUrl = null;
      stored.view.authenticated = ok ? message.authenticated !== false : false;
      stored.view.email =
        typeof message.email === "string" && message.email.trim()
          ? clip(message.email.trim(), 200)
          : null;
      stored.view.authLabel =
        typeof message.authLabel === "string" && message.authLabel.trim()
          ? clip(message.authLabel.trim(), 200)
          : ok && stored.view.email
            ? stored.view.email
            : null;
      if (typeof message.homePath === "string" && message.homePath.trim()) {
        stored.view.homePath = clip(message.homePath.trim(), 600);
      }
      if (ok) {
        // 先保持 running 等待异步重探写库完毕再切 succeeded，避免前端轮询过早读到旧 probe 缓存，同时不阻塞 handleNodeMessage
        stored.finalizing = true;
        stored.view.status = "running";
        stored.view.stage = "verifying";
        stored.view.message = "正在刷新实例检测状态…";
        stored.view.error = null;
        stored.view.updatedAt = nowIso;
        void probeInstance(stored.ownerUserId, stored.view.instanceId)
          .catch(() => {})
          .finally(() => {
            const latest = loginSessionsByInstance.get(instanceId);
            if (
              !latest ||
              latest.view.sessionId !== sessionId ||
              latest.view.status !== "running"
            )
              return;
            if (latest.timer) {
              clearTimeout(latest.timer);
              latest.timer = undefined;
            }
            const doneAt = new Date().toISOString();
            latest.finalizing = false;
            latest.view.status = "succeeded";
            latest.view.stage = "verifying";
            latest.view.authUrl = null;
            latest.view.message = "登录完成";
            latest.view.error = null;
            latest.view.updatedAt = doneAt;
            latest.view.finishedAt = doneAt;
          });
        return;
      }
      if (stored.timer) {
        clearTimeout(stored.timer);
        stored.timer = undefined;
      }
      stored.view.status = cancelled ? "cancelled" : "failed";
      stored.view.error =
        typeof message.error === "string" && message.error.trim()
          ? clip(message.error.trim(), 500)
          : cancelled
            ? "登录已取消。"
            : "登录失败。";
      stored.view.updatedAt = nowIso;
      stored.view.finishedAt = nowIso;
      return;
    }
    if (message.type === "agents_detected") {
      const detection = message.detection as
        | Omit<DeviceAgentDetection, "checkedAt">
        | undefined;
      if (!detection || typeof detection !== "object") return;
      const settings = await settingsFor(record.id);
      const clean: DeviceAgentDetection = {
        agents: Array.isArray(detection.agents)
          ? detection.agents
              .filter(
                (a) =>
                  a &&
                  (LOCAL_AGENT_KINDS as readonly string[]).includes(a.kind),
              )
              .map((a) => ({
                kind: a.kind,
                version: a.version ? String(a.version).slice(0, 40) : null,
                path: a.path ? String(a.path).slice(0, 400) : null,
              }))
          : [],
        sandboxes:
          detection.sandboxes && typeof detection.sandboxes === "object"
            ? Object.fromEntries(
                Object.entries(detection.sandboxes).map(([k, v]) => [
                  k.slice(0, 32),
                  v === true,
                ]),
              )
            : {},
        platform:
          typeof detection.platform === "string"
            ? detection.platform
            : record.platform,
        root: detection.root === true,
        checkedAt: new Date().toISOString(),
      };
      // 检测结果不算用户改设置：保持 saved 原值（没保存过的设备只存检测结果、其余仍是默认值）。
      await writeSettings(record, { ...settings, detected: clean });
      if (record.id === SERVER_ENVIRONMENT_ID) {
        const owners = await sql
          .unsafe<{ owner_user_id: string }[]>(
            "SELECT DISTINCT owner_user_id FROM chisabot_agent_instances WHERE environment_id = $1",
            [SERVER_ENVIRONMENT_ID],
          )
          .catch(() => []);
        for (const item of owners) {
          if (!(await serverHostAllowedFor(item.owner_user_id))) continue;
          await instancesStore
            .syncDetectedAgents(
              item.owner_user_id,
              SERVER_ENVIRONMENT_ID,
              clean.agents,
            )
            .catch(() => {});
        }
      } else if (record.ownerUserId) {
        await instancesStore
          .syncDetectedAgents(record.ownerUserId, record.id, clean.agents)
          .catch(() => {});
      }
      return;
    }
    const taskId = String(message.taskId ?? "");
    const row = taskId ? await taskRow(taskId) : null;
    // 只认这台设备自己的任务。
    if (!row || row.device_id !== record.id) return;
    const active = ACTIVE_LOCAL_TASK.includes(row.status);
    switch (message.type) {
      case "agent_started":
        if (active && row.capacity_active) {
          const sid =
            typeof message.sessionId === "string" && message.sessionId.trim()
              ? message.sessionId.trim().slice(0, 200)
              : null;
          const workdir =
            typeof message.workdir === "string" && message.workdir.trim()
              ? message.workdir.trim().slice(0, 600)
              : null;
          if (sid) liveOf(taskId).sessionId = sid;
          await setStatus(taskId, "running", {
            started_at: new Date().toISOString(),
            ...(sid ? { session_id: sid } : {}),
          });
          emitTaskStreamEvent(taskId, {
            type: "started",
            sessionId: sid,
            workdir,
          });
        }
        return;
      case "agent_event": {
        if (!active || !row.capacity_active) return;
        if (row.status === "starting")
          await setStatus(taskId, "running", {
            started_at: new Date().toISOString(),
          });
        const rawKind = String(message.kind ?? "");
        const rawText = String(message.text ?? "");
        const step = typeof message.step === "string" ? message.step : null;
        if (rawKind === "session_resume_failed") {
          let parsed: {
            sessionId?: unknown;
            promptSubmitted?: unknown;
            reason?: unknown;
          } = {};
          try {
            const decoded = JSON.parse(rawText);
            if (decoded && typeof decoded === "object") {
              parsed = decoded as typeof parsed;
            }
          } catch {}
          const state = liveOf(taskId);
          state.resumeFailed = true;
          // 安全 fail-closed：仅当驱动显式给出结构化 `promptSubmitted === false` 才认定未提交；缺省一律按 true 处理。
          const explicitNotSubmitted = parsed.promptSubmitted === false;
          state.promptSubmitted = !explicitNotSubmitted;
          const reason =
            typeof parsed.reason === "string" && parsed.reason.trim()
              ? parsed.reason.trim()
              : rawText || "会话续接失败";
          const failedSid =
            typeof parsed.sessionId === "string" ? parsed.sessionId : null;
          pushLine(taskId, "status", `会话续接失败：${reason}`, step);
          emitTaskStreamEvent(taskId, {
            type: "session_resume_failed",
            sessionId: failedSid,
            promptSubmitted: !explicitNotSubmitted,
            reason,
          });
          if (waiters.get(taskId)?.size) {
            notifyTaskWaiters(row);
          }
          return;
        }
        const kind = (
          ["text", "tool", "status", "stderr", "approval", "question"].includes(
            rawKind,
          )
            ? rawKind
            : "text"
        ) as LocalAgentLine["kind"];
        pushLine(taskId, kind, rawText, step);
        if (kind === "text") {
          emitTaskStreamEvent(taskId, {
            type: "text",
            text: rawText,
          });
        } else if (kind === "tool") {
          const toolCallId =
            typeof message.toolCallId === "string"
              ? message.toolCallId
              : undefined;
          const toolName =
            typeof message.toolName === "string" ? message.toolName : undefined;
          const args =
            typeof message.args === "string" ? message.args : undefined;
          const result =
            typeof message.result === "string" ? message.result : undefined;
          emitTaskStreamEvent(taskId, {
            type: "tool",
            text: rawText,
            step,
            ...(toolCallId ? { toolCallId } : {}),
            ...(toolName ? { toolName } : {}),
            ...(args ? { args } : {}),
            ...(result ? { result } : {}),
          });
        } else {
          emitTaskStreamEvent(taskId, {
            type: kind,
            text: rawText,
            step,
          });
        }
        if (waiters.get(taskId)?.size) {
          notifyTaskWaiters(row);
        }
        return;
      }
      case "agent_done": {
        const diff =
          message.diff && typeof message.diff === "object"
            ? sanitizeDiff(message.diff as LocalAgentDiff)
            : null;
        const ok = message.ok === true;
        const stopped = message.stopped === true;
        const sid =
          typeof message.sessionId === "string" && message.sessionId.trim()
            ? message.sessionId.trim().slice(0, 200)
            : null;
        const liveState = live.get(taskId);
        if (liveState) {
          if (message.resumeFailed === true) liveState.resumeFailed = true;
          if (typeof message.promptSubmitted === "boolean") {
            liveState.promptSubmitted = message.promptSubmitted;
          }
        }
        await finish(taskId, ok ? "done" : stopped ? "cancelled" : "failed", {
          summary:
            typeof message.summary === "string"
              ? clip(message.summary, 8000)
              : null,
          error: ok
            ? null
            : clip(String(message.error ?? "本地 agent 没有完成。"), 1500),
          diff,
          sessionId: sid,
          deviceConfirmed: true,
        });
        return;
      }
      case "agent_applied": {
        if (!row.diff) return;
        const next =
          message.ok === true
            ? {
                ...row.diff,
                pending: false,
                applied: !message.discarded,
                discarded: message.discarded === true,
              }
            : row.diff;
        await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET diff = $2::text::jsonb, error = CASE WHEN $3::text IS NULL THEN error ELSE $3 END, updated_at = now() WHERE id = $1",
          [
            taskId,
            JSON.stringify(next),
            message.ok === true
              ? null
              : clip(String(message.error ?? "应用改动失败。"), 600),
          ],
        );
        pendingApply.get(taskId)?.(
          message.ok === true
            ? null
            : String(message.error ?? "应用改动失败。"),
        );
        return;
      }
      case "agent_llm": {
        const reqId = String(message.reqId ?? "");
        const reply = (body: Record<string, unknown>) =>
          sendToEnvironment(record.id, {
            type: "agent_llm_result",
            taskId,
            reqId,
            ...body,
          });
        if (!active || !row.capacity_active || row.agent !== "builtin")
          return void reply({
            ok: false,
            error: "任务未在执行，仍在等待批准、执行位或已经结束。",
          });
        if (modelCalls.has(taskId))
          return void reply({
            ok: false,
            error: "这个任务的上一条模型请求尚未结束。",
          });
        if (row.llm_calls >= LLM_CALLS_PER_TASK)
          return void reply({
            ok: false,
            error: `这个任务的模型调用超过 ${LLM_CALLS_PER_TASK} 次上限，已停止。`,
          });
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 170_000);
        const messages = Array.isArray(message.messages)
          ? (message.messages as LlmMessage[]).slice(-200)
          : [];
        const system =
          typeof message.system === "string"
            ? clip(message.system, 6000)
            : "你是 ChisaBot 的本地 agent。";
        const done = Promise.resolve().then(async () => {
          await sql.unsafe(
            "UPDATE chisabot_local_agent_tasks SET llm_calls = llm_calls + 1 WHERE id = $1",
            [taskId],
          );
          const current = await taskRow(taskId);
          if (
            !current ||
            !ACTIVE_LOCAL_TASK.includes(current.status) ||
            !current.capacity_active
          )
            throw new Error("任务已经停止，未调用模型。");
          controller.signal.throwIfAborted();
          return generate(row, system, messages, controller.signal);
        });
        modelCalls.set(taskId, { controller, done });
        try {
          const content = await done;
          reply({ ok: true, content });
        } catch (error) {
          reply({ ok: false, error: clip(reasonWithoutStatement(error), 400) });
        } finally {
          clearTimeout(timer);
          if (modelCalls.get(taskId)?.controller === controller)
            modelCalls.delete(taskId);
        }
        return;
      }
      case "agent_approval": {
        const reqId = String(message.reqId ?? "");
        const reply = (approved: boolean) =>
          sendToEnvironment(record.id, {
            type: "agent_approval_result",
            taskId,
            reqId,
            approved,
          });
        if (!active || !row.capacity_active) return void reply(false);
        const fresh =
          (await resolveTargetDevice(row.owner_user_id, record.id)) ?? record;
        if (fresh.paused || fresh.revoked) return void reply(false);
        const summary = clip(
          `本地 agent 任务「${row.title}」：${String(message.summary ?? "")}`,
          400,
        );
        const state = liveOf(taskId);
        // Existing nodes time out approvals locally and can resume planning without a receipt.
        // Keep their original slot until a device terminal confirms they have really stopped.
        const parked = await sql.unsafe<TaskRow[]>(
          "UPDATE chisabot_local_agent_tasks SET status='pending_approval',step='等待你批准（设备仍保留执行位）',updated_at=now() WHERE id=$1 AND capacity_active AND status IN ('starting','running') RETURNING *",
          [taskId],
        );
        if (!parked.length) return void reply(false);
        state.step = "等待你批准（设备仍保留执行位）";
        const decision = await hub.requestUserApproval(
          fresh,
          {
            bot: { id: row.agent_id, name: row.bot_name },
            operation: message.operation === "shell" ? "shell" : "write_file",
            summary,
          },
          (approvalId) => {
            state.approvalId = approvalId;
            state.approvalSummary = summary;
            if (parked[0]) notifyTaskWaiters(parked[0]);
          },
        );
        state.approvalId = null;
        state.approvalSummary = null;
        const current = await resolveTargetDevice(row.owner_user_id, record.id);
        const currentTask = await taskRow(taskId);
        if (
          !current ||
          current.paused ||
          current.revoked ||
          !isEnvironmentOnline(record.id) ||
          !currentTask ||
          !ACTIVE_LOCAL_TASK.includes(currentTask.status)
        ) {
          sendToEnvironment(record.id, { type: "agent_stop", taskId });
          await finish(taskId, "failed", {
            error:
              "等待批准或执行位期间设备不可用或任务已停止，未继续；设备确认前保留执行位。",
          });
          return void reply(false);
        }
        const currentSettings = await settingsFor(record.id);
        if (
          narrowerProfile(
            effectiveProfile(currentSettings, current),
            row.profile as AgentProfile,
          ) !== row.profile ||
          (row.profile !== "full" &&
            !isInsideRoots(
              row.cwd ?? "",
              effectiveRoots(currentSettings, current.allowedRoots),
              current.platform,
            ))
        ) {
          sendToEnvironment(record.id, { type: "agent_stop", taskId });
          await finish(taskId, "failed", {
            error:
              "设备权限或允许目录已更改，已请求停止原任务；设备确认前保留执行位。",
          });
          return void reply(false);
        }
        const resumed = await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET status='running',step='正在执行',updated_at=now() WHERE id=$1 AND status='pending_approval' AND capacity_active RETURNING id",
          [taskId],
        );
        if (!resumed.length) return void reply(false);
        state.step = "正在执行";
        pushLine(
          taskId,
          "approval",
          decision.approved
            ? "已批准"
            : decision.by === "expired"
              ? "审批超时，没有执行"
              : "你拒绝了这一步",
        );
        reply(decision.approved);
        return;
      }
      case "agent_needs_input": {
        const reqId = String(message.reqId ?? "").trim();
        const rejectInput = (reason: string) =>
          sendToEnvironment(record.id, {
            type: "agent_user_input_result",
            taskId,
            reqId,
            cancelled: true,
            reason,
          });
        if (!reqId || !active || !row.capacity_active) {
          return void rejectInput("任务未在运行状态。");
        }
        const rawQuestions = Array.isArray(message.questions)
          ? message.questions
          : [];
        const questions: LocalAgentQuestion[] = rawQuestions
          .slice(0, 5)
          .map((item, idx) => {
            const q =
              item && typeof item === "object"
                ? (item as Record<string, unknown>)
                : {};
            const options = Array.isArray(q.options)
              ? q.options
                  .filter(
                    (opt): opt is Record<string, unknown> =>
                      Boolean(opt) &&
                      typeof opt === "object" &&
                      typeof (opt as Record<string, unknown>).label ===
                        "string",
                  )
                  .slice(0, 8)
                  .map((opt) => ({
                    label: clip(String(opt.label), 120),
                    ...(typeof opt.description === "string" &&
                    opt.description.trim()
                      ? { description: clip(opt.description.trim(), 240) }
                      : {}),
                  }))
              : undefined;
            return {
              id: clip(String(q.id || `q_${idx + 1}`), 80),
              ...(typeof q.header === "string" && q.header.trim()
                ? { header: clip(q.header.trim(), 80) }
                : {}),
              question: clip(String(q.question || "请确认任务下一步方案"), 500),
              ...(options?.length ? { options } : {}),
              allowMultiple: q.allowMultiple === true,
              required: q.required !== false,
            };
          })
          .filter((q) => q.question.length > 0);
        if (!questions.length) {
          return void rejectInput("追问缺少有效问题内容。");
        }
        const askedAt = new Date().toISOString();
        const admittedInput = await runInTx(async (tx) => {
          // 严格沿用全局统一锁序：pin -> parentTask -> task（杜绝与子任务接纳/Stop 的锁序反转死锁）
          const { pin, parentTask, task: lockedTask } =
            await lockExecutionChainTx(tx, {
              parentRunId: row.parent_run_id ?? null,
              parentTaskId: row.parent_task_id ?? null,
              taskId,
            });
          if (
            !lockedTask ||
            !ACTIVE_LOCAL_TASK.includes(lockedTask.status) ||
            !lockedTask.capacity_active
          ) {
            return { ok: false as const, reason: "任务未在运行状态。" };
          }
          if (
            (lockedTask.parent_run_id ?? null) !== (row.parent_run_id ?? null)
          ) {
            return { ok: false as const, reason: "任务绑定已变更，未受理追问。" };
          }
          if (pin) {
            const pinBlocked =
              lockedTask.execution_role === "core"
                ? isPinStoppedOrTerminal(pin.state)
                : isPinAbortedOrStopping(pin.state);
            if (pinBlocked) {
              return { ok: false as const, reason: "所属回合已停止，未受理追问。" };
            }
            if (
              lockedTask.execution_role === "core" &&
              lockedTask.core_attempt !== null &&
              lockedTask.core_attempt !== undefined &&
              Number(pin.attempt) !== Number(lockedTask.core_attempt)
            ) {
              return {
                ok: false as const,
                reason: "核心回合 attempt 已过期，未受理追问。",
              };
            }
          }
          if (
            lockedTask.parent_task_id &&
            (!parentTask ||
              parentTask.status === "cancelled" ||
              parentTask.status === "failed")
          ) {
            return { ok: false as const, reason: "父任务已停止，未受理追问。" };
          }
          const activeAttempt =
            lockedTask.execution_role === "core"
              ? lockedTask.core_attempt !== null &&
                lockedTask.core_attempt !== undefined
                ? Number(lockedTask.core_attempt)
                : pin
                  ? Number(pin.attempt)
                  : 1
              : Math.max(1, Number(lockedTask.turn_count ?? 1));
          const pendingWithAttempt: LocalAgentPendingInput = {
            reqId,
            attempt: activeAttempt,
            questions,
            askedAt,
          };
          const [updatedTask] = await tx.unsafe<TaskRow[]>(
            `UPDATE chisabot_local_agent_tasks SET status = $2, step = $3, pending_input = $4::text::jsonb, pending_input_request_id = $5, updated_at = now()
             WHERE id = $1 AND status IN ('starting','running','needs_input') AND capacity_active
             RETURNING *`,
            [
              taskId,
              "needs_input",
              "等待你回答追问",
              JSON.stringify(pendingWithAttempt),
              reqId,
            ],
          );
          if (!updatedTask) {
            return { ok: false as const, reason: "任务状态已变更，未受理追问。" };
          }
          if (lockedTask.execution_role === "core" && pin) {
            await tx.unsafe(
              `UPDATE chisabot_run_core_bindings
               SET state = 'awaiting_input', updated_at = now()
               WHERE run_id = $1 AND attempt = $2 AND state IN ('admitted','running','awaiting_input')`,
              [pin.run_id, pin.attempt],
            );
          }
          return {
            ok: true as const,
            task: updatedTask,
            pending: pendingWithAttempt,
          };
        });
        if (!admittedInput.ok) {
          return void rejectInput(admittedInput.reason);
        }
        const pending = admittedInput.pending;
        const state = liveOf(taskId);
        state.pendingInput = pending;
        state.step = "等待你回答追问";
        state.revision++;
        pushLine(
          taskId,
          "question",
          `需要你确认：${questions.map((q) => q.question).join("；")}`,
          "等待你回答追问",
        );
        notifyTaskWaiters(admittedInput.task);
        emitTaskStreamEvent(taskId, {
          type: "needs_input",
          reqId,
          questions,
          askedAt: pending.askedAt,
        });
        return;
      }
      case "agent_subcall": {
        const reqId = String(message.reqId ?? "");
        const action = String(message.action ?? "");
        const params =
          message.params && typeof message.params === "object"
            ? (message.params as Record<string, unknown>)
            : {};
        const reply = (body: Record<string, unknown>) =>
          sendToEnvironment(record.id, {
            type: "agent_subcall_result",
            taskId,
            reqId,
            ...body,
          });
        if (!active || !row.capacity_active) {
          return void reply({ ok: false, error: "父任务未在运行状态。" });
        }
        try {
          const { grant, instances: grantedRows } =
            await instancesStore.listGrantedInstances(
              row.owner_user_id,
              row.agent_id,
              { onlineOnly: true },
            );
          const instances = await visibleInstances(
            row.owner_user_id,
            grantedRows,
          );
          const parentDepth = Number(row.depth ?? 0);
          const derivedAncestors = await deriveAncestorsFromTaskRow(row);
          const effectiveMaxDepth = Math.min(
            grant.maxDepth,
            typeof row.effective_max_depth === "number"
              ? row.effective_max_depth
              : grant.maxDepth,
          );
          if (!grant.allowNestedSubagents) {
            return void reply({
              ok: false,
              error: "当前机器人未允许外部智能体嵌套调用子代理。",
            });
          }
          if (parentDepth >= effectiveMaxDepth) {
            return void reply({
              ok: false,
              error: `已达到子代理嵌套上限（maxDepth = ${effectiveMaxDepth}）。`,
            });
          }
          const dshAvailable = await resolveGrantedDshSubagent(
            row.owner_user_id,
            grant,
          );
          if (action === "list") {
            const listed = [
              ...(dshAvailable && !derivedAncestors.includes("native:dsh")
                ? [
                    {
                      id: BUILTIN_DSH_TARGET_ID,
                      slug: "dsh",
                      name: "DSH 执行内核",
                      driver: "dsh",
                      environmentId: "builtin",
                      environmentName: "ChisaBot 内核",
                      description: dshAvailable.config.description,
                    },
                  ]
                : []),
              ...instances
                .filter(
                  (inst) =>
                    instanceAllowsSubagent(inst) &&
                    !derivedAncestors.includes(`instance:${inst.id}`),
                )
                .map((inst) => ({
                  id: inst.id,
                  slug: inst.slug,
                  name: inst.name,
                  driver: inst.driver,
                  environmentId: inst.environmentId,
                  environmentName: inst.environmentName,
                  description: inst.description,
                })),
            ];
            return void reply({
              ok: true,
              data: {
                depth: parentDepth,
                maxDepth: effectiveMaxDepth,
                instances: listed,
              },
            });
          }
          if (action === "run") {
            const subTaskText = String(params.task ?? "").trim();
            const subInstance = String(params.instance ?? "").trim();
            if (!subTaskText || !subInstance) {
              return void reply({
                ok: false,
                error: "subagent_run 需要提供 instance 与 task。",
              });
            }
            const subMode = params.mode === "async" ? "async" : "wait";
            const parentProfile: AgentProfile = isAgentProfile(row.profile)
              ? row.profile
              : "readonly";
            const requestedProfile = isAgentProfile(params.profile)
              ? params.profile
              : undefined;
            const subProfile = narrowerProfile(parentProfile, requestedProfile);
            const outcome = await runSubagent({
              ownerUserId: row.owner_user_id,
              botId: row.agent_id,
              botName: row.bot_name,
              threadId: row.thread_id,
              instance: subInstance,
              task: subTaskText,
              title:
                typeof params.title === "string" ? params.title : undefined,
              cwd:
                typeof params.cwd === "string" && params.cwd.trim()
                  ? params.cwd.trim()
                  : (row.cwd ?? undefined),
              profile: subProfile,
              mode: subMode,
              parentTaskId: row.id,
              parentRunId: row.parent_run_id ?? null,
              parentDepth,
              parentAncestors: derivedAncestors,
              ancestorMaxDepths: [effectiveMaxDepth],
              // 外部智能体经由 MCP 嵌套调用子代理时绝不继承个人服务端插件/连接器权限。
              parentInitiator: { kind: "routine", id: `mcp-subcall:${row.id}` },
              parentAllowedToolNames: [],
            });
            const t = outcome.task;
            const subSource = `subagent:${t.instanceId ?? t.agent}`;
            return void reply({
              ok: true,
              data: {
                taskId: t.id,
                status: t.status,
                instanceName: t.instanceName,
                device: t.deviceName,
                summary: wrapSubagentOutputForParent(t.summary, subSource),
                pendingInput: wrapPendingInputForModel(
                  t.pendingInput,
                  subSource,
                ),
                diff: t.diff
                  ? {
                      files: t.diff.files.map((f) => f.path),
                      added: t.diff.added,
                      removed: t.diff.removed,
                      pending: t.diff.pending,
                    }
                  : null,
                error: wrapSubagentErrorForModel(t.error, subSource),
                timedOut: outcome.timedOut,
              },
            });
          }
          if (action === "status") {
            const subId = String(params.taskId ?? "").trim();
            if (!subId) {
              return void reply({ ok: false, error: "需要提供 taskId。" });
            }
            // MCP subagent bridge 严格校验父子任务链路归属，禁止越权探测无关任务。
            if (!(await isDescendantOrSiblingSubtask(row, subId))) {
              return void reply({
                ok: false,
                error: "无权查询非当前执行链派生的子代理任务。",
              });
            }
            const waitMs = Number(params.waitMs ?? 0) || 0;
            const t = await waitForStatusChange(
              row.owner_user_id,
              subId,
              waitMs,
            );
            const subSource = `subagent:${t.instanceId ?? t.agent}`;
            return void reply({
              ok: true,
              data: {
                taskId: t.id,
                sessionId: t.sessionId ?? null,
                status: t.status,
                step: wrapSubagentStepForModel(t.step, subSource),
                summary: wrapSubagentOutputForParent(t.summary, subSource),
                pendingInput: wrapPendingInputForModel(
                  t.pendingInput,
                  subSource,
                ),
                continuable: t.continuable ?? false,
                turnCount: t.turnCount ?? 1,
                recent: wrapSubagentRecentForModel(
                  t.lines.slice(-10),
                  subSource,
                ),
                error: wrapSubagentErrorForModel(t.error, subSource),
              },
            });
          }
          if (action === "continue") {
            const subId = String(params.taskId ?? "").trim();
            if (!subId) {
              return void reply({ ok: false, error: "需要提供 taskId。" });
            }
            if (!(await isDescendantOrSiblingSubtask(row, subId))) {
              return void reply({
                ok: false,
                error: "无权续接非当前执行链派生的子代理任务。",
              });
            }
            if (params.answers !== undefined && params.answers !== null) {
              return void reply({
                ok: false,
                error:
                  "子代理追问（needs_input）必须由人类用户在界面中通过已认证答复入口提交，模型与外部智能体严禁代答。",
              });
            }
            const subMode = params.mode === "async" ? "async" : "wait";
            const outcome = await continueTask({
              ownerUserId: row.owner_user_id,
              taskId: subId,
              prompt:
                typeof params.prompt === "string" ? params.prompt : undefined,
              mode: subMode,
              callerParentRunId: row.parent_run_id ?? null,
              callerParentTaskId: row.id,
              callerAllowedToolNames: [],
              callerInitiator: { kind: "routine", id: `mcp-subcall:${row.id}` },
              callerMaxDepth: effectiveMaxDepth,
            });
            const t = outcome.task;
            const subSource = `subagent:${t.instanceId ?? t.agent}`;
            return void reply({
              ok: true,
              data: {
                taskId: t.id,
                sessionId: t.sessionId ?? null,
                status: t.status,
                summary: wrapSubagentOutputForParent(t.summary, subSource),
                pendingInput: wrapPendingInputForModel(
                  t.pendingInput,
                  subSource,
                ),
                turnCount: t.turnCount ?? 1,
                error: wrapSubagentErrorForModel(t.error, subSource),
                timedOut: outcome.timedOut,
              },
            });
          }
          if (action === "stop") {
            const subId = String(params.taskId ?? "").trim();
            if (!subId) {
              return void reply({ ok: false, error: "需要提供 taskId。" });
            }
            if (!(await isDescendantOrSiblingSubtask(row, subId))) {
              return void reply({
                ok: false,
                error: "无权停止非当前执行链派生的子代理任务。",
              });
            }
            const t = await stop(row.owner_user_id, subId, "bot");
            return void reply({
              ok: true,
              data: { taskId: t.id, status: t.status },
            });
          }
          return void reply({ ok: false, error: `未知嵌套操作：${action}` });
        } catch (error) {
          return void reply({
            ok: false,
            error: reasonWithoutStatement(error),
          });
        }
      }
      default:
    }
  }

  function sanitizeDiff(diff: LocalAgentDiff): LocalAgentDiff {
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

  const pendingApply = new Map<string, (error: string | null) => void>();

  async function deriveAncestorsFromTaskRow(
    row: TaskRow,
  ): Promise<CanonicalTargetId[]> {
    const ancestors = parseAncestorsColumn(row.ancestor_targets);
    if (ancestors.length > 0) return ancestors;
    const derived: CanonicalTargetId[] = [];
    if (row.parent_run_id && coreContext.getPinnedRunTarget) {
      const pinned = await coreContext
        .getPinnedRunTarget(row.parent_run_id)
        .catch(() => null);
      if (pinned && !derived.includes(pinned)) derived.push(pinned);
    }
    if (row.instance_id) {
      const selfCanonical = canonicalTargetFromSubagentId(row.instance_id);
      if (selfCanonical && !derived.includes(selfCanonical)) {
        derived.push(selfCanonical);
      }
    }
    return derived;
  }

  /**
   * 校验 `targetTaskId` 是否归属 `parentRow` 派生的父子执行链，
   * 防止外部智能体经由 MCP subagent bridge 越权查询/续接/中止无关任务。
   */
  async function isDescendantOrSiblingSubtask(
    parentRow: TaskRow,
    targetTaskId: string,
  ): Promise<boolean> {
    if (!targetTaskId || targetTaskId === parentRow.id) return false;
    const target = await taskRow(targetTaskId);
    if (!target || target.owner_user_id !== parentRow.owner_user_id) {
      return false;
    }
    if (target.execution_role === "core") return false;
    if (target.parent_task_id === parentRow.id) return true;
    if (
      parentRow.parent_run_id &&
      target.parent_run_id === parentRow.parent_run_id &&
      target.parent_task_id === parentRow.id
    ) {
      return true;
    }
    // 沿 parent_task_id 向上回溯（有界 8 层），验证目标确为当前父任务的后代。
    let cursor: TaskRow | null = target;
    const visited = new Set<string>([target.id]);
    for (let hop = 0; hop < 8 && cursor?.parent_task_id; hop++) {
      if (cursor.parent_task_id === parentRow.id) return true;
      if (visited.has(cursor.parent_task_id)) break;
      visited.add(cursor.parent_task_id);
      cursor = await taskRow(cursor.parent_task_id);
      if (!cursor || cursor.owner_user_id !== parentRow.owner_user_id) {
        return false;
      }
    }
    return false;
  }

  async function resolveGrantedDshSubagent(
    ownerUserId: string,
    grant: { mode: string; instanceIds: string[] },
  ): Promise<{
    config: DshSubagentConfig;
    health: DshPassiveHealthView;
  } | null> {
    if (!coreContext.dshSubagentRunner || !coreContext.getDshSubagentConfig) {
      return null;
    }
    const config = await coreContext.getDshSubagentConfig().catch(() => null);
    if (!config?.enabled) return null;
    if (
      grant.mode === "none" ||
      (grant.mode === "selected" &&
        !grant.instanceIds.includes(BUILTIN_DSH_TARGET_ID))
    ) {
      return null;
    }
    const health: DshPassiveHealthView = coreContext.getDshHealthPassive
      ? await coreContext.getDshHealthPassive(ownerUserId).catch(() => ({
          status: "unavailable" as const,
          nodeVersion: null,
          nodeSupported: false,
          runtimeEntryFound: false,
          running: false,
          checkedAt: null,
        }))
      : {
          status: "standby",
          nodeVersion: null,
          nodeSupported: true,
          runtimeEntryFound: true,
          running: false,
          checkedAt: null,
        };
    if (health.status === "unavailable") return null;
    return { config, health };
  }

  async function deriveParentExecutionContext(input: {
    ownerUserId: string;
    botId: string;
    parentTaskId?: string | null;
    parentRunId?: string | null;
    parentDepth?: number;
    parentAncestors?: readonly CanonicalTargetId[];
    parentMaxDepth?: number | null;
    parentAllowedToolNames?: readonly string[] | null;
    parentInitiator?: AuditInitiator | null;
  }): Promise<{
    parentDepth: number;
    parentAncestors: CanonicalTargetId[];
    parentRunId: string | null;
    parentMaxDepth: number | null;
    parentAllowedToolNames: readonly string[] | null;
    parentInitiator: AuditInitiator | null;
  }> {
    if (input.parentTaskId) {
      const parentRow = await taskRow(input.parentTaskId);
      if (parentRow && parentRow.owner_user_id === input.ownerUserId) {
        const ancestors = await deriveAncestorsFromTaskRow(parentRow);
        const persistedMax =
          typeof parentRow.effective_max_depth === "number"
            ? parentRow.effective_max_depth
            : typeof parentRow.dispatch_intent?.effectiveMaxDepth === "number"
              ? parentRow.dispatch_intent.effectiveMaxDepth
              : null;
        const effectiveParentMax =
          persistedMax !== null &&
          typeof input.parentMaxDepth === "number"
            ? Math.min(persistedMax, input.parentMaxDepth)
            : (persistedMax ?? input.parentMaxDepth ?? null);
        const persistedTools = Array.isArray(
          parentRow.dispatch_intent?.inheritedToolNames,
        )
          ? parentRow.dispatch_intent.inheritedToolNames
          : null;
        const intersectedTools =
          persistedTools && input.parentAllowedToolNames
            ? persistedTools.filter((name) =>
                input.parentAllowedToolNames?.includes(name),
              )
            : (persistedTools ?? input.parentAllowedToolNames ?? null);
        return {
          parentDepth: Math.max(0, Number(parentRow.depth ?? 0)),
          parentAncestors: ancestors,
          parentRunId: parentRow.parent_run_id ?? input.parentRunId ?? null,
          parentMaxDepth: effectiveParentMax,
          parentAllowedToolNames: intersectedTools,
          parentInitiator:
            parentRow.dispatch_intent?.initiator ??
            input.parentInitiator ??
            null,
        };
      }
    }
    const ancestors: CanonicalTargetId[] = [...(input.parentAncestors ?? [])];
    if (
      ancestors.length === 0 &&
      input.parentRunId &&
      coreContext.getPinnedRunTarget
    ) {
      const pinned = await coreContext
        .getPinnedRunTarget(input.parentRunId)
        .catch(() => null);
      if (pinned) ancestors.push(pinned);
    }
    if (ancestors.length === 0 && coreContext.getEffectiveBotCanonicalTarget) {
      const role =
        (await roleForUser(input.ownerUserId).catch(() => null)) ?? "user";
      const effective = await coreContext
        .getEffectiveBotCanonicalTarget(
          { id: input.ownerUserId, role },
          input.botId,
        )
        .catch(() => null);
      if (effective) ancestors.push(effective);
    }
    return {
      parentDepth: Math.max(0, Math.floor(input.parentDepth ?? 0)),
      parentAncestors: ancestors,
      parentRunId: input.parentRunId ?? null,
      parentMaxDepth:
        typeof input.parentMaxDepth === "number" ? input.parentMaxDepth : null,
      parentAllowedToolNames: input.parentAllowedToolNames ?? null,
      parentInitiator: input.parentInitiator ?? null,
    };
  }

  type StartInput = {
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

  /** 在独立私有 DSH child session 中运行 `builtin:dsh` 子代理，零父线程租约占用。 */
  async function startDshSubagent(
    input: StartInput,
  ): Promise<LocalAgentTaskView> {
    const runner = coreContext.dshSubagentRunner;
    if (!runner) {
      throw new LocalAgentError(
        "当前部署尚未启用 DSH 子代理执行器。",
        503,
        "core_dsh_unavailable",
      );
    }
    const dshConfig = coreContext.getDshSubagentConfig
      ? await coreContext.getDshSubagentConfig()
      : {
          enabled: true,
          exposeAsTool: true,
          description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
          maxDepth: 2,
        };
    if (!dshConfig.enabled) {
      throw new LocalAgentError(
        "DSH 子代理开关尚未开启，请在 设置 → 智能体提供方 中启用。",
        403,
        "core_forbidden",
      );
    }
    const grant = await instancesStore.getBotGrant(
      input.ownerUserId,
      input.botId,
    );
    if (
      !input.bypassBotGrant &&
      (grant.mode === "none" ||
        (grant.mode === "selected" &&
          !grant.instanceIds.includes(BUILTIN_DSH_TARGET_ID)))
    ) {
      throw new LocalAgentError(
        "当前机器人未被授权调用 DSH 子代理。可在机器人设置 → 子代理中开启授权。",
        403,
        "core_forbidden",
      );
    }
    const parentCtx = await deriveParentExecutionContext({
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      parentTaskId: input.parentTaskId,
      parentRunId: input.parentRunId,
      parentDepth: input.parentDepth ?? input.depth,
      parentAncestors: input.parentAncestors,
      parentAllowedToolNames: input.parentAllowedToolNames,
      parentInitiator: input.parentInitiator,
    });
    const dshAncestorMaxDepths = [
      grant.maxDepth,
      dshConfig.maxDepth,
      ...(parentCtx.parentMaxDepth !== null ? [parentCtx.parentMaxDepth] : []),
      ...(input.ancestorMaxDepths ?? []),
    ];
    const verdict = runner.validateDelegation({
      ownerUserId: input.ownerUserId,
      parentDepth: parentCtx.parentDepth,
      parentAncestors: parentCtx.parentAncestors,
      allowNestedSubagents: grant.allowNestedSubagents,
      ancestorMaxDepths: dshAncestorMaxDepths,
    });
    if (!verdict.allowed) {
      throw new LocalAgentError(
        verdict.message,
        verdict.reason === "nesting_forbidden" ? 403 : 409,
      );
    }

    const id = randomUUID();
    const title = clip(
      (input.title || input.task).replace(/\s+/g, " ").trim(),
      60,
    );
    const nowIso = new Date().toISOString();
    const dispatchIntent: TaskDispatchIntent = {
      effectiveMaxDepth: verdict.effectiveMaxDepth,
      inheritedToolNames: parentCtx.parentAllowedToolNames
        ? [...parentCtx.parentAllowedToolNames]
        : null,
      initiator: parentCtx.parentInitiator ?? null,
    };

    await runInTx(async (tx) => {
      await assertParentChainActiveTx(tx, {
        parentRunId: parentCtx.parentRunId,
        parentTaskId: input.parentTaskId ?? null,
      });
      await tx.unsafe(
        `INSERT INTO chisabot_local_agent_tasks (
           id, owner_user_id, device_id, device_name, agent_id, bot_name, thread_id,
           agent, instance_id, instance_name, environment_id, parent_task_id, depth, invocation_mode,
           title, task, profile, isolation, network, cwd, status, step,
           execution_role, parent_run_id, core_attempt, ancestor_targets,
           effective_max_depth, dispatch_intent, started_at
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,
           $8,$9,$10,$11,$12,$13,$14,
           $15,$16,$17,$18,$19,$20,$21,$22,
           $23,$24,$25,$26::text::jsonb,
           $27,$28::text::jsonb,$29
         )`,
        [
          id,
          input.ownerUserId,
          "builtin",
          "ChisaBot 内核",
          input.botId,
          input.botName,
          input.threadId,
          "dsh",
          BUILTIN_DSH_TARGET_ID,
          "DSH 执行内核",
          "builtin",
          input.parentTaskId ?? null,
          verdict.childDepth,
          input.invocationMode ?? "wait",
          title,
          input.task,
          input.profile ?? "workspace",
          "none",
          true,
          null,
          "running",
          "正在启动 DSH 子代理",
          "subagent",
          parentCtx.parentRunId,
          null,
          JSON.stringify(verdict.childAncestors),
          verdict.effectiveMaxDepth,
          JSON.stringify(dispatchIntent),
          nowIso,
        ],
      );
    });

    const state = liveOf(id);
    state.step = "正在启动 DSH 子代理";
    pushLine(id, "status", `交给 DSH 执行内核（独立子会话）：${title}`);
    emitTaskStreamEvent(id, {
      type: "started",
      sessionId: null,
      workdir: null,
    });

    void runner
      .execute({
        taskId: id,
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        botName: input.botName,
        parentRunId: parentCtx.parentRunId,
        parentTaskId: input.parentTaskId ?? null,
        parentInitiator: parentCtx.parentInitiator,
        parentAllowedToolNames: parentCtx.parentAllowedToolNames,
        parentDepth: parentCtx.parentDepth,
        parentAncestors: parentCtx.parentAncestors,
        allowNestedSubagents: grant.allowNestedSubagents,
        ancestorMaxDepths: dshAncestorMaxDepths,
        task: input.task,
        title,
        onLine: (kind, text, step) => {
          pushLine(id, kind, text, step);
          if (kind === "text") {
            emitTaskStreamEvent(id, { type: "text", text });
          } else if (kind === "tool") {
            emitTaskStreamEvent(id, { type: "tool", text, step });
          } else {
            emitTaskStreamEvent(id, { type: kind, text, step });
          }
          const latestWaiters = waiters.get(id);
          if (latestWaiters?.size) {
            void taskRow(id).then((cur) => {
              if (cur) notifyTaskWaiters(cur);
            });
          }
        },
      })
      .then(async (outcome) => {
        const succeeded = outcome.ok && outcome.released;
        await finish(
          id,
          succeeded ? "done" : outcome.aborted ? "cancelled" : "failed",
          {
            summary: outcome.summary ? clip(outcome.summary, 8000) : null,
            error:
              outcome.error ??
              (!outcome.released
                ? "DSH 一次性子会话未能确认持久化销毁，已保留回收重试并阻止标记完成。"
                : null),
            sessionId: outcome.sessionId,
            deviceConfirmed: true,
          },
        );
      })
      .catch(async (error) => {
        const message =
          error instanceof DshSubagentError
            ? error.message
            : reasonWithoutStatement(error);
        await finish(id, "failed", {
          error: clip(message || "DSH 子代理执行失败。", 1500),
          deviceConfirmed: true,
        });
      });

    return view(await savedTaskRow(id));
  }

  /**
   * 为外部提供方 Core 回合（`execution_role = 'core'`）派发单次 attempt：
   * 绝不触发 `deliverTurn()`，并通过 `subscribeTaskEvents(taskId)` 向 `ProviderCoreRuntimeAgent` 输出实时流。
   */
  async function dispatchCoreAttempt(
    input: DispatchCoreAttemptInput,
  ): Promise<DispatchCoreAttemptResult> {
    const instanceRow = await instancesStore.getRow(
      input.ownerUserId,
      input.instanceId,
    );
    if (!instanceRow) {
      throw new LocalAgentError(
        "绑定的外部智能体实例不存在。",
        404,
        "core_instance_missing",
      );
    }
    if (!instanceRow.enabled) {
      throw new LocalAgentError(
        `智能体实例「${instanceRow.name}」当前已禁用，请先在设置中启用。`,
        409,
        "core_forbidden",
      );
    }
    if (instanceRow.allow_as_core !== true) {
      throw new LocalAgentError(
        `智能体实例「${instanceRow.name}」尚未开启「作为 Bot 核心」开关。`,
        403,
        "core_forbidden",
      );
    }
    if (
      instanceRow.environment_id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(input.ownerUserId))
    ) {
      throw new LocalAgentError(
        "服务器本机智能体当前只对管理员开放。",
        403,
        "core_forbidden",
      );
    }
    const device = await resolveTargetDevice(
      input.ownerUserId,
      instanceRow.environment_id,
    );
    if (!device) {
      throw new LocalAgentError(
        `智能体「${instanceRow.name}」所属的运行环境不可用。`,
        409,
        "core_offline",
      );
    }
    if (
      device.id !== SERVER_ENVIRONMENT_ID &&
      isMobilePlatform(device.platform)
    ) {
      throw new LocalAgentError(
        "手机不能作为 Bot 核心运行外部智能体。",
        400,
        "core_forbidden",
      );
    }
    if (!isEnvironmentOnline(device.id)) {
      throw new LocalAgentError(
        `「${device.name}」当前离线，无法启动核心引擎。`,
        409,
        "core_offline",
      );
    }
    if (device.paused) {
      throw new LocalAgentError(
        `「${device.name}」已处于紧急停止状态。`,
        409,
        "core_offline",
      );
    }
    if (device.capabilities.shell === "off") {
      throw new LocalAgentError(
        `「${device.name}」已关闭「命令行」能力，请先在设备权限中开启。`,
        403,
        "core_forbidden",
      );
    }

    const settings = await settingsFor(device.id);
    const agent: LocalAgentKind = (
      isAgentDriverKind(instanceRow.driver) ? instanceRow.driver : "custom"
    ) as LocalAgentKind;
    const roots = effectiveRoots(settings, device.allowedRoots);
    const envProfile = effectiveProfile(settings, device);

    // 若调用方传入了入队固绑的 configSnapshot（A#4），在派发边界统一经单一真相源复核实时实例、
    // 权限上限、工作区与解密状态，并严格沿用固绑解析出的 effectiveProfile，杜绝旧指纹运行新配置。
    let profile: AgentProfile;
    if (input.pinnedConfigSnapshot) {
      const envDecryptable =
        await instancesStore.verifyEnvDecryptable(instanceRow);
      const liveSummary = {
        id: instanceRow.id,
        environmentId: instanceRow.environment_id,
        environmentName: device.name,
        environmentOnline: isEnvironmentOnline(device.id),
        driver: agent,
        name: instanceRow.name,
        slug: instanceRow.slug,
        enabled: Boolean(instanceRow.enabled),
        allowAsCore: instanceRow.allow_as_core === true,
        allowAsSubagent: instanceRow.allow_as_subagent !== false,
        config: instanceRow.config ?? {},
        probe: instanceRow.probe ?? null,
      };
      const liveEnvSnapshot: TargetEnvironmentSnapshot = {
        id: device.id,
        name: device.name,
        online: isEnvironmentOnline(device.id),
        paused: device.paused,
        shellCapability: device.capabilities.shell,
        effectiveRoots: roots,
        profile: envProfile,
        platform: device.platform,
      };
      try {
        assertPinnedCoreSnapshotMatchesLive({
          snapshot: input.pinnedConfigSnapshot,
          liveInstance: liveSummary,
          liveEnvironment: liveEnvSnapshot,
          envDecryptable,
        });
      } catch (err) {
        if (err instanceof AgentCoreError) {
          throw new LocalAgentError(err.message, err.status, err.code);
        }
        throw err;
      }
      const pinnedProfile = input.pinnedConfigSnapshot.effectiveProfile;
      if (pinnedProfile && isAgentProfile(pinnedProfile)) {
        profile = pinnedProfile;
      } else {
        profile = narrowerProfile(
          envProfile,
          input.profileOverride ?? undefined,
        );
        if (instanceRow.config?.maxProfile) {
          profile = narrowerProfile(profile, instanceRow.config.maxProfile);
        }
      }
    } else {
      profile = narrowerProfile(envProfile, input.profileOverride ?? undefined);
      if (instanceRow.config?.maxProfile) {
        profile = narrowerProfile(profile, instanceRow.config.maxProfile);
      }
    }
    const sandboxes = settings.detected?.sandboxes ?? {};
    let isolation = instanceRow.config?.defaultIsolation ?? settings.isolation;
    if (
      !instanceRow.config?.defaultIsolation &&
      isolation === "worktree" &&
      settings.detected &&
      sandboxes.worktree !== true
    ) {
      isolation = "copy";
    }
    const network = settings.network;
    const cwd =
      input.pinnedConfigSnapshot?.workspaceRoot?.trim() ||
      input.cwd?.trim() ||
      roots[0] ||
      null;
    if (!cwd) {
      throw new LocalAgentError(
        `运行环境「${device.name}」尚未授权工作区文件夹。`,
        409,
        "core_workspace_required",
      );
    }
    if (profile !== "full" && !isInsideRoots(cwd, roots, device.platform)) {
      throw new LocalAgentError(
        `工作目录不在「${device.name}」允许的工作区范围内。`,
        409,
        "core_workspace_required",
      );
    }
    const [deviceActive, userActive] = await Promise.all([
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE device_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [device.id],
      ),
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [input.ownerUserId],
      ),
    ]);
    if ((deviceActive[0]?.n ?? 0) >= PER_DEVICE_ACTIVE) {
      throw new LocalAgentError(
        `「${device.name}」上已经有 ${PER_DEVICE_ACTIVE} 个任务在运行，请稍后重试。`,
        409,
        "core_offline",
      );
    }
    if ((userActive[0]?.n ?? 0) >= PER_USER_ACTIVE) {
      throw new LocalAgentError(
        `当前已有 ${PER_USER_ACTIVE} 个任务在运行，请稍后重试。`,
        409,
        "core_offline",
      );
    }

    let runtimeInstance: RuntimeInstanceSpec;
    try {
      runtimeInstance = await instancesStore.toRuntimeSpec(instanceRow);
    } catch (err) {
      if (err instanceof AgentInstanceConfigCorruptError) {
        throw new LocalAgentError(err.message, 409, "core_config_corrupt");
      }
      throw err;
    }

    const grant = await instancesStore.getBotGrant(
      input.ownerUserId,
      input.botId,
    );
    const taskId = randomUUID();
    const title = clip(
      (input.title || input.prompt).replace(/\s+/g, " ").trim(),
      60,
    );
    const sandboxed = ISOLATION_INFO[isolation].sandbox;
    const disposable = ISOLATION_INFO[isolation].disposable;
    const skipPermissions = profile === "full" || sandboxed || disposable;

    const effectiveTimeoutMs = input.timeoutMs ?? timeoutMs;
    const coreDispatchIntent: TaskDispatchIntent = {
      resumeSessionId: input.resumeSessionId ?? null,
      strictResume: input.strictResume === true,
      timeoutMs: effectiveTimeoutMs,
      effectiveMaxDepth: grant.maxDepth,
      hasStrictResumeEvidence: true,
      frozenInstance: buildFrozenInstanceSnapshot(instanceRow),
      expectedConfigFingerprint:
        input.pinnedConfigSnapshot?.configFingerprint ?? null,
    };

    // 与父核心绑定在同一事务串行化接纳，并原子持久化 session_id / strict_resume / dispatch_intent，
    // 既杜绝停止竞态滑过派发，也保证重启 recover() 完整重放严格续接意图。
    await runInTx(async (tx) => {
      await assertParentChainActiveTx(tx, {
        parentRunId: input.runId,
        expectedAttempt: input.attempt,
      });
      await tx.unsafe(
        `INSERT INTO chisabot_local_agent_tasks (
           id, owner_user_id, device_id, device_name, agent_id, bot_name, thread_id,
           agent, instance_id, instance_name, environment_id, parent_task_id, depth, invocation_mode,
           title, task, profile, isolation, network, cwd, status, step,
           execution_role, parent_run_id, core_attempt, ancestor_targets,
           session_id, strict_resume, effective_max_depth, dispatch_intent
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,
           $8,$9,$10,$11,$12,$13,$14,
           $15,$16,$17,$18,$19,$20,$21,$22,
           $23,$24,$25,$26::text::jsonb,
           $27,$28,$29,$30::text::jsonb
         )`,
        [
          taskId,
          input.ownerUserId,
          device.id,
          device.name,
          input.botId,
          input.botName,
          input.threadId,
          agent,
          instanceRow.id,
          instanceRow.name,
          device.id,
          null,
          0,
          "direct",
          title,
          input.prompt,
          profile,
          isolation,
          network,
          cwd,
          "starting",
          "正在启动核心引擎",
          "core",
          input.runId,
          input.attempt,
          JSON.stringify(input.ancestors),
          input.resumeSessionId ?? null,
          input.strictResume === true,
          grant.maxDepth,
          JSON.stringify(coreDispatchIntent),
        ],
      );
    });

    const state = liveOf(taskId);
    state.step = "正在启动核心引擎";
    if (input.resumeSessionId) state.sessionId = input.resumeSessionId;

    const wireMessage: LocalAgentRunMessage & {
      sessionId?: string | null;
      strictResume?: boolean;
    } = {
      type: "agent_run",
      taskId,
      agent,
      prompt: input.prompt,
      cwd,
      profile,
      isolation,
      network,
      roots,
      skipPermissions,
      builtinModel: settings.builtinModel,
      containerImage: settings.containerImage,
      timeoutMs: effectiveTimeoutMs,
      instance: runtimeInstance,
      ...(input.resumeSessionId ? { sessionId: input.resumeSessionId } : {}),
      ...(input.strictResume ? { strictResume: true } : {}),
      subagentBridge: {
        enabled: grant.allowNestedSubagents && grant.maxDepth >= 1,
        depth: 0,
        maxDepth: grant.maxDepth,
      },
    };

    const row = await savedTaskRow(taskId);
    void dispatchQueued(row, wireMessage).catch((error) => {
      console.warn(
        "core attempt dispatch failed",
        reasonWithoutStatement(error),
      );
      void finish(taskId, "failed", { error: "外部核心派发失败。" });
    });

    return {
      taskId,
      deviceId: device.id,
      environmentId: device.id,
      instanceName: instanceRow.name,
      driver: agent,
      cwd,
      profile,
    };
  }

  /**
   * 停止单个核心 attempt：先发送 `agent_stop` 并等待设备确认退出（上限 graceMs）；
   * 若超宽限未获确认，则保持底层 `capacity_active` 占用并以 `unknownRemoteState: true` 返回，
   * 供对话侧按既有 finalizer 有界收尾并隔离会话缓存。
   */
  async function stopAttempt(input: {
    ownerUserId: string;
    taskId: string;
    reason?: string;
    graceMs?: number;
  }): Promise<StopCoreAttemptResult> {
    const row = await taskRow(input.taskId);
    if (!row || row.owner_user_id !== input.ownerUserId) {
      return {
        confirmed: true,
        unknownRemoteState: false,
        status: "cancelled",
      };
    }

    const stopOutcome = await withTaskControlLock(row.id, async () => {
      const state = live.get(row.id);
      if (state?.approvalId) hub.decide(state.approvalId, false, "system");
      // 先按全局统一锁序（pin -> parentTask -> task）在同一事务落盘 stopping、清空挂起追问，
      // 并在持锁期间同步发送取消/停止指令，彻底阻止 answerPendingInput 在提交与发包之间插入，
      // 且在持久化 stopping 后再级联扫描中止后代任务，消除并发子任务接纳竞态。
      const txResult = await runInTx(async (tx) => {
        const { pin, task: lockedTask } = await lockExecutionChainTx(tx, {
          parentRunId: row.parent_run_id ?? null,
          parentTaskId: row.parent_task_id ?? null,
          taskId: row.id,
        });
        if (lockedTask?.execution_role === "core" && pin) {
          if (!isPinStoppedOrTerminal(pin.state)) {
            await tx.unsafe(
              `UPDATE chisabot_run_core_bindings
               SET state = 'stopping', updated_at = now()
               WHERE run_id = $1 AND attempt = $2 AND state IN ('admitted','running','awaiting_input')`,
              [pin.run_id, pin.attempt],
            );
          }
        }
        if (!lockedTask || !ACTIVE_LOCAL_TASK.includes(lockedTask.status)) {
          if (lockedTask?.capacity_active) {
            sendToEnvironment(lockedTask.device_id, {
              type: "agent_stop",
              taskId: lockedTask.id,
            });
          }
          return {
            alreadyTerminal: true as const,
            status: (lockedTask?.status ?? row.status) as LocalAgentTaskStatus,
            capacityActive: Boolean(lockedTask?.capacity_active),
          };
        }
        const pendingBefore =
          lockedTask.pending_input ?? state?.pendingInput ?? null;
        if (lockedTask.pending_input || lockedTask.status === "needs_input") {
          await tx.unsafe(
            `UPDATE chisabot_local_agent_tasks
             SET pending_input = NULL, pending_input_request_id = NULL,
                 status = CASE WHEN status = 'needs_input' THEN 'running' ELSE status END,
                 updated_at = now()
             WHERE id = $1`,
            [row.id],
          );
        }
        if (pendingBefore) {
          sendToEnvironment(lockedTask.device_id, {
            type: "agent_user_input_result",
            taskId: row.id,
            reqId: pendingBefore.reqId,
            cancelled: true,
            reason: input.reason ?? "用户已停止这一轮。",
          });
        }
        sendToEnvironment(lockedTask.device_id, {
          type: "agent_stop",
          taskId: row.id,
        });
        return {
          alreadyTerminal: false as const,
          status: lockedTask.status,
          capacityActive: Boolean(lockedTask.capacity_active),
        };
      });
      if (state) state.pendingInput = null;
      return txResult;
    });

    // stopping 已持久化落库，此时再级联收敛全部活跃后代任务，确保扫描窗口后绝无新子任务滑入。
    await stopChildrenForParentTask(row.id).catch(() => 0);
    if (row.parent_run_id) {
      await stopChildrenForParentRun(row.parent_run_id).catch(() => 0);
    }

    if (stopOutcome.alreadyTerminal) {
      return {
        confirmed: !stopOutcome.capacityActive,
        unknownRemoteState: stopOutcome.capacityActive,
        status: stopOutcome.status,
      };
    }

    const state = live.get(row.id);
    const graceMs = Math.max(100, Math.min(10_000, input.graceMs ?? 2_500));
    const confirmed = await new Promise<boolean>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let unsubscribe: (() => void) | undefined;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        const unsub = unsubscribe;
        unsubscribe = undefined;
        unsub?.();
        resolve(ok);
      };
      unsubscribe = subscribeTaskEvents(row.id, {
        afterSeq: 0,
        onEvent: (ev) => {
          if (ev.type === "terminal") {
            done(ev.deviceConfirmed === true);
          }
        },
      });
      if (settled) {
        const unsub = unsubscribe;
        unsubscribe = undefined;
        unsub?.();
        return;
      }
      timer = setTimeout(() => done(false), graceMs);
      timer.unref?.();
    });

    const latest = await taskRow(row.id);
    if (latest && !ACTIVE_LOCAL_TASK.includes(latest.status)) {
      return {
        confirmed: confirmed || !latest.capacity_active,
        unknownRemoteState: latest.capacity_active,
        status: latest.status,
      };
    }

    if (state) state.unknownRemoteState = true;
    await stopChildrenForParentTask(row.id).catch(() => 0);
    await finish(row.id, "cancelled", {
      error: input.reason ?? "用户已停止这一轮。",
      deviceConfirmed: false,
      requestDeviceStop: row.device_id,
    });
    return {
      confirmed: false,
      unknownRemoteState: true,
      status: "cancelled",
    };
  }

  /** 级联中止归属同一 `parentRunId` 的全部活跃子代理任务（含 DSH 子会话与设备任务）。 */
  async function stopChildrenForParentRun(
    parentRunId: string,
  ): Promise<number> {
    if (!parentRunId) return 0;
    let stoppedCount =
      coreContext.dshSubagentRunner?.stopByParentRun(parentRunId) ?? 0;
    const rows = await sql
      .unsafe<TaskRow[]>(
        `SELECT * FROM chisabot_local_agent_tasks
         WHERE parent_run_id = $1
           AND execution_role = 'subagent'
           AND status IN ('pending_approval','starting','running','needs_input')`,
        [parentRunId],
      )
      .catch(() => []);
    for (const child of rows) {
      await stop(child.owner_user_id, child.id, "bot").catch(() => {});
      stoppedCount++;
    }
    return stoppedCount;
  }

  /** 级联中止指定父任务派生的所有活跃子任务。 */
  async function stopChildrenForParentTask(
    parentTaskId: string,
  ): Promise<number> {
    if (!parentTaskId) return 0;
    let stoppedCount =
      coreContext.dshSubagentRunner?.stopByParentTask(parentTaskId) ?? 0;
    const rows = await sql
      .unsafe<TaskRow[]>(
        `SELECT * FROM chisabot_local_agent_tasks
         WHERE parent_task_id = $1
           AND status IN ('pending_approval','starting','running','needs_input')`,
        [parentTaskId],
      )
      .catch(() => []);
    for (const child of rows) {
      await stop(child.owner_user_id, child.id, "bot").catch(() => {});
      stoppedCount++;
    }
    return stoppedCount;
  }

  /** 交一个任务给宿主上的 agent。返回任务（启动在后台继续：审批 → 发给宿主）。被拒绝时抛 LocalAgentError。 */
  async function start(input: StartInput): Promise<LocalAgentTaskView> {
    if (isDshSubagentRef(input.instance)) {
      return startDshSubagent(input);
    }

    let instanceRow: InstanceRow | null = null;
    let device: DeviceRecord;
    let derivedParentDepth = Math.max(
      0,
      Math.floor(input.parentDepth ?? input.depth ?? 0),
    );
    let derivedParentAncestors: CanonicalTargetId[] = [
      ...(input.parentAncestors ?? []),
    ];
    let derivedParentRunId = input.parentRunId ?? null;
    let derivedParentMaxDepth: number | null = null;
    let derivedEffectiveMaxDepth: number | null = null;

    if (input.instance?.trim()) {
      instanceRow = await instancesStore.resolveInstanceRow(
        input.ownerUserId,
        input.instance,
        input.device,
      );
      if (!instanceRow) {
        throw new LocalAgentError(
          `找不到智能体实例「${input.instance}」。请在 设置 → 智能体提供方 中添加或检查标识。`,
          404,
        );
      }
      if (!instanceRow.enabled) {
        throw new LocalAgentError(
          `智能体实例「${instanceRow.name}」当前已禁用，请先在 设置 → 智能体提供方 中启用。`,
          400,
        );
      }
      if (instanceRow.allow_as_subagent === false) {
        throw new LocalAgentError(
          `智能体实例「${instanceRow.name}」未开启「作为派任务子代理」开关。`,
          403,
        );
      }
      const grant = await instancesStore.getBotGrant(
        input.ownerUserId,
        input.botId,
      );
      if (
        !input.bypassBotGrant &&
        (grant.mode === "none" ||
          (grant.mode === "selected" &&
            !grant.instanceIds.includes(instanceRow.id)))
      ) {
        throw new LocalAgentError(
          `当前机器人未被授权调用子代理「${instanceRow.name}」。可在机器人设置 → 子代理中开启授权。`,
          403,
        );
      }
      const parentCtx = await deriveParentExecutionContext({
        ownerUserId: input.ownerUserId,
        botId: input.botId,
        parentTaskId: input.parentTaskId,
        parentRunId: input.parentRunId,
        parentDepth: input.parentDepth ?? input.depth,
        parentAncestors: input.parentAncestors,
        parentAllowedToolNames: input.parentAllowedToolNames,
        parentInitiator: input.parentInitiator,
      });
      derivedParentDepth = parentCtx.parentDepth;
      derivedParentAncestors = parentCtx.parentAncestors;
      derivedParentRunId = parentCtx.parentRunId;
      derivedParentMaxDepth = parentCtx.parentMaxDepth;
      const ancestorMaxDepths = [
        grant.maxDepth,
        ...(derivedParentMaxDepth !== null ? [derivedParentMaxDepth] : []),
        ...(input.ancestorMaxDepths ?? []),
      ];
      const delegation = decideSubagentDelegation({
        parentDepth: derivedParentDepth,
        parentAncestors: derivedParentAncestors,
        targetCanonicalId: `instance:${instanceRow.id}`,
        allowNestedSubagents: grant.allowNestedSubagents,
        ancestorMaxDepths,
        capacityAvailable: true,
      });
      if (!delegation.allowed) {
        throw new LocalAgentError(
          delegation.message,
          delegation.reason === "nesting_forbidden" ? 403 : 409,
        );
      }
      derivedParentDepth = delegation.childDepth;
      derivedParentAncestors = delegation.childAncestors;
      derivedEffectiveMaxDepth = delegation.effectiveMaxDepth;
      const target = await resolveTargetDevice(
        input.ownerUserId,
        instanceRow.environment_id,
      );
      if (!target) {
        throw new LocalAgentError(
          `智能体「${instanceRow.name}」所属的运行环境不可用。`,
          404,
        );
      }
      device = target;
    } else {
      const picked = await resolveDevice(
        deviceStore,
        input.ownerUserId,
        input.device,
        (id) => hub.isOnline(id),
      );
      if (typeof picked === "string") throw new LocalAgentError(picked);
      device = picked;
    }
    const depth = derivedParentDepth;

    if (
      device.id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(input.ownerUserId))
    )
      throw new LocalAgentError("服务器本机智能体当前只对管理员开放。", 403);
    if (
      device.id !== SERVER_ENVIRONMENT_ID &&
      isMobilePlatform(device.platform)
    )
      throw new LocalAgentError("手机不能运行本地 agent。");
    if (!isEnvironmentOnline(device.id))
      throw new LocalAgentError(`「${device.name}」现在离线。`);
    if (device.paused)
      throw new LocalAgentError(`「${device.name}」已紧急停止。`);
    if (device.capabilities.shell === "off")
      throw new LocalAgentError(
        `「${device.name}」的「命令行」能力是关闭的，本地 agent 要运行程序，需要先在 设置 → 设备 → 权限 把它设为「询问」或「允许」。`,
      );
    const settings = await settingsFor(device.id);
    const agent: LocalAgentKind = instanceRow
      ? ((isAgentDriverKind(instanceRow.driver)
          ? instanceRow.driver
          : "custom") as LocalAgentKind)
      : (input.agent ?? settings.defaultAgent);
    const detected = settings.detected?.agents ?? [];
    if (
      !instanceRow &&
      agent !== "builtin" &&
      settings.detected &&
      !detected.some((a) => a.kind === agent)
    ) {
      const have = detected
        .map((a) => LOCAL_AGENT_INFO[a.kind]?.label ?? a.kind)
        .join("、");
      throw new LocalAgentError(
        `「${device.name}」上没有检测到 ${LOCAL_AGENT_INFO[agent].label}。已安装：${have || "只有 ChisaBot 内置"}。`,
      );
    }
    let profile = narrowerProfile(
      effectiveProfile(settings, device),
      input.profile,
    );
    if (instanceRow?.config?.maxProfile) {
      profile = narrowerProfile(profile, instanceRow.config.maxProfile);
    }
    const sandboxes = settings.detected?.sandboxes ?? {};
    let isolation =
      input.isolation ??
      instanceRow?.config?.defaultIsolation ??
      settings.isolation;
    if (
      instanceRow &&
      !input.isolation &&
      !instanceRow.config?.defaultIsolation &&
      isolation === "worktree" &&
      settings.detected &&
      sandboxes.worktree !== true
    ) {
      isolation = "copy";
    }
    const network =
      input.network === undefined
        ? settings.network
        : input.network && settings.network;
    const roots = effectiveRoots(settings, device.allowedRoots);
    const cwd = input.cwd?.trim() || roots[0] || null;
    if (!cwd)
      throw new LocalAgentError(
        device.id === SERVER_ENVIRONMENT_ID
          ? "「服务器本机」还没有配置受控工作区文件夹。请管理员在 设置 → 智能体提供方 顶部设置服务器工作区路径（或配置 CHISABOT_SERVER_AGENT_ROOTS）。"
          : `「${device.name}」还没有工作区文件夹。请在 设置 → 设备 → 本地 agent（或 权限 → 允许的文件夹）里选一个，或者告诉我具体在哪个文件夹做。`,
      );
    if (profile !== "full" && !isInsideRoots(cwd, roots, device.platform))
      throw new LocalAgentError(
        `「${cwd}」不在「${device.name}」允许的工作区文件夹里（${roots.join("、") || "还没有"}）。可以换一个文件夹，或者在设置里加上它。`,
      );
    if (
      isolation !== "none" &&
      isolation !== "copy" &&
      settings.detected &&
      sandboxes[isolation] !== true
    )
      throw new LocalAgentError(
        `「${device.name}」上不能用「${ISOLATION_INFO[isolation].label}」。可用：${ISOLATIONS.filter(
          (i) => i === "none" || i === "copy" || sandboxes[i],
        )
          .map((i) => ISOLATION_INFO[i].label)
          .join("、")}。`,
      );
    if (
      (isolation === "docker" || isolation === "podman") &&
      agent !== "builtin"
    )
      throw new LocalAgentError(
        "容器隔离只给 ChisaBot 内置 agent 用（命令行 agent 要用它自己的登录，在容器里拿不到）。可以改用 worktree / 临时副本 / bubblewrap。",
      );
    const supportsReadOnly =
      AGENT_DRIVER_SPECS[agent as AgentDriverKind]?.fields.supportsReadOnly ??
      (agent === "builtin" || agent === "claude" || agent === "codex");
    if (isolation === "none" && profile === "readonly" && !supportsReadOnly)
      throw new LocalAgentError(
        `${instanceRow?.name ?? LOCAL_AGENT_INFO[agent].label} 没有直接只读模式。请用 Claude Code、Codex、ACP 提供方或内置 agent，或者在一次性副本（worktree / copy）里做。`,
      );
    if (!network && agent !== "builtin")
      throw new LocalAgentError(
        `${instanceRow?.name ?? LOCAL_AGENT_INFO[agent].label} 要联网访问它自己的模型服务，断网时只能用 ChisaBot 内置 agent（配合电脑上的本地模型）。`,
      );
    if (
      !network &&
      agent === "builtin" &&
      settings.builtinModel.kind === "server" &&
      isolation !== "docker" &&
      isolation !== "podman" &&
      isolation !== "bwrap" &&
      isolation !== "sandbox-exec"
    )
      throw new LocalAgentError(
        "「断网」要靠系统级沙盒（bubblewrap / macOS 沙盒 / Docker）才能真正做到；这台电脑当前的隔离方式做不到断网。",
      );
    const sandboxed = ISOLATION_INFO[isolation].sandbox;
    const disposable = ISOLATION_INFO[isolation].disposable;
    if (
      agent !== "builtin" &&
      agent !== "claude" &&
      agent !== "codex" &&
      agent !== "acp" &&
      agent !== "antigravity" &&
      profile !== "full" &&
      !sandboxed &&
      !disposable
    )
      throw new LocalAgentError(
        `${instanceRow?.name ?? LOCAL_AGENT_INFO[agent].label} 没有逐条确认，只在「完全访问」档位、一次性副本或系统级沙盒里使用。`,
      );
    const nestedBonus = input.parentTaskId ? Math.min(depth, 5) : 0;
    const [deviceActive, userActive] = await Promise.all([
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE device_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [device.id],
      ),
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [input.ownerUserId],
      ),
    ]);
    if ((deviceActive[0]?.n ?? 0) >= PER_DEVICE_ACTIVE + nestedBonus)
      throw new LocalAgentError(
        `「${device.name}」上已经有 ${PER_DEVICE_ACTIVE} 个本地 agent 任务在跑，等一个结束再交新的。`,
        409,
      );
    if ((userActive[0]?.n ?? 0) >= PER_USER_ACTIVE + nestedBonus)
      throw new LocalAgentError(
        `已经有 ${PER_USER_ACTIVE} 个本地 agent 任务在跑。`,
        409,
      );

    const id = randomUUID();
    const title = clip(
      (input.title || input.task).replace(/\s+/g, " ").trim(),
      60,
    );
    const skipPermissions =
      profile === "full" || sandboxed || Boolean(instanceRow && disposable);
    // 旧版裸调用保持非 full 必先弹确认卡；已配置的提供方实例在授权工作区与隔离沙盒内默认直接启动，除非实例显式开启 requireStartApproval。
    const needsApproval = instanceRow
      ? profile !== "full" && instanceRow.config?.requireStartApproval === true
      : profile !== "full";

    const displayLabel = instanceRow?.name ?? LOCAL_AGENT_INFO[agent].label;
    const grant = await instancesStore.getBotGrant(
      input.ownerUserId,
      input.botId,
    );
    const runtimeInstance: RuntimeInstanceSpec | undefined = instanceRow
      ? await instancesStore.toRuntimeSpec(instanceRow)
      : undefined;
    const effectiveMaxDepth =
      derivedEffectiveMaxDepth ??
      Math.min(
        grant.maxDepth,
        ...(derivedParentMaxDepth !== null ? [derivedParentMaxDepth] : []),
        ...(input.ancestorMaxDepths ?? []),
      );
    const subagentBridge = {
      enabled: grant.allowNestedSubagents && depth < effectiveMaxDepth,
      depth,
      maxDepth: effectiveMaxDepth,
    };
    const subagentDispatchIntent: TaskDispatchIntent = {
      effectiveMaxDepth,
      timeoutMs,
      inheritedToolNames: input.parentAllowedToolNames
        ? [...input.parentAllowedToolNames]
        : null,
      initiator: input.parentInitiator ?? null,
      hasStrictResumeEvidence: true,
      frozenInstance: instanceRow
        ? buildFrozenInstanceSnapshot(instanceRow)
        : null,
    };

    await runInTx(async (tx) => {
      if (derivedParentRunId || input.parentTaskId) {
        await assertParentChainActiveTx(tx, {
          parentRunId: derivedParentRunId,
          parentTaskId: input.parentTaskId ?? null,
        });
      }
      await tx.unsafe(
        `INSERT INTO chisabot_local_agent_tasks (
           id, owner_user_id, device_id, device_name, agent_id, bot_name, thread_id,
           agent, instance_id, instance_name, environment_id, parent_task_id, depth, invocation_mode,
           title, task, profile, isolation, network, cwd, status, step,
           execution_role, parent_run_id, core_attempt, ancestor_targets,
           effective_max_depth, dispatch_intent
         ) VALUES (
           $1,$2,$3,$4,$5,$6,$7,
           $8,$9,$10,$11,$12,$13,$14,
           $15,$16,$17,$18,$19,$20,$21,$22,
           $23,$24,$25,$26::text::jsonb,
           $27,$28::text::jsonb
         )`,
        [
          id,
          input.ownerUserId,
          device.id,
          device.name,
          input.botId,
          input.botName,
          input.threadId,
          agent,
          instanceRow?.id ?? null,
          instanceRow?.name ?? null,
          device.id,
          input.parentTaskId ?? null,
          depth,
          input.invocationMode ?? null,
          title,
          input.task,
          profile,
          isolation,
          network,
          cwd,
          needsApproval ? "pending_approval" : "starting",
          needsApproval ? "等待你批准" : "等待后台执行位",
          "subagent",
          derivedParentRunId,
          null,
          JSON.stringify(derivedParentAncestors),
          effectiveMaxDepth,
          JSON.stringify(subagentDispatchIntent),
        ],
      );
    });
    const state = liveOf(id);
    state.step = needsApproval ? "等待你批准" : "等待后台执行位";
    pushLine(
      id,
      "status",
      `交给「${device.name}」上的 ${displayLabel}：${profileLine({ profile, isolation, network })}，文件夹 ${cwd}`,
    );
    await deviceStore
      .audit({
        deviceId: device.id,
        ownerUserId: device.ownerUserId,
        actorType: "bot",
        actorId: input.botId,
        actorName: input.botName,
        action: "local_agent_task",
        summary: clip(
          `交给 ${displayLabel}：${title}（${profileLine({ profile, isolation, network })}，${cwd}）`,
          400,
        ),
        outcome: "succeeded",
        detail: null,
        durationMs: null,
      })
      .catch(() => {});

    const run: LocalAgentRunMessage = {
      type: "agent_run",
      taskId: id,
      agent,
      prompt: input.task,
      cwd,
      profile,
      isolation,
      network,
      roots,
      skipPermissions,
      builtinModel: settings.builtinModel,
      containerImage: settings.containerImage,
      timeoutMs,
      ...(runtimeInstance ? { instance: runtimeInstance } : {}),
      subagentBridge,
    };
    void (async () => {
      if (needsApproval) {
        const summary = clip(
          `用 ${displayLabel} 做：${title}（${profileLine({ profile, isolation, network })}，文件夹 ${cwd}${skipPermissions && agent !== "builtin" ? "，agent 跳过它自己的逐条确认" : ""}）`,
          400,
        );
        const decision = await hub.requestUserApproval(
          device,
          {
            bot: { id: input.botId, name: input.botName },
            operation: "shell",
            summary,
          },
          (approvalId) => {
            state.approvalId = approvalId;
            state.approvalSummary = summary;
          },
        );
        state.approvalId = null;
        state.approvalSummary = null;
        if (!decision.approved) {
          await finish(id, "cancelled", {
            error:
              decision.by === "expired"
                ? "2 分钟内没有人批准，任务没有开始。"
                : "你没有批准这个任务，它没有开始。",
          });
          return;
        }
        const fresh = await resolveTargetDevice(input.ownerUserId, device.id);
        if (
          !fresh ||
          fresh.paused ||
          fresh.revoked ||
          !isEnvironmentOnline(device.id)
        ) {
          await finish(id, "failed", {
            error: "批准期间电脑停止、离线或被撤销，任务没有开始。",
          });
          return;
        }
        const approved = await sql.unsafe(
          "UPDATE chisabot_local_agent_tasks SET status='starting',step='等待后台执行位',updated_at=now() WHERE id=$1 AND status='pending_approval' AND NOT capacity_active RETURNING id",
          [id],
        );
        if (!approved.length) return;
        state.step = "正在发给电脑";
        pushLine(id, "approval", "已批准");
      }
      await dispatchQueued(await savedTaskRow(id), run);
    })().catch((error) => {
      console.warn("local agent start failed", error);
      void finish(id, "failed", { error: "启动失败。" });
    });
    return view(await savedTaskRow(id));
  }

  /**
   * 运行子代理任务，支持 `mode: "wait"`（阻塞等待结果直接返回当前回合，不触发二次收件箱回流）
   * 与 `mode: "async"`（立即返回任务卡片，结束后经收件箱回流）。
   */
  async function runSubagent(
    input: StartInput & {
      mode?: "wait" | "async";
      waitTimeoutMs?: number;
    },
  ): Promise<{ task: LocalAgentTaskView; timedOut: boolean }> {
    const mode = input.mode === "wait" ? "wait" : "async";
    const initial = await start({
      ...input,
      invocationMode: input.invocationMode ?? mode,
    });
    if (
      mode !== "wait" ||
      initial.status === "pending_approval" ||
      !ACTIVE_LOCAL_TASK.includes(initial.status)
    ) {
      return { task: initial, timedOut: false };
    }

    const maxWait = Math.min(
      timeoutMs,
      Math.max(1000, input.waitTimeoutMs ?? 180_000),
    );
    return new Promise<{ task: LocalAgentTaskView; timedOut: boolean }>(
      (resolve) => {
        let settled = false;
        const cleanup = () => {
          const set = waiters.get(initial.id);
          if (set) {
            set.delete(onUpdate);
            if (set.size === 0) waiters.delete(initial.id);
          }
          clearTimeout(timer);
        };
        const onUpdate = (updated: TaskRow) => {
          if (settled) return;
          if (!ACTIVE_LOCAL_TASK.includes(updated.status)) {
            settled = true;
            deliveredInline.add(initial.id);
            cleanup();
            resolve({ task: view(updated), timedOut: false });
          } else if (
            updated.status === "pending_approval" ||
            updated.status === "needs_input"
          ) {
            settled = true;
            cleanup();
            resolve({ task: view(updated), timedOut: false });
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          void savedTaskRow(initial.id)
            .then((cur) => resolve({ task: view(cur), timedOut: true }))
            .catch(() => resolve({ task: initial, timedOut: true }));
        }, maxWait);
        timer.unref?.();

        let set = waiters.get(initial.id);
        if (!set) {
          set = new Set();
          waiters.set(initial.id, set);
        }
        set.add(onUpdate);

        // 二次检查，防止在注册监听前任务已极速完成
        void taskRow(initial.id).then((latest) => {
          if (latest) onUpdate(latest);
        });
      },
    );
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
            await failRecovery("服务器本机智能体授权已收回，原排队任务没有发出。");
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
        const { pin, parentTask, task: current } = await lockExecutionChainTx(
          tx,
          {
            parentRunId: row.parent_run_id ?? null,
            parentTaskId: row.parent_task_id ?? null,
            taskId: row.id,
          },
        );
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

  /**
   * 回答运行中本机 Coding Agent / 外部 Core 发出的结构化追问（needs_input 双向通道）。
   * 强制执行一次性原子 CAS `(task_id, attempt, request_id, owner_user_id)`，先落库清状态再发往节点，
   * 且严禁将用户答案明文写入 task transcript。
   */
  async function answerPendingInput(
    actorId: string,
    id: string,
    rawAnswers: Record<string, string[] | string>,
    answerOptions?: { requestId?: string; attempt?: number },
  ): Promise<LocalAgentTaskView> {
    const row = await owned(actorId, id);
    if (
      row.device_id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(actorId))
    )
      throw new LocalAgentError("服务器本机智能体当前只对管理员开放。", 403);
    const incomingRequestId = answerOptions?.requestId?.trim() ?? "";
    if (!incomingRequestId) {
      throw new LocalAgentError(
        "追问提交缺少请求标识 requestId，请刷新卡片后重试。",
        400,
      );
    }
    const state = liveOf(id);
    if (!isEnvironmentOnline(row.device_id)) {
      throw new LocalAgentError(
        `「${row.device_name}」现在离线，暂时无法把答复送达给挂起的本地 agent。`,
        409,
      );
    }

    class DeviceOfflineDuringAnswerSendError extends Error {}

    // 一次性原子 CAS + 同步发包：经单任务控制锁与全局统一行锁序（pin -> parentTask -> task）
    // 与 Stop 严格串行化，在释放行锁前完成持久化消费并同步送达设备，彻底杜绝 Stop 插入提交与发包间隙。
    let txResult: {
      updatedRow: TaskRow;
      normalized: Record<string, string[]>;
      pendingReqId: string;
    };
    try {
      txResult = await withTaskControlLock(id, () =>
        runInTx(async (tx) => {
          const { pin, parentTask, task: lockedRow } =
            await lockExecutionChainTx(tx, {
              parentRunId: row.parent_run_id ?? null,
              parentTaskId: row.parent_task_id ?? null,
              taskId: id,
            });
          if (!lockedRow || lockedRow.owner_user_id !== actorId) {
            throw new LocalAgentError("没有这个任务。", 404);
          }
          if (
            (lockedRow.parent_run_id ?? null) !== (row.parent_run_id ?? null)
          ) {
            throw new LocalAgentError(
              "任务所属回合绑定已变更，请刷新后重试。",
              409,
            );
          }
          const lockedPending =
            lockedRow.pending_input ?? state.pendingInput ?? null;
          if (lockedRow.status !== "needs_input" || !lockedPending) {
            throw new LocalAgentError("当前任务没有待回答的追问。", 409);
          }

          let actualRunPhase: CoreRunPhase = "awaiting_input";
          if (pin) {
            const blocked =
              lockedRow.execution_role === "core"
                ? isPinStoppedOrTerminal(pin.state)
                : isPinAbortedOrStopping(pin.state);
            if (blocked) {
              actualRunPhase = pin.state;
            } else if (
              lockedRow.execution_role === "core" &&
              pin.state !== "awaiting_input" &&
              pin.state !== "running"
            ) {
              actualRunPhase = pin.state;
            }
          }
          if (lockedRow.parent_task_id) {
            if (
              !parentTask ||
              parentTask.status === "cancelled" ||
              parentTask.status === "failed"
            ) {
              actualRunPhase = "stopping";
            }
          }

          const activeAttempt =
            lockedRow.execution_role === "core"
              ? pin
                ? Number(pin.attempt)
                : lockedRow.core_attempt !== null &&
                    lockedRow.core_attempt !== undefined
                  ? Number(lockedRow.core_attempt)
                  : 1
              : typeof lockedPending.attempt === "number"
                ? lockedPending.attempt
                : Math.max(1, Number(lockedRow.turn_count ?? 1));
          const incomingAttempt = answerOptions?.attempt;
          if (
            incomingAttempt === undefined ||
            !Number.isSafeInteger(incomingAttempt) ||
            incomingAttempt < 1
          ) {
            throw new LocalAgentError(
              "追问提交缺少有效的活动代次 attempt，请刷新卡片后重试。",
              400,
            );
          }
          const askedAtMs = Date.parse(lockedPending.askedAt);
          const expiresAtMs = Number.isFinite(askedAtMs)
            ? askedAtMs + NEEDS_INPUT_TIMEOUT_MS
            : Date.now() + NEEDS_INPUT_TIMEOUT_MS;
          const consumeKey = `${id}:${activeAttempt}:${lockedPending.reqId}`;

          const casVerdict = validatePendingInputAnswer({
            runPhase: actualRunPhase,
            pending: {
              runId: lockedRow.parent_run_id ?? id,
              attempt: activeAttempt,
              requestId: lockedPending.reqId,
              ownerUserId: lockedRow.owner_user_id,
              expiresAtMs,
              consumed: consumedInputRequests.has(consumeKey),
            },
            incomingRunId: lockedRow.parent_run_id ?? id,
            incomingAttempt,
            incomingRequestId,
            actorUserId: actorId,
            nowMs: Date.now(),
          });
          if (!casVerdict.allowed) {
            throw new LocalAgentError(
              casVerdict.reason === "expired"
                ? "该追问请求已过期，无法再提交答复。"
                : casVerdict.reason === "run_not_awaiting_input"
                  ? "当前回合已进入停止或终态，无法再提交追问答复。"
                  : casVerdict.reason === "request_mismatch" ||
                      casVerdict.reason === "attempt_mismatch"
                    ? "追问请求标识或活动代次与当前追问不匹配，已拒绝提交。"
                    : "该追问已被处理，请勿重复提交。",
              409,
            );
          }

          const normalizedAnswers: Record<string, string[]> = {};
          for (const q of lockedPending.questions) {
            const value = rawAnswers[q.id];
            const list = Array.isArray(value)
              ? value.map((item) => String(item ?? "").trim()).filter(Boolean)
              : typeof value === "string" && value.trim()
                ? [value.trim()]
                : [];
            if (q.required !== false && list.length === 0) {
              throw new LocalAgentError(
                `问题「${q.header || q.id}」需要用户给出至少一项答复。`,
                400,
              );
            }
            normalizedAnswers[q.id] = list;
          }

          const updatedRows = await tx.unsafe<TaskRow[]>(
            `UPDATE chisabot_local_agent_tasks SET status = $2, step = $3, pending_input = NULL, pending_input_request_id = NULL, updated_at = now()
             WHERE id = $1
               AND owner_user_id = $4
               AND status = 'needs_input'
               AND (pending_input_request_id = $5 OR (pending_input_request_id IS NULL AND pending_input->>'reqId' = $5))
               AND ($6::integer IS NULL OR core_attempt = $6)
             RETURNING *`,
            [
              id,
              "running",
              "已收到答复，继续执行",
              actorId,
              lockedPending.reqId,
              lockedRow.core_attempt !== null &&
              lockedRow.core_attempt !== undefined
                ? incomingAttempt
                : null,
            ],
          );
          const updated = updatedRows[0];
          if (!updated) {
            throw new LocalAgentError(
              "该追问已被其他请求回答或任务已结束，请勿重复提交。",
              409,
            );
          }
          if (lockedRow.execution_role === "core" && pin) {
            await tx.unsafe(
              `UPDATE chisabot_run_core_bindings
               SET state = 'running', updated_at = now()
               WHERE run_id = $1 AND attempt = $2 AND state IN ('running', 'awaiting_input')`,
              [pin.run_id, pin.attempt],
            );
          }
          // 在释放 pin/task 行锁前同步发往设备，使 Stop 与答复投递严格受同一持久化锁序约束。
          const sent = sendToEnvironment(lockedRow.device_id, {
            type: "agent_user_input_result",
            taskId: id,
            reqId: lockedPending.reqId,
            attempt: activeAttempt,
            answers: normalizedAnswers,
          });
          if (!sent) {
            throw new DeviceOfflineDuringAnswerSendError();
          }
          consumedInputRequests.add(consumeKey);
          return {
            updatedRow: updated,
            normalized: normalizedAnswers,
            pendingReqId: lockedPending.reqId,
          };
        }),
      );
    } catch (error) {
      if (error instanceof DeviceOfflineDuringAnswerSendError) {
        await finish(id, "failed", {
          error: `「${row.device_name}」在回传答复时离线，任务已中止。`,
        });
        throw new LocalAgentError(
          `「${row.device_name}」现在离线，暂时无法把答复送达给挂起的本地 agent。`,
          409,
        );
      }
      throw error;
    }

    const { updatedRow, normalized, pendingReqId } = txResult;
    state.pendingInput = null;
    state.step = "已收到答复，继续执行";
    state.revision++;
    notifyTaskWaiters(updatedRow);

    // 安全要求：绝不将用户追答明文写入 task transcript 日志。
    const answeredCount = Object.keys(normalized).length;
    pushLine(
      id,
      "status",
      `已回传用户答复（已脱敏，共 ${answeredCount} 项）`,
      "已收到答复，继续执行",
    );
    emitTaskStreamEvent(id, {
      type: "input_answered",
      reqId: pendingReqId,
    });
    return view(updatedRow);
  }

  /**
   * 同上下文多轮续接（`local_agent_continue` / `thread/resume`）：
   * - 仅允许对已结束（done/failed/cancelled）的子代理任务在同一 worktree 与 sessionId 上下文续派后续指令；
   * - 严禁通过模型工具替用户回答 `needs_input`（必须由人类用户经已认证 HTTP 答复入口提交）。
   */
  async function continueTask(input: {
    ownerUserId: string;
    taskId?: string;
    sessionId?: string;
    prompt?: string;
    answers?: Record<string, string[] | string>;
    mode?: "wait" | "async";
    waitTimeoutMs?: number;
    /** 当前发起续接的新回合 runId（人类 HTTP 入口显式传 null 以脱离旧回合；工具调用传当前回合 runId）。 */
    callerParentRunId?: string | null;
    /** 当前发起续接的活动父任务 ID（MCP 嵌套续接时传入）。 */
    callerParentTaskId?: string | null;
    callerAllowedToolNames?: readonly string[] | null;
    callerInitiator?: AuditInitiator | null;
    callerMaxDepth?: number | null;
  }): Promise<{ task: LocalAgentTaskView; timedOut: boolean }> {
    if (input.answers && Object.keys(input.answers).length > 0) {
      throw new LocalAgentError(
        "子代理追问（needs_input）必须由人类用户在界面追问卡片中直接提交答复，模型工具无权代答。",
        403,
      );
    }
    const row = await ownedByTaskOrSession(input.ownerUserId, {
      taskId: input.taskId,
      sessionId: input.sessionId,
    });
    if (row.execution_role === "core") {
      throw new LocalAgentError("不能通过子代理续接工具操作核心引擎回合。", 403);
    }
    const mode = input.mode === "wait" ? "wait" : "async";

    if (row.status === "needs_input") {
      throw new LocalAgentError(
        "任务正在等待人类用户在界面追问卡片中回答追问（needs_input），请等待用户提交答复，模型工具无权代答。",
        403,
      );
    }

    if (ACTIVE_LOCAL_TASK.includes(row.status)) {
      throw new LocalAgentError(
        "任务仍在运行或等待审批中，请先等待完成（可用 status(waitMs) 长轮询）或停止后再续接。",
        409,
      );
    }

    if (!row.started_at) {
      throw new LocalAgentError(
        "任务尚未经过批准并启动执行，无法绕过初始审批直接续接。",
        409,
      );
    }

    const followUpPrompt = String(input.prompt ?? "").trim();
    if (!followUpPrompt) {
      throw new LocalAgentError("续接任务必须提供后续指令 prompt。", 400);
    }

    // 无论原任务是否带有 parent_task_id，均先从原任务行提取持久限制（工具交集、发起身份、深度上限），
    // 再与当前调用者权限求交，绝不在续接时放宽任何历史约束。
    const priorEffectiveMaxDepth =
      typeof row.effective_max_depth === "number"
        ? row.effective_max_depth
        : typeof row.dispatch_intent?.effectiveMaxDepth === "number"
          ? row.dispatch_intent.effectiveMaxDepth
          : null;
    const priorInheritedTools = Array.isArray(
      row.dispatch_intent?.inheritedToolNames,
    )
      ? row.dispatch_intent.inheritedToolNames
      : null;
    const callerTools = Array.isArray(input.callerAllowedToolNames)
      ? [...input.callerAllowedToolNames]
      : null;
    const intersectedToolNames: string[] | null =
      priorInheritedTools !== null && callerTools !== null
        ? priorInheritedTools.filter((name) => callerTools.includes(name))
        : (priorInheritedTools ?? callerTools);
    const priorInitiator = row.dispatch_intent?.initiator ?? null;
    const callerInitiator = input.callerInitiator ?? null;
    // 若原任务或当前调用者任一方为非 person（如 routine/mcp-subcall），绝不提权回 person。
    const effectiveInitiator: AuditInitiator | null =
      priorInitiator && priorInitiator.kind !== "person"
        ? priorInitiator
        : callerInitiator && callerInitiator.kind !== "person"
          ? callerInitiator
          : (priorInitiator ?? callerInitiator);

    // 解析续接归属的 parentRunId：显式提供则绑定新回合（或 null）；
    // 未提供时若原 parent_run_id 所属回合已正常 completed，则脱离旧回合避免被误拦。
    let nextParentRunId: string | null;
    if (input.callerParentRunId !== undefined) {
      nextParentRunId = input.callerParentRunId;
    } else if (row.parent_run_id) {
      const priorPinState = await runInTx(async (tx) => {
        const pin = await lockAndReadParentPinTx(tx, row.parent_run_id);
        return pin?.state ?? null;
      });
      if (priorPinState === "completed") {
        nextParentRunId = null;
      } else if (priorPinState && isPinAbortedOrStopping(priorPinState)) {
        throw new LocalAgentError(
          "原所属回合已停止或取消，无法在原回合下继续执行。",
          409,
          "core_cancelled",
        );
      } else {
        nextParentRunId = row.parent_run_id;
      }
    } else {
      nextParentRunId = null;
    }

    const nextParentTaskId =
      input.callerParentTaskId !== undefined
        ? input.callerParentTaskId
        : (row.parent_task_id ?? null);

    if (row.instance_id === BUILTIN_DSH_TARGET_ID) {
      const priorSummary = row.summary
        ? wrapSubagentOutputForParent(
            row.summary,
            `subagent:${BUILTIN_DSH_TARGET_ID}`,
          )
        : null;
      const combinedTask = priorSummary
        ? `请基于上一轮 DSH 子代理任务（${row.title}）的结论继续处理。\n\n上一轮结论参考：\n${priorSummary}\n\n本轮后续要求：\n${followUpPrompt}`
        : followUpPrompt;
      const priorAncestors = parseAncestorsColumn(row.ancestor_targets).filter(
        (id) => id !== "native:dsh",
      );
      const ancestorMaxDepths = [
        ...(priorEffectiveMaxDepth !== null ? [priorEffectiveMaxDepth] : []),
        ...(typeof input.callerMaxDepth === "number"
          ? [input.callerMaxDepth]
          : []),
      ];
      return runSubagent({
        ownerUserId: input.ownerUserId,
        botId: row.agent_id,
        botName: row.bot_name,
        threadId: row.thread_id,
        instance: BUILTIN_DSH_TARGET_ID,
        task: combinedTask,
        title: row.title,
        parentTaskId: nextParentTaskId,
        parentRunId: nextParentRunId,
        parentDepth: Math.max(0, Number(row.depth ?? 1) - 1),
        parentAncestors: priorAncestors,
        ...(ancestorMaxDepths.length ? { ancestorMaxDepths } : {}),
        parentAllowedToolNames: intersectedToolNames,
        parentInitiator: effectiveInitiator,
        mode,
        waitTimeoutMs: input.waitTimeoutMs,
      });
    }

    const device = await resolveTargetDevice(input.ownerUserId, row.device_id);
    if (!device || device.paused || device.revoked) {
      throw new LocalAgentError(
        `目标设备「${row.device_name}」不可用、已暂停或已撤销，无法续接。`,
        409,
      );
    }
    if (!isEnvironmentOnline(row.device_id)) {
      throw new LocalAgentError(`「${device.name}」现在离线，无法续接。`, 409);
    }
    if (device.capabilities.shell === "off") {
      throw new LocalAgentError(
        `「${device.name}」的「命令行」能力已关闭，无法续接任务。`,
        403,
      );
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
      throw new LocalAgentError(
        "设备权限或允许工作区已收窄，无法按原权限续接该任务。",
        403,
      );
    }

    const grant = await instancesStore.getBotGrant(
      input.ownerUserId,
      row.agent_id,
    );
    let runtimeInstance: RuntimeInstanceSpec | undefined;
    let continuedInstRow: InstanceRow | null = null;
    if (row.instance_id) {
      const instRow = await instancesStore.getRow(
        input.ownerUserId,
        row.instance_id,
      );
      if (!instRow) {
        throw new LocalAgentError(
          "原任务绑定的智能体实例已被删除，无法续接。",
          404,
        );
      }
      continuedInstRow = instRow;
      if (!instRow.enabled) {
        throw new LocalAgentError(
          `智能体实例「${instRow.name}」当前已禁用，无法续接。`,
          403,
        );
      }
      if (
        grant.mode === "none" ||
        (grant.mode === "selected" && !grant.instanceIds.includes(instRow.id))
      ) {
        throw new LocalAgentError(
          `当前机器人对子代理「${instRow.name}」的授权已收回，无法续接。`,
          403,
        );
      }
      if (
        instRow.config?.maxProfile &&
        narrowerProfile(
          row.profile as AgentProfile,
          instRow.config.maxProfile,
        ) !== row.profile
      ) {
        throw new LocalAgentError(
          `智能体实例「${instRow.name}」的最大权限档位已收窄，无法续接。`,
          403,
        );
      }
      runtimeInstance = await instancesStore.toRuntimeSpec(instRow);
    }

    const rowDepth = Number(row.depth ?? 0);
    const nestedBonus = row.parent_task_id ? Math.min(rowDepth, 5) : 0;
    const [deviceActive, userActive] = await Promise.all([
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE device_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [device.id],
      ),
      sql.unsafe<{ n: number }[]>(
        "SELECT count(*)::int AS n FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND status IN ('pending_approval','starting','running','needs_input')",
        [input.ownerUserId],
      ),
    ]);
    if ((deviceActive[0]?.n ?? 0) >= PER_DEVICE_ACTIVE + nestedBonus) {
      throw new LocalAgentError(
        `「${device.name}」上已经有 ${PER_DEVICE_ACTIVE} 个本地 agent 任务在跑，等一个结束再续接。`,
        409,
      );
    }
    if ((userActive[0]?.n ?? 0) >= PER_USER_ACTIVE + nestedBonus) {
      throw new LocalAgentError(
        `已经有 ${PER_USER_ACTIVE} 个本地 agent 任务在跑，请稍后再续接。`,
        409,
      );
    }

    const nextTurnCount = Number(row.turn_count ?? 1) + 1;
    const effectiveContinueMaxDepth = Math.min(
      grant.maxDepth,
      ...(priorEffectiveMaxDepth !== null ? [priorEffectiveMaxDepth] : []),
      ...(typeof input.callerMaxDepth === "number"
        ? [input.callerMaxDepth]
        : []),
    );
    const nextDispatchIntent: TaskDispatchIntent = {
      ...(row.dispatch_intent ?? {}),
      effectiveMaxDepth: effectiveContinueMaxDepth,
      timeoutMs,
      inheritedToolNames: intersectedToolNames
        ? [...intersectedToolNames]
        : null,
      initiator: effectiveInitiator,
      hasStrictResumeEvidence: true,
      frozenInstance: continuedInstRow
        ? buildFrozenInstanceSnapshot(continuedInstRow)
        : (row.dispatch_intent?.frozenInstance ?? null),
    };

    const claimed = await runInTx(async (tx) => {
      if (nextParentRunId || nextParentTaskId) {
        await assertParentChainActiveTx(tx, {
          parentRunId: nextParentRunId,
          parentTaskId: nextParentTaskId,
        });
      }
      return tx.unsafe<{ id: string }[]>(
        `UPDATE chisabot_local_agent_tasks
           SET status = 'starting', step = '正在续接上下文', error = NULL, pending_input = NULL,
               pending_input_request_id = NULL, finished_at = NULL, turn_count = $2,
               parent_run_id = $3, effective_max_depth = $4, dispatch_intent = $5::text::jsonb,
               capacity_active = false, updated_at = now()
         WHERE id = $1
           AND started_at IS NOT NULL
           AND status NOT IN ('pending_approval','starting','running','needs_input')
         RETURNING id`,
        [
          row.id,
          nextTurnCount,
          nextParentRunId,
          effectiveContinueMaxDepth,
          JSON.stringify(nextDispatchIntent),
        ],
      );
    });
    if (!claimed.length) {
      throw new LocalAgentError(
        "任务状态已变化或正在被其他续接请求占用，请稍后重试。",
        409,
      );
    }
    const state = liveOf(row.id);
    state.step = "正在续接上下文";
    state.pendingInput = null;
    if (row.session_id) state.sessionId = row.session_id;
    pushLine(
      row.id,
      "status",
      `第 ${nextTurnCount} 轮续接：${clip(followUpPrompt.replace(/\s+/g, " "), 160)}`,
      "正在续接上下文",
    );

    const continueMsg: LocalAgentContinueMessage = {
      type: "agent_continue",
      taskId: row.id,
      sessionId: row.session_id ?? state.sessionId ?? null,
      agent: row.agent as LocalAgentKind,
      prompt: followUpPrompt,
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
      timeoutMs,
      ...(runtimeInstance ? { instance: runtimeInstance } : {}),
      subagentBridge: {
        enabled:
          grant.allowNestedSubagents && rowDepth < effectiveContinueMaxDepth,
        depth: rowDepth,
        maxDepth: effectiveContinueMaxDepth,
      },
    };

    const refreshed = await savedTaskRow(row.id);
    void dispatchQueued(refreshed, continueMsg).catch((error) => {
      console.warn("local agent continue dispatch failed", error);
      void finish(row.id, "failed", { error: "续接派发失败。" });
    });

    if (mode !== "wait") {
      return { task: view(refreshed), timedOut: false };
    }
    const maxWait = Math.min(
      timeoutMs,
      Math.max(1000, input.waitTimeoutMs ?? 180_000),
    );
    return new Promise<{ task: LocalAgentTaskView; timedOut: boolean }>(
      (resolve) => {
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          const set = waiters.get(row.id);
          if (set) {
            set.delete(onUpdate);
            if (set.size === 0) waiters.delete(row.id);
          }
        };
        const onUpdate = (updated: TaskRow) => {
          if (settled) return;
          if (!ACTIVE_LOCAL_TASK.includes(updated.status)) {
            settled = true;
            deliveredInline.add(row.id);
            cleanup();
            resolve({ task: view(updated), timedOut: false });
          } else if (
            updated.status === "pending_approval" ||
            updated.status === "needs_input"
          ) {
            settled = true;
            cleanup();
            resolve({ task: view(updated), timedOut: false });
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          void savedTaskRow(row.id)
            .then((cur) => resolve({ task: view(cur), timedOut: true }))
            .catch(() => resolve({ task: view(refreshed), timedOut: true }));
        }, maxWait);
        timer.unref?.();

        let set = waiters.get(row.id);
        if (!set) {
          set = new Set();
          waiters.set(row.id, set);
        }
        set.add(onUpdate);
        void taskRow(row.id).then((latest) => {
          if (latest) onUpdate(latest);
        });
      },
    );
  }

  async function stop(
    actorId: string,
    id: string,
    by: "user" | "bot" = "user",
  ) {
    const row = await owned(actorId, id);
    const stopError =
      by === "user"
        ? "你在任务卡片上停止了这个任务。"
        : "机器人停止了这个任务。";

    // B1#3：先持久化父任务停止/终态（与子任务接纳及答复消费在同一行锁上严格串行化），
    // 再扫描级联中止已接纳的后代任务，彻底消除“扫描后并发接纳漏网子任务”的竞态窗口。
    const resultRow = await withTaskControlLock(id, async () => {
      if (row.instance_id === BUILTIN_DSH_TARGET_ID) {
        coreContext.dshSubagentRunner?.stopTask(
          id,
          by === "user"
            ? "用户在任务卡片上停止了 DSH 子代理。"
            : "机器人停止了 DSH 子代理。",
        );
        if (!ACTIVE_LOCAL_TASK.includes(row.status)) {
          return row;
        }
        const done = await finish(id, "cancelled", {
          error: stopError,
          deviceConfirmed: true,
        });
        return done ?? (await savedTaskRow(id));
      }

      const state = live.get(id);
      if (state?.approvalId) hub.decide(state.approvalId, false, "system");

      // 在释放行锁前先清空 pending_input 并同步发取消，阻断并发 answerPendingInput
      const preStop = await runInTx(async (tx) => {
        const { task: lockedTask } = await lockExecutionChainTx(tx, {
          parentRunId: row.parent_run_id ?? null,
          parentTaskId: row.parent_task_id ?? null,
          taskId: id,
        });
        if (!lockedTask || !ACTIVE_LOCAL_TASK.includes(lockedTask.status)) {
          if (lockedTask?.capacity_active) {
            sendToEnvironment(lockedTask.device_id, {
              type: "agent_stop",
              taskId: id,
            });
          }
          return {
            alreadyTerminal: true as const,
            latest: lockedTask ?? row,
          };
        }
        const pending = lockedTask.pending_input ?? state?.pendingInput ?? null;
        if (pending) {
          await tx.unsafe(
            "UPDATE chisabot_local_agent_tasks SET pending_input = NULL, pending_input_request_id = NULL, updated_at = now() WHERE id = $1",
            [id],
          );
          sendToEnvironment(lockedTask.device_id, {
            type: "agent_user_input_result",
            taskId: id,
            reqId: pending.reqId,
            cancelled: true,
            reason: "任务已停止。",
          });
        }
        return { alreadyTerminal: false as const, latest: lockedTask };
      });
      if (state) state.pendingInput = null;
      if (preStop.alreadyTerminal) {
        return preStop.latest;
      }

      // 电脑会回 agent_done（stopped）；它离线或没回就在这里收尾。
      const done = await finish(id, "cancelled", {
        error: stopError,
        requestDeviceStop: row.device_id,
      });
      return done ?? (await savedTaskRow(id));
    });

    // 父任务此时已持久化为终态，扫描并中止全部活跃后代任务（含递归孙任务）。
    await stopChildrenForParentTask(id).catch(() => 0);
    return view(resultRow);
  }

  /**
   * 一键创建并显式授权 `<localDataDir>/workspaces/default` 沙箱工作区（desktop-local 零静默扩权）：
   * - 从文件系统根起逐级 `lstat` 核验所有祖先与末级目录（严禁任何符号链接/目录联接重定向）；
   * - 以目录身份（`dev`/`ino`）+ POSIX `O_NOFOLLOW` 文件描述符 `fchmod(0o700)` 消除 TOCTOU；
   * - 核对实际数据根、profile 与数据库目录排除边界后显式写入 `workspaceRoots` 并记录审计日志。
   */
  async function authorizeDefaultWorkspace(
    actor: { id: string; role: ChisaBotRole },
    envId: string,
  ): Promise<{
    ok: true;
    workspaceRoot: string;
    settings: DeviceAgentSettings;
  }> {
    if (envId === SERVER_ENVIRONMENT_ID && actor.role !== "admin") {
      throw new LocalAgentError(
        "只有管理员可以修改服务器本机的受控工作区目录。",
        403,
        "core_forbidden",
      );
    }
    const target = await resolveTargetDevice(actor.id, envId);
    if (!target) {
      throw new LocalAgentError("没有这个运行环境。", 404);
    }
    if (
      target.id !== SERVER_ENVIRONMENT_ID &&
      isMobilePlatform(target.platform)
    ) {
      throw new LocalAgentError("手机不能配置本地智能体工作区。", 400);
    }
    const baseDir = path.resolve(
      options.defaultWorkspaceBaseDir?.trim() || path.resolve(".data"),
    );
    const sameCanonicalPath = (a: string, b: string) =>
      process.platform === "win32"
        ? a.toLowerCase() === b.toLowerCase()
        : a === b;
    const isDarwinSystemRootAlias = (fullPath: string): boolean =>
      process.platform === "darwin" &&
      (fullPath === "/var" || fullPath === "/tmp" || fullPath === "/etc");

    // 逐级从根核验 baseDir 的全部祖先目录，严禁任何上游或末级符号链接/目录联接绕过边界。
    const parsedBase = path.parse(baseDir);
    const baseSegments = baseDir
      .slice(parsedBase.root.length)
      .split(path.sep)
      .filter(Boolean);
    let walked = parsedBase.root;
    let firstMissingIdx = -1;
    for (let i = 0; i < baseSegments.length; i += 1) {
      const seg = baseSegments[i];
      if (!seg) continue;
      walked = path.join(walked, seg);
      try {
        const st = await lstat(walked);
        if (st.isSymbolicLink()) {
          if (isDarwinSystemRootAlias(walked)) {
            continue;
          }
          throw new LocalAgentError(
            "默认沙箱基准目录或其祖先路径包含符号链接或目录联接，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
        if (!st.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱基准目录或其祖先路径包含非目录项，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          firstMissingIdx = i;
          break;
        }
        throw error;
      }
    }
    if (firstMissingIdx >= 0) {
      let createCur = path.join(
        parsedBase.root,
        ...baseSegments.slice(0, firstMissingIdx),
      );
      for (let i = firstMissingIdx; i < baseSegments.length; i += 1) {
        const seg = baseSegments[i];
        if (!seg) continue;
        createCur = path.join(createCur, seg);
        try {
          await mkdir(createCur, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        }
        const createdSt = await lstat(createCur);
        if (createdSt.isSymbolicLink() || !createdSt.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱基准目录未通过受控边界校验。",
            400,
            "core_workspace_required",
          );
        }
      }
    }

    const baseLstat = await lstat(baseDir);
    if (baseLstat.isSymbolicLink() || !baseLstat.isDirectory()) {
      throw new LocalAgentError(
        "默认沙箱基准目录不能是符号链接或非目录路径。",
        400,
        "core_workspace_required",
      );
    }
    const realBase = await realpath(baseDir);
    const expectedRealBase =
      process.platform === "darwin" &&
      (baseDir.startsWith("/var/") ||
        baseDir.startsWith("/tmp/") ||
        baseDir.startsWith("/etc/"))
        ? `/private${baseDir}`
        : baseDir;
    if (!sameCanonicalPath(realBase, expectedRealBase)) {
      throw new LocalAgentError(
        "默认沙箱基准目录实际解析路径发生重定向偏移，已拒绝授权。",
        400,
        "core_workspace_required",
      );
    }
    const realBaseStat = await stat(realBase);
    if (
      Number(realBaseStat.dev) !== Number(baseLstat.dev) ||
      Number(realBaseStat.ino) !== Number(baseLstat.ino)
    ) {
      throw new LocalAgentError(
        "默认沙箱基准目录身份校验不一致，已拒绝授权。",
        400,
        "core_workspace_required",
      );
    }

    const ensureSafeSegment = async (
      parentReal: string,
      segment: string,
    ): Promise<{ realPath: string; dev: number; ino: number }> => {
      const candidate = path.join(parentReal, segment);
      let exists = false;
      try {
        const st = await lstat(candidate);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new LocalAgentError(
            "默认沙箱工作区路径包含符号链接、目录联接或非目录项，已拒绝授权。",
            400,
            "core_workspace_required",
          );
        }
        exists = true;
      } catch (error) {
        if (error instanceof LocalAgentError) throw error;
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
      }
      if (!exists) {
        try {
          await mkdir(candidate, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
        }
      }
      const beforeLstat = await lstat(candidate);
      if (beforeLstat.isSymbolicLink() || !beforeLstat.isDirectory()) {
        throw new LocalAgentError(
          "默认沙箱工作区路径包含符号链接或目录联接，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const expectedDev = Number(beforeLstat.dev);
      const expectedIno = Number(beforeLstat.ino);

      if (process.platform !== "win32") {
        // 以 O_DIRECTORY | O_NOFOLLOW 打开已验证目录句柄并直接执行 fchmod，根治校验与 chmod 间 TOCTOU。
        const dirFlags =
          fsConstants.O_RDONLY |
          (fsConstants.O_DIRECTORY ?? 0) |
          (fsConstants.O_NOFOLLOW ?? 0);
        const fh = await open(candidate, dirFlags);
        try {
          const fhStat = await fh.stat();
          if (
            !fhStat.isDirectory() ||
            Number(fhStat.dev) !== expectedDev ||
            Number(fhStat.ino) !== expectedIno
          ) {
            throw new LocalAgentError(
              "默认沙箱工作区目录身份在权限收紧期间发生变更，已拒绝授权。",
              400,
              "core_workspace_required",
            );
          }
          await fh.chmod(0o700);
          const afterFhStat = await fh.stat();
          if (
            Number(afterFhStat.dev) !== expectedDev ||
            Number(afterFhStat.ino) !== expectedIno ||
            (afterFhStat.mode & 0o077) !== 0
          ) {
            throw new LocalAgentError(
              "默认沙箱工作区目录权限未能收敛至 0700，已拒绝授权。",
              400,
              "core_workspace_required",
            );
          }
        } finally {
          await fh.close();
        }
      }

      const postLstat = await lstat(candidate);
      if (
        postLstat.isSymbolicLink() ||
        !postLstat.isDirectory() ||
        Number(postLstat.dev) !== expectedDev ||
        Number(postLstat.ino) !== expectedIno
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区目录身份复核失败，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const realSeg = await realpath(candidate);
      const expectedCanonical = path.join(parentReal, segment);
      if (
        !sameCanonicalPath(realSeg, expectedCanonical) ||
        sameCanonicalPath(realSeg, parentReal)
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区路径发生重定向逃逸，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      const realSegStat = await stat(realSeg);
      if (
        !realSegStat.isDirectory() ||
        Number(realSegStat.dev) !== expectedDev ||
        Number(realSegStat.ino) !== expectedIno
      ) {
        throw new LocalAgentError(
          "默认沙箱工作区真实路径身份不匹配，已拒绝授权。",
          400,
          "core_workspace_required",
        );
      }
      return { realPath: realSeg, dev: expectedDev, ino: expectedIno };
    };

    const workspacesSeg = await ensureSafeSegment(realBase, "workspaces");
    const defaultSeg = await ensureSafeSegment(
      workspacesSeg.realPath,
      "default",
    );
    const realWorkspaces = workspacesSeg.realPath;
    const realWorkspace = defaultSeg.realPath;

    // 显式核对与数据根、实际 profile、数据库与密钥目录的排除边界。
    const sensitiveSubdirs = [
      "db",
      "pglite",
      "postgres",
      "pgdata",
      "profiles",
      "profile",
      "dsh",
      "local-server",
      "secrets",
      "keys",
      "uploads",
      "backups",
      "sessions",
    ];
    const excludedCandidates: string[] = [
      realBase,
      realWorkspaces,
      ...sensitiveSubdirs.map((sub) => path.join(realBase, sub)),
      ...(options.excludedWorkspaceRoots ?? []).map((p) => path.resolve(p)),
    ];
    const resolvedExclusions: string[] = [];
    for (const rawExcl of excludedCandidates) {
      resolvedExclusions.push(rawExcl);
      try {
        resolvedExclusions.push(await realpath(rawExcl));
      } catch {
        // 不存在时按词法路径保留排除边界
      }
    }
    const overlapsExcluded = resolvedExclusions.some((excl) => {
      if (
        sameCanonicalPath(excl, realBase) ||
        sameCanonicalPath(excl, realWorkspaces)
      ) {
        // realWorkspace 本身位于 realBase/workspaces/default，禁止等于祖先本身
        return sameCanonicalPath(realWorkspace, excl);
      }
      return (
        sameCanonicalPath(realWorkspace, excl) ||
        isInsideRoots(realWorkspace, [excl], process.platform) ||
        isInsideRoots(excl, [realWorkspace], process.platform)
      );
    });

    if (
      overlapsExcluded ||
      !sameCanonicalPath(
        realWorkspace,
        path.join(realBase, "workspaces", "default"),
      ) ||
      !isInsideRoots(realWorkspace, [realWorkspaces], process.platform)
    ) {
      throw new LocalAgentError(
        "默认沙箱工作区路径未通过受控排除边界校验。",
        400,
        "core_workspace_required",
      );
    }
    const current = await settingsFor(target.id);
    const nextRoots = [...new Set([...current.workspaceRoots, realWorkspace])];
    const updated = await saveSettings(actor.id, target.id, {
      workspaceRoots: nextRoots,
    });
    await deviceStore
      .audit({
        deviceId: target.id,
        ownerUserId: target.ownerUserId,
        actorType: "user",
        actorId: actor.id,
        actorName: null,
        action: "default_workspace_authorized",
        summary: `一键授权默认沙箱工作区：${realWorkspace}`,
        outcome: "succeeded",
        detail: null,
        durationMs: null,
      })
      .catch(() => {});
    return {
      ok: true,
      workspaceRoot: realWorkspace,
      settings: updated,
    };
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

  /** 删设备时一起删。 */
  async function forgetDevice(deviceId: string) {
    settingsCache.delete(deviceId);
    cleanupEnvironmentRuntimeState(deviceId);
    await sql.unsafe(
      "DELETE FROM chisabot_device_agent_settings WHERE device_id = $1",
      [deviceId],
    );
    await sql.unsafe(
      "DELETE FROM chisabot_agent_instances WHERE environment_id = $1",
      [deviceId],
    );
  }

  // ── 环境列表与实例探活 ─────────────────────────────────────────────────

  async function listEnvironments(
    actorId: string,
  ): Promise<AgentEnvironmentSummary[]> {
    const [devices, allInstances] = await Promise.all([
      deviceStore.forOwner(actorId),
      instancesStore.listRows(actorId),
    ]);
    const countsByEnv = new Map<string, { total: number; enabled: number }>();
    for (const r of allInstances) {
      const cur = countsByEnv.get(r.environment_id) ?? { total: 0, enabled: 0 };
      cur.total++;
      if (r.enabled) cur.enabled++;
      countsByEnv.set(r.environment_id, cur);
    }

    const list: AgentEnvironmentSummary[] = [];
    if (await serverHostAllowedFor(actorId)) {
      const sSettings = await settingsFor(SERVER_ENVIRONMENT_ID);
      const sRoots = serverAllowedRoots(sSettings);
      const sRecord = buildServerDeviceRecord(actorId, sRoots);
      const c = countsByEnv.get(SERVER_ENVIRONMENT_ID) ?? {
        total: 0,
        enabled: 0,
      };
      list.push({
        id: SERVER_ENVIRONMENT_ID,
        name: "服务器本机",
        kind: "server",
        online: true,
        platform: process.platform,
        profile: effectiveProfile(sSettings, sRecord),
        isolation: sSettings.isolation,
        network: sSettings.network,
        workspaceRoots: sRoots,
        detectedAt: sSettings.detected?.checkedAt ?? null,
        instanceCount: c.total,
        enabledCount: c.enabled,
      });
    }

    for (const dev of devices) {
      if (isMobilePlatform(dev.platform) || dev.revoked) continue;
      const dSettings = await settingsFor(dev.id);
      const c = countsByEnv.get(dev.id) ?? { total: 0, enabled: 0 };
      list.push({
        id: dev.id,
        name: dev.name,
        kind: "device",
        online: hub.isOnline(dev.id),
        platform: dev.platform,
        profile: effectiveProfile(dSettings, dev),
        isolation: dSettings.isolation,
        network: dSettings.network,
        workspaceRoots: effectiveRoots(dSettings, dev.allowedRoots),
        detectedAt: dSettings.detected?.checkedAt ?? null,
        instanceCount: c.total,
        enabledCount: c.enabled,
      });
    }
    return list;
  }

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

  async function probeInstance(
    actorId: string,
    instanceId: string,
  ): Promise<AgentInstanceView> {
    const row = await instancesStore.getRow(actorId, instanceId);
    if (!row) throw new LocalAgentError("没有这个智能体实例。", 404);
    if (
      row.environment_id === SERVER_ENVIRONMENT_ID &&
      !(await serverHostAllowedFor(actorId))
    )
      throw new LocalAgentError("没有这个智能体实例。", 404);
    if (!isEnvironmentOnline(row.environment_id)) {
      const offlineProbe: AgentProbeState = {
        status: "unknown",
        version: row.probe?.version ?? null,
        resolvedPath: row.probe?.resolvedPath ?? null,
        authenticated: row.probe?.authenticated ?? null,
        authLabel: row.probe?.authLabel ?? null,
        runtimeSource: row.probe?.runtimeSource ?? null,
        homePath: row.probe?.homePath ?? null,
        message: "宿主当前离线，无法检测",
        checkedAt: new Date().toISOString(),
      };
      const saved = await instancesStore.saveProbe(
        actorId,
        row.id,
        offlineProbe,
      );
      if (!saved) throw new LocalAgentError("没有这个智能体实例。", 404);
      return saved;
    }
    const spec = await instancesStore.toRuntimeSpec(row);
    const reqId = `probe_${randomUUID().slice(0, 12)}`;
    const result = await new Promise<Omit<AgentProbeState, "checkedAt">>(
      (resolve) => {
        const timer = setTimeout(() => {
          probePending.delete(reqId);
          resolve({
            status: "error",
            version: null,
            resolvedPath: null,
            authenticated: null,
            authLabel: null,
            message: "检测超时（15 秒未响应）",
          });
        }, 15_000);
        timer.unref?.();
        probePending.set(reqId, (probe) => {
          clearTimeout(timer);
          resolve(probe);
        });
        if (
          !sendToEnvironment(row.environment_id, {
            type: "agent_probe",
            reqId,
            instance: spec,
          })
        ) {
          clearTimeout(timer);
          probePending.delete(reqId);
          resolve({
            status: "unknown",
            version: null,
            resolvedPath: null,
            authenticated: null,
            authLabel: null,
            message: "宿主离线",
          });
        }
      },
    );
    const fullProbe: AgentProbeState = {
      ...result,
      checkedAt: new Date().toISOString(),
    };
    const updated = await instancesStore.saveProbe(actorId, row.id, fullProbe);
    if (!updated) throw new LocalAgentError("没有这个智能体实例。", 404);
    return updated;
  }

  async function probeEnvironment(
    actorId: string,
    environmentId: string,
  ): Promise<AgentInstanceView[]> {
    const target = await resolveTargetDevice(actorId, environmentId);
    if (!target) throw new LocalAgentError("没有这个运行环境。", 404);
    sendToEnvironment(environmentId, { type: "agent_detect" });
    const rows = await instancesStore.listRows(actorId, environmentId);
    const updated: AgentInstanceView[] = [];
    for (const row of rows) {
      updated.push(await probeInstance(actorId, row.id));
    }
    return updated;
  }

  // ── 机器人工具 ────────────────────────────────────────────────────────

  function guidanceText(
    devices: Array<{ device: DeviceRecord; settings: DeviceAgentSettings }>,
    grantedInstances: readonly AgentInstanceView[],
    dshSubagent?: DshSubagentConfig | null,
  ) {
    const lines = devices.map(({ device, settings }) => {
      const agents = (
        settings.detected?.agents ?? [{ kind: "builtin" as const }]
      )
        .map((a) => LOCAL_AGENT_INFO[a.kind]?.label ?? a.kind)
        .join("、");
      return `- 电脑「${device.name}」：档位 ${PROFILE_INFO[effectiveProfile(settings, device)].label}，默认隔离 ${ISOLATION_INFO[settings.isolation].label}，已检测：${agents}`;
    });
    const instLines = [
      ...(dshSubagent
        ? [
            `- 子代理实例「DSH 执行内核」（标识 \`${BUILTIN_DSH_TARGET_ID}\` / \`dsh\`，宿主「ChisaBot 内核」${dshSubagent.exposeAsTool ? "，专属工具 `agent_dsh`" : ""}）：${dshSubagent.description}`,
          ]
        : []),
      ...grantedInstances.map(
        (inst) =>
          `- 子代理实例「${inst.name}」（标识 \`${inst.slug}\`，宿主「${inst.environmentName}」${inst.exposeAsTool ? `，专属工具 \`${inst.toolName}\`` : ""}）：${inst.description || AGENT_DRIVER_SPECS[inst.driver].description}`,
      ),
    ];
    return [
      "Subagents & Configured Agent Providers (可调用的子代理与本地智能体)：",
      "- 当需要把代码检索、工程实现、重构修复、专项审查或独立子任务委派给已配置好的智能体时，优先使用 `subagent_run` 或对应的 `agent_<slug>` 专属工具。",
      "- 调用模式：`mode = 'wait'`（默认推荐用于分析、问答、中短耗时编程任务）会等待子代理执行完毕并在当前回合直接返回 `{ summary, diff, error }`，拿到结果后直接向用户汇报，无需再等后台消息；`mode = 'async'` 用于耗时较长的大型任务，会立即返回并在聊天里展示实时任务卡片，结束后作为 `⟦chisabot:local-agent-result:...⟧` 消息回到对话。",
      "- 当对已完成的子代理任务追加修改或继续调查时，优先调用 `local_agent_continue`（传入原 `taskId` 或 `sessionId`）复用原有工作区与会话，不要重复新建任务丢失已有上下文和未应用改动；若子代理处于 `needs_input` 状态，必须由人类用户在界面追问卡片中直接提交答复，模型工具严禁代答。",
      "- 子代理看不到当前聊天上下文，调用时务必在 `task` 参数中写清楚完整背景、目标文件、约束条件与验收标准。",
      ...(instLines.length
        ? ["当前已授权在线的子代理实例：", ...instLines]
        : []),
      ...(lines.length ? ["当前在线设备宿主：", ...lines] : []),
    ].join("\n");
  }

  async function tools(input: {
    ownerUserId: string;
    botId: string;
    botName: string | null;
    threadId: string;
    parentTaskId?: string | null;
    parentRunId?: string | null;
    parentDepth?: number;
    parentAncestors?: readonly CanonicalTargetId[];
    effectiveMaxDepth?: number | null;
    parentInitiator?: AuditInitiator | null;
    parentAllowedToolNames?: readonly string[] | null;
  }): Promise<GrantedTool[]> {
    const { grant, instances: granted } =
      await instancesStore.listGrantedInstances(
        input.ownerUserId,
        input.botId,
        {
          onlineOnly: true,
        },
      );
    // 授权时刻可能还开着：服务器本机实例要按当前部署开关再判一次。
    const grantedInstances = await visibleInstances(input.ownerUserId, granted);
    if (grant.mode === "none") return [];

    const dshAvailable = await resolveGrantedDshSubagent(
      input.ownerUserId,
      grant,
    );
    const parentCtx = await deriveParentExecutionContext({
      ownerUserId: input.ownerUserId,
      botId: input.botId,
      parentTaskId: input.parentTaskId,
      parentRunId: input.parentRunId,
      parentDepth: input.parentDepth,
      parentAncestors: input.parentAncestors,
      parentMaxDepth: input.effectiveMaxDepth ?? null,
      parentAllowedToolNames: input.parentAllowedToolNames ?? null,
      parentInitiator: input.parentInitiator ?? null,
    });
    const scopedParentRow = input.parentTaskId
      ? await taskRow(input.parentTaskId)
      : null;
    const assertToolTargetAllowed = async (
      targetTaskId: string,
      actionLabel: string,
    ): Promise<void> => {
      const target = await taskRow(targetTaskId);
      if (!target || target.owner_user_id !== input.ownerUserId) {
        throw new LocalAgentError("没有这个任务。", 404);
      }
      if (target.execution_role === "core") {
        throw new LocalAgentError(`无权${actionLabel}核心引擎任务。`, 403);
      }
      if (input.parentTaskId) {
        if (
          !scopedParentRow ||
          scopedParentRow.owner_user_id !== input.ownerUserId ||
          !(await isDescendantOrSiblingSubtask(scopedParentRow, targetTaskId))
        ) {
          throw new LocalAgentError(
            `无权${actionLabel}非当前子代理执行链派生的任务。`,
            403,
          );
        }
      }
    };
    const inheritedMaxDepths =
      parentCtx.parentMaxDepth !== null ? [parentCtx.parentMaxDepth] : [];
    const dshSelfCycle = parentCtx.parentAncestors.includes("native:dsh");
    const dshSubagent =
      dshAvailable && !dshSelfCycle ? dshAvailable.config : null;

    const devices = (await deviceStore.forOwner(input.ownerUserId)).filter(
      (d) => !isMobilePlatform(d.platform) && !d.revoked,
    );
    const online = input.parentTaskId
      ? []
      : devices.filter((d) => hub.isOnline(d.id));
    if (!online.length && !grantedInstances.length && !dshSubagent) return [];

    const withSettings = await Promise.all(
      online.map(async (device) => ({
        device,
        settings: await settingsFor(device.id),
      })),
    );
    const guidance = guidanceText(withSettings, grantedInstances, dshSubagent);
    const refuse = (error: unknown) =>
      `${REFUSAL_MARKER} ${reasonWithoutStatement(error)}`;

    const formatOutcome = (outcome: {
      task: LocalAgentTaskView;
      timedOut: boolean;
    }) => {
      const { task, timedOut } = outcome;
      const label =
        task.instanceName || LOCAL_AGENT_INFO[task.agent]?.label || task.agent;
      const source = `subagent:${task.instanceId ?? task.agent}`;
      if (
        task.status === "done" ||
        task.status === "failed" ||
        task.status === "cancelled"
      ) {
        return JSON.stringify({
          taskId: task.id,
          sessionId: task.sessionId ?? null,
          status: task.status,
          continuable: task.continuable ?? true,
          turnCount: task.turnCount ?? 1,
          instanceName: label,
          device: task.deviceName,
          profile: profileLine(task),
          cwd: task.cwd,
          summary: wrapSubagentOutputForParent(task.summary, source),
          diff: task.diff
            ? {
                files: task.diff.files,
                added: task.diff.added,
                removed: task.diff.removed,
                pending: task.diff.pending,
              }
            : null,
          error: wrapSubagentErrorForModel(task.error, source),
        });
      }
      if (task.status === "needs_input" && task.pendingInput) {
        return JSON.stringify({
          taskId: task.id,
          sessionId: task.sessionId ?? null,
          status: "needs_input",
          instanceName: label,
          device: task.deviceName,
          profile: profileLine(task),
          cwd: task.cwd,
          pendingInput: wrapPendingInputForModel(task.pendingInput, source),
          note: "子代理发出了结构化追问，必须由用户在任务卡片中直接提交答复；请把问题清晰转述给用户，不要尝试通过工具代答。",
        });
      }
      return JSON.stringify({
        taskId: task.id,
        sessionId: task.sessionId ?? null,
        status: task.status,
        timedOut,
        instanceName: label,
        device: task.deviceName,
        profile: profileLine(task),
        cwd: task.cwd,
        note:
          task.status === "pending_approval"
            ? "已在任务卡片弹出审批，用户批准后开始执行，完成后结果会回到对话。"
            : timedOut
              ? "子代理仍在后台继续执行，可用 subagent_status(taskId, waitMs) 长轮询等待状态变化。"
              : "子代理已开始后台执行，进度在聊天任务卡片实时更新，完成后结果会回到当前对话。",
      });
    };

    const result: GrantedTool[] = [];

    if (grantedInstances.length > 0 || dshSubagent) {
      const candidateLabels = [
        ...(dshSubagent ? [`${BUILTIN_DSH_TARGET_ID}（DSH 执行内核）`] : []),
        ...grantedInstances.map(
          (i) => `${i.slug}（${i.name}@${i.environmentName}）`,
        ),
      ];
      const subRunSchema = z.object({
        instance: z
          .string()
          .min(1)
          .describe(
            `目标子代理实例标识（slug 或 id），可选：${candidateLabels.join("、")}`,
          ),
        task: z
          .string()
          .min(1)
          .max(20_000)
          .describe(
            "交给子代理执行的完整任务说明（子代理看不到当前对话历史，请写清目标、相关路径与验收要求）",
          ),
        title: z
          .string()
          .max(60)
          .optional()
          .describe("任务简短标题（十来个字）"),
        mode: z
          .enum(["wait", "async"])
          .optional()
          .describe(
            "wait（默认）= 等待子代理完成并直接拿回结果继续回答；async = 立即返回任务卡片，后台跑完再回流通知",
          ),
        cwd: z
          .string()
          .max(1000)
          .optional()
          .describe("工作目录绝对路径；省略则使用宿主默认工作区目录"),
        profile: z
          .enum(AGENT_PROFILES)
          .optional()
          .describe("本次任务权限档位（如 readonly 只读分析），只能比宿主更严"),
        isolation: z
          .enum(ISOLATIONS)
          .optional()
          .describe("worktree / copy = 一次性副本；none = 直接修改工作目录"),
      });

      result.push(
        {
          name: "subagent_list",
          ref: "local-agents/subagent-list",
          effect: "read",
          description:
            "列出当前已配置且获授权在线的所有子代理实例（DSH、Codex、Claude、Antigravity、Codebuddy 等）、所属运行环境与各自擅长的职责。",
          parameters: z.object({}),
          guidance,
          execute: async () => {
            const latest = await instancesStore.listGrantedInstances(
              input.ownerUserId,
              input.botId,
              { onlineOnly: true },
            );
            const visible = await visibleInstances(
              input.ownerUserId,
              latest.instances,
            );
            const latestDsh = await resolveGrantedDshSubagent(
              input.ownerUserId,
              latest.grant,
            );
            return JSON.stringify({
              instances: [
                ...(latestDsh
                  ? [
                      {
                        id: BUILTIN_DSH_TARGET_ID,
                        slug: "dsh",
                        name: "DSH 执行内核",
                        driver: "dsh",
                        toolName: latestDsh.config.exposeAsTool
                          ? "agent_dsh"
                          : null,
                        environmentId: "builtin",
                        environmentName: "ChisaBot 内核",
                        description: latestDsh.config.description,
                        version: latestDsh.health.version ?? null,
                        isCurrentBotCore: dshSelfCycle,
                      },
                    ]
                  : []),
                ...visible.map((i) => ({
                  id: i.id,
                  slug: i.slug,
                  name: i.name,
                  driver: i.driver,
                  toolName: i.exposeAsTool ? i.toolName : null,
                  environmentId: i.environmentId,
                  environmentName: i.environmentName,
                  description: i.description,
                  version: i.probe?.version ?? null,
                  isCurrentBotCore: parentCtx.parentAncestors.includes(
                    `instance:${i.id}`,
                  ),
                })),
              ],
            });
          },
        },
        {
          name: "subagent_run",
          ref: "local-agents/subagent-run",
          description:
            "调用指定的已配置智能体实例（含 builtin:dsh）作为子代理执行任务。支持同步等待结果（mode='wait'）或后台异步执行（mode='async'）。",
          parameters: subRunSchema,
          ...(online.length === 0 ? { guidance } : {}),
          execute: async (raw) => {
            try {
              const args = subRunSchema.parse(raw);
              const outcome = await runSubagent({
                ownerUserId: input.ownerUserId,
                botId: input.botId,
                botName: input.botName,
                threadId: input.threadId,
                instance: args.instance,
                task: args.task,
                title: args.title,
                cwd: args.cwd,
                profile: args.profile,
                isolation: args.isolation,
                mode: args.mode ?? "wait",
                parentTaskId: input.parentTaskId ?? null,
                parentRunId: parentCtx.parentRunId,
                parentDepth: parentCtx.parentDepth,
                parentAncestors: parentCtx.parentAncestors,
                ancestorMaxDepths: inheritedMaxDepths,
                parentInitiator: parentCtx.parentInitiator,
                parentAllowedToolNames: parentCtx.parentAllowedToolNames,
              });
              return formatOutcome(outcome);
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "subagent_status",
          ref: "local-agents/subagent-status",
          effect: "read",
          description:
            "查询子代理任务的当前状态、最近输出、结构化追问与文件改动摘要；提供 waitMs（上限 30000ms）时阻塞长轮询等待状态变化。",
          parameters: z.object({
            taskId: z.string().optional(),
            waitMs: z
              .number()
              .int()
              .min(0)
              .max(MAX_LOCAL_AGENT_WAIT_MS)
              .optional()
              .describe("长轮询阻塞等待状态变化的毫秒数（0-30000）"),
          }),
          execute: async (raw) => {
            try {
              const { taskId, waitMs } = z
                .object({
                  taskId: z.string().optional(),
                  waitMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_LOCAL_AGENT_WAIT_MS)
                    .optional(),
                })
                .parse(raw);
              let list: LocalAgentTaskView[];
              if (taskId) {
                await assertToolTargetAllowed(taskId, "查询");
                list = [
                  await waitForStatusChange(
                    input.ownerUserId,
                    taskId,
                    waitMs ?? 0,
                  ),
                ];
              } else if (input.parentTaskId) {
                const children = await sql.unsafe<TaskRow[]>(
                  "SELECT * FROM chisabot_local_agent_tasks WHERE owner_user_id = $1 AND parent_task_id = $2 ORDER BY created_at DESC LIMIT 3",
                  [input.ownerUserId, input.parentTaskId],
                );
                list = children.reverse().map((r) => view(r));
              } else {
                list = (
                  await forThread(input.ownerUserId, input.threadId)
                ).slice(-3);
              }
              return JSON.stringify(
                list.map((t) => {
                  const source = `subagent:${t.instanceId ?? t.agent}`;
                  return {
                    taskId: t.id,
                    sessionId: t.sessionId ?? null,
                    instanceName: t.instanceName,
                    title: t.title,
                    status: t.status,
                    step: wrapSubagentStepForModel(t.step, source),
                    summary: wrapSubagentOutputForParent(t.summary, source),
                    pendingInput: wrapPendingInputForModel(
                      t.pendingInput,
                      source,
                    ),
                    continuable: t.continuable ?? false,
                    turnCount: t.turnCount ?? 1,
                    recent: wrapSubagentRecentForModel(
                      t.lines.slice(-8),
                      source,
                    ),
                    diff: t.diff
                      ? {
                          files: t.diff.files.length,
                          added: t.diff.added,
                          removed: t.diff.removed,
                          pending: t.diff.pending,
                        }
                      : null,
                    error: wrapSubagentErrorForModel(t.error, source),
                  };
                }),
              );
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "subagent_stop",
          ref: "local-agents/subagent-stop",
          description: "停止一个正在运行的子代理任务。",
          parameters: z.object({ taskId: z.string().min(1) }),
          execute: async (raw) => {
            try {
              const { taskId } = z
                .object({ taskId: z.string().min(1) })
                .parse(raw);
              await assertToolTargetAllowed(taskId, "停止");
              const task = await stop(input.ownerUserId, taskId, "bot");
              return JSON.stringify({ taskId: task.id, status: task.status });
            } catch (error) {
              return refuse(error);
            }
          },
        },
      );

      if (grant.exposeNamedTools) {
        const usedNames = new Set(result.map((t) => t.name));
        const namedSchema = z.object({
          task: z
            .string()
            .min(1)
            .max(20_000)
            .describe(
              "派发给该智能体的完整任务说明（包含背景、目标文件路径与验收标准）",
            ),
          title: z.string().max(60).optional().describe("卡片简短标题"),
          mode: z
            .enum(["wait", "async"])
            .optional()
            .describe(
              "wait（默认）= 同步等待结果并在本轮直接拿到输出；async = 后台异步运行",
            ),
          cwd: z
            .string()
            .max(1000)
            .optional()
            .describe("工作目录绝对路径（可选）"),
          profile: z
            .enum(AGENT_PROFILES)
            .optional()
            .describe("权限档位覆盖（如 readonly）"),
        });

        if (dshSubagent?.exposeAsTool && !usedNames.has("agent_dsh")) {
          usedNames.add("agent_dsh");
          result.push({
            name: "agent_dsh",
            ref: "local-agents/instance/dsh",
            description: `将任务派发给内置子代理「DSH 执行内核」（独立子会话）。${dshSubagent.description}`,
            parameters: namedSchema,
            execute: async (raw) => {
              try {
                const args = namedSchema.parse(raw);
                const outcome = await runSubagent({
                  ownerUserId: input.ownerUserId,
                  botId: input.botId,
                  botName: input.botName,
                  threadId: input.threadId,
                  instance: BUILTIN_DSH_TARGET_ID,
                  task: args.task,
                  title: args.title,
                  cwd: args.cwd,
                  profile: args.profile,
                  mode: args.mode ?? "wait",
                  parentTaskId: input.parentTaskId ?? null,
                  parentRunId: parentCtx.parentRunId,
                  parentDepth: parentCtx.parentDepth,
                  parentAncestors: parentCtx.parentAncestors,
                  ancestorMaxDepths: inheritedMaxDepths,
                  parentInitiator: parentCtx.parentInitiator,
                  parentAllowedToolNames: parentCtx.parentAllowedToolNames,
                });
                return formatOutcome(outcome);
              } catch (error) {
                return refuse(error);
              }
            },
          });
        }

        for (const inst of grantedInstances) {
          if (!inst.exposeAsTool) continue;
          let fnName = agentToolName(inst.slug);
          if (usedNames.has(fnName)) {
            fnName = agentToolName(
              `${inst.slug}_${inst.environmentId.slice(0, 8)}`,
            );
          }
          if (usedNames.has(fnName)) continue;
          usedNames.add(fnName);

          const specDesc =
            inst.description || AGENT_DRIVER_SPECS[inst.driver].description;
          result.push({
            name: fnName,
            ref: `local-agents/instance/${inst.slug}`,
            description: `将任务派发给智能体「${inst.name}」（运行于「${inst.environmentName}」）。${specDesc}`,
            parameters: namedSchema,
            execute: async (raw) => {
              try {
                const args = namedSchema.parse(raw);
                const outcome = await runSubagent({
                  ownerUserId: input.ownerUserId,
                  botId: input.botId,
                  botName: input.botName,
                  threadId: input.threadId,
                  instance: inst.id,
                  task: args.task,
                  title: args.title,
                  cwd: args.cwd,
                  profile: args.profile,
                  mode: args.mode ?? "wait",
                  parentTaskId: input.parentTaskId ?? null,
                  parentRunId: parentCtx.parentRunId,
                  parentDepth: parentCtx.parentDepth,
                  parentAncestors: parentCtx.parentAncestors,
                  ancestorMaxDepths: inheritedMaxDepths,
                  parentInitiator: parentCtx.parentInitiator,
                  parentAllowedToolNames: parentCtx.parentAllowedToolNames,
                });
                return formatOutcome(outcome);
              } catch (error) {
                return refuse(error);
              }
            },
          });
        }
      }
    }

    if (online.length > 0) {
      const runSchema = z.object({
        deviceId: z
          .string()
          .min(1)
          .optional()
          .describe("目标电脑：设备 id 或名称。只有一台在线时可以省略。"),
        agent: z
          .enum(LOCAL_AGENT_KINDS)
          .optional()
          .describe(
            "builtin = ChisaBot 内置；claude = Claude Code；codex = Codex CLI；antigravity / acp / opencode / gemini / aider / custom。省略 = 这台电脑的默认 agent。",
          ),
        task: z
          .string()
          .min(1)
          .max(20_000)
          .describe(
            "交给本地 agent 的完整指令（它看不到这段聊天，要写清楚目标、文件、验收方法）",
          ),
        title: z.string().max(60).optional().describe("卡片标题，十来个字"),
        cwd: z
          .string()
          .max(1000)
          .optional()
          .describe("在哪个文件夹做（绝对路径）；省略 = 工作区第一个文件夹"),
        profile: z
          .enum(AGENT_PROFILES)
          .optional()
          .describe("这次任务的档位，只能比电脑的档位更严（例如只读分析）"),
        isolation: z
          .enum(ISOLATIONS)
          .optional()
          .describe(
            "worktree / copy = 一次性副本（改动要用户点「应用改动」）；none = 直接改；bwrap / sandbox-exec / docker = 系统级沙盒。省略 = 电脑的默认设置",
          ),
        network: z
          .boolean()
          .optional()
          .describe("false = 这次任务断网（只在电脑允许时有效）"),
      });
      result.push(
        {
          name: "device_agent_list",
          ref: "local-agents/list",
          effect: "read",
          description:
            "列出用户在线电脑上的本地 agent（已安装的 Claude Code / Codex / OpenCode… 和 ChisaBot 内置）、权限档位、可用的沙盒和工作区文件夹。",
          parameters: z.object({}),
          ...(grantedInstances.length === 0 ? { guidance } : {}),
          execute: async () => {
            const fresh = await Promise.all(
              online.map(async (device) => {
                const settings = await settingsFor(device.id);
                return {
                  deviceId: device.id,
                  name: device.name,
                  profile: effectiveProfile(settings, device),
                  profileLabel:
                    PROFILE_INFO[effectiveProfile(settings, device)].label,
                  workspaceRoots: effectiveRoots(settings, device.allowedRoots),
                  defaultIsolation: settings.isolation,
                  network: settings.network,
                  defaultAgent: settings.defaultAgent,
                  agents: (
                    settings.detected?.agents ?? [
                      { kind: "builtin", version: null, path: null },
                    ]
                  ).map((a) => ({
                    agent: a.kind,
                    label: LOCAL_AGENT_INFO[a.kind]?.label,
                    version: a.version,
                  })),
                  sandboxes: Object.entries(settings.detected?.sandboxes ?? {})
                    .filter(([, v]) => v)
                    .map(([k]) => k),
                  shellCapability: device.capabilities.shell,
                };
              }),
            );
            return JSON.stringify({ devices: fresh });
          },
        },
        {
          name: "device_agent_run",
          ref: "local-agents/run",
          description:
            "把一件事交给用户电脑上的本地 agent（Claude Code、Codex、ChisaBot 内置…）去做，立刻返回并在聊天里显示任务卡片（实时输出、停止、改动）。结果之后作为一条消息回到这里。",
          parameters: runSchema,
          execute: async (raw) => {
            try {
              const args = runSchema.parse(raw);
              const task = await start({
                ownerUserId: input.ownerUserId,
                botId: input.botId,
                botName: input.botName,
                threadId: input.threadId,
                device: args.deviceId,
                agent: args.agent,
                task: args.task,
                title: args.title,
                cwd: args.cwd,
                profile: args.profile,
                isolation: args.isolation,
                network: args.network,
              });
              return JSON.stringify({
                taskId: task.id,
                status: task.status,
                device: task.deviceName,
                agent: LOCAL_AGENT_INFO[task.agent].label,
                profile: profileLine(task),
                cwd: task.cwd,
                note:
                  task.status === "pending_approval"
                    ? "已在网页 / 手机 / 电脑上弹出审批，用户批准后开始。结果会作为一条消息回到这里，现在不用等。"
                    : "已经开始，结果会作为一条消息回到这里，现在不用等。",
              });
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "device_agent_status",
          ref: "local-agents/status",
          effect: "read",
          description:
            "看本地 agent 任务的状态、追问卡和最近输出（不给 taskId = 这段对话里最近的任务）；提供 waitMs（≤30000ms）可阻塞长轮询等待状态变化。",
          parameters: z.object({
            taskId: z.string().optional(),
            waitMs: z
              .number()
              .int()
              .min(0)
              .max(MAX_LOCAL_AGENT_WAIT_MS)
              .optional()
              .describe("长轮询等待状态变化的毫秒数（上限 30000）"),
          }),
          execute: async (raw) => {
            try {
              const { taskId, waitMs } = z
                .object({
                  taskId: z.string().optional(),
                  waitMs: z
                    .number()
                    .int()
                    .min(0)
                    .max(MAX_LOCAL_AGENT_WAIT_MS)
                    .optional(),
                })
                .parse(raw);
              if (taskId) {
                await assertToolTargetAllowed(taskId, "查询");
              }
              const list = taskId
                ? [
                    await waitForStatusChange(
                      input.ownerUserId,
                      taskId,
                      waitMs ?? 0,
                    ),
                  ]
                : (await forThread(input.ownerUserId, input.threadId)).slice(
                    -3,
                  );
              return JSON.stringify(
                list.map((t) => {
                  const source = `local-agent:${t.instanceId ?? t.agent}`;
                  return {
                    taskId: t.id,
                    sessionId: t.sessionId ?? null,
                    title: t.title,
                    status: t.status,
                    step: wrapSubagentStepForModel(t.step, source),
                    pendingInput: wrapPendingInputForModel(
                      t.pendingInput,
                      source,
                    ),
                    continuable: t.continuable ?? false,
                    turnCount: t.turnCount ?? 1,
                    recent: wrapSubagentRecentForModel(
                      t.lines.slice(-8),
                      source,
                    ),
                    diff: t.diff
                      ? {
                          files: t.diff.files.length,
                          added: t.diff.added,
                          removed: t.diff.removed,
                          pending: t.diff.pending,
                        }
                      : null,
                    error: wrapSubagentErrorForModel(t.error, source),
                  };
                }),
              );
            } catch (error) {
              return refuse(error);
            }
          },
        },
        {
          name: "device_agent_stop",
          ref: "local-agents/stop",
          description: "停止一个本地 agent 任务。",
          parameters: z.object({ taskId: z.string().min(1) }),
          execute: async (raw) => {
            try {
              const { taskId } = z
                .object({ taskId: z.string().min(1) })
                .parse(raw);
              await assertToolTargetAllowed(taskId, "停止");
              const task = await stop(input.ownerUserId, taskId, "bot");
              return JSON.stringify({ taskId: task.id, status: task.status });
            } catch (error) {
              return refuse(error);
            }
          },
        },
      );
    }

    // 同上下文多轮续接（仅限已结束子代理任务的后续指令；needs_input 追问只能由人类用户通过界面答复入口提交）
    if (online.length > 0 || grantedInstances.length > 0 || dshSubagent) {
      const continueSchema = z.object({
        taskId: z
          .string()
          .min(1)
          .optional()
          .describe("要续接的任务 ID（与 sessionId 至少提供一个）"),
        sessionId: z
          .string()
          .min(1)
          .optional()
          .describe("底层上下文会话 ID（thread/resume 续接）"),
        prompt: z
          .string()
          .min(1)
          .max(20_000)
          .describe("在同一 worktree 与上下文中续派的后续指令"),
        mode: z
          .enum(["wait", "async"])
          .optional()
          .describe("wait（默认）= 等待本轮完成或新追问；async = 后台异步继续"),
        waitTimeoutMs: z.number().int().min(1000).max(180_000).optional(),
      });
      result.push({
        name: "local_agent_continue",
        ref: "local-agents/continue",
        description:
          "基于已完成/已停止子代理任务的 taskId 或 sessionId 在同一 worktree 与上下文中续派后续指令（thread/resume）。严禁用于代答 needs_input 追问。",
        parameters: continueSchema,
        execute: async (raw) => {
          try {
            if (
              raw &&
              typeof raw === "object" &&
              "answers" in raw &&
              (raw as Record<string, unknown>).answers !== undefined
            ) {
              throw new LocalAgentError(
                "子代理追问（needs_input）必须由人类用户在界面追问卡片中直接提交答复，模型工具无权代答。",
                403,
              );
            }
            const args = continueSchema.parse(raw);
            const targetRow = await ownedByTaskOrSession(input.ownerUserId, {
              taskId: args.taskId,
              sessionId: args.sessionId,
            });
            await assertToolTargetAllowed(targetRow.id, "续接");
            const outcome = await continueTask({
              ownerUserId: input.ownerUserId,
              taskId: targetRow.id,
              prompt: args.prompt,
              mode: args.mode ?? "wait",
              waitTimeoutMs: args.waitTimeoutMs,
              callerParentRunId: input.parentRunId ?? null,
              callerParentTaskId: input.parentTaskId ?? null,
              callerAllowedToolNames: input.parentAllowedToolNames ?? null,
              callerInitiator: input.parentInitiator ?? null,
            });
            return formatOutcome(outcome);
          } catch (error) {
            return refuse(error);
          }
        },
      });
    }

    return result;
  }

  // ── 接口 ──────────────────────────────────────────────────────────────

  const driverConfigSchema: z.ZodType<AgentDriverConfig> = z
    .object({
      commandPath: z.string().max(600).nullable().optional(),
      homePath: z.string().max(600).nullable().optional(),
      shadowHomePath: z.string().max(600).nullable().optional(),
      extraArgs: z.array(z.string().max(500)).max(40).optional(),
      model: z.string().max(200).nullable().optional(),
      baseUrl: z.string().max(600).nullable().optional(),
      fixProxy: z.boolean().optional(),
      protocolMode: z.enum(["auto", "acp", "cli"]).optional(),
      acpSource: z.enum(["registry", "local"]).optional(),
      acpAgentId: z.string().max(120).nullable().optional(),
      acpLauncher: z.enum(["npx", "uvx", "binary", "custom"]).optional(),
      acpPackage: z.string().max(300).nullable().optional(),
      authMethodId: z.string().max(120).nullable().optional(),
      stdinPrompt: z.boolean().optional(),
      outputFormat: z.enum(["text", "jsonl"]).optional(),
      defaultIsolation: z.enum(ISOLATIONS).nullable().optional(),
      maxProfile: z.enum(AGENT_PROFILES).nullable().optional(),
      requireStartApproval: z.boolean().optional(),
    })
    .strict();

  const envVarInputSchema = z
    .object({
      name: z.string().min(1).max(120),
      value: z.string().max(8000).optional(),
      sensitive: z.boolean().optional(),
      keepExisting: z.boolean().optional(),
    })
    .strict();

  const instanceCreateSchema = z
    .object({
      environmentId: z.string().min(1).max(120),
      driver: z.enum(AGENT_DRIVER_KINDS),
      name: z.string().min(1).max(80),
      slug: z.string().max(60).optional(),
      description: z.string().max(1000).optional(),
      enabled: z.boolean().optional(),
      allowAsCore: z.boolean().optional(),
      allowAsSubagent: z.boolean().optional(),
      exposeAsTool: z.boolean().optional(),
      config: driverConfigSchema.optional(),
      envVars: z.array(envVarInputSchema).max(50).optional(),
    })
    .strict();

  const instancePatchSchema = z
    .object({
      environmentId: z.string().min(1).max(120).optional(),
      name: z.string().min(1).max(80).optional(),
      slug: z.string().max(60).optional(),
      description: z.string().max(1000).optional(),
      enabled: z.boolean().optional(),
      allowAsCore: z.boolean().optional(),
      allowAsSubagent: z.boolean().optional(),
      exposeAsTool: z.boolean().optional(),
      sortOrder: z.number().int().min(0).max(10_000).optional(),
      config: driverConfigSchema.optional(),
      envVars: z.array(envVarInputSchema).max(50).optional(),
    })
    .strict();

  const botGrantPatchSchema = z
    .object({
      mode: z.enum(BOT_AGENT_GRANT_MODES).optional(),
      instanceIds: z.array(z.string().min(1).max(120)).max(200).optional(),
      exposeNamedTools: z.boolean().optional(),
      allowNestedSubagents: z.boolean().optional(),
      maxDepth: z.number().int().min(1).max(5).optional(),
    })
    .strict();

  const antigravityInstallSchema = z
    .object({
      force: z.boolean().optional(),
      version: z.string().trim().min(1).max(80).optional(),
    })
    .strict();

  const antigravityLoginStartSchema = z
    .object({
      authMethodId: z.string().trim().min(1).max(120).optional(),
      restart: z.boolean().optional(),
    })
    .strict();

  const antigravityLoginSubmitSchema = z
    .object({
      code: z
        .string()
        .trim()
        .min(1, "请粘贴授权码或回调页面完整链接。")
        .max(4096),
      sessionId: z.string().trim().min(1).max(120).optional(),
    })
    .strict();

  async function readOptionalJsonBody(req: {
    text: () => Promise<string>;
  }): Promise<unknown> {
    const raw = (await req.text()).trim();
    if (!raw) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new LocalAgentError("请求体不是合法 JSON。", 400);
    }
  }

  function queryAntigravityRuntimeStatus(
    environmentId: string,
    checkLatest: boolean,
  ): Promise<RuntimeStatusResult> {
    const reqId = `ag_status_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    return new Promise<RuntimeStatusResult>((resolve) => {
      let settled = false;
      const finishStatus = (res: RuntimeStatusResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        runtimeStatusPending.delete(reqId);
        resolve(res);
      };
      const timer = setTimeout(() => {
        finishStatus({
          ok: false,
          error: `查询 Antigravity 运行时状态超时（${Math.round(runtimeStatusTimeoutMs / 1000)} 秒未响应）。`,
        });
      }, runtimeStatusTimeoutMs);
      runtimeStatusPending.set(reqId, {
        environmentId,
        resolve: finishStatus,
      });
      const sent = sendToEnvironment(environmentId, {
        type: "agent_runtime_status",
        reqId,
        driver: "antigravity",
        ...(checkLatest ? { checkLatest: true } : {}),
      });
      if (!sent) {
        finishStatus({ ok: false, error: "宿主离线。" });
      }
    });
  }

  function requestAntigravityLogout(
    environmentId: string,
    spec: RuntimeInstanceSpec,
  ): Promise<{ sent: boolean; result: RuntimeLogoutResult }> {
    const reqId = `ag_logout_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
    return new Promise<{ sent: boolean; result: RuntimeLogoutResult }>(
      (resolve) => {
        let settled = false;
        const finishLogout = (sent: boolean, result: RuntimeLogoutResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          runtimeLogoutPending.delete(reqId);
          resolve({ sent, result });
        };
        const timer = setTimeout(() => {
          finishLogout(true, {
            ok: false,
            homePath: null,
            error: `退出登录超时（${Math.round(runtimeLogoutTimeoutMs / 1000)} 秒未响应）。`,
          });
        }, runtimeLogoutTimeoutMs);
        runtimeLogoutPending.set(reqId, {
          environmentId,
          resolve: (res) => finishLogout(true, res),
        });
        const sent = sendToEnvironment(environmentId, {
          type: "agent_runtime_logout",
          reqId,
          driver: "antigravity",
          instance: spec,
        });
        if (!sent) {
          finishLogout(false, {
            ok: false,
            homePath: null,
            error: "宿主离线。",
          });
        }
      },
    );
  }

  function routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>) {
    const app = new Hono<{ Variables: AppVariables }>();
    app.use("*", requireUser, bodyLimit({ maxSize: 65_536 }));
    app.onError((error, c) => {
      if (error instanceof LocalAgentError)
        return c.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        );
      if (error instanceof AgentInstanceValidationError)
        return c.json(
          { error: error.message, ...(error.code ? { code: error.code } : {}) },
          error.status,
        );
      if (error instanceof AgentInstanceConfigCorruptError)
        return c.json({ error: error.message, code: error.code }, error.status);
      if (error instanceof z.ZodError)
        return c.json({ error: error.issues[0]?.message ?? "参数不对。" }, 400);
      console.error(
        JSON.stringify({
          type: "local-agents-error",
          error: error.name,
          message: reasonWithoutStatement(error).slice(0, 200),
          route: c.req.path,
        }),
      );
      return c.json({ error: "本地 agent 暂时不可用，请重试。" }, 503);
    });

    const assertServerAdminIfNeeded = (
      actor: AppVariables["actor"],
      environmentId: string,
    ) => {
      if (environmentId === SERVER_ENVIRONMENT_ID && actor.role !== "admin") {
        throw new LocalAgentError(
          "只有管理员可以修改服务器本机的智能体提供方与受控目录设置。",
          403,
        );
      }
    };

    /** 读 memberAccess 的唯一入口（部署级设置，存在服务器环境自己的设置行里）。 */
    const serverMemberAccess = async () =>
      (await settingsFor(SERVER_ENVIRONMENT_ID)).memberAccess;

    /**
     * 使用层判定（授权写）：canUseServerHost 语义——管理员恒可，普通用户要部署
     * 放开 memberAccess。环境/提供方配置写仍走 assertServerAdminIfNeeded（只管理员）。
     */
    const assertServerAccessIfNeeded = async (
      actor: AppVariables["actor"],
      environmentId: string,
    ) => {
      if (
        environmentId === SERVER_ENVIRONMENT_ID &&
        !canUseServerHost(actor, await serverMemberAccess())
      )
        throw new LocalAgentError("服务器本机智能体当前只对管理员开放。", 403);
    };

    const ownEnvironment = async (actorId: string, envId: string) => {
      const target = await resolveTargetDevice(actorId, envId);
      if (!target) throw new LocalAgentError("没有这个运行环境。", 404);
      return target;
    };

    const ownDevice = async (actorId: string, deviceId: string) => {
      if (deviceId === SERVER_ENVIRONMENT_ID) {
        return ownEnvironment(actorId, deviceId);
      }
      const device = await deviceStore.get(deviceId);
      if (!device || device.ownerUserId !== actorId)
        throw new LocalAgentError("没有这台设备。", 404);
      return device;
    };

    app.get("/presets", (c) =>
      c.json({
        presets: AGENT_PROVIDER_PRESETS,
        specs: AGENT_DRIVER_SPECS,
      }),
    );

    app.get("/acp-registry", async (c) => {
      const query = c.req.query("q") ?? "";
      const refresh = c.req.query("refresh") === "1";
      const result = await listAcpRegistryEntries({ query, refresh });
      return c.json(result);
    });

    app.get("/environments", async (c) =>
      c.json({ environments: await listEnvironments(c.var.actor.id) }),
    );

    app.get("/environments/:id/settings", async (c) => {
      const envId = c.req.param("id");
      const target = await ownEnvironment(c.var.actor.id, envId);
      const settings = await settingsFor(target.id);
      return c.json({
        settings,
        effectiveRoots: effectiveRoots(settings, target.allowedRoots),
        envRoots: envId === SERVER_ENVIRONMENT_ID ? parseEnvServerRoots() : [],
        online: isEnvironmentOnline(target.id),
        tasks: await forDevice(c.var.actor.id, target.id),
      });
    });

    app.put("/environments/:id/settings", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const patch = settingsPatch.parse(await c.req.json());
      const settings = await saveSettings(c.var.actor.id, envId, patch);
      return c.json({ settings });
    });

    app.post("/environments/:id/probe-all", async (c) => {
      const envId = c.req.param("id");
      const instances = await probeEnvironment(c.var.actor.id, envId);
      return c.json({ instances });
    });

    app.post("/environments/:envId/default-workspace", async (c) => {
      const envId = c.req.param("envId");
      const result = await authorizeDefaultWorkspace(c.var.actor, envId);
      return c.json(result);
    });

    app.get("/environments/:id/antigravity/runtime", async (c) => {
      const envId = c.req.param("id");
      const target = await ownEnvironment(c.var.actor.id, envId);
      const checkLatestRaw = c.req.query("checkLatest");
      const checkLatest = checkLatestRaw === "1" || checkLatestRaw === "true";
      const existingJob = installJobsByEnv.get(target.id);
      const installJob = existingJob ? { ...existingJob.view } : null;
      if (!isEnvironmentOnline(target.id)) {
        return c.json({ online: false, runtime: null, installJob });
      }
      const res = await queryAntigravityRuntimeStatus(target.id, checkLatest);
      const latestJob = installJobsByEnv.get(target.id);
      const nextInstallJob = latestJob ? { ...latestJob.view } : null;
      if (!res.ok) {
        if (!isEnvironmentOnline(target.id)) {
          return c.json({
            online: false,
            runtime: null,
            installJob: nextInstallJob,
          });
        }
        return c.json({
          online: true,
          runtime: res.status ?? null,
          installJob: nextInstallJob,
          ...(res.error ? { error: res.error } : {}),
        });
      }
      return c.json({
        online: true,
        runtime: res.status ?? null,
        installJob: nextInstallJob,
      });
    });

    app.post("/environments/:id/antigravity/install", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const target = await ownEnvironment(c.var.actor.id, envId);
      const body = antigravityInstallSchema.parse(
        await readOptionalJsonBody(c.req),
      );
      if (!isEnvironmentOnline(target.id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法安装 Antigravity。",
          409,
        );
      }
      const existing = installJobsByEnv.get(target.id);
      if (existing && existing.view.status === "running") {
        return c.json({ installJob: { ...existing.view } });
      }
      if (existing) {
        if (existing.timer) clearTimeout(existing.timer);
        installJobEnvById.delete(existing.view.jobId);
      }
      const jobId = `ag_inst_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const nowIso = new Date().toISOString();
      const jobView: AntigravityInstallJobView = {
        jobId,
        environmentId: target.id,
        status: "running",
        stage: "checking",
        percent: null,
        downloadedBytes: 0,
        totalBytes: null,
        message: "正在向宿主发起安装…",
        version: body.version ?? null,
        binaryPath: null,
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
      };
      const stored: StoredInstallJob = {
        view: jobView,
        ownerUserId: c.var.actor.id,
      };
      stored.timer = setTimeout(() => {
        if (stored.view.status !== "running") return;
        const doneAt = new Date().toISOString();
        stored.view.status = "failed";
        stored.view.error = "安装超时，宿主长时间未返回结果。";
        stored.view.updatedAt = doneAt;
        stored.view.finishedAt = doneAt;
        stored.timer = undefined;
      }, INSTALL_JOB_TIMEOUT_MS);
      stored.timer.unref?.();
      installJobsByEnv.set(target.id, stored);
      installJobEnvById.set(jobId, target.id);
      pruneInstallJobs();
      const sent = sendToEnvironment(target.id, {
        type: "agent_runtime_install",
        jobId,
        driver: "antigravity",
        ...(body.force !== undefined ? { force: body.force } : {}),
        ...(body.version ? { version: body.version } : {}),
      });
      if (!sent) {
        if (stored.timer) clearTimeout(stored.timer);
        installJobEnvById.delete(jobId);
        if (installJobsByEnv.get(target.id)?.view.jobId === jobId) {
          installJobsByEnv.delete(target.id);
        }
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送安装指令。",
          409,
        );
      }
      const current = installJobsByEnv.get(target.id);
      return c.json({
        installJob: current ? { ...current.view } : { ...jobView },
      });
    });

    app.post("/environments/:id/antigravity/install/cancel", async (c) => {
      const envId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, envId);
      const target = await ownEnvironment(c.var.actor.id, envId);
      const existing = installJobsByEnv.get(target.id);
      if (!existing) {
        return c.json({ installJob: null });
      }
      if (existing.view.status === "running") {
        sendToEnvironment(target.id, {
          type: "agent_runtime_install_cancel",
          jobId: existing.view.jobId,
        });
        if (existing.timer) {
          clearTimeout(existing.timer);
          existing.timer = undefined;
        }
        const nowIso = new Date().toISOString();
        existing.view.status = "cancelled";
        existing.view.message = "已取消安装";
        existing.view.error = null;
        existing.view.updatedAt = nowIso;
        existing.view.finishedAt = nowIso;
      }
      return c.json({ installJob: { ...existing.view } });
    });

    app.get("/instances", async (c) => {
      const envId = c.req.query("environmentId") || undefined;
      const instances = await listInstances(c.var.actor.id, envId);
      return c.json({ instances });
    });

    app.post("/instances", async (c) => {
      const body = instanceCreateSchema.parse(await c.req.json());
      assertServerAdminIfNeeded(c.var.actor, body.environmentId);
      await ownEnvironment(c.var.actor.id, body.environmentId);
      const created = await instancesStore.createInstance({
        ownerUserId: c.var.actor.id,
        ...body,
      });
      // 若宿主在线，创建后顺手异步探活一次更新版本与认证状态
      if (isEnvironmentOnline(body.environmentId)) {
        const probed = await probeInstance(c.var.actor.id, created.id).catch(
          () => created,
        );
        return c.json({ instance: probed }, 201);
      }
      return c.json({ instance: created }, 201);
    });

    app.get("/instances/:id", async (c) => {
      const inst = await instancesStore.getInstance(
        c.var.actor.id,
        c.req.param("id"),
      );
      if (
        !inst ||
        (inst.environmentId === SERVER_ENVIRONMENT_ID &&
          !(await serverHostAllowedFor(c.var.actor.id)))
      )
        throw new LocalAgentError("没有这个智能体实例。", 404);
      return c.json({ instance: inst });
    });

    const updateHandler = async (c: {
      var: { actor: AppVariables["actor"] };
      req: { param: (k: string) => string; json: () => Promise<unknown> };
      json: (body: unknown, status?: number) => Response;
    }) => {
      const id = c.req.param("id");
      const existing = await instancesStore.getRow(c.var.actor.id, id);
      if (!existing) throw new LocalAgentError("没有这个智能体实例。", 404);
      assertServerAdminIfNeeded(c.var.actor, existing.environment_id);
      const patch = instancePatchSchema.parse(await c.req.json());
      const rebindingEnvironment =
        patch.environmentId !== undefined &&
        patch.environmentId.trim() !== existing.environment_id;
      if (rebindingEnvironment && patch.environmentId) {
        const nextEnvId = patch.environmentId.trim();
        assertServerAdminIfNeeded(c.var.actor, nextEnvId);
        await ownEnvironment(c.var.actor.id, nextEnvId);
      }
      const updated = await instancesStore.updateInstance(
        c.var.actor.id,
        id,
        patch,
      );
      if (!updated) throw new LocalAgentError("没有这个智能体实例。", 404);
      if (rebindingEnvironment) {
        // 重绑运行环境后清空该实例旧工作区覆盖，强制按新宿主允许工作区边界重新校验。
        await sql
          .unsafe(
            "UPDATE chisabot_user_bot_core_overrides SET workspace_root = NULL, updated_at = now() WHERE owner_user_id = $1 AND core_target = $2",
            [c.var.actor.id, `instance:${id}`],
          )
          .catch(() => {});
        if (isEnvironmentOnline(updated.environmentId)) {
          const probed = await probeInstance(c.var.actor.id, updated.id).catch(
            () => updated,
          );
          return c.json({ instance: probed });
        }
      }
      return c.json({ instance: updated });
    };

    app.put("/instances/:id", (c) => updateHandler(c as never));
    app.patch("/instances/:id", (c) => updateHandler(c as never));

    app.delete("/instances/:id", async (c) => {
      const id = c.req.param("id");
      const existing = await instancesStore.getRow(c.var.actor.id, id);
      if (!existing) throw new LocalAgentError("没有这个智能体实例。", 404);
      assertServerAdminIfNeeded(c.var.actor, existing.environment_id);
      clearLoginSessionForInstance(id, true);
      await instancesStore.deleteInstance(c.var.actor.id, id);
      return c.json({ deleted: true });
    });

    app.post("/instances/:id/probe", async (c) => {
      const instance = await probeInstance(c.var.actor.id, c.req.param("id"));
      return c.json({ instance });
    });

    const requireAntigravityInstance = async (
      actor: AppVariables["actor"],
      id: string,
      requireWrite: boolean,
    ) => {
      const row = await instancesStore.getRow(actor.id, id);
      if (!row) throw new LocalAgentError("没有这个智能体实例。", 404);
      if (requireWrite) {
        assertServerAdminIfNeeded(actor, row.environment_id);
      }
      if (row.environment_id === SERVER_ENVIRONMENT_ID) {
        if (!(await serverHostAllowedFor(actor.id))) {
          throw new LocalAgentError("没有这个智能体实例。", 404);
        }
      } else if (requireWrite) {
        await ownEnvironment(actor.id, row.environment_id);
      }
      if (row.driver !== "antigravity") {
        throw new LocalAgentError("仅 Antigravity 实例支持该操作。", 400);
      }
      return row;
    };

    app.get("/instances/:id/antigravity/login", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        false,
      );
      const stored = loginSessionsByInstance.get(row.id);
      return c.json({
        session:
          stored && stored.ownerUserId === c.var.actor.id
            ? { ...stored.view }
            : null,
      });
    });

    app.post("/instances/:id/antigravity/login", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      const body = antigravityLoginStartSchema.parse(
        await readOptionalJsonBody(c.req),
      );
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发起 Antigravity 登录。",
          409,
        );
      }
      const existing = loginSessionsByInstance.get(row.id);
      const existingActive =
        existing &&
        existing.ownerUserId === c.var.actor.id &&
        (existing.view.status === "running" ||
          existing.view.status === "awaiting_auth");
      if (existingActive && !body.restart) {
        return c.json({ session: { ...existing.view } });
      }
      if (existing) {
        clearLoginSessionForInstance(row.id, true);
      }
      const spec = await instancesStore.toRuntimeSpec(row);
      const sessionId = `ag_login_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const nowIso = new Date().toISOString();
      const sessionView: AntigravityLoginSessionView = {
        sessionId,
        instanceId: row.id,
        environmentId: row.environment_id,
        status: "running",
        stage: "starting",
        authUrl: null,
        userCode: null,
        message: "正在启动 Antigravity 登录流程…",
        authenticated: false,
        authLabel: null,
        email: null,
        homePath: row.probe?.homePath ?? row.config?.homePath ?? null,
        error: null,
        startedAt: nowIso,
        updatedAt: nowIso,
        finishedAt: null,
      };
      const stored: StoredLoginSession = {
        view: sessionView,
        ownerUserId: c.var.actor.id,
      };
      stored.timer = setTimeout(() => {
        if (
          stored.view.status !== "running" &&
          stored.view.status !== "awaiting_auth"
        )
          return;
        sendToEnvironment(row.environment_id, {
          type: "agent_runtime_login_cancel",
          sessionId,
        });
        const doneAt = new Date().toISOString();
        stored.view.status = "failed";
        stored.view.authUrl = null;
        stored.view.error = "登录会话已超时，请重新发起登录。";
        stored.view.updatedAt = doneAt;
        stored.view.finishedAt = doneAt;
        stored.timer = undefined;
      }, LOGIN_SESSION_TIMEOUT_MS);
      stored.timer.unref?.();
      loginSessionsByInstance.set(row.id, stored);
      loginSessionInstanceById.set(sessionId, row.id);
      pruneLoginSessions();
      const sent = sendToEnvironment(row.environment_id, {
        type: "agent_runtime_login_start",
        sessionId,
        driver: "antigravity",
        instance: spec,
        ...(body.authMethodId ? { authMethodId: body.authMethodId } : {}),
      });
      if (!sent) {
        clearLoginSessionForInstance(row.id, false);
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送登录指令。",
          409,
        );
      }
      const current = loginSessionsByInstance.get(row.id);
      return c.json({
        session: current ? { ...current.view } : { ...sessionView },
      });
    });

    app.post("/instances/:id/antigravity/login/submit", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      // 严禁将 body.code 写入任何服务端日志
      const body = antigravityLoginSubmitSchema.parse(await c.req.json());
      const stored = loginSessionsByInstance.get(row.id);
      if (
        !stored ||
        stored.ownerUserId !== c.var.actor.id ||
        (stored.view.status !== "running" &&
          stored.view.status !== "awaiting_auth")
      ) {
        throw new LocalAgentError(
          "当前没有进行中的登录会话，请重新发起登录。",
          409,
        );
      }
      if (stored.finalizing) {
        throw new LocalAgentError("登录结果正在确认中，请稍候。", 409);
      }
      if (body.sessionId && body.sessionId !== stored.view.sessionId) {
        throw new LocalAgentError(
          "登录会话已过期或不匹配，请重新发起登录。",
          409,
        );
      }
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法提交授权码。",
          409,
        );
      }
      const prevStage = stored.view.stage;
      const prevStatus = stored.view.status;
      const prevMessage = stored.view.message;
      stored.view.stage = "submitting";
      stored.view.status = "running";
      stored.view.message = "正在提交授权码并验证登录…";
      stored.view.updatedAt = new Date().toISOString();
      const sent = sendToEnvironment(row.environment_id, {
        type: "agent_runtime_login_submit",
        sessionId: stored.view.sessionId,
        code: body.code,
      });
      if (!sent) {
        stored.view.stage = prevStage;
        stored.view.status = prevStatus;
        stored.view.message = prevMessage;
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送授权码。",
          409,
        );
      }
      const current = loginSessionsByInstance.get(row.id);
      return c.json({
        session: current ? { ...current.view } : { ...stored.view },
      });
    });

    app.post("/instances/:id/antigravity/login/cancel", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      const stored = loginSessionsByInstance.get(row.id);
      if (!stored || stored.ownerUserId !== c.var.actor.id) {
        return c.json({ session: null });
      }
      if (
        stored.view.status === "running" ||
        stored.view.status === "awaiting_auth"
      ) {
        sendToEnvironment(row.environment_id, {
          type: "agent_runtime_login_cancel",
          sessionId: stored.view.sessionId,
        });
        if (stored.timer) {
          clearTimeout(stored.timer);
          stored.timer = undefined;
        }
        const nowIso = new Date().toISOString();
        stored.view.status = "cancelled";
        stored.view.authUrl = null;
        stored.view.error = null;
        stored.view.message = "已取消登录";
        stored.view.updatedAt = nowIso;
        stored.view.finishedAt = nowIso;
      }
      return c.json({ session: { ...stored.view } });
    });

    app.post("/instances/:id/antigravity/logout", async (c) => {
      const row = await requireAntigravityInstance(
        c.var.actor,
        c.req.param("id"),
        true,
      );
      if (!isEnvironmentOnline(row.environment_id)) {
        throw new LocalAgentError("目标运行环境当前离线，无法退出登录。", 409);
      }
      const spec = await instancesStore.toRuntimeSpec(row);
      const { sent, result } = await requestAntigravityLogout(
        row.environment_id,
        spec,
      );
      if (!sent) {
        throw new LocalAgentError(
          "目标运行环境当前离线，无法发送退出登录指令。",
          409,
        );
      }
      if (!result.ok) {
        return c.json({
          ok: false,
          homePath: result.homePath ?? null,
          probe: null,
          error: result.error ?? "退出登录失败。",
        });
      }
      clearLoginSessionForInstance(row.id, true);
      const probed = await probeInstance(c.var.actor.id, row.id).catch(
        () => null,
      );
      return c.json({
        ok: true,
        homePath: result.homePath ?? probed?.probe?.homePath ?? null,
        probe: probed?.probe ?? null,
      });
    });

    async function buildBotGrantsResponse(
      actor: { id: string; role: ChisaBotRole },
      botId: string,
      savedGrant?: BotAgentGrant,
    ): Promise<{
      grant: BotAgentGrant;
      instances: AgentInstanceView[];
      targets: BotSubagentCatalogItem[];
    }> {
      const [grant, allInstances] = await Promise.all([
        savedGrant
          ? Promise.resolve(savedGrant)
          : instancesStore.getBotGrant(actor.id, botId),
        instancesStore.listInstances(actor.id),
      ]);
      const visible = await visibleInstances(actor.id, allInstances);
      const includeDisabledDsh = grant.instanceIds.includes(
        BUILTIN_DSH_TARGET_ID,
      );
      let targets: BotSubagentCatalogItem[];
      if (coreContext.listSubagentTargetsForBot) {
        targets = await coreContext.listSubagentTargetsForBot(actor, botId, {
          includeDisabledDsh,
        });
      } else {
        const [dshHealth, dshSubagent, effectiveCore] = await Promise.all([
          coreContext.getDshHealthPassive
            ? coreContext.getDshHealthPassive(actor.id).catch(() => ({
                status: "unavailable" as const,
                nodeVersion: null,
                nodeSupported: false,
                runtimeEntryFound: false,
                running: false,
                checkedAt: null,
              }))
            : Promise.resolve<DshPassiveHealthView>({
                status: "unavailable",
                nodeVersion: null,
                nodeSupported: false,
                runtimeEntryFound: false,
                running: false,
                checkedAt: null,
              }),
          coreContext.getDshSubagentConfig
            ? coreContext.getDshSubagentConfig().catch(() => ({
                enabled: false,
                exposeAsTool: true,
                description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
                maxDepth: 2,
              }))
            : Promise.resolve<DshSubagentConfig>({
                enabled: false,
                exposeAsTool: true,
                description: DEFAULT_DSH_SUBAGENT_DESCRIPTION,
                maxDepth: 2,
              }),
          coreContext.getEffectiveBotCanonicalTarget
            ? coreContext
                .getEffectiveBotCanonicalTarget(actor, botId)
                .catch(() => null)
            : Promise.resolve(null),
        ]);
        targets = buildSubagentTargetsCatalog({
          dshHealth,
          dshSubagent,
          instances: visible,
          effectiveBotCanonicalTarget: effectiveCore,
          includeDisabledDsh,
        });
      }
      return {
        grant,
        instances: visible.map((inst) => ({
          ...inst,
          probe: sanitizePublicAgentProbe(inst.probe, inst.driver),
        })),
        targets,
      };
    }

    app.get("/bots/:botId/grants", async (c) => {
      const botId = c.req.param("botId");
      return c.json(await buildBotGrantsResponse(c.var.actor, botId));
    });

    app.put("/bots/:botId/grants", async (c) => {
      const botId = c.req.param("botId");
      const patch = botGrantPatchSchema.parse(await c.req.json());
      if (
        options.botAccessible &&
        !(await options.botAccessible(c.var.actor.id, botId))
      )
        throw new LocalAgentError("没有这个机器人。", 404);
      if (patch.instanceIds?.length) {
        const serverIds = new Set(
          (
            await instancesStore.listRows(c.var.actor.id, SERVER_ENVIRONMENT_ID)
          ).map((r) => r.id),
        );
        if (patch.instanceIds.some((id) => serverIds.has(id)))
          await assertServerAccessIfNeeded(c.var.actor, SERVER_ENVIRONMENT_ID);
      }
      const grant = await instancesStore.saveBotGrant(
        c.var.actor.id,
        botId,
        patch,
      );
      return c.json(await buildBotGrantsResponse(c.var.actor, botId, grant));
    });

    app.get("/devices/:id", async (c) => {
      const device = await ownDevice(c.var.actor.id, c.req.param("id"));
      const settings = await settingsFor(device.id);
      return c.json({
        settings,
        effectiveRoots: effectiveRoots(settings, device.allowedRoots),
        online: isEnvironmentOnline(device.id),
        tasks: await forDevice(c.var.actor.id, device.id),
      });
    });
    app.put("/devices/:id", async (c) => {
      const devId = c.req.param("id");
      assertServerAdminIfNeeded(c.var.actor, devId);
      const patch = settingsPatch.parse(await c.req.json());
      const settings = await saveSettings(c.var.actor.id, devId, patch);
      return c.json({ settings });
    });
    app.post("/devices/:id/detect", async (c) => {
      const device = await ownDevice(c.var.actor.id, c.req.param("id"));
      return c.json({
        sent: sendToEnvironment(device.id, { type: "agent_detect" }),
      });
    });
    app.get("/threads/:threadId/tasks", async (c) =>
      c.json({
        tasks: await forThread(c.var.actor.id, c.req.param("threadId")),
      }),
    );
    app.get("/tasks/:id", async (c) => {
      const waitMs = Number(c.req.query("waitMs") ?? 0) || 0;
      const task =
        waitMs > 0
          ? await waitForStatusChange(
              c.var.actor.id,
              c.req.param("id"),
              waitMs,
              true,
            )
          : view(await owned(c.var.actor.id, c.req.param("id")), true);
      return c.json({ task });
    });
    app.post("/tasks/:id/continue", async (c) => {
      const body = z
        .object({
          prompt: z.string().min(1).max(20_000).optional(),
          answers: z
            .record(z.string(), z.union([z.array(z.string()), z.string()]))
            .optional(),
          mode: z.enum(["wait", "async"]).optional(),
          waitTimeoutMs: z.number().int().min(1000).max(180_000).optional(),
        })
        .strict()
        .parse(await c.req.json());
      const outcome = await continueTask({
        ownerUserId: c.var.actor.id,
        taskId: c.req.param("id"),
        prompt: body.prompt,
        answers: body.answers,
        mode: body.mode ?? "async",
        waitTimeoutMs: body.waitTimeoutMs,
        callerParentRunId: null,
        callerParentTaskId: null,
      });
      return c.json(outcome);
    });
    app.post("/tasks/:id/answer", async (c) => {
      const body = z
        .object({
          answers: z.record(
            z.string(),
            z.union([z.array(z.string()), z.string()]),
          ),
          requestId: z.string().min(1).max(200),
          attempt: z.number().int().min(1).max(1000),
        })
        .strict()
        .parse(await c.req.json());
      const task = await answerPendingInput(
        c.var.actor.id,
        c.req.param("id"),
        body.answers,
        {
          requestId: body.requestId,
          attempt: body.attempt,
        },
      );
      return c.json({ task });
    });
    app.post("/tasks/:id/stop", async (c) =>
      c.json({ task: await stop(c.var.actor.id, c.req.param("id")) }),
    );
    app.post("/tasks/:id/apply", async (c) =>
      c.json({
        task: await applyChanges(c.var.actor.id, c.req.param("id"), false),
      }),
    );
    app.post("/tasks/:id/discard", async (c) =>
      c.json({
        task: await applyChanges(c.var.actor.id, c.req.param("id"), true),
      }),
    );
    return app;
  }

  return {
    ensure,
    recover,
    extension,
    instances: instancesStore,
    attachCoreContext,
    createCoreAgentsBridge,
    settingsFor,
    saveSettings,
    authorizeDefaultWorkspace,
    start,
    runSubagent,
    dispatchCoreAttempt,
    stopAttempt,
    subscribeTaskEvents,
    stopChildrenForParentRun,
    continueTask,
    answerPendingInput,
    waitForStatusChange,
    stop,
    applyChanges,
    forThread,
    forDevice,
    forgetDevice,
    listEnvironments,
    listInstances,
    serverHostAllowedFor,
    probeInstance,
    probeEnvironment,
    tools,
    routes,
    handleNodeMessage,
  };
}
