import { createFileRoute, useNavigate, useRouterState } from "@tanstack/react-router";
import * as React from "react";
import { PageShell } from "@/components/layout/page-shell";
import { pageHead } from "@/lib/page-title";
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

export type NotificationsTab = "preferences" | "channels" | "webhooks";

export const NOTIFICATIONS_TABS: readonly {
  id: NotificationsTab;
  label: string;
}[] = [
  { id: "preferences", label: "通知偏好" },
  { id: "channels", label: "推送渠道" },
  { id: "webhooks", label: "入站 Webhook" },
];

export function normalizeNotificationsTab(raw: unknown): NotificationsTab {
  if (raw === "channels" || raw === "webhooks") return raw;
  return "preferences";
}

export function notificationsTabFromHash(hash: string): NotificationsTab | null {
  const cleaned = decodeURIComponent(hash.replace(/^#/, ""));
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
  head: () => pageHead("通知与 Webhook"),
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
    <PageShell
      description="统一管理浏览器提醒、移动端推送设备与外部入站 Webhook。"
      title="通知与 Webhook"
    >
      <div className="mb-6" data-testid="notifications-tabs">
        <SettingsTabs
          ariaLabel="通知与 Webhook 分类"
          items={NOTIFICATIONS_TABS.map((item) => ({
            id: item.id,
            label: item.label,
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
