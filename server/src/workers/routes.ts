import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import type { WorkerService } from "./service";

/** 右栏「任务」指挥中心跨对话只读列表（DESIGN.md §38）：仅列出属主全部 worker，操作统一走 /api/conversations/threads/:id/workers。 */
export function createWorkerOwnerRoutes(
  service: WorkerService,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);
  app.get("/", async (c) =>
    c.json({ workers: await service.listForOwner(c.var.actor.id) }),
  );
  return app;
}
