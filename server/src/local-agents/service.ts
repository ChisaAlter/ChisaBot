import type { LlmContentPart, LlmMessage } from "../../../shared/local-agents";
import type { ChisaBotRole } from "../auth/roles";
import type { RuntimeModelConnection } from "../conversation-runtime";
import type { Database } from "../db/client";
import type { DeviceHub } from "../devices/hub";
import type { DeviceStore } from "../devices/store";
import type { LocalRunControl } from "../local-conversations";
import type { ThreadInbox } from "../thread-inbox";
import type { TurnRunner } from "../turns/types";
import { createLocalAgentCoreDispatch } from "./core-dispatch";
import { createLocalAgentNodeProtocol } from "./node-protocol";
import { createLocalAgentRoutes } from "./routes";
import {
  BUILTIN_TOOLS,
  createLocalAgentRuntimeRegistry,
  type LocalAgentCoreContext,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  type LocalAgentRuntimeRegistryOptions,
} from "./runtime-registry";
import type { ServerAgentHost } from "./server-host";
import { createLocalAgentTaskStore } from "./task-store";
import { createLocalAgentTools } from "./tools";
import { createLocalAgentWorkspaceAuth } from "./workspace-auth";

export {
  BUILTIN_TOOLS,
  createLocalAgentRuntimeRegistry,
  type LocalAgentCoreContext,
  LocalAgentError,
  type LocalAgentRuntimeRegistry,
  type LocalAgentRuntimeRegistryOptions,
};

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

export type LocalAgentServiceOptions = {
  database: Database;
  hub: DeviceHub;
  deviceStore: Pick<DeviceStore, "get" | "forOwner" | "audit">;
  encryptionKey?: string;
  /** 可选：复用预先构造的下层运行时注册表（使 core-engine-service 可先依赖 registry，彻底消除晚绑定）。 */
  registry?: LocalAgentRuntimeRegistry;
  /** 一键授权默认沙箱工作区的基准数据目录（如 `<localDataDir>`，由配置层注入）。 */
  defaultWorkspaceBaseDir?: string;
  /** 可选：需要严格禁止默认工作区落入或重叠的额外敏感根目录（如 DB/profile 真实路径）。 */
  excludedWorkspaceRoots?: readonly string[];
  /** 构造期注入核心引擎与 DSH 子代理上下文（由调用方先构建下层 registry 与 core-engine-service，单向注入无循环）。 */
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
  const registry =
    options.registry ??
    createLocalAgentRuntimeRegistry({
      database: options.database,
      hub: options.hub,
      deviceStore: options.deviceStore,
      encryptionKey: options.encryptionKey,
      enableServerHost: options.enableServerHost,
      serverHost: options.serverHost,
      serverHostFactory: options.serverHostFactory,
      runtimeStatusTimeoutMs: options.runtimeStatusTimeoutMs,
      runtimeLogoutTimeoutMs: options.runtimeLogoutTimeoutMs,
      roleForUser: options.roleForUser,
    });

  const coreContext: LocalAgentCoreContext = { ...(options.coreContext ?? {}) };
  const getCoreContext = () => coreContext;

  const workspaceAuth = createLocalAgentWorkspaceAuth({
    registry,
    defaultWorkspaceBaseDir: options.defaultWorkspaceBaseDir,
    excludedWorkspaceRoots: options.excludedWorkspaceRoots,
  });

  const taskStore = createLocalAgentTaskStore({
    registry,
    inbox: options.inbox,
    control: options.control,
    deliverTurn: options.deliverTurn,
    agentOfThread: options.agentOfThread,
    resolveConnectionForAgent: options.resolveConnectionForAgent,
    generate: options.generate,
    timeoutMs: options.timeoutMs,
  });

  const coreDispatch = createLocalAgentCoreDispatch({
    registry,
    taskStore,
    getCoreContext,
  });

  const nodeProtocol = createLocalAgentNodeProtocol({
    registry,
    workspaceAuth,
    taskStore,
    coreDispatch,
  });

  registry.setServerHostMessageHandler(nodeProtocol.onServerHostMessage);

  const { tools } = createLocalAgentTools({
    registry,
    taskStore,
    coreDispatch,
  });

  const { routes } = createLocalAgentRoutes({
    registry,
    workspaceAuth,
    taskStore,
    coreDispatch,
    getCoreContext,
    botAccessible: options.botAccessible,
  });

  async function ensure() {
    await registry.ensureSchema();
    await taskStore.ensureSchema();
    registry.triggerServerHostDetect();
  }

  return {
    ensure,
    recover: taskStore.recover,
    extension: nodeProtocol.extension,
    instances: registry.instancesStore,
    settingsFor: registry.settingsFor,
    saveSettings: workspaceAuth.saveSettings,
    authorizeDefaultWorkspace: workspaceAuth.authorizeDefaultWorkspace,
    start: coreDispatch.start,
    runSubagent: coreDispatch.runSubagent,
    dispatchCoreAttempt: coreDispatch.dispatchCoreAttempt,
    stopAttempt: coreDispatch.stopAttempt,
    subscribeTaskEvents: taskStore.subscribeTaskEvents,
    stopChildrenForParentRun: coreDispatch.stopChildrenForParentRun,
    continueTask: coreDispatch.continueTask,
    answerPendingInput: coreDispatch.answerPendingInput,
    waitForStatusChange: taskStore.waitForStatusChange,
    stop: coreDispatch.stop,
    applyChanges: taskStore.applyChanges,
    forThread: taskStore.forThread,
    forDevice: taskStore.forDevice,
    forgetDevice: workspaceAuth.forgetDevice,
    listEnvironments: workspaceAuth.listEnvironments,
    listInstances: registry.listInstances,
    serverHostAllowedFor: registry.serverHostAllowedFor,
    probeInstance: workspaceAuth.probeInstance,
    probeEnvironment: workspaceAuth.probeEnvironment,
    tools,
    routes,
    handleNodeMessage: nodeProtocol.handleNodeMessage,
  };
}
