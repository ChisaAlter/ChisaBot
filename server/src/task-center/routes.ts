import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  boardCardCreateInputSchema,
  boardCardUpdateInputSchema,
  boardCheckboxInputSchema,
  boardDispatchInputSchema,
  boardDocWriteInputSchema,
  boardIdSchema,
  boardInitInputSchema,
  boardMoveInputSchema,
  taskScheduleInputSchema,
} from "../../../shared/task-board";
import {
  contextInputSchema,
  sourceInputSchema,
  TASK_CATEGORIES,
  taskInputSchema,
} from "../../../shared/task-center";
import {
  proactiveBudgetPolicyPatchSchema,
  taskDismissInputSchema,
  taskWatchItemCreateSchema,
  taskWatchItemResolveSchema,
} from "../../../shared/task-center-proactive";
import type { AppVariables } from "../auth/guards";
import { TaskCenterError } from "./errors";
import type { MarkdownBoardService } from "./markdown-board";
import type { TaskCenterProactiveGate } from "./proactive-gate";
import type { TaskCenterRoots } from "./roots";
import type { TaskCenterService } from "./service";
import type { TaskCenterTrace } from "./trace";

const resourceId = z.string().trim().min(1).max(128);
const boardDocQuery = z.strictObject({
  boardId: boardIdSchema,
  relFile: z.string().trim().min(1).max(260),
});
const decisionInput = z.strictObject({
  approved: z.boolean(),
  suppress: taskDismissInputSchema.optional(),
});
const sourcePatchInput = sourceInputSchema.partial();
const rootPathInput = z.strictObject({ path: z.string().min(1).max(1000) });
const priorityInput = z.strictObject({
  priority: z.number().int().min(0).max(100),
});
const taskActions = ["start", "pause", "resume", "retry", "cancel"] as const;
const pagingInput = z.object({
  offset: z.coerce.number().int().min(0).default(0),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const taskListInput = pagingInput.extend({
  view: z.enum(["inbox", "active", "history"]).optional(),
  category: z.enum(TASK_CATEGORIES).optional(),
  search: z.string().max(500).optional(),
});
const decisionListInput = pagingInput.extend({
  status: z.enum(["pending", "resolved"]).optional(),
});

/**
 * Injected collaborators beyond the queue service: the owner's filesystem whitelist
 * (roots.ts) and the execution-trace reader (trace.ts). Both are optional so the
 * service can wire them independently of this route table.
 */
export type TaskCenterRouteDeps = {
  roots?: TaskCenterRoots;
  trace?: TaskCenterTrace;
  boards?: MarkdownBoardService;
  proactiveGate?: TaskCenterProactiveGate;
};

/** The authenticated actor owns every read, mutation and decision in this API. */
export function createTaskCenterRoutes(
  service: TaskCenterService,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
  deps: TaskCenterRouteDeps = {},
) {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use("*", requireUser, bodyLimit({ maxSize: 512 * 1024 }));
  app.use("*", async (context, next) => {
    context.header("Cache-Control", "no-store");
    await next();
  });
  app.onError((error, context) => {
    if (error instanceof TaskCenterError) {
      return context.json({ error: error.message }, error.status);
    }
    if (error instanceof z.ZodError || error instanceof SyntaxError) {
      return context.json({ error: "请求格式无效，请检查填写的内容。" }, 400);
    }
    return context.json({ error: "任务中心操作失败，请稍后重试。" }, 500);
  });

  app.get("/", async (context) =>
    context.json(await service.snapshot(context.var.actor.id)),
  );
  app.get("/tasks", async (context) => {
    const query = context.req.query();
    if (!Object.keys(query).length)
      return context.json({
        tasks: await service.listTasks(context.var.actor.id),
      });
    return context.json(
      await service.taskPage(context.var.actor.id, taskListInput.parse(query)),
    );
  });
  app.post("/tasks", async (context) => {
    const input = taskInputSchema.parse(await context.req.json());
    const task = await service.createTask(context.var.actor.id, input);
    return context.json({ task }, 201);
  });
  app.get("/tasks/:id", async (context) => {
    const owner = context.var.actor.id;
    const id = resourceId.parse(context.req.param("id"));
    const task = await service.getTask(owner, id);
    if (!task) return context.json({ error: "找不到这个任务。" }, 404);
    const [events, tasks] = await Promise.all([
      service.taskEvents(owner, id),
      service.listTasks(owner, { parentId: id }),
    ]);
    return context.json({
      task,
      events,
      children: tasks.filter((item) => item.parentId === id),
    });
  });
  app.get("/tasks/:id/trace", async (context) => {
    if (!deps.trace)
      throw new TaskCenterError("执行轨迹尚未在此部署启用。", 404);
    const owner = context.var.actor.id;
    const id = resourceId.parse(context.req.param("id"));
    if (!(await service.getTask(owner, id)))
      return context.json({ error: "找不到这个任务。" }, 404);
    return context.json({ threads: await deps.trace.trace(owner, id) });
  });
  for (const action of taskActions) {
    app.post(`/tasks/:id/${action}`, async (context) => {
      const task = await service.controlTask(
        context.var.actor.id,
        resourceId.parse(context.req.param("id")),
        action,
      );
      return context.json({ task });
    });
  }
  app.post("/tasks/:id/priority", async (context) => {
    const { priority } = priorityInput.parse(await context.req.json());
    const task = await service.setTaskPriority(
      context.var.actor.id,
      resourceId.parse(context.req.param("id")),
      priority,
    );
    return context.json({ task });
  });
  app.post("/tasks/:id/schedule", async (context) => {
    const patch = taskScheduleInputSchema.parse(await context.req.json());
    const task = await service.scheduleTask(
      context.var.actor.id,
      resourceId.parse(context.req.param("id")),
      patch,
    );
    return context.json({ task });
  });
  app.post("/tasks/:id/dismiss", async (context) => {
    const input = taskDismissInputSchema.parse(await context.req.json());
    const dismissed = await service.dismissTask(
      context.var.actor.id,
      resourceId.parse(context.req.param("id")),
      input,
    );
    return context.json(dismissed);
  });

  app.get("/outbox", async (context) => {
    const query = context.req.query();
    if (!Object.keys(query).length)
      return context.json({
        outbox: await service.listDecisions(context.var.actor.id),
      });
    const { status, ...page } = decisionListInput.parse(query);
    return context.json(
      await service.decisionPage(context.var.actor.id, {
        ...page,
        ...(status ? { pending: status === "pending" } : {}),
      }),
    );
  });
  app.post("/outbox/:id/decide", async (context) => {
    const { approved, suppress } = decisionInput.parse(
      await context.req.json(),
    );
    const decision = await service.decide(
      context.var.actor.id,
      resourceId.parse(context.req.param("id")),
      approved,
      suppress ? { suppress } : undefined,
    );
    return context.json({ decision });
  });

  const proactiveGate = () => {
    if (!deps.proactiveGate) {
      throw new TaskCenterError("主动研判与静音规则尚未在此部署启用。", 404);
    }
    return deps.proactiveGate;
  };
  app.get("/suppressions", async (context) =>
    context.json({
      suppressions: await proactiveGate().listSuppressions(
        context.var.actor.id,
      ),
    }),
  );
  app.delete("/suppressions/:id", async (context) =>
    context.json({
      suppressions: await proactiveGate().removeSuppression(
        context.var.actor.id,
        resourceId.parse(context.req.param("id")),
      ),
    }),
  );
  app.get("/budget", async (context) => {
    const owner = context.var.actor.id;
    const [budget, triageLog] = await Promise.all([
      proactiveGate().getBudgetStatus(owner),
      proactiveGate().listTriageLog(owner, 30),
    ]);
    return context.json({ budget, triageLog });
  });
  app.put("/budget", async (context) => {
    const patch = proactiveBudgetPolicyPatchSchema.parse(
      await context.req.json(),
    );
    return context.json({
      budget: await proactiveGate().setBudgetPolicy(
        context.var.actor.id,
        patch,
      ),
    });
  });
  app.get("/watch-items", async (context) => {
    const includeClosedRaw = context.req.query("includeClosed");
    const includeClosed =
      includeClosedRaw === "1" || includeClosedRaw === "true";
    return context.json({
      watchItems: await proactiveGate().listWatchItems(context.var.actor.id, {
        includeClosed,
      }),
    });
  });
  app.post("/watch-items", async (context) => {
    const gate = proactiveGate();
    const input = taskWatchItemCreateSchema.parse(await context.req.json());
    const watchItem = await gate.createWatchItem(context.var.actor.id, input);
    return context.json({ watchItem }, 201);
  });
  app.post("/watch-items/:id/promote", async (context) => {
    proactiveGate();
    const id = resourceId.parse(context.req.param("id"));
    return context.json(
      await service.promoteWatchItem(context.var.actor.id, id),
    );
  });
  app.post("/watch-items/:id/resolve", async (context) => {
    proactiveGate();
    const id = resourceId.parse(context.req.param("id"));
    const input = taskWatchItemResolveSchema.parse(await context.req.json());
    return context.json(
      await service.resolveWatchItem(context.var.actor.id, id, input),
    );
  });
  app.post("/watch-items/:id/reopen", async (context) => {
    const id = resourceId.parse(context.req.param("id"));
    return context.json({
      watchItem: await proactiveGate().reopenWatchItem(
        context.var.actor.id,
        id,
      ),
    });
  });

  const assertAdminForHostAccess = (context: {
    var: { actor: { role: string } };
  }) => {
    if (context.var.actor.role !== "admin") {
      throw new TaskCenterError(
        "仅管理员可访问或修改服务器主机上的授权目录、本地看板或本地文件信息源。",
        403,
      );
    }
  };
  const isHostFilesystemSource = (
    kind: string | undefined,
    config: Record<string, unknown> | undefined,
  ): boolean => {
    if (kind === "repository") return true;
    if (kind !== "documents") return false;
    return config?.mode === "files" || Boolean(config?.path);
  };

  app.get("/sources", async (context) =>
    context.json({ sources: await service.listSources(context.var.actor.id) }),
  );
  app.post("/sources", async (context) => {
    const input = sourceInputSchema.parse(await context.req.json());
    if (isHostFilesystemSource(input.kind, input.config)) {
      assertAdminForHostAccess(context);
    }
    const source = await service.createSource(context.var.actor.id, input);
    return context.json({ source }, 201);
  });
  app.patch("/sources/:id", async (context) => {
    const owner = context.var.actor.id;
    const id = resourceId.parse(context.req.param("id"));
    const input = sourcePatchInput.parse(await context.req.json());
    if (context.var.actor.role !== "admin") {
      if (isHostFilesystemSource(input.kind, input.config)) {
        assertAdminForHostAccess(context);
      }
      const existing = (await service.listSources(owner)).find(
        (item) => item.id === id,
      );
      if (
        existing &&
        (isHostFilesystemSource(existing.kind, existing.config) ||
          isHostFilesystemSource(
            input.kind ?? existing.kind,
            input.config ?? existing.config,
          ))
      ) {
        assertAdminForHostAccess(context);
      }
    }
    const source = await service.updateSource(owner, id, input);
    return context.json({ source });
  });
  app.post("/sources/:id/scan", async (context) => {
    const owner = context.var.actor.id;
    const id = resourceId.parse(context.req.param("id"));
    if (context.var.actor.role !== "admin") {
      const existing = (await service.listSources(owner)).find(
        (item) => item.id === id,
      );
      if (existing && isHostFilesystemSource(existing.kind, existing.config)) {
        assertAdminForHostAccess(context);
      }
    }
    const source = await service.scanSource(owner, id);
    if (source.lastStatus === "failed")
      return context.json(
        {
          source,
          error: source.lastError || "巡检失败，请检查信息源配置后重试。",
        },
        502,
      );
    return context.json(
      { source },
      source.lastStatus === "running" ? 202 : 200,
    );
  });

  app.get("/context", async (context) =>
    context.json({ context: await service.getContext(context.var.actor.id) }),
  );
  app.put("/context", async (context) => {
    const input = contextInputSchema.parse(await context.req.json());
    return context.json({
      context: await service.setContext(context.var.actor.id, input),
    });
  });
  app.get("/capabilities", async (context) =>
    context.json({
      capabilities: await service.capabilities(context.var.actor.id),
    }),
  );

  const roots = () => {
    if (!deps.roots)
      throw new TaskCenterError("授权目录设置尚未在此部署启用。", 404);
    return deps.roots;
  };
  app.get("/roots", async (context) => {
    assertAdminForHostAccess(context);
    return context.json({ roots: await roots().list(context.var.actor.id) });
  });
  app.put("/roots", async (context) => {
    assertAdminForHostAccess(context);
    const { path } = rootPathInput.parse(await context.req.json());
    return context.json({
      roots: await roots().add(context.var.actor.id, path),
    });
  });
  app.delete("/roots", async (context) => {
    assertAdminForHostAccess(context);
    const { path } = rootPathInput.parse(await context.req.json());
    return context.json({
      roots: await roots().remove(context.var.actor.id, path),
    });
  });

  const boards = () => {
    if (!deps.boards)
      throw new TaskCenterError("本地 Markdown 看板尚未在此部署启用。", 404);
    return deps.boards;
  };
  app.get("/boards", async (context) => {
    assertAdminForHostAccess(context);
    return context.json(await boards().listBoards(context.var.actor.id));
  });
  app.post("/boards/init", async (context) => {
    assertAdminForHostAccess(context);
    const { rootPath } = boardInitInputSchema.parse(await context.req.json());
    const board = await boards().initBoard(context.var.actor.id, rootPath);
    return context.json({ board }, 201);
  });
  app.get("/boards/view", async (context) => {
    assertAdminForHostAccess(context);
    const boardId = boardIdSchema.parse(context.req.query("boardId"));
    return context.json({
      board: await boards().getBoardView(context.var.actor.id, boardId),
    });
  });
  app.post("/boards/move", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardMoveInputSchema.parse(await context.req.json());
    return context.json({
      board: await boards().moveCard(context.var.actor.id, input),
    });
  });
  app.post("/boards/card", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardCardUpdateInputSchema.parse(await context.req.json());
    return context.json({
      board: await boards().updateCard(context.var.actor.id, input),
    });
  });
  app.post("/boards/new", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardCardCreateInputSchema.parse(await context.req.json());
    const result = await boards().createCard(context.var.actor.id, input);
    return context.json(result, 201);
  });
  app.post("/boards/checkbox", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardCheckboxInputSchema.parse(await context.req.json());
    return context.json({
      board: await boards().toggleCheckbox(context.var.actor.id, input),
    });
  });
  app.get("/boards/doc", async (context) => {
    assertAdminForHostAccess(context);
    const { boardId, relFile } = boardDocQuery.parse(context.req.query());
    return context.json({
      doc: await boards().readDoc(context.var.actor.id, boardId, relFile),
    });
  });
  app.post("/boards/doc", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardDocWriteInputSchema.parse(await context.req.json());
    return context.json({
      doc: await boards().writeDoc(context.var.actor.id, input),
    });
  });
  app.post("/boards/dispatch", async (context) => {
    assertAdminForHostAccess(context);
    const input = boardDispatchInputSchema.parse(await context.req.json());
    const result = await boards().dispatchCard(context.var.actor.id, input);
    return context.json(result, 201);
  });
  return app;
}
