import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables } from "../auth/guards";
import { INBOX_TEXT_LIMIT } from "../thread-inbox";
import type { WorkerService } from "./service";

/** 右栏「任务」指挥中心跨对话读后台任务（DESIGN.md §38）：GET 列出属主全部 worker，POST 支持 cancel/steer（按 owner 鉴权）。 */
export function createWorkerOwnerRoutes(
  service: WorkerService,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser);
  app.get("/", async (c) =>
    c.json({ workers: await service.listForOwner(c.var.actor.id) }),
  );
  app.post("/", async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as {
      workerId?: string;
      action?: "cancel" | "steer";
      text?: string;
    };
    const workerId = typeof body.workerId === "string" ? body.workerId : "";
    const worker = workerId ? await service.get(workerId) : null;
    if (!worker) return c.json({ error: "后台任务不存在" }, 404);
    try {
      if (body.action === "steer") {
        if (!body.text) return c.json({ error: "缺少指导内容" }, 400);
        await service.steer(
          worker.parentThreadId,
          workerId,
          c.var.actor.id,
          body.text.slice(0, INBOX_TEXT_LIMIT),
        );
      } else if (body.action === "cancel") {
        await service.cancel(worker.parentThreadId, workerId, c.var.actor.id, {
          quiet: true,
        });
      } else {
        return c.json({ error: "不支持的操作" }, 400);
      }
      return c.json({ ok: true });
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : "操作失败" },
        409,
      );
    }
  });
  return app;
}
