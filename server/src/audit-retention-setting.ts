/**
 * 审计日志保留策略（管理后台可查看/修改）。
 *
 * 默认保留 365 天；部署者可用环境变量 `AUDIT_RETENTION_DAYS` 覆盖默认值，管理员也可以在
 * 「活动记录」页把保留期改成 1–3650 天，或显式改为永久保留（`days: null`）。优先级：
 * 管理后台设置 > 环境变量 > 默认 365 天。
 *
 * 设置存在 `enterprise_settings` 表（key = `audit_retention_days`），不新建表，回滚到旧镜像时
 * 这一行被忽略。修改保留期本身写入审计事件 `audit.retention_changed`。
 */
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { type AuditStore, recordAuditEvent } from "./audit";
import { type AppVariables, requireAdmin } from "./auth/guards";
import type { Database } from "./db/client";
import { enterpriseSettings } from "./db/schema";

export const AUDIT_RETENTION_SETTING_KEY = "audit_retention_days";
export const DEFAULT_AUDIT_RETENTION_DAYS = 365;
export const MAX_AUDIT_RETENTION_DAYS = 3650;

export type AuditRetentionSource = "setting" | "env" | "default";

export type AuditRetentionStatus = {
  /** 生效的保留天数；null 表示永久保留。 */
  days: number | null;
  source: AuditRetentionSource;
  defaultDays: number;
  envDays: number | null;
  settingDays: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
};

export class AuditRetentionValidationError extends Error {
  readonly status = 400;
}

function validDays(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= MAX_AUDIT_RETENTION_DAYS
  );
}

/** 解析请求体：`{ days: 1..3650 }` 或 `{ days: null }`（永久保留）。 */
export function parseAuditRetentionDays(input: unknown): number | null {
  const raw =
    input && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>).days
      : input;
  if (raw === null) return null;
  if (!validDays(raw)) {
    throw new AuditRetentionValidationError(
      `保留天数必须是 1–${MAX_AUDIT_RETENTION_DAYS} 的整数，或 null 表示永久保留。`,
    );
  }
  return raw;
}

type StoredSetting = {
  days: number | null;
  updatedBy: string | null;
  updatedAt: string | null;
};

function parseStoredValue(value: unknown): number | null | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const days = (value as Record<string, unknown>).days;
  if (days === null) return null;
  return validDays(days) ? days : undefined;
}

export type AuditRetentionStore = {
  read(): Promise<StoredSetting | null>;
  write(days: number | null, actorUserId?: string): Promise<void>;
};

export function createAuditRetentionStore(
  database: Database,
): AuditRetentionStore {
  return {
    async read() {
      const [row] = await database
        .select({
          value: enterpriseSettings.value,
          updatedBy: enterpriseSettings.updatedBy,
          updatedAt: enterpriseSettings.updatedAt,
        })
        .from(enterpriseSettings)
        .where(eq(enterpriseSettings.key, AUDIT_RETENTION_SETTING_KEY));
      if (!row) return null;
      const days = parseStoredValue(row.value);
      if (days === undefined) return null;
      return {
        days,
        updatedBy: row.updatedBy ?? null,
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : null,
      };
    },
    async write(days, actorUserId) {
      const value = { version: 1, days };
      await database
        .insert(enterpriseSettings)
        .values({
          key: AUDIT_RETENTION_SETTING_KEY,
          value,
          updatedBy: actorUserId ?? null,
        })
        .onConflictDoUpdate({
          target: enterpriseSettings.key,
          set: { value, updatedBy: actorUserId ?? null, updatedAt: new Date() },
        });
    },
  };
}

function normalizedEnvDays(envDays: number | null | undefined): number | null {
  return validDays(envDays) ? envDays : null;
}

export async function resolveAuditRetention(options: {
  store?: AuditRetentionStore;
  envDays?: number | null;
}): Promise<AuditRetentionStatus> {
  const envDays = normalizedEnvDays(options.envDays);
  const stored = options.store
    ? await options.store.read().catch(() => null)
    : null;
  if (stored) {
    return {
      days: stored.days,
      source: "setting",
      defaultDays: DEFAULT_AUDIT_RETENTION_DAYS,
      envDays,
      settingDays: stored.days,
      updatedBy: stored.updatedBy,
      updatedAt: stored.updatedAt,
    };
  }
  if (envDays !== null) {
    return {
      days: envDays,
      source: "env",
      defaultDays: DEFAULT_AUDIT_RETENTION_DAYS,
      envDays,
      settingDays: null,
      updatedBy: null,
      updatedAt: null,
    };
  }
  return {
    days: DEFAULT_AUDIT_RETENTION_DAYS,
    source: "default",
    defaultDays: DEFAULT_AUDIT_RETENTION_DAYS,
    envDays: null,
    settingDays: null,
    updatedBy: null,
    updatedAt: null,
  };
}

export type AuditRetentionService = {
  get(): Promise<AuditRetentionStatus>;
  save(input: unknown, actorUserId?: string): Promise<AuditRetentionStatus>;
  routes(
    requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  ): Hono<{ Variables: AppVariables }>;
};

export function createAuditRetentionService(options: {
  database: Database;
  envDays?: number | null;
  auditStore?: AuditStore;
}): AuditRetentionService {
  const store = createAuditRetentionStore(options.database);
  const service: AuditRetentionService = {
    get() {
      return resolveAuditRetention({ store, envDays: options.envDays });
    },
    async save(input, actorUserId) {
      const days = parseAuditRetentionDays(input);
      const before = await service.get();
      await store.write(days, actorUserId);
      const after = await service.get();
      if (options.auditStore) {
        await recordAuditEvent(options.auditStore, {
          eventType: "audit.retention_changed",
          targetType: "audit_retention",
          targetId: "audit_events",
          ...(actorUserId ? { actorUserId } : {}),
          payload: {
            previousDays: before.days,
            days: after.days,
            source: after.source,
          },
        });
      }
      return after;
    },
    routes(requireUser) {
      const routes = new Hono<{ Variables: AppVariables }>();
      routes.use("*", requireUser);
      routes.use("*", async (context, next) => {
        const denied = requireAdmin(context);
        if (denied) return denied;
        context.header("Cache-Control", "no-store");
        await next();
      });
      routes.use(
        "*",
        bodyLimit({
          maxSize: 4 * 1024,
          onError: (context) => context.json({ error: "请求体过大。" }, 413),
        }),
      );
      routes.get("/", async (context) => context.json(await service.get()));
      routes.put("/", async (context) => {
        const body = await context.req.json().catch(() => null);
        try {
          return context.json(await service.save(body, context.var.actor?.id));
        } catch (error) {
          if (error instanceof AuditRetentionValidationError) {
            return context.json({ error: error.message }, 400);
          }
          return context.json(
            { error: "审计保留策略暂时无法保存，请稍后重试。" },
            503,
          );
        }
      });
      return routes;
    },
  };
  return service;
}
