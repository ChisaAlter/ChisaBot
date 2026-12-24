import { createFileRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import * as React from "react";
import { PageShell } from "@/components/layout/page-shell";
import {
  NotificationPreferencesSection,
  PushDevicesSection,
} from "@/components/settings/notification-settings";
import {
  PersonalInboundTriggerSection,
  PersonalPushWebhookSection,
} from "@/components/settings/personal-sources";
import { SettingsTabs } from "@/components/settings/settings-primitives";
import { WebhooksPanel } from "@/components/settings/webhooks-panel";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { type MessageKey, useT } from "@/lib/i18n";
import { pageHeadKey } from "@/lib/page-title";
import { decodeSettingsHash } from "@/lib/settings/tab-hash";

export type NotificationsTab = "preferences" | "channels" | "webhooks";

export const NOTIFICATIONS_TABS: readonly {
  id: NotificationsTab;
  labelKey: MessageKey;
}[] = [
  { id: "preferences", labelKey: "notificationsPage.tabPreferences" },
  { id: "channels", labelKey: "notificationsPage.tabChannels" },
  { id: "webhooks", labelKey: "notificationsPage.tabWebhooks" },
];

export function normalizeNotificationsTab(raw: unknown): NotificationsTab {
  if (raw === "channels" || raw === "webhooks") return raw;
  return "preferences";
}

export function notificationsTabFromHash(hash: string): NotificationsTab | null {
  const cleaned = decodeSettingsHash(hash);
  if (
    cleaned === "find=notifications.push-devices" ||
    cleaned === "find=notifications.push-webhooks" ||
    cleaned === "find=connected-accounts.notify-webhook"
  ) {
    return "channels";
  }
  if (
    cleaned === "find=notifications.webhooks" ||
    cleaned === "find=notifications.personal-inbound" ||
    cleaned === "find=schedules.webhooks"
  ) {
    return "webhooks";
  }
  if (
    cleaned === "find=notifications.preferences" ||
    cleaned === "find=general.notifications"
  ) {
    return "preferences";
  }
  return null;
}

export const Route = createFileRoute("/_authed/settings/notifications")({
  head: () => pageHeadKey("settings.page.notifications.title"),
  validateSearch: (
    search: Record<string, unknown>,
  ): { tab?: NotificationsTab } => {
    const out: { tab?: NotificationsTab } = {};
    if (
      search.tab === "preferences" ||
      search.tab === "channels" ||
      search.tab === "webhooks"
    ) {
      out.tab = search.tab;
    }
    return out;
  },
  component: NotificationsPage,
});

function NotificationsPage() {
  const t = useT();
  const { tab: searchTab } = Route.useSearch();
  const hash = useRouterState({ select: (state) => state.location.hash });
  const navigate = useNavigate();

  const activeTab: NotificationsTab =
    searchTab ?? notificationsTabFromHash(hash) ?? "preferences";

  const setTab = React.useCallback(
    (next: NotificationsTab) => {
      void navigate({
        to: "/settings/notifications",
        search: {
          tab: next === "preferences" ? undefined : next,
        },
        replace: true,
      });
    },
    [navigate],
  );

  return (
    <PageShell title={t("notificationsPage.title")}>
      <div className="mb-6" data-testid="notifications-tabs">
        <SettingsTabs
          ariaLabel={t("notificationsPage.tabsAria")}
          items={NOTIFICATIONS_TABS.map((item) => ({
            id: item.id,
            label: t(item.labelKey),
            testId: `notifications-tab-${item.id}`,
          }))}
          onChange={setTab}
          value={activeTab}
        />
      </div>

      <ContentEnter key={activeTab}>
        {activeTab === "preferences" ? (
          <NotificationPreferencesSection />
        ) : activeTab === "channels" ? (
          <>
            <PushDevicesSection />
            <PersonalPushWebhookSection />
          </>
        ) : (
          <>
            <WebhooksPanel />
            <PersonalInboundTriggerSection />
          </>
        )}
      </ContentEnter>
    </PageShell>
  );
}
