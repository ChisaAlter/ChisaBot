import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AppVariables, requireAdmin } from "../auth/guards";
import { sameSecretDigest as sameSecret } from "../lib/runtime-helpers";

/**
 * Supervisor 静默排空升级协议（Wave 10 §1.1）：
 *
 * - 追踪进程内所有在途回合数（`runningTurns()`）。
 * - `requestQuiesce(timeoutMs)` 进入排空态后立刻拒接一切新回合进入（与 `maintenance.ts` 联动），
 *   等待在途回合归零或到达超时上限，再向运维/部署脚本返回结构化排空结果。
 * - 暴露受管理员或内部令牌保护的 `GET /api/internal/health`（携带 `pid`/`runningTurns`/`quiescing`）
 *   与 `POST /api/internal/quiesce`。
 */

const DEFAULT_QUIESCE_TIMEOUT_MS = 30_000;
const MAX_QUIESCE_TIMEOUT_MS = 10 * 60_000;

export class ConversationMaintenanceError extends Error {
  readonly status = 503;
  constructor(message = "服务正在更新，请稍后重试。已接收的消息会保留。") {
    super(message);
    this.name = "ConversationMaintenanceError";
  }
}

export class QuiescingAdmissionError extends ConversationMaintenanceError {
  constructor(
    message = "服务正在静默排空准备升级，暂不接收新回合，请稍后重试。",
  ) {
    super(message);
    this.name = "QuiescingAdmissionError";
  }
}

export type RuntimeHealthSnapshot = {
  ok: true;
  pid: number;
  runningTurns: number;
  quiescing: boolean;
  isBusy: boolean;
  quiesceRequestedAt: string | null;
};

export type QuiesceResult = {
  ok: boolean;
  drained: boolean;
  quiescing: true;
  pid: number;
  runningTurns: number;
  waitedMs: number;
  timedOut: boolean;
  /** 超时后已转移回持久队列的在途回合数（正常退出与崩溃恢复共用同一恢复路径）。 */
  requeued: number;
  /** 转移失败的在途回合数；调用方应保留排空态并重试，绝不静默丢弃。 */
  requeueFailed: number;
};

export type QuiesceRequeueResult = {
  requeued: number;
  failed: number;
};

export type TurnRequeueHandler = () => Promise<void> | void;

export type BeginTurnOptions = {
  /** 崩溃恢复/断点续接类回合允许在排空态继续计入 runningTurns，确保排空等待其自然结束。 */
  allowDuringQuiesce?: boolean;
};

export type QuiesceController = {
  /** 同步登记一个在途回合；若已进入排空态（且未显式允许恢复回合）立即抛出 QuiescingAdmissionError。返回幂等释放回调。 */
  beginTurn(turnId?: string, options?: BeginTurnOptions): () => void;
  /** 包裹一个回合执行生命周期，保证无论成功、失败或中止都精确释放计数。 */
  trackTurn<T>(
    fn: () => Promise<T> | T,
    turnId?: string,
    options?: BeginTurnOptions,
  ): Promise<T>;
  /** 当前在途回合数。 */
  runningTurns(): number;
  /** 是否正处于排空态。 */
  isQuiescing(): boolean;
  /**
   * 为某个在途回合登记持久化回队列动作。排空超时（或显式调用 `requeueInFlight`）时执行一次，
   * 把在途工作写回与崩溃恢复相同的持久队列，重启后由既有恢复路径自动开始。
   */
  registerTurnRequeue(turnId: string, handler: TurnRequeueHandler): () => void;
  /** 把所有仍在途且已登记回队列动作的回合转移回持久队列；幂等，重复调用不会重复转移。 */
  requeueInFlight(): Promise<QuiesceRequeueResult>;
  /** 请求静默排空：立刻停收新回合，等待在途回合归零或超时；超时则先回队列再返回。 */
  requestQuiesce(timeoutMs?: number): Promise<QuiesceResult>;
  /** 取消排空态恢复接单（供健康恢复或测试使用）。 */
  resumeAdmission(): void;
  /** 返回健康检查快照（钉 `pid`、`runningTurns`、`quiescing`）。 */
  healthSnapshot(): RuntimeHealthSnapshot;
  /** 仅标记进入排空态（同步，不等待）。 */
  markQuiescing(): void;
};

export function createQuiesceController(
  options: { pid?: number; now?: () => number } = {},
): QuiesceController {
  const pid = options.pid ?? process.pid;
  const nowFn = options.now ?? Date.now;
  let activeTurns = 0;
  let quiescing = false;
  let quiesceRequestedAt: string | null = null;
  const drainWaiters = new Set<() => void>();
  const activeTurnIds = new Map<string, number>();
  const requeueHandlers = new Map<string, TurnRequeueHandler>();
  const requeuedTurns = new Set<string>();

  const notifyDrainedIfIdle = (): void => {
    if (activeTurns !== 0 || drainWaiters.size === 0) return;
    const waiters = [...drainWaiters];
    drainWaiters.clear();
    for (const resolve of waiters) {
      resolve();
    }
  };

  const beginTurn = (
    turnId?: string,
    turnOptions?: BeginTurnOptions,
  ): (() => void) => {
    if (quiescing && !turnOptions?.allowDuringQuiesce) {
      throw new QuiescingAdmissionError();
    }
    activeTurns += 1;
    if (turnId) {
      activeTurnIds.set(turnId, (activeTurnIds.get(turnId) ?? 0) + 1);
      requeuedTurns.delete(turnId);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeTurns = Math.max(0, activeTurns - 1);
      if (turnId) {
        const remaining = (activeTurnIds.get(turnId) ?? 1) - 1;
        if (remaining <= 0) {
          activeTurnIds.delete(turnId);
          requeueHandlers.delete(turnId);
          requeuedTurns.delete(turnId);
        } else {
          activeTurnIds.set(turnId, remaining);
        }
      }
      notifyDrainedIfIdle();
    };
  };

  const registerTurnRequeue = (
    turnId: string,
    handler: TurnRequeueHandler,
  ): (() => void) => {
    requeueHandlers.set(turnId, handler);
    return () => {
      if (requeueHandlers.get(turnId) === handler) {
        requeueHandlers.delete(turnId);
      }
    };
  };

  const requeueInFlight = async (): Promise<QuiesceRequeueResult> => {
    const pending = [...activeTurnIds.keys()].filter(
      (turnId) => requeueHandlers.has(turnId) && !requeuedTurns.has(turnId),
    );
    let requeued = 0;
    let failed = 0;
    await Promise.all(
      pending.map(async (turnId) => {
        const handler = requeueHandlers.get(turnId);
        if (!handler) return;
        try {
          await handler();
          requeuedTurns.add(turnId);
          requeued += 1;
        } catch {
          failed += 1;
        }
      }),
    );
    return { requeued, failed };
  };

  const markQuiescing = (): void => {
    if (!quiescing) {
      quiescing = true;
      quiesceRequestedAt = new Date(nowFn()).toISOString();
    }
  };

  return {
    beginTurn,
    registerTurnRequeue,
    requeueInFlight,

    async trackTurn<T>(
      fn: () => Promise<T> | T,
      turnId?: string,
      turnOptions?: BeginTurnOptions,
    ): Promise<T> {
      const release = beginTurn(turnId, turnOptions);
      try {
        return await fn();
      } finally {
        release();
      }
    },

    runningTurns() {
      return activeTurns;
    },

    isQuiescing() {
      return quiescing;
    },

    markQuiescing,

    async requestQuiesce(
      timeoutMs: number = DEFAULT_QUIESCE_TIMEOUT_MS,
    ): Promise<QuiesceResult> {
      const clampedTimeout = Number.isFinite(timeoutMs)
        ? Math.max(0, Math.min(MAX_QUIESCE_TIMEOUT_MS, Math.floor(timeoutMs)))
        : DEFAULT_QUIESCE_TIMEOUT_MS;
      const startedAt = nowFn();
      markQuiescing();

      if (activeTurns === 0) {
        return {
          ok: true,
          drained: true,
          quiescing: true,
          pid,
          runningTurns: 0,
          waitedMs: 0,
          timedOut: false,
          requeued: 0,
          requeueFailed: 0,
        };
      }

      let timedOut = false;
      if (clampedTimeout === 0) {
        timedOut = true;
      } else {
        await new Promise<void>((resolve) => {
          let settled = false;
          const finish = (isTimeout: boolean) => {
            if (settled) return;
            settled = true;
            drainWaiters.delete(onDrained);
            clearTimeout(timer);
            if (isTimeout) timedOut = true;
            resolve();
          };
          const onDrained = () => finish(false);
          drainWaiters.add(onDrained);
          const timer = setTimeout(() => finish(true), clampedTimeout);
        });
      }

      const drained = activeTurns === 0;
      // 排空超时：在基础设施停止前把仍在途的工作转移回持久队列，重启后与崩溃恢复走同一条路径。
      const requeue = drained
        ? { requeued: 0, failed: 0 }
        : await requeueInFlight();
      return {
        ok: drained,
        drained,
        quiescing: true,
        pid,
        runningTurns: activeTurns,
        waitedMs: Math.max(0, nowFn() - startedAt),
        timedOut: !drained && timedOut,
        requeued: requeue.requeued,
        requeueFailed: requeue.failed,
      };
    },

    resumeAdmission() {
      quiescing = false;
      quiesceRequestedAt = null;
      requeuedTurns.clear();
    },

    healthSnapshot() {
      return {
        ok: true,
        pid,
        runningTurns: activeTurns,
        quiescing,
        isBusy: activeTurns > 0,
        quiesceRequestedAt,
      };
    },
  };
}

const defaultController = createQuiesceController();

export function getRuntimeQuiesceController(): QuiesceController {
  return defaultController;
}

export function beginTurn(
  turnId?: string,
  options?: BeginTurnOptions,
): () => void {
  return defaultController.beginTurn(turnId, options);
}

export function trackTurn<T>(
  fn: () => Promise<T> | T,
  turnId?: string,
  options?: BeginTurnOptions,
): Promise<T> {
  return defaultController.trackTurn(fn, turnId, options);
}

export function runningTurns(): number {
  return defaultController.runningTurns();
}

export function isQuiescing(): boolean {
  return defaultController.isQuiescing();
}

export function requestQuiesce(timeoutMs?: number): Promise<QuiesceResult> {
  return defaultController.requestQuiesce(timeoutMs);
}

export function registerTurnRequeue(
  turnId: string,
  handler: TurnRequeueHandler,
): () => void {
  return defaultController.registerTurnRequeue(turnId, handler);
}

export function requeueInFlight(): Promise<QuiesceRequeueResult> {
  return defaultController.requeueInFlight();
}

function extractInternalToken(headers: Headers): string {
  const custom = headers.get("x-chisabot-internal-token")?.trim();
  if (custom) return custom;
  const auth = headers.get("authorization")?.trim() ?? "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

const quiesceBodySchema = z
  .strictObject({
    timeoutMs: z.number().int().min(0).max(MAX_QUIESCE_TIMEOUT_MS).optional(),
  })
  .optional();

/**
 * 内部排空与健康检查路由（挂载于 `/api/internal`）：
 * - `GET /api/internal/health`
 * - `POST /api/internal/quiesce`
 * - `POST /api/internal/quiesce/resume`
 *
 * 鉴权策略（fail-closed）：
 * 1. 若配置了 `internalToken` 且请求携带匹配的 Bearer / `x-chisabot-internal-token` 令牌 → 放行；
 * 2. 否则若提供了 `requireUser` → 校验登录且必须是管理员（`requireAdmin`）；
 * 3. 否则一律拒绝（401/403）。
 */
export function createInternalQuiesceRoutes(options: {
  controller?: QuiesceController;
  internalToken?: string;
  requireUser?: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const controller = options.controller ?? defaultController;
  const internalToken = options.internalToken?.trim() || undefined;
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    const presented = extractInternalToken(context.req.raw.headers);
    if (internalToken && presented) {
      if (sameSecret(presented, internalToken)) {
        return next();
      }
      return context.json({ error: "内部令牌无效。" }, 401);
    }
    if (options.requireUser) {
      let authorized = false;
      const result = await options.requireUser(context, async () => {
        const denied = requireAdmin(context);
        if (denied) {
          context.res = denied;
          return;
        }
        authorized = true;
      });
      if (!authorized) {
        return result ?? context.res;
      }
      return next();
    }
    return context.json(
      { error: "需要管理员身份或有效内部令牌。" },
      internalToken ? 401 : 403,
    );
  });

  routes.get("/health", (context) => context.json(controller.healthSnapshot()));

  routes.post(
    "/quiesce",
    bodyLimit({
      maxSize: 8 * 1024,
      onError: (context) => context.json({ error: "排空请求体过大。" }, 413),
    }),
    async (context) => {
      const rawText = await context.req.text();
      let timeoutMs: number | undefined;
      if (rawText.trim().length > 0) {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          return context.json({ error: "请求体不是合法 JSON。" }, 400);
        }
        const parsed = quiesceBodySchema.safeParse(parsedJson);
        if (!parsed.success) {
          return context.json({ error: "排空参数无效。" }, 400);
        }
        timeoutMs = parsed.data?.timeoutMs;
      }
      const outcome = await controller.requestQuiesce(timeoutMs);
      return context.json(outcome, outcome.drained ? 200 : 409);
    },
  );

  routes.post(
    "/quiesce/resume",
    bodyLimit({
      maxSize: 4 * 1024,
      onError: (context) => context.json({ error: "请求体过大。" }, 413),
    }),
    (context) => {
      controller.resumeAdmission();
      return context.json(controller.healthSnapshot());
    },
  );

  return routes;
}
