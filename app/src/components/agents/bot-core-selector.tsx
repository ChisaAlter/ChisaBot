import {
  IconAlertTriangle,
  IconExternalLink,
  IconFolderCheck,
  IconLoader2,
} from "@tabler/icons-react";
import {
  type QueryClient,
  useIsMutating,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo, useMemo, useSyncExternalStore } from "react";
import { DriverIcon } from "@/components/agent-providers/driver-icon";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  authorizeDefaultWorkspaceMutationOptions,
  saveBotCoreMutationOptions,
} from "@/lib/agent-core/mutations";
import {
  agentCoreKeys,
  type BotCoreEngineStateView,
  type BotCoreSummaryView,
  botCoreQueryOptions,
  type CoreEngineReadiness,
  type CoreEngineTarget,
  coreReadinessTone,
  coreResolutionSourceLabel,
  installAgentCoreSync,
  type UnifiedEngineCatalogItem,
} from "@/lib/agent-core/queries";
import { type AuthenticatedUser, authKeys } from "@/lib/auth/keys";
import { objectConnectionKey } from "@/lib/connection-key";
import { SERVER_ENVIRONMENT_ID } from "@/lib/local-agents";
import { cn } from "@/lib/utils";

type PendingBotCoreSave = {
  seq: number;
  settled: Promise<{ ok: true } | { ok: false; error: unknown }>;
};

type BotCoreSaveTrackerState = {
  latestSeq: number;
  pendingSaves: Set<PendingBotCoreSave>;
  activeAdmissions: number;
  lastFailure: { seq: number; error: unknown } | null;
};

export type BotCoreAdmissionHandle = {
  /** 本次发送/重发/新会话接纳开始时的全局核心写入代次。 */
  readonly seq: number;
  /** 释放本次接纳租约（幂等）；最后一个相关接纳结束且无在途写入时立即回收失败记录与追踪条目。 */
  release: () => void;
};

type PendingSeedCoreAdmission = {
  text: string;
  admission: BotCoreAdmissionHandle;
};

let globalBotCoreSaveSeq = 0;

const botCoreSaveTrackers = new WeakMap<
  QueryClient,
  Map<string, BotCoreSaveTrackerState>
>();
const pendingSeedCoreAdmissions = new WeakMap<
  QueryClient,
  Map<string, PendingSeedCoreAdmission>
>();
const pendingBotCoreListeners = new Set<() => void>();

function subscribeBotCoreSave(listener: () => void): () => void {
  pendingBotCoreListeners.add(listener);
  return () => {
    pendingBotCoreListeners.delete(listener);
  };
}

function emitBotCoreSaveChange(): void {
  for (const listener of pendingBotCoreListeners) {
    listener();
  }
}

export function botCoreSaveMutationKey(agentId: string) {
  return agentCoreKeys.botMutation(agentId);
}

/** 读取当前全局核心写入代次，用于捕获发送/重发接纳窗口内新发生的核心切换失败。 */
export function getBotCoreSaveSeq(): number {
  return globalBotCoreSaveSeq;
}

function pruneBotCoreTrackerIfIdle(
  queryClient: QueryClient,
  agentId: string,
): void {
  const byAgent = botCoreSaveTrackers.get(queryClient);
  const state = byAgent?.get(agentId);
  if (!state) return;
  if (state.pendingSaves.size === 0 && state.activeAdmissions === 0) {
    state.lastFailure = null;
    byAgent?.delete(agentId);
  }
}

/**
 * 为一次发送、重发或新会话创建开启核心写入接纳租约。
 * 失败记录仅在存在仍可能读取它的活动接纳期间保留，最后一个相关操作释放租约后立即回收。
 */
export function beginBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
): BotCoreAdmissionHandle {
  const seq = globalBotCoreSaveSeq;
  if (!agentId) {
    return { seq, release: () => {} };
  }
  let byAgent = botCoreSaveTrackers.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    botCoreSaveTrackers.set(queryClient, byAgent);
  }
  let state = byAgent.get(agentId);
  if (!state) {
    state = {
      latestSeq: seq,
      pendingSaves: new Set(),
      activeAdmissions: 0,
      lastFailure: null,
    };
    byAgent.set(agentId, state);
  }
  state.activeAdmissions += 1;

  let released = false;
  return {
    seq,
    release: () => {
      if (released) return;
      released = true;
      const currentState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
      if (currentState) {
        currentState.activeAdmissions = Math.max(
          0,
          currentState.activeAdmissions - 1,
        );
      }
      pruneBotCoreTrackerIfIdle(queryClient, agentId);
    },
  };
}

/** 将 `/channel/new` 建会话前建立的接纳租约移交给新挂载的 `ChannelChat` 首条消息消费。 */
export function stashSeedBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
  text: string,
  admission: BotCoreAdmissionHandle,
): void {
  if (!agentId) {
    admission.release();
    return;
  }
  let byAgent = pendingSeedCoreAdmissions.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    pendingSeedCoreAdmissions.set(queryClient, byAgent);
  }
  const previous = byAgent.get(agentId);
  if (previous) {
    previous.admission.release();
  }
  byAgent.set(agentId, { text: text.trim(), admission });
}

/** 取出并消费由 `/channel/new` 移交给 `ChannelChat` 首条消息的接纳租约。 */
export function takeSeedBotCoreAdmission(
  queryClient: QueryClient,
  agentId: string,
  text: string,
): BotCoreAdmissionHandle | null {
  if (!agentId) return null;
  const byAgent = pendingSeedCoreAdmissions.get(queryClient);
  const entry = byAgent?.get(agentId);
  if (!entry || entry.text !== text.trim()) return null;
  byAgent?.delete(agentId);
  return entry.admission;
}

/** 仅供单测核验空闲回收：返回当前 `QueryClient` 下仍驻留的 Bot 核心写入追踪条目数。 */
export function getTrackedBotCoreEntryCountForTest(
  queryClient: QueryClient,
): number {
  return botCoreSaveTrackers.get(queryClient)?.size ?? 0;
}

function hasTrackedBotCoreSave(
  queryClient: QueryClient,
  agentId: string,
): boolean {
  if (!agentId) return false;
  return (
    (botCoreSaveTrackers.get(queryClient)?.get(agentId)?.pendingSaves.size ??
      0) > 0
  );
}

function formatBotCoreSaveFailure(error: unknown): Error {
  const detail =
    error instanceof Error && error.message
      ? error.message
      : "切换核心引擎失败，请重试。";
  return new Error(`核心引擎切换未完成：${detail}`);
}

/**
 * 登记一次按 Bot 的核心引擎保存请求，使聊天发送与重发入口能够实时感知、等待写入落盘，
 * 并在活动接纳窗口内保留失败结果；所有相关操作结束且无在途写入后立即回收条目与错误对象。
 */
export function trackBotCoreSave<T>(
  queryClient: QueryClient,
  agentId: string,
  promise: Promise<T>,
): Promise<T> {
  if (!agentId) return promise;
  let byAgent = botCoreSaveTrackers.get(queryClient);
  if (!byAgent) {
    byAgent = new Map();
    botCoreSaveTrackers.set(queryClient, byAgent);
  }
  let state = byAgent.get(agentId);
  if (!state) {
    state = {
      latestSeq: 0,
      pendingSaves: new Set(),
      activeAdmissions: 0,
      lastFailure: null,
    };
    byAgent.set(agentId, state);
  }
  const seq = ++globalBotCoreSaveSeq;
  state.latestSeq = seq;
  state.lastFailure = null;

  const entry: PendingBotCoreSave = {
    seq,
    settled: promise.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    ),
  };
  state.pendingSaves.add(entry);
  emitBotCoreSaveChange();

  void entry.settled.then((result) => {
    const currentState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
    if (currentState) {
      currentState.pendingSaves.delete(entry);
      if (!result.ok && currentState.latestSeq === seq) {
        // 仅当存在仍可能读取该结果的活动发送/重发接纳时保留失败记录；无活动接纳则立即回收。
        currentState.lastFailure =
          currentState.activeAdmissions > 0
            ? { seq, error: result.error }
            : null;
      } else if (result.ok && currentState.latestSeq === seq) {
        currentState.lastFailure = null;
      }
      pruneBotCoreTrackerIfIdle(queryClient, agentId);
    }
    emitBotCoreSaveChange();
  });

  return promise;
}

/** 当前 Bot 是否有在途的核心引擎切换写入（同时感知同步登记与 TanStack Query mutation 缓存）。 */
export function useBotCoreSaving(agentId: string): boolean {
  const queryClient = useQueryClient();
  const tracked = useSyncExternalStore(
    subscribeBotCoreSave,
    () => hasTrackedBotCoreSave(queryClient, agentId),
    () => false,
  );
  const mutating =
    useIsMutating({
      mutationKey: botCoreSaveMutationKey(agentId),
    }) > 0;
  return Boolean(agentId) && (tracked || mutating);
}

/**
 * 若当前 Bot 有在途核心引擎写入，等待其落盘成功后再放行发送/重发；
 * 若在途切换失败，或自 `sinceSeq`（本次接纳开始代次）之后发生了核心切换失败，
 * 遵循 fail-closed 直接抛错阻断本轮发送，避免悄悄按旧核心发出。
 */
export async function waitForBotCoreSave(
  queryClient: QueryClient,
  agentId: string,
  options?: { sinceSeq?: number },
): Promise<void> {
  if (!agentId) return;
  while (true) {
    const state = botCoreSaveTrackers.get(queryClient)?.get(agentId);
    if (!state || state.pendingSaves.size === 0) break;
    const snapshot = [...state.pendingSaves];
    const results = await Promise.all(snapshot.map((entry) => entry.settled));
    const failed = results.find(
      (result): result is { ok: false; error: unknown } => !result.ok,
    );
    if (failed) {
      throw formatBotCoreSaveFailure(failed.error);
    }
  }
  const latestState = botCoreSaveTrackers.get(queryClient)?.get(agentId);
  if (
    options?.sinceSeq !== undefined &&
    latestState?.lastFailure &&
    latestState.lastFailure.seq > options.sinceSeq
  ) {
    throw formatBotCoreSaveFailure(latestState.lastFailure.error);
  }
  if (
    queryClient.isMutating({
      mutationKey: botCoreSaveMutationKey(agentId),
    }) > 0
  ) {
    throw new Error("核心引擎正在切换，请稍后发送。");
  }
}

export type ResolvedBotModelMode =
  | {
      kind: "provider_managed";
      effectiveName: string;
      providerModelLabel: string | null;
    }
  | { kind: "chisabot_catalog" }
  | { kind: "loading" }
  | { kind: "error" };

/**
 * 统一解析 Bot 资料页与设置弹窗的模型管理模式：
 * - 当 `/api/agents/:id/core` 健康返回时优先使用核心详情；
 * - 当 `/core` 重验失败（`isError`）时绝不让旧 `coreQuery.data` 缓存压过已刷新的 `agent.coreEngine` 摘要：
 *   若摘要为 `provider_managed` 或时间戳已确认更新于旧详情，则优先消费摘要；无法确认新鲜度时进入可重新加载的未知态；
 * - 本地受管 Bot 在两者均未知时明确进入加载或错误态，严禁对已知外部核心回落渲染目录模型选择器。
 */
export function resolveBotModelMode(
  isLocalManagedBot: boolean,
  coreQuery: {
    data?: BotCoreEngineStateView;
    isPending: boolean;
    isError: boolean;
    dataUpdatedAt?: number;
  },
  summary: BotCoreSummaryView | undefined,
  summaryUpdatedAt?: number,
): ResolvedBotModelMode {
  if (!isLocalManagedBot) {
    return { kind: "chisabot_catalog" };
  }
  const detail = coreQuery.data;

  if (coreQuery.isError) {
    const summaryIsNewer =
      summaryUpdatedAt !== undefined &&
      (coreQuery.dataUpdatedAt === undefined ||
        summaryUpdatedAt > coreQuery.dataUpdatedAt);
    if (summary) {
      if (summary.modelMode === "provider_managed") {
        return {
          kind: "provider_managed",
          effectiveName: summary.effectiveName,
          providerModelLabel:
            detail && detail.effectiveTarget === summary.effectiveTarget
              ? (detail.providerModelLabel ?? null)
              : null,
        };
      }
      if (!detail || summaryIsNewer) {
        return { kind: "chisabot_catalog" };
      }
    }
    return { kind: "error" };
  }

  if (detail) {
    if (!detail.available) {
      return { kind: "chisabot_catalog" };
    }
    if (detail.modelMode === "provider_managed") {
      return {
        kind: "provider_managed",
        effectiveName: detail.effectiveName,
        providerModelLabel: detail.providerModelLabel ?? null,
      };
    }
    return { kind: "chisabot_catalog" };
  }
  if (summary) {
    if (summary.modelMode === "provider_managed") {
      return {
        kind: "provider_managed",
        effectiveName: summary.effectiveName,
        providerModelLabel: null,
      };
    }
    return { kind: "chisabot_catalog" };
  }
  if (coreQuery.isPending) {
    return { kind: "loading" };
  }
  return { kind: "error" };
}

export type CoreWorkspaceAuthorizationCapability = {
  needsWorkspace: boolean;
  environmentId: string | null;
  canAuthorize: boolean;
  readOnly: boolean;
};

/**
 * 统一判定当前操作人是否具备快捷授权默认工作区的环境写权限：
 * 优先消费后端下发的 `canConfigureWorkspace` 能力字段；旧服务端缺字段时，对 `server` 环境严格按管理员只读门禁兜底。
 */
export function resolveCoreWorkspaceAuthorization(
  data: BotCoreEngineStateView | undefined,
  activeOption: UnifiedEngineCatalogItem | undefined,
  currentUser: AuthenticatedUser | null | undefined,
): CoreWorkspaceAuthorizationCapability {
  if (
    !data?.available ||
    data.readiness.ready ||
    data.readiness.action !== "configure_workspace"
  ) {
    return {
      needsWorkspace: false,
      environmentId: null,
      canAuthorize: false,
      readOnly: false,
    };
  }
  const environmentId =
    data.workspaceEnvironmentId ?? activeOption?.environmentId ?? null;
  if (!environmentId) {
    return {
      needsWorkspace: true,
      environmentId: null,
      canAuthorize: false,
      readOnly: true,
    };
  }
  const serverCapability =
    typeof data.canConfigureWorkspace === "boolean"
      ? data.canConfigureWorkspace
      : typeof activeOption?.canConfigureWorkspace === "boolean"
        ? activeOption.canConfigureWorkspace
        : undefined;
  if (typeof serverCapability === "boolean") {
    return {
      needsWorkspace: true,
      environmentId,
      canAuthorize: serverCapability,
      readOnly: !serverCapability,
    };
  }
  if (environmentId === SERVER_ENVIRONMENT_ID) {
    const isAdmin = currentUser?.role === "admin";
    return {
      needsWorkspace: true,
      environmentId,
      canAuthorize: isAdmin,
      readOnly: !isAdmin,
    };
  }
  return {
    needsWorkspace: true,
    environmentId,
    canAuthorize: true,
    readOnly: false,
  };
}

function readinessShortLabel(readiness: CoreEngineReadiness): string {
  if (readiness.status === "ready") return "就绪";
  if (readiness.status === "standby") return "按需就绪";
  if (readiness.status === "auth_required") return "未认证";
  if (readiness.status === "offline") return "离线";
  if (readiness.code === "core_workspace_required") return "需工作区";
  if (readiness.status === "degraded") return "待配置";
  return "不可用";
}

function hostLabelOf(item: UnifiedEngineCatalogItem): string {
  if (item.environmentName) return item.environmentName;
  if (item.driver === "dsh") return "本机运行时";
  if (item.driver === "classic" || item.driver === "builtin") return "始终可用";
  return "未绑定环境";
}

function resolveDefaultOption(
  state: BotCoreEngineStateView,
): UnifiedEngineCatalogItem | undefined {
  return state.options.find((opt) => opt.isDefaultCore) ?? state.options[0];
}

function resolveActiveOption(
  state: BotCoreEngineStateView,
): UnifiedEngineCatalogItem | undefined {
  return state.options.find((opt) => opt.target === state.effectiveTarget);
}

/**
 * Fail-closed 核心引擎不可用拦截提示横幅（支持一键授权默认工作区或跳转提供方设置修复）。
 * 在 `/bots/$agentId` 顶栏下方与 `BotCoreSelector` 内复用。
 */
export function BotCoreReadinessAlert({
  agentId,
  onNavigateAway,
  className,
}: {
  agentId: string;
  onNavigateAway?: () => void;
  className?: string;
}) {
  const queryClient = useQueryClient();
  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const authorizeWorkspace = useMutation(
    authorizeDefaultWorkspaceMutationOptions(queryClient),
  );

  const data = coreQuery.data;
  if (!data?.available || data.readiness.ready) {
    return null;
  }

  const activeOption = resolveActiveOption(data);
  const currentUser = queryClient.getQueryData<AuthenticatedUser | null>(
    authKeys.currentUser(),
  );
  const workspaceAuth = resolveCoreWorkspaceAuthorization(
    data,
    activeOption,
    currentUser,
  );
  const canOneClickWorkspace =
    workspaceAuth.canAuthorize && Boolean(workspaceAuth.environmentId);

  const handleAuthorizeWorkspace = async () => {
    if (
      !workspaceAuth.canAuthorize ||
      !workspaceAuth.environmentId ||
      authorizeWorkspace.isPending
    ) {
      return;
    }
    try {
      const result = await authorizeWorkspace.mutateAsync(
        workspaceAuth.environmentId,
      );
      toast.success(
        `已创建并授权默认沙箱工作区${result.workspaceRoot ? `：${result.workspaceRoot}` : ""}`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : "无法授权默认沙箱工作区，请前往智能体提供方页手动配置。",
      );
    }
  };

  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-[13px] border border-[color-mix(in_srgb,var(--sem-danger)_32%,transparent)] bg-[var(--sem-danger-soft)] px-3.5 py-2.5 text-[12.5px] leading-relaxed text-[var(--ink-1)]",
        className,
      )}
      data-testid="bot-core-readiness-alert"
      role="alert"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <IconAlertTriangle
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-[var(--sem-danger)]"
        />
        <div className="min-w-0 flex-1">
          <span className="font-medium text-[var(--sem-danger)]">
            {`当前生效的核心引擎「${data.effectiveName}」不可用（${data.readiness.message}`}
            {data.readiness.code ? (
              <code className="mx-1 rounded bg-[var(--stage-bg)] px-1 py-px font-mono text-[11px] text-[var(--sem-danger)]">
                {data.readiness.code}
              </code>
            ) : null}
            {"）。"}
          </span>
          <span className="text-[var(--ink-2)]">
            {
              "遵循 fail-closed 策略，发送消息将直接拦截报错，不会静默改用其他引擎。"
            }
          </span>
          {workspaceAuth.readOnly ? (
            <p
              className="mt-1 text-[11.5px] text-[var(--ink-3)]"
              data-testid="bot-core-workspace-readonly"
            >
              {workspaceAuth.environmentId === SERVER_ENVIRONMENT_ID
                ? "该核心运行在服务器本机环境，仅管理员可授权工作区目录，请联系管理员或在提供方设置中查看。"
                : "当前账号无权直接授权该环境的工作区目录，请联系环境所有者或在提供方设置中查看。"}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-2">
        {canOneClickWorkspace ? (
          <Button
            data-testid="bot-core-authorize-workspace"
            disabled={authorizeWorkspace.isPending}
            onClick={() => void handleAuthorizeWorkspace()}
            size="sm"
            type="button"
          >
            {authorizeWorkspace.isPending ? (
              <IconLoader2 className="size-3.5 animate-spin" />
            ) : (
              <IconFolderCheck className="size-3.5" />
            )}
            {authorizeWorkspace.isPending
              ? "正在授权…"
              : "一键授权默认工作区"}
          </Button>
        ) : null}
        <Button
          nativeButton={false}
          onClick={() => onNavigateAway?.()}
          render={<Link to="/settings/agent-providers" />}
          size="sm"
          variant={canOneClickWorkspace ? "outline" : "secondary"}
        >
          <IconExternalLink className="size-3.5" />
          {canOneClickWorkspace ? "提供方设置" : "前往提供方修复 →"}
        </Button>
      </div>
    </div>
  );
}

/**
 * 按机器人配置核心执行引擎的选择器，供 `/bots/$agentId` 的 `RunCard` 与 `AgentDialog` 共用。
 */
function BotCoreSelectorImpl({
  agentId,
  disabled = false,
  bare = false,
  showAlert = true,
  onNavigateAway,
}: {
  agentId: string;
  disabled?: boolean;
  /** 资料页 `SettingRow` 已有标题和说明时只展示控件与精简状态。 */
  bare?: boolean;
  /** 当绑定的核心不可用时，是否在本组件内部渲染 `role="alert"` fail-closed 拦截条。 */
  showAlert?: boolean;
  onNavigateAway?: () => void;
}) {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );

  const coreQuery = useQuery(botCoreQueryOptions(agentId));
  const saveMutation = useMutation(
    saveBotCoreMutationOptions(queryClient, agentId),
  );

  const data = coreQuery.data;

  const { defaultOption, activeOption, labelMap } = useMemo(() => {
    if (!data) {
      return {
        defaultOption: undefined,
        activeOption: undefined,
        labelMap: {} as Record<string, string>,
      };
    }
    const defOpt = resolveDefaultOption(data);
    const actOpt = resolveActiveOption(data);
    const map: Record<string, string> = {
      default: defOpt
        ? `跟随全局默认（${defOpt.name}）`
        : "跟随全局默认",
    };
    for (const opt of data.options) {
      map[opt.target] = `${opt.name} · ${readinessShortLabel(opt.readiness)}`;
    }
    return {
      defaultOption: defOpt,
      activeOption: actOpt,
      labelMap: map,
    };
  }, [data]);

  if (coreQuery.isPending) {
    return (
      <p className="py-1 text-xs text-muted-foreground" role="status">
        {"加载核心引擎配置…"}
      </p>
    );
  }

  if (coreQuery.isError || !data) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs text-muted-foreground">
          {"暂无法加载核心引擎配置。"}
        </p>
        <Button
          onClick={() => void coreQuery.refetch()}
          size="xs"
          type="button"
          variant="ghost"
        >
          {"重新加载"}
        </Button>
      </div>
    );
  }

  if (!data.available) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <StatusPill tone="neutral">{"外部 AG-UI 服务"}</StatusPill>
        </div>
        {!bare ? (
          <p className="text-xs text-muted-foreground">
            {data.readiness.message}
          </p>
        ) : null}
      </div>
    );
  }

  const canEdit =
    !disabled && (data.canManageBot || data.canSetPersonalOverride);
  const tone = coreReadinessTone(data.readiness.status);
  const triggerLabel =
    data.configuredTarget === "default"
      ? (labelMap.default ?? "跟随全局默认")
      : data.effectiveName;

  const handleSelectChange = async (next: string | null) => {
    if (!next || next === data.configuredTarget || saveMutation.isPending) {
      return;
    }
    try {
      const saved = await trackBotCoreSave(
        queryClient,
        agentId,
        saveMutation.mutateAsync({
          target: next as CoreEngineTarget,
        }),
      );
      toast.success(
        `核心引擎已切换为「${saved.effectiveName}」，下一轮对话生效`,
      );
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "切换核心引擎失败，请重试。",
      );
    }
  };

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="bot-core-selector"
    >
      <div className="flex min-w-0 items-center gap-2">
        <Select
          disabled={!canEdit || saveMutation.isPending}
          items={labelMap}
          onValueChange={(next) => void handleSelectChange(next)}
          value={data.configuredTarget}
        >
          <SelectTrigger
            aria-label={"核心引擎"}
            className="h-[34px] w-full text-[12.5px]"
            data-testid="bot-core-select-trigger"
          >
            <SelectValue>
              <span className="flex min-w-0 items-center gap-2">
                <DriverIcon
                  driver={data.effectiveDriver}
                  framed
                  size="xs"
                  slug={activeOption?.slug}
                />
                <span className="truncate">{triggerLabel}</span>
              </span>
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end" className="min-w-[270px]">
            <SelectItem value="default">
              <span className="flex min-w-0 items-center gap-2">
                <DriverIcon
                  driver={defaultOption?.driver ?? "dsh"}
                  framed
                  size="xs"
                  slug={defaultOption?.slug}
                />
                <span className="truncate">
                  {labelMap.default ?? "跟随全局默认"}
                </span>
              </span>
            </SelectItem>
            {data.options.map((opt) => {
              const optTone = coreReadinessTone(opt.readiness.status);
              return (
                <SelectItem key={opt.target} value={opt.target}>
                  <span className="flex min-w-0 flex-1 items-center gap-2">
                    <DriverIcon
                      driver={opt.driver}
                      framed
                      size="xs"
                      slug={opt.slug}
                    />
                    <span className="min-w-0 flex-1 truncate">{opt.name}</span>
                    <span
                      className={cn(
                        "shrink-0 text-[11px]",
                        optTone === "ok"
                          ? "text-[var(--sem-success)]"
                          : optTone === "warn"
                            ? "text-[var(--sem-warn)]"
                            : optTone === "danger"
                              ? "text-[var(--sem-danger)]"
                              : "text-muted-foreground",
                      )}
                    >
                      {readinessShortLabel(opt.readiness)}
                    </span>
                  </span>
                </SelectItem>
              );
            })}
          </SelectContent>
        </Select>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--ink-3)]">
        {saveMutation.isPending ? (
          <StatusPill data-testid="bot-core-saving" tone="accent">
            <IconLoader2 className="size-3 animate-spin" />
            {"保存中…"}
          </StatusPill>
        ) : (
          <StatusPill
            className="h-[20px] text-[11px]"
            data-testid="bot-core-readiness-pill"
            dot
            tone={tone}
          >
            {data.readiness.message}
          </StatusPill>
        )}
        <span className="text-[11px] text-[var(--ink-4)]">
          {coreResolutionSourceLabel(data.resolvedSource)}
          {activeOption ? ` · ${hostLabelOf(activeOption)}` : ""}
        </span>
      </div>

      {saveMutation.error ? (
        <p className="text-xs text-destructive" role="alert">
          {saveMutation.error instanceof Error
            ? saveMutation.error.message
            : "切换核心引擎失败，请重试。"}
        </p>
      ) : null}

      {showAlert ? (
        <BotCoreReadinessAlert
          agentId={agentId}
          onNavigateAway={onNavigateAway}
        />
      ) : null}
    </div>
  );
}

BotCoreSelectorImpl.displayName = "BotCoreSelector";
export const BotCoreSelector = memo(BotCoreSelectorImpl);
