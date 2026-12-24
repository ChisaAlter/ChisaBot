import { randomUUID } from "node:crypto";
import {
  BUILTIN_DSH_TARGET_ID,
  type CanonicalTargetId,
  canonicalTargetFromSubagentId,
  DEFAULT_DSH_SUBAGENT_DESCRIPTION,
  type DshPassiveHealthView,
  type DshSubagentConfig,
} from "../../../shared/agent-core";
import {
  AGENT_DRIVER_SPECS,
  type AgentDriverKind,
  isAgentDriverKind,
  type RuntimeInstanceSpec,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import { isMobilePlatform } from "../../../shared/devices";
import {
  ACTIVE_LOCAL_TASK,
  type AgentProfile,
  effectiveRoots,
  ISOLATION_INFO,
  ISOLATIONS,
  type Isolation,
  isAgentProfile,
  isInsideRoots,
  LOCAL_AGENT_INFO,
  type LocalAgentContinueMessage,
  type LocalAgentKind,
  type LocalAgentRunMessage,
  type LocalAgentTaskStatus,
  type LocalAgentTaskView,
  narrowerProfile,
  profileLine,
} from "../../../shared/local-agents";
import {
  AgentCoreError,
  assertPinnedCoreSnapshotMatchesLive,
} from "../agents/core-engine-service";
import {
  type CoreRunPhase,
  decideSubagentDelegation,
  validatePendingInputAnswer,
} from "../agents/core-switching-state";
import {
  DshSubagentError,
  wrapSubagentOutputForParent,
} from "../agents/dsh-subagent-runner";
import type {
  DispatchCoreAttemptInput,
  DispatchCoreAttemptResult,
  StopCoreAttemptResult,
} from "../agents/provider-core-runtime";
import type { TargetEnvironmentSnapshot } from "../agents/target-catalog";
import type { AuditInitiator } from "../audit";
import { reasonWithoutStatement } from "../db/query-failure";
import type { DeviceRecord } from "../devices/store";
import { resolveDevice } from "../devices/tools";
import { logger } from "../lib/logger";
import {
  AgentInstanceConfigCorruptError,
  type InstanceRow,
} from "./instances-store";
import {
  buildFrozenInstanceSnapshot,
  clip,
  effectiveProfile,
  isDshSubagentRef,
  type LocalAgentCoreContext,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  NEEDS_INPUT_TIMEOUT_MS,
  PER_DEVICE_ACTIVE,
  PER_USER_ACTIVE,
  parseAncestorsColumn,
  type StartInput,
  type TaskDispatchIntent,
  type TaskRow,
} from "./runtime-registry";
import {
  isPinAbortedOrStopping,
  isPinStoppedOrTerminal,
  type LocalAgentTaskStore,
} from "./task-store";
export type CoreDispatchDeps = {
  registry: LocalAgentRuntimeRegistry;
  taskStore: LocalAgentTaskStore;
  getCoreContext: () => LocalAgentCoreContext;
};

export type LocalAgentCoreDispatch = ReturnType<
  typeof createLocalAgentCoreDispatch
>;

/**
 * Agent-Core 调度与子代理生命周期控制模块：
 * 承载 `dispatchCoreAttempt`、`startDshSubagent`、`start`、`runSubagent`、`continueTask`、
 * `answerPendingInput`、`stop`、`stopAttempt`、`stopChildrenForParentRun`、`stopChildrenForParentTask`
 * 与 `deriveParentExecutionContext`。
 */
export function createLocalAgentCoreDispatch(deps: CoreDispatchDeps) {
  const { registry, taskStore, getCoreContext } = deps;
  const {
    sql,
    hub,
    deviceStore,
    instancesStore,
    roleForUser,
    settingsFor,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    resolveTargetDevice,
  } = registry;
  const {
    timeoutMs,
    live,
    consumedInputRequests,
    waiters,
    deliveredInline,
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
    finish,
    dispatchQueued,
  } = taskStore;

  async function deriveAncestorsFromTaskRow(
    row: TaskRow,
  ): Promise<CanonicalTargetId[]> {
    const coreContext = getCoreContext();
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
    const coreContext = getCoreContext();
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
    const coreContext = getCoreContext();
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
          persistedMax !== null && typeof input.parentMaxDepth === "number"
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

  /** 在独立私有 DSH child session 中运行 `builtin:dsh` 子代理，零父线程租约占用。 */
  async function startDshSubagent(
    input: StartInput,
  ): Promise<LocalAgentTaskView> {
    const coreContext = getCoreContext();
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
      logger.warn(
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
    const coreContext = getCoreContext();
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
    const coreContext = getCoreContext();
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
      logger.warn("local agent start failed", error);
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
          const {
            pin,
            parentTask,
            task: lockedRow,
          } = await lockExecutionChainTx(tx, {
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
      throw new LocalAgentError(
        "不能通过子代理续接工具操作核心引擎回合。",
        403,
      );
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
      logger.warn("local agent continue dispatch failed", error);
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
    const coreContext = getCoreContext();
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

  return {
    deriveAncestorsFromTaskRow,
    isDescendantOrSiblingSubtask,
    resolveGrantedDshSubagent,
    deriveParentExecutionContext,
    startDshSubagent,
    dispatchCoreAttempt,
    stopAttempt,
    stopChildrenForParentRun,
    stopChildrenForParentTask,
    start,
    runSubagent,
    answerPendingInput,
    continueTask,
    stop,
  };
}
