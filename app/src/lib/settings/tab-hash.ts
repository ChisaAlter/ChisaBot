import { useRouterState } from "@tanstack/react-router";
import { useState } from "react";

export function decodeSettingsHash(hash: string): string {
  const cleaned = hash.replace(/^#/, "").trim();
  try {
    return decodeURIComponent(cleaned);
  } catch {
    // A truncated percent escape in a copied link must not break the settings page.
    return cleaned;
  }
}

/**
 * 解析设置 URL hash（`#find=<page.item>` 或 `#<anchor>`），返回其归属的分页标签。
 * 未指定或未匹配到映射时返回 null。
 */
export function resolveTabTarget<Tab extends string>(
  hash: string,
  anchorToTab: Readonly<Record<string, Tab>>,
): Tab | null {
  const decoded = decodeSettingsHash(hash);
  const key = decoded.startsWith("find=") ? decoded.slice(5) : decoded;
  if (!key) return null;
  if (Object.hasOwn(anchorToTab, key)) return anchorToTab[key] ?? null;
  const dot = key.indexOf(".");
  if (dot > 0) {
    const item = key.slice(dot + 1);
    if (Object.hasOwn(anchorToTab, item)) return anchorToTab[item] ?? null;
  }
  return null;
}

/**
 * 带回退值的纯函数版 tab 解析器。
 */
export function resolveTabFromHash<Tab extends string>(
  hash: string,
  anchorToTab: Readonly<Record<string, Tab>>,
  fallbackTab: NoInfer<Tab>,
): Tab {
  return resolveTabTarget(hash, anchorToTab) ?? fallbackTab;
}

/**
 * 将设置页的局部分段 Tab 与 URL `#find=` / `#anchor` 联动：
 * - 初次打开带 hash 跳转时直接落在对应 Tab，保证 `SettingsFind` 能定位并高亮；
 * - 用户手动切换 Tab 后停留在所选 Tab；若之后搜索命中另一个 hash，自动切换过去。
 */
export function useRouteTab<Tab extends string>(
  anchorToTab: Readonly<Record<string, Tab>>,
  defaultTab: NoInfer<Tab>,
): readonly [Tab, (next: Tab) => void] {
  const hash = useRouterState({
    select: (state) => state.location.hash,
  });
  const [selection, setSelection] = useState<{ tab: Tab; hash: string }>(() => ({
    tab: resolveTabFromHash(hash, anchorToTab, defaultTab),
    hash,
  }));

  const hashTab = resolveTabTarget(hash, anchorToTab);
  const activeTab =
    hash !== selection.hash && hashTab !== null ? hashTab : selection.tab;

  const setTab = (next: Tab) => {
    setSelection({ tab: next, hash });
  };

  return [activeTab, setTab] as const;
}
