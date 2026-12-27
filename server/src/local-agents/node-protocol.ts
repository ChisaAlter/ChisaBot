import { BUILTIN_DSH_TARGET_ID } from "../../../shared/agent-core";
import {
  type AgentProbeState,
  type AntigravityInstallStage,
  type AntigravityLoginStage,
  type AntigravityRuntimeStatus,
  instanceAllowsSubagent,
  SERVER_ENVIRONMENT_ID,
} from "../../../shared/agent-providers";
import {
  type DeviceOperation,
  isMobilePlatform,
} from "../../../shared/devices";
import {
  ACTIVE_LOCAL_TASK,
  type AgentProfile,
  type DeviceAgentDetection,
  effectiveRoots,
  isAgentProfile,
  isInsideRoots,
  type LlmMessage,
  LOCAL_AGENT_KINDS,
  LOCAL_AGENT_MESSAGE_TYPES,
  type LocalAgentDiff,
  type LocalAgentLine,
  type LocalAgentPendingInput,
  type LocalAgentQuestion,
  narrowerProfile,
  PROFILE_INFO,
  profileAllows,
} from "../../../shared/local-agents";
import { isProviderFillerText } from "../../../shared/provider-filler-text";
import { wrapSubagentOutputForParent } from "../agents/dsh-subagent-runner";
import { reasonWithoutStatement } from "../db/query-failure";
import type { DeviceRecord } from "../devices/store";
import { logger } from "../lib/logger";
import type { LocalAgentCoreDispatch } from "./core-dispatch";
import {
  ANTIGRAVITY_INSTALL_STAGES,
  ANTIGRAVITY_LOGIN_STAGES,
  clip,
  effectiveProfile,
  LLM_CALLS_PER_TASK,
  type LocalAgentRuntimeRegistry,
  SERVER_DIRECT_NODE_MESSAGE_TYPES,
  type ServerHostMessage,
  sanitizeDiff,
  serverAllowedRoots,
  type TaskRow,
  wrapPendingInputForModel,
  wrapSubagentErrorForModel,
  wrapSubagentRecentForModel,
  wrapSubagentStepForModel,
} from "./runtime-registry";
import { buildServerDeviceRecord, parseEnvServerRoots } from "./server-host";
import {
  isPinAbortedOrStopping,
  isPinStoppedOrTerminal,
  type LocalAgentTaskStore,
} from "./task-store";
import type { LocalAgentWorkspaceAuth } from "./workspace-auth";
export type NodeProtocolDeps = {
  registry: LocalAgentRuntimeRegistry;
  workspaceAuth: LocalAgentWorkspaceAuth;
  taskStore: LocalAgentTaskStore;
  coreDispatch: LocalAgentCoreDispatch;
};

export type LocalAgentNodeProtocol = ReturnType<
  typeof createLocalAgentNodeProtocol
>;

/**
 * 节点/宿主双向协议消息状态机（拆解原 1,187 行 `handleNodeMessage`）
 * 与设备 Hub 扩展 (`extension`) 及服务端宿主消息路由 (`onServerHostMessage`)。
 */
export function createLocalAgentNodeProtocol(deps: NodeProtocolDeps) {
  const { registry, workspaceAuth, taskStore, coreDispatch } = deps;
  const {
    sql,
    hub,
    instancesStore,
    probePending,
    runtimeStatusPending,
    runtimeLogoutPending,
    installJobsByEnv,
    installJobEnvById,
    loginSessionsByInstance,
    loginSessionInstanceById,
    settingsFor,
    writeSettings,
    isEnvironmentOnline,
    sendToEnvironment,
    serverHostAllowedFor,
    visibleInstances,
    resolveTargetDevice,
  } = registry;
  const { probeInstance, reprobeEnvironmentAntigravityInstances } =
    workspaceAuth;
  const {
    live,
    modelCalls,
    waiters,
    pendingApply,
    runInTx,
    lockExecutionChainTx,
    taskRow,
    liveOf,
    notifyTaskWaiters,
    emitTaskStreamEvent,
    pushLine,
    setStatus,
    finish,
    generate,
    waitForStatusChange,
  } = taskStore;
  const {
    deriveAncestorsFromTaskRow,
    isDescendantOrSiblingSubtask,
    resolveGrantedDshSubagent,
    runSubagent,
    continueTask,
    stop,
  } = coreDispatch;

  function handleProbeResult(message: ServerHostMessage) {
    const reqId = String(message.reqId ?? "");
    const pending = probePending.get(reqId);
    if (pending && message.probe && typeof message.probe === "object") {
      probePending.delete(reqId);
      pending(message.probe as Omit<AgentProbeState, "checkedAt">);
    }
  }

  function handleRuntimeStatusResult(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
  }

  function handleRuntimeLogoutResult(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
  }

  function handleRuntimeInstallProgress(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
  }

  function handleRuntimeInstallResult(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
  }

  function handleRuntimeLoginEvent(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
    } else if (typeof message.authUrl === "string" && message.authUrl.trim()) {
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
  }

  function handleRuntimeLoginResult(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
  }

  async function handleAgentsDetected(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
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
                a && (LOCAL_AGENT_KINDS as readonly string[]).includes(a.kind),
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
  }

  async function handleAgentStarted(
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
    if (!active || !row.capacity_active) return;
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

  async function handleAgentEvent(
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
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
      } catch { /* ignore: malformed payload falls back to default */ }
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
    // 第三方 CLI 的「自作主张」填充文本（OpenBot #41960 同类：Claude Code 在安静回合 resume
    // 后自己补写 `No response requested.`）：不是 agent 对任务的真实回复，不能透出为助手正文，
    // 也不能留进转录让用户看到一句莫名其妙的话。降级为 status 行进转录，不进文本流。
    const filler = kind === "text" && isProviderFillerText(rawText);
    if (filler) {
      logger.info(
        JSON.stringify({
          type: "provider-filler-text-suppressed",
          taskId,
          text: clip(rawText, 200),
        }),
      );
      pushLine(taskId, "status", rawText, step);
      emitTaskStreamEvent(taskId, {
        type: "status",
        text: rawText,
        step,
      });
      if (waiters.get(taskId)?.size) {
        notifyTaskWaiters(row);
      }
      return;
    }
    pushLine(taskId, kind, rawText, step);
    if (kind === "text") {
      emitTaskStreamEvent(taskId, {
        type: "text",
        text: rawText,
      });
    } else if (kind === "tool") {
      const toolCallId =
        typeof message.toolCallId === "string" ? message.toolCallId : undefined;
      const toolName =
        typeof message.toolName === "string" ? message.toolName : undefined;
      const args = typeof message.args === "string" ? message.args : undefined;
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
  }

  async function handleAgentDone(taskId: string, message: ServerHostMessage) {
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
  }

  async function handleAgentApplied(
    taskId: string,
    row: TaskRow,
    message: ServerHostMessage,
  ) {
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
      message.ok === true ? null : String(message.error ?? "应用改动失败。"),
    );
  }

  async function handleAgentLlm(
    record: DeviceRecord,
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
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
  }

  async function handleAgentApproval(
    record: DeviceRecord,
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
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
  }

  async function handleAgentNeedsInput(
    record: DeviceRecord,
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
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
                  typeof (opt as Record<string, unknown>).label === "string",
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
      const {
        pin,
        parentTask,
        task: lockedTask,
      } = await lockExecutionChainTx(tx, {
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
      if ((lockedTask.parent_run_id ?? null) !== (row.parent_run_id ?? null)) {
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
  }

  async function handleAgentSubcall(
    record: DeviceRecord,
    taskId: string,
    row: TaskRow,
    active: boolean,
    message: ServerHostMessage,
  ) {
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
      const instances = await visibleInstances(row.owner_user_id, grantedRows);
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
          title: typeof params.title === "string" ? params.title : undefined,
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
            pendingInput: wrapPendingInputForModel(t.pendingInput, subSource),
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
        const t = await waitForStatusChange(row.owner_user_id, subId, waitMs);
        const subSource = `subagent:${t.instanceId ?? t.agent}`;
        return void reply({
          ok: true,
          data: {
            taskId: t.id,
            sessionId: t.sessionId ?? null,
            status: t.status,
            step: wrapSubagentStepForModel(t.step, subSource),
            summary: wrapSubagentOutputForParent(t.summary, subSource),
            pendingInput: wrapPendingInputForModel(t.pendingInput, subSource),
            continuable: t.continuable ?? false,
            turnCount: t.turnCount ?? 1,
            recent: wrapSubagentRecentForModel(t.lines.slice(-10), subSource),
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
          prompt: typeof params.prompt === "string" ? params.prompt : undefined,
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
            pendingInput: wrapPendingInputForModel(t.pendingInput, subSource),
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

  async function handleNodeMessage(
    record: DeviceRecord,
    message: ServerHostMessage,
  ) {
    switch (message.type) {
      case "agent_probe_result":
        handleProbeResult(message);
        return;
      case "agent_runtime_status_result":
        handleRuntimeStatusResult(record, message);
        return;
      case "agent_runtime_logout_result":
        handleRuntimeLogoutResult(record, message);
        return;
      case "agent_runtime_install_progress":
        handleRuntimeInstallProgress(record, message);
        return;
      case "agent_runtime_install_result":
        handleRuntimeInstallResult(record, message);
        return;
      case "agent_runtime_login_event":
        handleRuntimeLoginEvent(record, message);
        return;
      case "agent_runtime_login_result":
        handleRuntimeLoginResult(record, message);
        return;
      case "agents_detected":
        await handleAgentsDetected(record, message);
        return;
      default:
        break;
    }

    const taskId = String(message.taskId ?? "");
    const row = taskId ? await taskRow(taskId) : null;
    // 只认这台设备自己的任务。
    if (!row || row.device_id !== record.id) return;
    const active = ACTIVE_LOCAL_TASK.includes(row.status);
    switch (message.type) {
      case "agent_started":
        await handleAgentStarted(taskId, row, active, message);
        return;
      case "agent_event":
        await handleAgentEvent(taskId, row, active, message);
        return;
      case "agent_done":
        await handleAgentDone(taskId, message);
        return;
      case "agent_applied":
        await handleAgentApplied(taskId, row, message);
        return;
      case "agent_llm":
        await handleAgentLlm(record, taskId, row, active, message);
        return;
      case "agent_approval":
        await handleAgentApproval(record, taskId, row, active, message);
        return;
      case "agent_needs_input":
        await handleAgentNeedsInput(record, taskId, row, active, message);
        return;
      case "agent_subcall":
        await handleAgentSubcall(record, taskId, row, active, message);
        return;
      default:
    }
  }

  const onServerHostMessage = (message: ServerHostMessage) => {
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
      logger.warn("server host message error", reasonWithoutStatement(err));
    });
  };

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
    async onMessage(record: DeviceRecord, message: ServerHostMessage) {
      if (!LOCAL_AGENT_MESSAGE_TYPES.has(message.type)) return;
      await handleNodeMessage(record, message);
    },
  };

  return {
    handleNodeMessage,
    onServerHostMessage,
    extension,
  };
}
