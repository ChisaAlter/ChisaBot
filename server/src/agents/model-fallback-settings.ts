/**
 * 设置 → 模型 →「备用模型」（DESIGN.md §61）：主模型额度用完 / 暂时不可用时，按这个顺序换。
 *
 * 存在 enterprise_settings 的一行（key = model_fallbacks，`{ version: 1, models: [...] }`），不新建表，
 * 回滚到旧镜像时这一行被忽略（旧版只读环境变量 / 同平台自动挑选）。空列表 = 不指定，退回
 * CHISABOT_MODEL_FALLBACKS / 同平台自动挑选（agents/model-fallback.ts fallbackCandidates）。
 *
 * 读的时候缓存 30 秒（每一轮聊天都要问一次候选），保存时立刻清缓存。
 */
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { AppVariables } from "../auth/guards";
import { requireAdmin } from "../auth/guards";
import type { Database } from "../db/client";
import { enterpriseSettings } from "../db/schema";

export const MODEL_FALLBACKS_KEY = "model_fallbacks";
export const MAX_FALLBACK_MODELS = 8;

export type ModelFallbackSettings = { models: string[] };

export class ModelFallbackValidationError extends Error {
  readonly status = 400;
}

function validModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const id = value.trim();
  if (!id || id.length > 200 || /\s/u.test(id)) return false;
  for (const character of id) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return false;
  }
  return true;
}

/** 校验并整理：去空白、去重、保持顺序，最多 8 个。 */
export function parseFallbackModels(input: unknown): string[] {
  const raw = (input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>).models : input) as unknown;
  if (!Array.isArray(raw)) throw new ModelFallbackValidationError("请提供备用模型列表。");
  const models: string[] = [];
  for (const item of raw) {
    if (!validModelId(item)) throw new ModelFallbackValidationError("模型 id 不能为空、不能有空格，最长 200 个字符。");
    const id = item.trim();
    if (!models.includes(id)) models.push(id);
  }
  if (models.length > MAX_FALLBACK_MODELS) throw new ModelFallbackValidationError(`备用模型最多 ${MAX_FALLBACK_MODELS} 个。`);
  return models;
}

export type ModelFallbackStore = {
  read(): Promise<string[]>;
  write(models: string[], actorUserId?: string): Promise<string[]>;
};

export function createModelFallbackStore(database: Database): ModelFallbackStore {
  return {
    async read() {
      const [row] = await database
        .select({ value: enterpriseSettings.value })
        .from(enterpriseSettings)
        .where(eq(enterpriseSettings.key, MODEL_FALLBACKS_KEY));
      try {
        return row ? parseFallbackModels(row.value) : [];
      } catch {
        return [];
      }
    },
    async write(models, actorUserId) {
      const value = { version: 1, models };
      await database
        .insert(enterpriseSettings)
        .values({ key: MODEL_FALLBACKS_KEY, value, updatedBy: actorUserId ?? null })
        .onConflictDoUpdate({
          target: enterpriseSettings.key,
          set: { value, updatedBy: actorUserId ?? null, updatedAt: new Date() },
        });
      return models;
    },
  };
}

/**
 * 保存时的即时可用性反馈（竞品借鉴 R4-2.7，OpenBot #41999 同形态）：备用模型只有真出故障时
 * 才会被用到——保存一个注定被跳过的 backup（目录里不可用 / 不支持工具调用），用户要等 failover
 * 真发生那天才发现它无效。所以保存响应里带上按当前完整目录核对的不可用清单，UI 即时明说；
 * 目录暂时读不到 / 过期时 `checked=false`（目录没资格否决手输的模型，与 fallbackCandidates 一致）。
 */
export type ModelFallbackSaveResult = ModelFallbackSettings & {
  /** 按当前目录核对后确认会被跳过的模型 id；`checked=false` 时恒为空（不代表可用）。 */
  unavailable: string[];
  /** 本次是否完成了完整目录核对。 */
  checked: boolean;
};

export type ModelFallbackService = {
  /** 聊天每一轮问候选时用（缓存 30 秒）。 */
  models(): Promise<string[]>;
  get(): Promise<ModelFallbackSettings>;
  save(input: unknown, actorUserId?: string): Promise<ModelFallbackSaveResult>;
  routes(requireUser: MiddlewareHandler<{ Variables: AppVariables }>): Hono<{ Variables: AppVariables }>;
};

export function createModelFallbackService(options: {
  store: ModelFallbackStore;
  now?: () => number;
  cacheMs?: number;
  /**
   * 保存时核对可用性的目录快照（与 fallbackCandidates 同一份目录）。返回 entries + stale 标记；
   * 缺省或抛错时按「无法核对」处理，保存照常成功。
   */
  catalog?: () => Promise<{
    models: readonly (string | { id: string; supportsTools?: boolean })[];
    stale?: boolean;
  }>;
}): ModelFallbackService {
  const now = options.now ?? Date.now;
  const cacheMs = options.cacheMs ?? 30_000;
  let cached: { at: number; models: string[] } | null = null;

  const service: ModelFallbackService = {
    async models() {
      if (cached && now() - cached.at < cacheMs) return cached.models;
      const models = await options.store.read();
      cached = { at: now(), models };
      return models;
    },
    async get() {
      cached = null;
      return { models: await service.models() };
    },
    async save(input, actorUserId) {
      const models = parseFallbackModels(input);
      await options.store.write(models, actorUserId);
      cached = { at: now(), models };
      // 保存即时核对（R4-2.7）：目录核对不上不阻塞保存——读取失败按「无法核对」而不是「不可用」。
      let checked = false;
      let unavailable: string[] = [];
      if (options.catalog && models.length > 0) {
        const snapshot = await options.catalog().catch(() => null);
        if (snapshot && !snapshot.stale) {
          const entries = snapshot.models
            .map((row) => (typeof row === "string" ? { id: row } : row))
            .filter((row) => typeof row.id === "string" && row.id);
          if (entries.length > 0) {
            checked = true;
            const usable = new Set(
              entries
                .filter((row) => row.supportsTools !== false)
                .map((row) => row.id),
            );
            unavailable = models.filter((id) => !usable.has(id));
          }
        }
      }
      return { models, unavailable, checked };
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
      routes.get("/", async (context) => context.json(await service.get()));
      routes.put("/", async (context) => {
        const body = await context.req.json().catch(() => null);
        try {
          return context.json(await service.save(body, context.get("actor")?.id));
        } catch (error) {
          if (error instanceof ModelFallbackValidationError) return context.json({ error: error.message }, 400);
          return context.json({ error: "备用模型暂时无法保存，请稍后重试。" }, 503);
        }
      });
      return routes;
    },
  };
  return service;
}
