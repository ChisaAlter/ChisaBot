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
  settingsPageTitle,
} from "@/lib/settings/i18n";
import {
  COMMON_SETTINGS_PAGE_IDS,
  GENERAL_SECTIONS,
  generalSectionForHash,
  navGroups,
  type SettingsViewer,
} from "@/lib/settings/registry";

function preferenceGroups(
  viewer: SettingsViewer,
  current: string | undefined,
  locale: Locale,
  commonLabel: string,
  advancedLabel: string,
): RailGroup[] {
  const pages = navGroups(viewer).flatMap(({ pages }) => pages);
  const primary: RailItem[] = GENERAL_SECTIONS.map(({ id, title, icon }) => ({
    title: generalSectionTitle(id, title, locale),
    icon,
    exact: true,
    selected: current === id,
    linkOptions: { to: "/settings", hash: id === "general" ? "" : id },
  }));
  const more: RailItem[] = [];
  const links = new Map<string, RailItem>();
  for (const page of pages) {
    if (page.id === "general") continue;
    const item = {
      title: settingsPageTitle(page, locale),
      icon: page.icon,
      linkOptions: { to: page.to } as LinkOptions,
    };
    if ((COMMON_SETTINGS_PAGE_IDS as readonly string[]).includes(page.id)) {
      links.set(page.id, item);
    } else {
      more.push(item);
    }
  }
  for (const id of COMMON_SETTINGS_PAGE_IDS) {
    const item = links.get(id);
    if (item) primary.push(item);
  }
  const groups: RailGroup[] = [{ label: commonLabel, items: primary }];
  if (more.length) {
    groups.push({
      label: advancedLabel,
      collapsible: { storageKey: "chisabot-preferences-more" },
      items: more,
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
    () =>
      preferenceGroups(
        viewer,
        current,
        locale,
        t("settings.common"),
        t("settings.advanced"),
      ),
    [viewer, current, locale, t],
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
