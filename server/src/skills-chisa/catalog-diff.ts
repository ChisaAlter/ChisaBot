/**
 * 技能目录（catalog）变化 diff（借鉴 DS-Bot #4522 技能目录 diff）：
 * ChisaBot 每轮把技能目录注入稳定 system 前缀（`chisabot:personal-memory`），且上一轮的该 system
 * 消息会被 PersonalMemoryMiddleware 过滤掉、不会留在模型输入里，所以不能真的「只发 diff 不发全量」——
 * 那样模型就拿不到完整目录了。这里做等价但安全的版本：
 * - 纯函数 `diffSkillCatalog` 供目录比较与测试；
 * - `catalog` 片在技能集合没变时标 `changed: false`（上游可跳过重建），变化时输出
 *   「新增 / 更新 / 移除」三行提示，追加在完整目录之前，让模型知道哪些条目刚变过。
 */

export type CatalogSkillEntry = {
  slug: string;
  title: string;
  summary: string;
  shared: boolean;
};

export type SkillCatalogDiff = {
  added: string[];
  updated: string[];
  removed: string[];
  changed: boolean;
};

export function diffSkillCatalog(
  previous: readonly CatalogSkillEntry[],
  next: readonly CatalogSkillEntry[],
): SkillCatalogDiff {
  const before = new Map(previous.map((entry) => [entry.slug, entry]));
  const after = new Map(next.map((entry) => [entry.slug, entry]));
  const added: string[] = [];
  const updated: string[] = [];
  const removed: string[] = [];
  for (const [slug, entry] of after) {
    const old = before.get(slug);
    if (!old) {
      added.push(slug);
      continue;
    }
    if (
      old.title !== entry.title ||
      old.summary !== entry.summary ||
      old.shared !== entry.shared
    ) {
      updated.push(slug);
    }
  }
  for (const slug of before.keys()) {
    if (!after.has(slug)) removed.push(slug);
  }
  return {
    added,
    updated,
    removed,
    changed: added.length > 0 || updated.length > 0 || removed.length > 0,
  };
}

/** 用来判断「目录内容有没有变」的稳定指纹（顺序无关，避免用户技能排序抖动）。 */
export function catalogFingerprint(
  entries: readonly CatalogSkillEntry[],
): string {
  return [...entries]
    .map((entry) => `${entry.slug}\u0000${entry.title}\u0000${entry.summary}\u0000${entry.shared ? 1 : 0}`)
    .sort()
    .join("\u0001");
}

/** 给模型看的「刚变过」一行提示；没变化返回空串。 */
export function formatCatalogChangeLine(diff: SkillCatalogDiff): string {
  if (!diff.changed) return "";
  const parts: string[] = [];
  if (diff.added.length) parts.push(`新增 ${diff.added.join("、")}`);
  if (diff.updated.length) parts.push(`更新 ${diff.updated.join("、")}`);
  if (diff.removed.length) parts.push(`移除 ${diff.removed.join("、")}`);
  return `（技能目录有变化：${parts.join("；")}。下面是当前完整目录。）`;
}
