import { IconMessageCircle } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { type LinkOptions, useRouterState } from "@tanstack/react-router";
import type * as React from "react";
import { useMemo } from "react";
import {
  type RailGroup,
  type RailItem,
  SectionRail,
} from "@/components/layout/section-rail";
import {
  SettingsFind,
  SettingsSearchBox,
  SettingsSearchResults,
  useSettingsSearch,
} from "@/components/settings/settings-search";
import type { Sidebar } from "@/components/ui/sidebar";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { botsTarget } from "@/lib/bots-location";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { desktopWindow } from "@/lib/desktop-window";
import { type Locale, useLocale, useT } from "@/lib/i18n";
import { pcBridge } from "@/lib/pc-bridge";
import {
  generalSectionTitle,
  settingsGroupLabel,
  settingsPageTitle,
} from "@/lib/settings/i18n";
import {
  GENERAL_SECTIONS,
  generalSectionForHash,
  navGroups,
  type SettingsViewer,
} from "@/lib/settings/registry";

/**
 * 左栏分层：上级是设置组（可折叠），组内是子项。
 * 「常规」页自己的四个分区（常规/外观/快捷键/个性化）展开在顶层分组里。
 * 展开的持久化：当前页所在的组总是展开；其余组按 localStorage 记忆，没记过时默认展开。
 */
function preferenceGroups(
  viewer: SettingsViewer,
  current: string | undefined,
  locale: Locale,
): RailGroup[] {
  const generalItems: RailItem[] = GENERAL_SECTIONS.map(
    ({ id, title, icon }) => ({
      title: generalSectionTitle(id, title, locale),
      icon,
      exact: true,
      selected: current === id,
      linkOptions: { to: "/settings", hash: id === "general" ? "" : id },
    }),
  );
  const groups: RailGroup[] = [];
  for (const { group, pages } of navGroups(viewer)) {
    const items: RailItem[] = [];
    if (group.id === "general") {
      /* 「我的」组的子项全部指向 /settings 的 hash 分区：别的设置页都以 /settings 开头，
         inGroup 的前缀匹配会让这个组永远算「当前所在」。hash 变化交给下面 useRouterState 订阅，
         这里用 exact + pathname 精确匹配。 */
      items.push(...generalItems);
    }
    for (const page of pages) {
      if (page.id === "general") continue;
      items.push({
        title: settingsPageTitle(page, locale),
        icon: page.icon,
        linkOptions: { to: page.to } as LinkOptions,
      });
    }
    if (!items.length) continue;
    groups.push({
      label: settingsGroupLabel(group.id, locale) ?? group.label,
      collapsible: {
        storageKey: `chisabot-settings-group-${group.id}`,
        defaultOpen: true,
      },
      items,
    });
  }
  return groups;
}

export function SettingsSidebar(props: React.ComponentProps<typeof Sidebar>) {
  const t = useT();
  const locale = useLocale();
  const { data: user } = useQuery(currentUserQueryOptions());
  const { data: capabilities } = useQuery(deploymentCapabilitiesQueryOptions());
  const viewer: SettingsViewer = useMemo(
    () => ({
      admin: user?.role === "admin",
      permissions: user?.permissions,
      desktop: Boolean(pcBridge()),
      extras: capabilities?.extras ?? [],
      accountsUi: capabilities?.accountsUi !== false,
      desktopLocal: capabilities?.deploymentMode === "desktop-local",
    }),
    [
      user?.role,
      user?.permissions,
      capabilities?.extras,
      capabilities?.accountsUi,
      capabilities?.deploymentMode,
    ],
  );
  const current = useRouterState({
    select: ({ location }) =>
      /^\/settings\/?$/.test(location.pathname)
        ? generalSectionForHash(location.hash).id
        : undefined,
  });
  const groups = useMemo(
    () => preferenceGroups(viewer, current, locale),
    [viewer, current, locale],
  );
  const search = useSettingsSearch(viewer);
  const back = botsTarget();
  return (
    <>
      <SettingsFind />
      <SectionRail
        ariaLabel={t("settings.ariaLabel")}
        title={t("settings.title")}
        preferences
        footerLink={
          desktopWindow()?.settingsWindow
            ? undefined
            : {
                label: t("settings.backToChat"),
                to: back.to,
                ...(back.search ? { search: back.search } : {}),
                icon: IconMessageCircle,
              }
        }
        groups={groups}
        header={<SettingsSearchBox search={search} />}
        body={
          search.query.trim() ? (
            <SettingsSearchResults search={search} />
          ) : undefined
        }
        {...props}
      />
    </>
  );
}
