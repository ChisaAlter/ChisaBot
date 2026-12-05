import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { AppVariables, AuthenticatedActor } from "./auth/guards";
import type { ModelSettingsService } from "./model-settings";

export type LocalMigrationBotSummary = {
  id: string;
  name: string;
  title?: string;
  skillCount: number;
  memoryCount: number;
  scheduleCount: number;
};

export type LocalMigrationSummary = {
  bots: LocalMigrationBotSummary[];
  modelConfigured: boolean;
  modelProvider?: string;
  modelName?: string;
  pooledKeyCount: number;
  hasUserInstructions: boolean;
};

export type LocalMigrationDeps = {
  listBots: (
    actor: AuthenticatedActor,
  ) => Promise<Array<{ id: string; name: string; title?: string | null }>>;
  countSkills: (actor: AuthenticatedActor, botId: string) => Promise<number>;
  countMemories: (ownerUserId: string, botId: string) => Promise<number>;
  countSchedules: (ownerUserId: string, botId: string) => Promise<number>;
  modelSettings: Pick<ModelSettingsService, "get" | "resolve">;
  readUserInstructions: (ownerUserId: string) => Promise<string | null>;
};

const EXPORT_MODEL_BODY_LIMIT = 16 * 1024;

/**
 * Routes mounted ONLY in embedded desktop-local mode (`CHISABOT_DESKTOP_LOCAL=true`) behind `requireUser`,
 * powering Local -> Cloud VPS migration:
 * - `GET /api/local/migration/summary`
 * - `POST /api/local/migration/export-model` (requires explicit `{ confirmTransferSecrets: true }`)
 */
export function createLocalMigrationRoutes(
  deps: LocalMigrationDeps,
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>,
): Hono<{ Variables: AppVariables }> {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", requireUser);

  routes.get("/summary", async (context) => {
    context.header("Cache-Control", "no-store");
    const actor = context.var.actor;
    const [rawBots, modelProjection, instructions] = await Promise.all([
      deps.listBots(actor),
      deps.modelSettings.get(),
      deps.readUserInstructions(actor.id).catch(() => null),
    ]);

    const bots: LocalMigrationBotSummary[] = await Promise.all(
      rawBots.map(async (bot) => {
        const [skillCount, memoryCount, scheduleCount] = await Promise.all([
          deps.countSkills(actor, bot.id).catch(() => 0),
          deps.countMemories(actor.id, bot.id).catch(() => 0),
          deps.countSchedules(actor.id, bot.id).catch(() => 0),
        ]);
        return {
          id: bot.id,
          name: bot.name,
          ...(bot.title ? { title: bot.title } : {}),
          skillCount,
          memoryCount,
          scheduleCount,
        };
      }),
    );

    const modelConfigured =
      modelProjection.source === "saved" ||
      (Boolean(modelProjection.model) &&
        (!modelProjection.useApiKey || modelProjection.hasApiKey));

    const summary: LocalMigrationSummary = {
      bots,
      modelConfigured,
      ...(modelConfigured
        ? {
            modelProvider: modelProjection.provider,
            modelName: modelProjection.model,
          }
        : {}),
      pooledKeyCount: modelProjection.pooledKeys?.length ?? 0,
      hasUserInstructions: Boolean(instructions?.trim()),
    };

    return context.json(summary);
  });

  routes.post(
    "/export-model",
    bodyLimit({
      maxSize: EXPORT_MODEL_BODY_LIMIT,
      onError: (context) => context.json({ error: "请求体过大。" }, 413),
    }),
    async (context) => {
      context.header("Cache-Control", "no-store");
      const body = (await context.req.json().catch(() => null)) as {
        confirmTransferSecrets?: unknown;
      } | null;
      if (body?.confirmTransferSecrets !== true) {
        return context.json(
          {
            error:
              "必须显式确认（confirmTransferSecrets: true）后才能导出模型密钥。",
          },
          400,
        );
      }

      const resolved = await deps.modelSettings.resolve();
      return context.json({
        connection: {
          provider: resolved.provider,
          model: resolved.model,
          baseUrl: resolved.baseUrl,
          useApiKey: resolved.useApiKey,
          apiKey: resolved.apiKey,
          pooledKeys: (resolved.pooledKeys ?? []).map((item) => ({
            id: item.id,
            label: item.label,
            apiKey: item.apiKey,
          })),
        },
      });
    },
  );

  return routes;
}
