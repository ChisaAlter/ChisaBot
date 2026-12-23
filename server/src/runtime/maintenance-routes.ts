import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { type AuditStore, recordAuditEvent } from "../audit";
import { type AppVariables, requireAdmin } from "../auth/guards";
import {
  clearMaintenanceMarker,
  readMaintenanceStatus,
} from "../conversations/maintenance";

export function createMaintenanceRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  auditStore?: AuditStore;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", options.requireUser);
  routes.use("*", async (context, next) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    await next();
  });

  routes.get("/", async (context) => {
    const status = await readMaintenanceStatus();
    return context.json(status);
  });

  routes.post("/clear", async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      body = undefined;
    }
    if (
      !body ||
      typeof body !== "object" ||
      (body as { confirm?: unknown }).confirm !== true
    ) {
      return context.json(
        { error: "Confirmation required: send {\"confirm\":true}." },
        400,
      );
    }
    const result = await clearMaintenanceMarker();
    if (options.auditStore) {
      await recordAuditEvent(options.auditStore, {
        eventType: "configuration.changed",
        targetType: "maintenance",
        targetId: "dsh-admission",
        actorUserId: context.var.actor.id,
        payload: {
          action: "clear",
          removed: result.removed,
          job: result.marker.job ?? null,
        },
      });
    }
    return context.json({ ok: true, ...result });
  });

  return routes;
}
