/**
 * 全局智能体核心引擎与按 Bot 核心切换 HTTP 路由：
 * - `GET  /api/settings/agent-core`
 * - `PUT  /api/settings/agent-core`
 * - `POST /api/settings/agent-core/dsh/probe`
 * - `GET  /api/agents/:agentId/core`（由 `handleGetBotCore` 挂载于 `app.ts`）
 * - `PUT  /api/agents/:agentId/core`（由 `handlePutBotCore` 挂载于 `app.ts`）
 */

import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import {
  type CoreEngineTarget,
  isCoreEngineTarget,
} from "../../../shared/agent-core";
import {
  type AgentCoreEngineService,
  AgentCoreError,
} from "../agents/core-engine-service";
import type { AppVariables } from "../auth/guards";
import { localizeMessageForRequest } from "../i18n";

const coreTargetZod = z.string().refine((v): v is CoreEngineTarget => {
  return isCoreEngineTarget(v);
}, "无效的核心引擎标识。");

const updateGlobalAgentCoreSchema = z
  .strictObject({
    defaultCore: coreTargetZod.optional(),
    scope: z.enum(["auto", "personal", "deployment"]).optional(),
    dshSubagent: z
      .strictObject({
        enabled: z.boolean().optional(),
        exposeAsTool: z.boolean().optional(),
        description: z.string().max(400).optional(),
        maxDepth: z.number().int().min(1).max(4).optional(),
      })
      .optional(),
  })
  .refine(
    (v) => v.defaultCore !== undefined || v.dshSubagent !== undefined,
    "请至少提供 defaultCore 或 dshSubagent 中的一项配置。",
  );

const updateBotCoreSchema = z.strictObject({
  target: coreTargetZod,
  scope: z.enum(["auto", "personal", "bot"]).optional(),
  workspaceRoot: z.string().max(1000).nullable().optional(),
  profileOverride: z.enum(["readonly", "workspace"]).nullable().optional(),
});

function respondAgentCoreError(
  context: Context,
  error: unknown,
  fallbackMessage: string,
): Response {
  if (error instanceof AgentCoreError) {
    return context.json(
      {
        error: localizeMessageForRequest(context.req.raw, error.message),
        ...(error.code ? { code: error.code } : {}),
      },
      error.status,
    );
  }
  return context.json(
    { error: localizeMessageForRequest(context.req.raw, fallbackMessage) },
    503,
  );
}

/** 在 requireUser 与 bodyLimit 之前统一写入 Cache-Control: no-store，覆盖 200/400/401/403/413/503 全路径。 */
export const noStoreAgentCoreHeader: MiddlewareHandler = async (
  context,
  next,
) => {
  context.header("Cache-Control", "no-store");
  await next();
  context.header("Cache-Control", "no-store");
};

export function createAgentCoreRoutes(options: {
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
  agentCoreService?: AgentCoreEngineService;
}) {
  const { requireUser, agentCoreService } = options;
  const routes = new Hono<{ Variables: AppVariables }>();

  routes.get("/", noStoreAgentCoreHeader, requireUser, async (context) => {
    context.header("Cache-Control", "no-store");
    if (!agentCoreService) {
      return context.json({ error: localizeMessageForRequest(context.req.raw, "智能体核心引擎配置暂时不可用。") }, 503);
    }
    try {
      return context.json(
        await agentCoreService.getGlobalSettings(context.var.actor),
      );
    } catch (error) {
      return respondAgentCoreError(
        context,
        error,
        "智能体核心引擎配置暂时无法读取，请重试。",
      );
    }
  });

  routes.put(
    "/",
    noStoreAgentCoreHeader,
    requireUser,
    bodyLimit({
      maxSize: 8192,
      onError: (context) =>
        context.json({ error: localizeMessageForRequest(context.req.raw, "核心引擎配置请求体过大。") }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (!agentCoreService) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "智能体核心引擎配置暂时不可用。") }, 503);
      }
      const raw = await context.req.json().catch(() => null);
      const parsed = updateGlobalAgentCoreSchema.safeParse(raw);
      if (!parsed.success) {
        const message =
          parsed.error.issues[0]?.message || "核心引擎配置参数无效。";
        return context.json({ error: localizeMessageForRequest(context.req.raw, message) }, 400);
      }
      try {
        return context.json(
          await agentCoreService.updateGlobalSettings(
            context.var.actor,
            parsed.data,
          ),
        );
      } catch (error) {
        return respondAgentCoreError(
          context,
          error,
          "智能体核心引擎配置暂时无法保存，请重试。",
        );
      }
    },
  );

  routes.post(
    "/dsh/probe",
    noStoreAgentCoreHeader,
    requireUser,
    bodyLimit({
      maxSize: 2048,
      onError: (context) => context.json({ error: localizeMessageForRequest(context.req.raw, "探测请求体过大。") }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      if (!agentCoreService) {
        return context.json({ error: localizeMessageForRequest(context.req.raw, "DSH 探测服务暂时不可用。") }, 503);
      }
      try {
        const dshHealth = await agentCoreService.probeDsh(context.var.actor);
        return context.json({ dshHealth });
      } catch (error) {
        return respondAgentCoreError(
          context,
          error,
          "DSH 探测暂时失败，请重试。",
        );
      }
    },
  );

  return routes;
}

export async function handleGetBotCore(
  context: Context<{ Variables: AppVariables }>,
  agentCoreService: AgentCoreEngineService | undefined,
): Promise<Response> {
  context.header("Cache-Control", "no-store");
  if (!agentCoreService) {
    return context.json({ error: localizeMessageForRequest(context.req.raw, "机器人核心引擎配置暂时不可用。") }, 503);
  }
  const agentId = context.req.param("agentId")?.trim();
  if (!agentId) {
    return context.json({ error: localizeMessageForRequest(context.req.raw, "缺少有效的机器人标识。") }, 400);
  }
  try {
    return context.json(
      await agentCoreService.getBotCore(context.var.actor, agentId),
    );
  } catch (error) {
    return respondAgentCoreError(
      context,
      error,
      "机器人核心引擎配置暂时无法读取，请重试。",
    );
  }
}

export async function handlePutBotCore(
  context: Context<{ Variables: AppVariables }>,
  agentCoreService: AgentCoreEngineService | undefined,
): Promise<Response> {
  context.header("Cache-Control", "no-store");
  if (!agentCoreService) {
    return context.json({ error: localizeMessageForRequest(context.req.raw, "机器人核心引擎配置暂时不可用。") }, 503);
  }
  const agentId = context.req.param("agentId")?.trim();
  if (!agentId) {
    return context.json({ error: localizeMessageForRequest(context.req.raw, "缺少有效的机器人标识。") }, 400);
  }
  const raw = await context.req.json().catch(() => null);
  const parsed = updateBotCoreSchema.safeParse(raw);
  if (!parsed.success) {
    const message =
      parsed.error.issues[0]?.message || "请选择有效的核心引擎配置。";
    return context.json({ error: localizeMessageForRequest(context.req.raw, message) }, 400);
  }
  try {
    return context.json(
      await agentCoreService.setBotCore(
        context.var.actor,
        agentId,
        parsed.data,
      ),
    );
  } catch (error) {
    return respondAgentCoreError(
      context,
      error,
      "机器人核心引擎配置暂时无法保存，请重试。",
    );
  }
}
