import { getLocale, type Locale } from "@/lib/i18n";
import {
  settingsGroupLabel,
  settingsPageSub,
  settingsPageTitle,
} from "@/lib/settings/i18n";
import {
  COMMON_SETTINGS_PAGE_IDS,
  type SettingsViewer,
  visiblePages,
} from "@/lib/settings/registry";
import {
  fieldScore,
  type SettingsHit,
  searchSettings,
} from "@/lib/settings/search";

/**
 * 设置命令面板搜索（纯函数）：把「常用操作」和设置页 / 设置项放进同一个排序结果。
 * 空查询展示全部操作与可见设置页；有查询时按分数降序，同分设置优先。
 */
export type PaletteAction = {
  id: string;
  title: string;
  description: string;
  keywords: readonly string[];
};

export type PaletteEntry = {
  id: string;
  kind: "action" | "settings";
  title: string;
  description: string;
  /** 设置项所在分组路径；操作为空字符串。 */
  category: string;
  score: number;
  actionId?: string;
  hit?: SettingsHit;
};

export type PaletteSearchOptions = {
  viewer: SettingsViewer;
  actions: readonly PaletteAction[];
  locale?: Locale;
  limit?: number;
};

const norm = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();

function scoreAction(tokens: readonly string[], action: PaletteAction): number {
  let total = 0;
  for (const token of tokens) {
    const score = fieldScore(
      token,
      action.title,
      action.keywords,
      action.description,
      "",
    );
    if (!score) return 0;
    total += score;
  }
  return total;
}

function actionEntry(action: PaletteAction, score: number): PaletteEntry {
  return {
    id: `action:${action.id}`,
    kind: "action",
    title: action.title,
    description: action.description,
    category: "",
    score,
    actionId: action.id,
  };
}

function pageEntry(
  page: ReturnType<typeof visiblePages>[number],
  locale: Locale,
): PaletteEntry {
  const title = settingsPageTitle(page, locale);
  const description = settingsPageSub(page, locale);
  return {
    id: `settings:${page.id}`,
    kind: "settings",
    title,
    description,
    category: settingsGroupLabel(page.group, locale) ?? "",
    score: 0,
    hit: {
      id: page.id,
      page,
      title,
      description,
      path: settingsGroupLabel(page.group, locale) ?? "",
      score: 0,
    },
  };
}

export function searchPalette(
  query: string,
  options: PaletteSearchOptions,
): PaletteEntry[] {
  const locale = options.locale ?? getLocale();
  const limit = options.limit ?? 30;
  const q = norm(query);
  if (!q) {
    const actions = options.actions.map((action) => actionEntry(action, 0));
    const navPages = visiblePages(options.viewer).filter(
      (page) => page.nav !== false,
    );
    const common = COMMON_SETTINGS_PAGE_IDS.map((id) =>
      navPages.find((page) => page.id === id),
    ).filter((page): page is (typeof navPages)[number] => Boolean(page));
    const rest = navPages.filter(
      (page) => !(COMMON_SETTINGS_PAGE_IDS as readonly string[]).includes(page.id),
    );
    const pages = [...common, ...rest].map((page) => pageEntry(page, locale));
    return [...actions, ...pages].slice(0, limit);
  }
  const tokens = q.split(" ").filter(Boolean);
  const actions = options.actions
    .map((action) => ({ action, score: scoreAction(tokens, action) }))
    .filter(({ score }) => score > 0)
    .map(({ action, score }) => actionEntry(action, score));
  const settings = searchSettings(query, options.viewer, limit, locale).map(
    (hit): PaletteEntry => ({
      id: `settings:${hit.id}`,
      kind: "settings",
      title: hit.title,
      description: hit.description,
      category: hit.path,
      score: hit.score,
      hit,
    }),
  );
  return [...settings, ...actions]
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.kind === b.kind ? 0 : a.kind === "settings" ? -1 : 1) ||
        a.title.length - b.title.length,
    )
    .slice(0, limit);
}
