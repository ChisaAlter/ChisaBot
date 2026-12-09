import { pageHead } from "@/lib/page-title";
import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { UsageBreakdownCard } from "@/components/settings/harness-and-observation";
import { MyQuotaSection } from "@/components/settings/my-quota-section";
import {
  SettingsTabs,
  type SettingsTabItem,
} from "@/components/settings/settings-primitives";
import { UsageAnalyticsCard } from "@/components/settings/usage-analytics-card";
import { useRouteTab } from "@/lib/settings/tab-hash";

export const Route = createFileRoute("/_authed/settings/quota")({
  head: () => pageHead("配额与用量"),
  component: QuotaPage,
});

type QuotaTab = "overview" | "breakdown" | "analytics";

const ANCHOR_TO_TAB: Readonly<Record<string, QuotaTab>> = {
  "quota.my-quota": "overview",
  "my-quota": "overview",
  breakdown: "breakdown",
  analytics: "analytics",
};

const QUOTA_TABS: readonly SettingsTabItem<QuotaTab>[] = [
  { id: "overview", label: "我的配额", testId: "quota-tab-overview" },
  { id: "breakdown", label: "时区与思考拆分", testId: "quota-tab-breakdown" },
  { id: "analytics", label: "维度与成本分析", testId: "quota-tab-analytics" },
];

/** 设置 → 配额与用量：按「我的配额」「时区与思考拆分」「维度与成本分析」三视图渐进展示。 */
function QuotaPage() {
  const [tab, setTab] = useRouteTab(ANCHOR_TO_TAB, "overview");

  return (
    <PageShell
      description="你的账号今日与本月的模型 Token、请求次数消耗，以及按本地时区、用途和思考预算拆分的用量账本。"
      title="配额与用量"
    >
      <SettingsTabs
        ariaLabel="配额与用量视图"
        className="mb-6"
        items={QUOTA_TABS}
        onChange={setTab}
        value={tab}
      />

      {tab === "overview" ? (
        <MyQuotaSection />
      ) : tab === "breakdown" ? (
        <UsageBreakdownCard />
      ) : (
        <UsageAnalyticsCard />
      )}
    </PageShell>
  );
}
