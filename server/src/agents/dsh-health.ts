import type { DshPassiveHealthView } from "../../../shared/agent-core";
import {
  inspectDshInstallation,
  loadDshReadinessModule,
} from "../conversations/dsh-module-loader";
import {
  DshUnavailableError,
  type ManagedDshRuntimes,
  readExpectedDshManifest,
} from "../conversations/managed-runtime";
import type { DshRuntimeTarget } from "./dsh-runtime";

export type DshHealthCheck = {
  ok: boolean;
  status?: DshPassiveHealthView["status"];
  version?: string;
  protocol?: number;
  sessions?: number;
  running?: number;
  nodeVersion?: string | null;
  nodeSupported?: boolean;
  runtimeEntryFound?: boolean;
  historyReadable?: boolean;
  checkedSessions?: number;
  error?: string;
};

const GENERIC_DSH_UNAVAILABLE_ERROR =
  "DSH 执行内核或会话存储暂时不可用，请检查对应账号的 Host 日志。";

async function withAbortTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Timed out after ${timeoutMs}ms.`));
  }, timeoutMs);
  timer.unref?.();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

function toPassiveView(view: DshPassiveHealthView): DshPassiveHealthView {
  return {
    status: view.status,
    nodeVersion: view.nodeVersion,
    nodeSupported: view.nodeSupported,
    runtimeEntryFound: view.runtimeEntryFound,
    running: view.running,
    ...(view.version !== undefined ? { version: view.version } : {}),
    ...(view.protocol !== undefined ? { protocol: view.protocol } : {}),
    ...(view.sessions !== undefined ? { sessions: view.sessions } : {}),
    ...(view.runningTurns !== undefined
      ? { runningTurns: view.runningTurns }
      : {}),
    checkedAt: view.checkedAt,
    ...(view.error !== undefined ? { error: view.error } : {}),
  };
}

/** 将被动健康视图适配为 `/api/admin/health` 既有 `DshHealthCheck` 结构。 */
export function dshPassiveViewToHealthCheck(
  view: DshPassiveHealthView,
): DshHealthCheck {
  return {
    ok: view.status === "ready" || view.status === "standby",
    status: view.status,
    nodeVersion: view.nodeVersion,
    nodeSupported: view.nodeSupported,
    runtimeEntryFound: view.runtimeEntryFound,
    ...(view.version !== undefined ? { version: view.version } : {}),
    ...(view.protocol !== undefined ? { protocol: view.protocol } : {}),
    ...(view.sessions !== undefined ? { sessions: view.sessions } : {}),
    ...(view.runningTurns !== undefined ? { running: view.runningTurns } : {}),
    ...(view.error !== undefined ? { error: view.error } : {}),
  };
}

/**
 * 被动健康检查器（严格零进程拉起）：
 * - 托管模式（`managed`）：仅检查已验证运行时入口、内存缓存（或同进程 Node 版本）与已有 `connection.json`，
 *   绝不调用 `execFile(node, ["-v"])` 或触发 `targetFor()`。
 * - 静态 targetsFile 模式（`staticTargetFor`）：读取预启动外部 Host 连接信息，不拉起任何本地进程。
 * 安全用于 `GET /api/settings/agent-core` 与 `GET /api/admin/health`。
 */
export function createDshPassiveInspector(options: {
  managed?: Pick<ManagedDshRuntimes, "inspectPassive"> | null;
  staticTargetFor?: ((actorId: string) => Promise<DshRuntimeTarget>) | null;
}): (actorId?: string) => Promise<DshPassiveHealthView> {
  return async (actorId?: string): Promise<DshPassiveHealthView> => {
    if (options.managed) {
      return toPassiveView(await options.managed.inspectPassive(actorId));
    }
    if (options.staticTargetFor) {
      const checkedAt = new Date().toISOString();
      const installation = inspectDshInstallation();
      if (!installation.ok) {
        return {
          status: "unavailable",
          nodeVersion: null,
          nodeSupported: true,
          runtimeEntryFound: false,
          running: false,
          checkedAt,
          error: installation.error,
        };
      }
      if (!actorId) {
        return {
          status: "standby",
          nodeVersion: null,
          nodeSupported: true,
          runtimeEntryFound: true,
          running: false,
          checkedAt,
        };
      }
      try {
        const [{ inspectDshRuntime }, expected] = await Promise.all([
          loadDshReadinessModule(),
          readExpectedDshManifest(installation.entryPath),
        ]);
        const target = await options.staticTargetFor(actorId);
        const health = await withAbortTimeout(4000, (signal) =>
          inspectDshRuntime({
            target,
            ownerUserId: actorId,
            sessionIds: [],
            expected,
            signal,
          }),
        );
        return {
          status: "ready",
          nodeVersion: null,
          nodeSupported: true,
          runtimeEntryFound: true,
          running: true,
          version: health.version,
          protocol: health.protocol,
          sessions: health.sessions,
          runningTurns: health.running,
          checkedAt: new Date().toISOString(),
        };
      } catch {
        const latestInstall = inspectDshInstallation();
        return {
          status: "unavailable",
          nodeVersion: null,
          nodeSupported: true,
          runtimeEntryFound: latestInstall.ok,
          running: false,
          checkedAt: new Date().toISOString(),
          error: latestInstall.ok
            ? GENERIC_DSH_UNAVAILABLE_ERROR
            : latestInstall.error,
        };
      }
    }
    return {
      status: "unavailable",
      nodeVersion: null,
      nodeSupported: false,
      runtimeEntryFound: false,
      running: false,
      checkedAt: null,
      error: "当前实例尚未配置 DSH 执行内核运行环境。",
    };
  };
}

/**
 * 显式主动探测（仅由 `POST /api/settings/agent-core/dsh/probe` 触发）：
 * 刷新 Node 版本探测并按需通过 `targetFor(actorId)` 拉起/校验 DSH Host。
 */
export function createDshActiveProbe(options: {
  managed?: Pick<ManagedDshRuntimes, "probe"> | null;
  targetFor?: ((actorId: string) => Promise<DshRuntimeTarget>) | null;
  recentSessionFor?: ((actorId: string) => Promise<string | null>) | null;
}): (actorId: string) => Promise<DshPassiveHealthView> {
  return async (actorId: string): Promise<DshPassiveHealthView> => {
    if (options.managed) {
      const recentSessionId = options.recentSessionFor
        ? await options.recentSessionFor(actorId).catch(() => null)
        : null;
      const result = await options.managed.probe(actorId, { recentSessionId });
      return toPassiveView(result);
    }
    if (!options.targetFor) {
      return {
        status: "unavailable",
        nodeVersion: null,
        nodeSupported: false,
        runtimeEntryFound: false,
        running: false,
        checkedAt: new Date().toISOString(),
        error: "当前实例尚未配置 DSH 执行内核运行环境。",
      };
    }
    const installation = inspectDshInstallation();
    if (!installation.ok) {
      return {
        status: "unavailable",
        nodeVersion: null,
        nodeSupported: true,
        runtimeEntryFound: false,
        running: false,
        checkedAt: new Date().toISOString(),
        error: installation.error,
      };
    }
    try {
      const [{ inspectDshRuntime }, sessionId, expected] = await Promise.all([
        loadDshReadinessModule(),
        options.recentSessionFor
          ? options.recentSessionFor(actorId).catch(() => null)
          : Promise.resolve(null),
        readExpectedDshManifest(installation.entryPath),
      ]);
      const target = await options.targetFor(actorId);
      const health = await withAbortTimeout(7000, (signal) =>
        inspectDshRuntime({
          target,
          ownerUserId: actorId,
          sessionIds: sessionId ? [sessionId] : [],
          expected,
          signal,
        }),
      );
      return {
        status: "ready",
        nodeVersion: null,
        nodeSupported: true,
        runtimeEntryFound: true,
        running: true,
        version: health.version,
        protocol: health.protocol,
        sessions: health.sessions,
        runningTurns: health.running,
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      const latestInstall = inspectDshInstallation();
      return {
        status: "unavailable",
        nodeVersion: null,
        nodeSupported: true,
        runtimeEntryFound: latestInstall.ok,
        running: false,
        checkedAt: new Date().toISOString(),
        error: !latestInstall.ok
          ? latestInstall.error
          : error instanceof DshUnavailableError
            ? error.message
            : GENERIC_DSH_UNAVAILABLE_ERROR,
      };
    }
  };
}

/** 组合被动巡检与显式主动探测，供核心设置服务与 `/api/admin/health` 复用。 */
export function createDshHealthMonitor(options: {
  managed?: Pick<ManagedDshRuntimes, "inspectPassive" | "probe"> | null;
  staticTargetFor?: ((actorId: string) => Promise<DshRuntimeTarget>) | null;
  recentSessionFor?: ((actorId: string) => Promise<string | null>) | null;
}) {
  const inspectPassive = createDshPassiveInspector({
    managed: options.managed,
    staticTargetFor: options.staticTargetFor,
  });
  const probeActive = createDshActiveProbe({
    managed: options.managed,
    targetFor: options.staticTargetFor,
    recentSessionFor: options.recentSessionFor,
  });
  return {
    inspectPassive,
    probeActive,
    /** 专供 `/api/admin/health` 使用：始终走被动检查，绝不拉起闲置 DSH 进程。 */
    async opsHealthCheck(actorId?: string): Promise<DshHealthCheck> {
      return dshPassiveViewToHealthCheck(await inspectPassive(actorId));
    },
  };
}

/** Runtime settings and ops health share this probe; failures never expose connection addresses. */
export function createDshHealthProbe(options: {
  targetFor: (actorId: string) => Promise<DshRuntimeTarget>;
  recentSessionFor: (actorId: string) => Promise<string | null>;
  managed?: Pick<ManagedDshRuntimes, "inspectPassive" | "probe"> | null;
  /** 为 true 时执行被动检查（绝不拉起子进程），适合 `/api/admin/health`。 */
  passive?: boolean;
}) {
  return async (actorId: string): Promise<DshHealthCheck> => {
    if (options.passive && options.managed) {
      const view = await options.managed.inspectPassive(actorId);
      return dshPassiveViewToHealthCheck(view);
    }
    if (options.managed) {
      const recentSessionId = await options
        .recentSessionFor(actorId)
        .catch(() => null);
      const probed = await options.managed.probe(actorId, { recentSessionId });
      return {
        ok: probed.ok,
        status: probed.status,
        nodeVersion: probed.nodeVersion,
        nodeSupported: probed.nodeSupported,
        runtimeEntryFound: probed.runtimeEntryFound,
        ...(probed.version !== undefined ? { version: probed.version } : {}),
        ...(probed.protocol !== undefined ? { protocol: probed.protocol } : {}),
        ...(probed.sessions !== undefined ? { sessions: probed.sessions } : {}),
        ...(probed.runningTurns !== undefined
          ? { running: probed.runningTurns }
          : {}),
        ...(probed.historyReadable !== undefined
          ? { historyReadable: probed.historyReadable }
          : {}),
        ...(probed.checkedSessions !== undefined
          ? { checkedSessions: probed.checkedSessions }
          : {}),
        ...(probed.error !== undefined ? { error: probed.error } : {}),
      };
    }
    const installation = inspectDshInstallation();
    if (!installation.ok) {
      return {
        ok: false,
        status: "unavailable",
        runtimeEntryFound: false,
        error: installation.error,
      };
    }
    try {
      const [{ inspectDshRuntime }, sessionId, expected] = await Promise.all([
        loadDshReadinessModule(),
        options.recentSessionFor(actorId),
        readExpectedDshManifest(installation.entryPath),
      ]);
      const target = await options.targetFor(actorId);
      const health = await withAbortTimeout(7000, (signal) =>
        inspectDshRuntime({
          target,
          ownerUserId: actorId,
          sessionIds: sessionId ? [sessionId] : [],
          expected,
          signal,
        }),
      );
      return {
        ok: true,
        status: "ready",
        version: health.version,
        protocol: health.protocol,
        sessions: health.sessions,
        running: health.running,
        historyReadable: true,
        checkedSessions: health.watermarks.length,
      };
    } catch (error) {
      return {
        ok: false,
        status: "unavailable",
        error:
          error instanceof DshUnavailableError
            ? error.message
            : GENERIC_DSH_UNAVAILABLE_ERROR,
      };
    }
  };
}
