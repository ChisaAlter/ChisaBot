import type { MiddlewareHandler } from "hono";
import {
  createPrincipalRateLimiter,
  resolveRateLimitPrincipal,
} from "./security/http-hardening";

export type RateLimitSettings = {
  apiPerMinute: number;
  maxConcurrentTurnsPerUser: number;
  maxSsePerPrincipal: number;
  maxSseTotal: number;
};

function positiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

export function readRateLimitSettings(
  env: NodeJS.ProcessEnv = process.env,
): RateLimitSettings {
  return {
    apiPerMinute: positiveInt(env.CHISABOT_API_RATE_LIMIT_PER_MINUTE, 600),
    maxConcurrentTurnsPerUser: positiveInt(
      env.CHISABOT_MAX_CONCURRENT_TURNS_PER_USER,
      4,
    ),
    maxSsePerPrincipal: positiveInt(env.CHISABOT_MAX_SSE_PER_PRINCIPAL, 16),
    maxSseTotal: positiveInt(env.CHISABOT_MAX_SSE_TOTAL, 512),
  };
}

export function rateLimitPrincipalFor(
  context: Parameters<typeof resolveRateLimitPrincipal>[0],
  header: (name: string) => string | undefined,
): string {
  const realIp = header("x-real-ip")?.trim();
  if (realIp) return `ip:${realIp.slice(0, 128)}`;
  return resolveRateLimitPrincipal(context, { trustForwardedHeaders: false });
}

export function createApiRateLimitMiddleware(options?: {
  limit?: number;
  windowMs?: number;
  now?: () => number;
  log?: (line: string) => void;
}): MiddlewareHandler {
  const settings = readRateLimitSettings();
  const limit = options?.limit ?? settings.apiPerMinute;
  const windowMs = options?.windowMs ?? 60_000;
  const limiter = createPrincipalRateLimiter({
    limit: Math.max(1, limit),
    windowMs,
    ...(options?.now ? { now: options.now } : {}),
  });
  return async (context, next) => {
    if (limit <= 0) return next();
    const principal = rateLimitPrincipalFor(context, (name) =>
      context.req.header(name),
    );
    const result = limiter.check(principal);
    context.header("X-RateLimit-Limit", String(limit));
    context.header("X-RateLimit-Remaining", String(result.remaining));
    if (!result.allowed) {
      const retryAfter = Math.max(1, Math.ceil(result.retryAfterMs / 1000));
      context.header("Retry-After", String(retryAfter));
      (options?.log ?? ((line: string) => console.warn(line)))(
        JSON.stringify({
          type: "rate-limited",
          scope: "api",
          method: context.req.method,
          path: context.req.path,
          retryAfterSeconds: retryAfter,
        }),
      );
      return context.json(
        { error: "请求过于频繁，请稍后再试。", code: "rate_limited" },
        429,
      );
    }
    await next();
  };
}

export class TurnConcurrencyLimitError extends Error {
  readonly status = 429;
  readonly code = "turn_concurrency_limit";
  constructor() {
    super("并发回合数已达上限，请等待当前回答完成。");
    this.name = "TurnConcurrencyLimitError";
  }
}

export type TurnConcurrencyLimiter = {
  tryAcquire(userId: string): (() => void) | null;
  activeCount(userId?: string): number;
};

export function createTurnConcurrencyLimiter(options?: {
  maxPerUser?: number;
}): TurnConcurrencyLimiter {
  const maxPerUser =
    options?.maxPerUser ?? readRateLimitSettings().maxConcurrentTurnsPerUser;
  const active = new Map<string, number>();
  return {
    tryAcquire(userId: string) {
      if (maxPerUser <= 0) return () => {};
      const key = userId.trim() || "anonymous";
      const current = active.get(key) ?? 0;
      if (current >= maxPerUser) return null;
      active.set(key, current + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (active.get(key) ?? 1) - 1;
        if (next <= 0) active.delete(key);
        else active.set(key, next);
      };
    },
    activeCount(userId?: string) {
      if (userId === undefined) {
        let total = 0;
        for (const count of active.values()) total += count;
        return total;
      }
      return active.get(userId.trim() || "anonymous") ?? 0;
    },
  };
}

export type SseConnectionLimiter = {
  tryAcquire(principal: string): (() => void) | null;
  activeCount(principal?: string): number;
  totalCount(): number;
};

export function createSseConnectionLimiter(options?: {
  maxPerPrincipal?: number;
  maxTotal?: number;
}): SseConnectionLimiter {
  const settings = readRateLimitSettings();
  const maxPerPrincipal =
    options?.maxPerPrincipal ?? settings.maxSsePerPrincipal;
  const maxTotal = options?.maxTotal ?? settings.maxSseTotal;
  const byPrincipal = new Map<string, number>();
  let total = 0;
  return {
    tryAcquire(principal: string) {
      if (maxPerPrincipal <= 0 && maxTotal <= 0) return () => {};
      const key = principal.trim() || "anonymous";
      const current = byPrincipal.get(key) ?? 0;
      if (maxPerPrincipal > 0 && current >= maxPerPrincipal) return null;
      if (maxTotal > 0 && total >= maxTotal) return null;
      byPrincipal.set(key, current + 1);
      total += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total = Math.max(0, total - 1);
        const next = (byPrincipal.get(key) ?? 1) - 1;
        if (next <= 0) byPrincipal.delete(key);
        else byPrincipal.set(key, next);
      };
    },
    activeCount(principal?: string) {
      if (principal === undefined) return total;
      return byPrincipal.get(principal.trim() || "anonymous") ?? 0;
    },
    totalCount() {
      return total;
    },
  };
}

export const sseConnections = createSseConnectionLimiter();
export const turnConcurrency = createTurnConcurrencyLimiter();
