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
import { cn } from "@/lib/utils";

/**
 * 设置导航：分组标题只做静态分区标识（不可折叠），全部入口直列可滚动、一次点达。
 * 窄窗抽屉里点击任意项由 NavRow 统一自动收起抽屉，行为一致。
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
        className={cn(props.className, "settings-section-rail")}
        drawerClassName="settings-section-rail"
        mobileWidth="min(85vw, 320px)"
      />
    </>
  );
}
