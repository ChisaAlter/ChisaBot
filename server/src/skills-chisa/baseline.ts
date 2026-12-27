/**
 * 新 Bot 默认技能基线（借鉴 OpenBot #39416 的思路，不复制代码）：
 * 团队/部署管理员指定一组「每个新 Bot 都应该会」的技能 slug，之后任何人创建新 Bot 时，
 * 系统自动为这位主人把基线里他还未安装的技能装好——团队的工作方式基线不再依赖
 * 每个人记得手动去精选技能库点一遍。
 *
 * 设计约束：
 * - 基线来源只允许两类：部署共享技能（owner_user_id IS NULL，管理员维护）与内置精选技能库
 *   （SKILL_HUB_CATALOG）。不允许把某个成员的私人技能当基线（那是别人的东西）。
 * - 安装是幂等且非破坏的：用户已有的同名技能（无论内容是否改过）一律不覆盖、不 bump 版本头；
 *   只补装他还没有的。
 * - 安装失败（共享技能恰好在这一刻被删、存储抖动）不阻塞 Bot 创建——Bot 已经建好了，
 *   技能基线是锦上添花，失败只记日志并在返回值里如实列出。
 */

import { Hono, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { type AppVariables, requireAdmin } from "../auth/guards";
import type { Database } from "../db/client";
import { ensureSkillBaselineTable } from "../db/runtime-tables/skill-baseline";
import { logger } from "../lib/logger";
import type { PluginStore } from "../plugins/store";
import { SKILL_HUB_CATALOG } from "./tools";

export const SKILL_BASELINE_MAX_SLUGS = 20;
export const SKILL_BASELINE_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,38}[a-z0-9]$/;


export type SkillBaselineStore = {
  ensure(): Promise<void>;
  read(): Promise<{ slugs: string[]; updatedAt: string | null; updatedBy: string | null }>;
  write(slugs: readonly string[], actorId: string): Promise<string[]>;
};

type BaselineRow = {
  slugs: unknown;
  updated_at: Date | string | null;
  updated_by: string | null;
};

function normalizeSlugs(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const slug = item.trim().toLowerCase();
    if (SKILL_BASELINE_SLUG_RE.test(slug)) out.add(slug);
    if (out.size >= SKILL_BASELINE_MAX_SLUGS) break;
  }
  return [...out];
}

export function createSkillBaselineStore(
  database: Pick<Database, "$client">,
): SkillBaselineStore {
  const sql = database.$client;
  return {
    async ensure() {
      await ensureSkillBaselineTable(sql);
    },
    async read() {
      const rows = await sql.unsafe<BaselineRow[]>(
        "SELECT slugs, updated_at, updated_by FROM chisabot_skill_baseline_settings WHERE id = 'default' LIMIT 1",
      );
      const row = rows[0];
      if (!row) return { slugs: [], updatedAt: null, updatedBy: null };
      return {
        slugs: normalizeSlugs(row.slugs),
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
        updatedBy: row.updated_by ?? null,
      };
    },
    async write(slugs, actorId) {
      const normalized = normalizeSlugs([...slugs]);
      await sql.unsafe(
        `INSERT INTO chisabot_skill_baseline_settings (id, slugs, updated_at, updated_by)
         VALUES ('default', $1::text::jsonb, now(), $2)
         ON CONFLICT (id) DO UPDATE SET slugs = EXCLUDED.slugs, updated_at = now(), updated_by = EXCLUDED.updated_by`,
        [JSON.stringify(normalized), actorId],
      );
      return normalized;
    },
  };
}

export const skillBaselinePatchSchema = z.strictObject({
  slugs: z
    .array(z.string().trim().toLowerCase().regex(SKILL_BASELINE_SLUG_RE))
    .max(SKILL_BASELINE_MAX_SLUGS),
});

export type SkillBaselineInstallResult = {
  installed: string[];
  alreadyPresent: string[];
  unavailable: string[];
  failed: string[];
};

/**
 * 为某个用户安装基线技能里他还没有的那些。
 * - 共享技能（owner NULL）按原样安装为「部署共享」的引用——不复制、不侵占所有权，用户天然可见；
 *   其实共享技能对所有用户本来就可见，无需任何写入，直接归为 alreadyPresent。
 * - 精选技能库条目：作为用户自己的技能安装一份（与「设置 → 技能 → 精选技能库安装」完全同一语义）。
 * - 用户已有同名技能（无论是他自己的还是别人的占用）：不碰，计入 alreadyPresent / unavailable。
 */
export async function installBaselineSkills(options: {
  store: PluginStore;
  baseline: SkillBaselineStore;
  userId: string;
  actorFor: (userId: string) => Promise<{ id: string; isAdmin: boolean }>;
  by: string;
}): Promise<SkillBaselineInstallResult> {
  const { slugs } = await options.baseline.read();
  const result: SkillBaselineInstallResult = {
    installed: [],
    alreadyPresent: [],
    unavailable: [],
    failed: [],
  };
  if (!slugs.length) return result;

  const actor = await options.actorFor(options.userId);
  const existing = new Set(
    (await options.store.listSkills(actor).catch(() => [] as Array<{ slug: string }>))
      .map((skill) => skill.slug),
  );
  const presets = new Map(SKILL_HUB_CATALOG.map((preset) => [preset.slug, preset]));

  for (const slug of slugs) {
    if (existing.has(slug)) {
      result.alreadyPresent.push(slug);
      continue;
    }
    try {
      const owner = await options.store.skillOwner(slug);
      if (owner === null) {
        // 部署共享技能：所有用户本来就能用，无需安装，视为已具备。
        result.alreadyPresent.push(slug);
        continue;
      }
      if (owner !== undefined) {
        // 被某个成员的私人技能占用：不能拿别人的东西当基线发。
        result.unavailable.push(slug);
        continue;
      }
      const preset = presets.get(slug);
      if (!preset) {
        result.unavailable.push(slug);
        continue;
      }
      await options.store.installSkill({
        slug: preset.slug,
        title: preset.title,
        summary: preset.summary,
        instructions: preset.instructions,
        ownerUserId: options.userId,
        by: options.by,
      });
      result.installed.push(slug);
      existing.add(slug);
    } catch (error) {
      logger.warn(
        JSON.stringify({
          type: "skill-baseline-install-failed",
          slug,
          userId: options.userId,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      result.failed.push(slug);
    }
  }
  return result;
}

/**
 * 管理员的基线读写路由（GET/PUT /api/admin/skill-baseline）。
 * GET 顺带标注每个 slug 当前的可用性（共享技能 / 精选库 / 缺失 / 被私人占用），
 * 让管理员配基线时能立刻看出哪一项其实发不出去。
 */
export function createSkillBaselineRoutes(options: {
  baseline: SkillBaselineStore;
  store: PluginStore;
  requireUser: MiddlewareHandler<{ Variables: AppVariables }>;
}) {
  const routes = new Hono<{ Variables: AppVariables }>();
  routes.use("*", options.requireUser);
  routes.use("*", async (context, next) => {
    const denied = requireAdmin(context);
    if (denied) return denied;
    context.header("Cache-Control", "no-store");
    await next();
  });

  const availabilityOf = async (slug: string) => {
    if (SKILL_HUB_CATALOG.some((preset) => preset.slug === slug)) {
      return "hub" as const;
    }
    const owner = await options.store.skillOwner(slug).catch(() => undefined);
    if (owner === null) return "shared" as const;
    if (owner === undefined) return "missing" as const;
    return "private" as const;
  };

  routes.get("/", async (context) => {
    try {
      const record = await options.baseline.read();
      const entries = await Promise.all(
        record.slugs.map(async (slug) => ({
          slug,
          availability: await availabilityOf(slug),
        })),
      );
      return context.json({
        slugs: record.slugs,
        entries,
        updatedAt: record.updatedAt,
        updatedBy: record.updatedBy,
      });
    } catch {
      return context.json(
        { error: "技能基线配置暂时无法读取，请稍后重试。" },
        503,
      );
    }
  });

  routes.put(
    "/",
    bodyLimit({
      maxSize: 16 * 1024,
      onError: (context) =>
        context.json({ error: "技能基线请求体过大。" }, 413),
    }),
    async (context) => {
      const body: unknown = await context.req.json().catch(() => null);
      const parsed = skillBaselinePatchSchema.safeParse(body);
      if (!parsed.success) {
        return context.json(
          {
            error: `技能基线参数不合法：${parsed.error.issues[0]?.message ?? "请给 slug 数组"}`,
          },
          400,
        );
      }
      try {
        const slugs = await options.baseline.write(
          parsed.data.slugs,
          context.var.actor.id,
        );
        return context.json({ slugs });
      } catch {
        return context.json(
          { error: "技能基线配置暂时无法保存，请稍后重试。" },
          503,
        );
      }
    },
  );

  return routes;
}
