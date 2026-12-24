import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  type AuditStore,
  gatewayAuditEventTypes,
  recordAuditEvent,
} from "../audit";
import { DEV_ACTOR } from "./dev-actor";
import { localCallerAuthorized } from "./gateway-identity";
import type { AuthenticatedActor } from "./guards";
import type { ChisaBotRole } from "./roles";

const accountRoleSyncSchema = z.strictObject({
  userId: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]{3,64}$/),
  role: z.enum(["admin", "user"]).nullable(),
  version: z.number().int().min(1).optional(),
});

export type GatewayRoleVersionEntry = {
  version: number;
  versioned: boolean;
  role: ChisaBotRole | null;
  syncedAt: number;
};

export type GatewayRoleVersionTx = {
  readState: () => Promise<GatewayRoleVersionEntry | null>;
  writeState: (entry: GatewayRoleVersionEntry) => Promise<void>;
  syncRole: (role: ChisaBotRole | null) => Promise<void>;
  provisionUser: (
    actor: AuthenticatedActor,
    options?: { force?: boolean },
  ) => Promise<void>;
};

export type GatewayRoleVersionStore = {
  withTransaction: <T>(
    userId: string,
    run: (tx: GatewayRoleVersionTx) => Promise<T>,
  ) => Promise<T>;
};

export type GatewayRoleVersionCoordinatorOptions =
  | {
      store: GatewayRoleVersionStore;
      now?: () => number;
    }
  | {
      onSyncRole: (userId: string, role: ChisaBotRole | null) => Promise<void>;
      onProvisionUser: (
        actor: AuthenticatedActor,
        options?: { force?: boolean },
      ) => Promise<void>;
      now?: () => number;
    };

/** 安全解析持久化的网关角色版本与停用/删除状态。 */
export function parseGatewayRoleVersionEntry(
  raw: unknown,
): GatewayRoleVersionEntry | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as {
    version?: unknown;
    versioned?: unknown;
    role?: unknown;
    syncedAt?: unknown;
  };
  if (
    typeof candidate.version !== "number" ||
    !Number.isInteger(candidate.version) ||
    candidate.version < 1
  ) {
    return null;
  }
  const versioned =
    typeof candidate.versioned === "boolean"
      ? candidate.versioned
      : candidate.versioned === undefined
        ? true
        : undefined;
  if (versioned === undefined) return null;
  const role =
    candidate.role === "admin" ||
    candidate.role === "user" ||
    candidate.role === null
      ? candidate.role
      : undefined;
  if (role === undefined) return null;
  const syncedAt =
    typeof candidate.syncedAt === "number" &&
    Number.isFinite(candidate.syncedAt)
      ? candidate.syncedAt
      : 0;
  return { version: candidate.version, versioned, role, syncedAt };
}

function createMemoryVersionStore(options: {
  onSyncRole: (userId: string, role: ChisaBotRole | null) => Promise<void>;
  onProvisionUser: (
    actor: AuthenticatedActor,
    options?: { force?: boolean },
  ) => Promise<void>;
}): GatewayRoleVersionStore {
  const state = new Map<string, GatewayRoleVersionEntry>();
  return {
    async withTransaction<T>(
      userId: string,
      run: (tx: GatewayRoleVersionTx) => Promise<T>,
    ): Promise<T> {
      return run({
        readState: async () => state.get(userId) ?? null,
        writeState: async (entry) => {
          state.set(userId, entry);
        },
        syncRole: (role) => options.onSyncRole(userId, role),
        provisionUser: (actor, provisionOptions) =>
          options.onProvisionUser(actor, provisionOptions),
      });
    },
  };
}

/**
 * 串行协调登录网关主动推送与 HTTP 签名身份建档，维护单调递增版本（`role_version`）：
 * 并发、进程重启后或迟到的旧版本签名头绝不会把 `user_roles` 覆盖回降权/停用前的旧角色，
 * 且同一版本仅对完全一致的目标状态幂等应答（拒绝版本回退或同版本角色冲突）。
 */
export function createGatewayRoleVersionCoordinator(
  options: GatewayRoleVersionCoordinatorOptions,
) {
  const nowFn = options.now ?? Date.now;
  const store =
    "store" in options
      ? options.store
      : createMemoryVersionStore({
          onSyncRole: options.onSyncRole,
          onProvisionUser: options.onProvisionUser,
        });
  const versions = new Map<string, GatewayRoleVersionEntry>();
  const locks = new Map<string, Promise<void>>();

  function withUserLock<T>(userId: string, run: () => Promise<T>): Promise<T> {
    const prior = locks.get(userId) ?? Promise.resolve();
    const task = prior.then(run, run);
    const tail = task.then(
      () => {
        if (locks.get(userId) === tail) locks.delete(userId);
      },
      () => {
        if (locks.get(userId) === tail) locks.delete(userId);
      },
    );
    locks.set(userId, tail);
    return task;
  }

  return {
    applyAuthoritativeSync(
      userId: string,
      role: ChisaBotRole | null,
      version?: number,
    ): Promise<{ applied: boolean; currentVersion: number }> {
      return withUserLock(userId, async () =>
        store.withTransaction(userId, async (tx) => {
          const prev = await tx.readState();
          const now = nowFn();
          const effectiveVersion =
            version ??
            (prev?.versioned ? prev.version : (prev?.version ?? 0)) + 1;
          if (prev?.versioned) {
            if (effectiveVersion < prev.version) {
              versions.set(userId, prev);
              return { applied: false, currentVersion: prev.version };
            }
            if (effectiveVersion === prev.version) {
              if (prev.role === role) {
                const syncedAt = Math.max(prev.syncedAt, now);
                const refreshed =
                  prev.syncedAt >= syncedAt ? prev : { ...prev, syncedAt };
                if (refreshed !== prev) {
                  await tx.writeState(refreshed);
                }
                versions.set(userId, refreshed);
                return { applied: true, currentVersion: prev.version };
              }
              versions.set(userId, prev);
              return { applied: false, currentVersion: prev.version };
            }
          }
          await tx.syncRole(role);
          const nextVersioned =
            version !== undefined || Boolean(prev?.versioned);
          const next: GatewayRoleVersionEntry = {
            version: effectiveVersion,
            versioned: nextVersioned,
            role,
            syncedAt: Math.max(prev?.syncedAt ?? 0, now),
          };
          await tx.writeState(next);
          versions.set(userId, next);
          return { applied: true, currentVersion: effectiveVersion };
        }),
      );
    },

    applySignedRequest(
      actor: AuthenticatedActor,
      meta?: { version?: number; issuedAt?: number },
    ): Promise<AuthenticatedActor | null> {
      if (actor.id === DEV_ACTOR.id) return Promise.resolve(actor);
      return withUserLock(actor.id, async () =>
        store.withTransaction(actor.id, async (tx) => {
          const prev = await tx.readState();
          const now = nowFn();
          if (prev) {
            const isStaleVersion =
              meta?.version !== undefined &&
              prev.versioned &&
              meta.version < prev.version;
            const isUnversionedBlockedByVersioned =
              meta?.version === undefined && prev.versioned;
            const isStaleLegacyTimestamp =
              meta?.version === undefined &&
              !prev.versioned &&
              (meta?.issuedAt ?? 0) <= prev.syncedAt;
            if (
              isStaleVersion ||
              isUnversionedBlockedByVersioned ||
              isStaleLegacyTimestamp
            ) {
              versions.set(actor.id, prev);
              if (prev.role === null) return null;
              const effective: AuthenticatedActor = {
                ...actor,
                role: prev.role,
              };
              await tx.provisionUser(effective);
              return effective;
            }
            if (prev.versioned && meta?.version === prev.version) {
              const effectiveSyncedAt =
                prev.syncedAt > 0 ? prev.syncedAt : Math.max(0, now);
              const refreshed =
                prev.syncedAt === effectiveSyncedAt
                  ? prev
                  : { ...prev, syncedAt: effectiveSyncedAt };
              if (refreshed !== prev) {
                await tx.writeState(refreshed);
              }
              versions.set(actor.id, refreshed);
              if (refreshed.role === null) return null;
              const effective: AuthenticatedActor = {
                ...actor,
                role: refreshed.role,
              };
              await tx.provisionUser(effective);
              return effective;
            }
          }
          const forceProvision =
            !prev?.versioned ||
            prev.role !== actor.role ||
            (meta?.version !== undefined && meta.version !== prev.version);
          await tx.provisionUser(
            actor,
            forceProvision ? { force: true } : undefined,
          );
          if (meta?.version !== undefined) {
            const next: GatewayRoleVersionEntry = {
              version: meta.version,
              versioned: true,
              role: actor.role,
              syncedAt: Math.max(prev?.syncedAt ?? 0, now),
            };
            await tx.writeState(next);
            versions.set(actor.id, next);
          } else if (prev) {
            const nextUnversioned: GatewayRoleVersionEntry = {
              ...prev,
              role: actor.role,
              syncedAt: Math.max(prev.syncedAt, now),
            };
            await tx.writeState(nextUnversioned);
            versions.set(actor.id, nextUnversioned);
          }
          return actor;
        }),
      );
    },

    getVersion(userId: string): GatewayRoleVersionEntry | undefined {
      return versions.get(userId);
    },
  };
}

/**
 * 接收登录网关（deploy/public/auth/server.ts）在管理员修改/停用/删除账号后推送的角色变更，
 * 立即刷新应用库中的 `user_roles` 与持久化 `role_version`，仅在版本真实生效或幂等重放时返回 200。
 */
const gatewayAuditEventSchema = z.strictObject({
  eventType: z.enum(gatewayAuditEventTypes),
  actorUserId: z.string().trim().min(1).max(128).nullable().optional(),
  actorName: z.string().trim().max(128).optional(),
  targetType: z.string().trim().min(1).max(64),
  targetId: z.string().trim().max(256).nullable().optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number().int().positive().optional(),
});

const gatewayAuditBatchSchema = z.strictObject({
  events: z.array(gatewayAuditEventSchema).min(1).max(100),
});

export function createGatewayRoleSyncRoutes(options: {
  gatewaySecret?: string;
  auditStore?: AuditStore;
  syncAccountRole: (
    userId: string,
    role: ChisaBotRole | null,
    version?: number,
  ) => Promise<{ applied: boolean; currentVersion: number }>;
}) {
  const routes = new Hono();

  routes.post(
    "/account-role",
    bodyLimit({
      maxSize: 4 * 1024,
      onError: (context) => context.json({ error: "请求体过大。" }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      const headers = context.req.raw.headers;
      const forwarded = Boolean(
        headers.get("x-forwarded-for") || headers.get("x-real-ip"),
      );
      if (
        forwarded ||
        !options.gatewaySecret ||
        !localCallerAuthorized(options.gatewaySecret, headers)
      ) {
        return context.json({ error: "页面不存在。" }, 404);
      }

      let rawBody: unknown;
      try {
        rawBody = await context.req.json();
      } catch {
        return context.json({ error: "请求体不是合法 JSON。" }, 400);
      }

      const parsed = accountRoleSyncSchema.safeParse(rawBody);
      if (!parsed.success || parsed.data.userId === DEV_ACTOR.id) {
        return context.json({ error: "账号角色同步参数无效。" }, 400);
      }

      const result = await options.syncAccountRole(
        parsed.data.userId,
        parsed.data.role,
        parsed.data.version,
      );
      if (!result.applied) {
        return context.json(
          {
            ok: false,
            applied: false,
            currentVersion: result.currentVersion,
            error: "账号角色同步版本过期或冲突，已拒绝应用。",
          },
          409,
        );
      }
      return context.json({
        ok: true,
        applied: true,
        version: result.currentVersion,
      });
    },
  );

  routes.post(
    "/audit-events",
    bodyLimit({
      maxSize: 64 * 1024,
      onError: (context) => context.json({ error: "请求体过大。" }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      const headers = context.req.raw.headers;
      const forwarded = Boolean(
        headers.get("x-forwarded-for") || headers.get("x-real-ip"),
      );
      if (
        forwarded ||
        !options.gatewaySecret ||
        !localCallerAuthorized(options.gatewaySecret, headers)
      ) {
        return context.json({ error: "页面不存在。" }, 404);
      }
      if (!options.auditStore) {
        return context.json({ error: "审计日志暂不可用。" }, 503);
      }
      let rawBody: unknown;
      try {
        rawBody = await context.req.json();
      } catch {
        return context.json({ error: "请求体不是合法 JSON。" }, 400);
      }
      const parsed = gatewayAuditBatchSchema.safeParse(rawBody);
      if (!parsed.success) {
        return context.json({ error: "网关审计事件参数无效。" }, 400);
      }
      for (const event of parsed.data.events) {
        await recordAuditEvent(options.auditStore, {
          eventType: event.eventType,
          targetType: event.targetType,
          ...(event.targetId ? { targetId: event.targetId } : {}),
          ...(event.actorUserId ? { actorUserId: event.actorUserId } : {}),
          ...(event.createdAt ? { createdAt: new Date(event.createdAt) } : {}),
          payload: {
            ...(event.payload ?? {}),
            gateway: true,
            ...(event.actorName ? { actorName: event.actorName } : {}),
          },
        });
      }
      return context.json({ ok: true, accepted: parsed.data.events.length });
    },
  );

  return routes;
}
