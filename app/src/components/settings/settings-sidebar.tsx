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
import { pcBridge } from "@/lib/pc-bridge";
import {
  GENERAL_SECTIONS,
  generalSectionForHash,
  navGroups,
  type SettingsViewer,
} from "@/lib/settings/registry";

const primaryPages = [
  "models",
  "agent-providers",
  "memory",
  "skills",
  "schedules",
  "notifications",
  "devices",
  "connected-accounts",
  "permissions",
  "quota",
  "updates",
];

function preferenceGroups(
  viewer: SettingsViewer,
  current: string | undefined,
): RailGroup[] {
  const pages = navGroups(viewer).flatMap(({ pages }) => pages);
  const primary: RailItem[] = GENERAL_SECTIONS.map(({ id, title, icon }) => ({
    title,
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
      title: page.title,
      icon: page.icon,
      linkOptions: { to: page.to } as LinkOptions,
    };
    if (primaryPages.includes(page.id)) links.set(page.id, item);
    else more.push(item);
  }
  for (const id of primaryPages) {
    const item = links.get(id);
    if (item) primary.push(item);
  }
  const groups: RailGroup[] = [{ items: primary }];
  if (more.length) {
    groups.push({
      label: "更多设置",
      collapsible: { storageKey: "chisabot-preferences-more" },
      items: more,
    });
  }
  return groups;
}

export function SettingsSidebar(props: React.ComponentProps<typeof Sidebar>) {
  const { data: user } = useQuery(currentUserQueryOptions());
  const { data: capabilities } = useQuery(deploymentCapabilitiesQueryOptions());
  const viewer: SettingsViewer = useMemo(
    () => ({
      admin: user?.role === "admin",
      desktop: Boolean(pcBridge()),
      extras: capabilities?.extras ?? [],
      accountsUi: capabilities?.accountsUi !== false,
      desktopLocal: capabilities?.deploymentMode === "desktop-local",
    }),
    [
      user?.role,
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
    () => preferenceGroups(viewer, current),
    [viewer, current],
  );
  const search = useSettingsSearch(viewer);
  const back = botsTarget();
  return (
    <>
      <SettingsFind />
      <SectionRail
        ariaLabel={"设置分区"}
        title={"设置"}
        preferences
        footerLink={
          desktopWindow()?.settingsWindow
            ? undefined
            : {
                label: "返回聊天",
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
