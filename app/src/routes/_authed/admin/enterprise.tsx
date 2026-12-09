import { pageHead } from "@/lib/page-title";
import { IconArrowLeft } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { AdaptiveRoutingPanel } from "@/components/settings/adaptive-routing-panel";
import { HarnessAndObservationPanel } from "@/components/settings/harness-and-observation";
import { PromptWorkbench } from "@/components/settings/prompt-workbench";
import { ScenarioRoutingPanel } from "@/components/settings/scenario-routing-panel";
import {
  SettingsTabs,
  type SettingsTabItem,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { useRouteTab } from "@/lib/settings/tab-hash";

export const Route = createFileRoute("/_authed/admin/enterprise")({
  head: () => pageHead("白盒调优工作台"),
  component: WhiteboxWorkbenchPage,
});

type WorkbenchTab = "adaptive" | "scenario" | "prompts" | "harness";

const ANCHOR_TO_TAB: Readonly<Record<string, WorkbenchTab>> = {
  "workbench.adaptive-routing": "adaptive",
  "adaptive-routing": "adaptive",
  "workbench.scenario-routing": "scenario",
  "scenario-routing": "scenario",
  "workbench.prompt-workbench": "prompts",
  "prompt-workbench": "prompts",
  "workbench.harness-observation": "harness",
  "harness-observation": "harness",
};

const WORKBENCH_TABS: readonly SettingsTabItem<WorkbenchTab>[] = [
  { id: "adaptive", label: "自适应路由", testId: "workbench-tab-adaptive" },
  { id: "scenario", label: "场景化路由", testId: "workbench-tab-scenario" },
  { id: "prompts", label: "提示词工作台", testId: "workbench-tab-prompts" },
  { id: "harness", label: "Harness 与观测", testId: "workbench-tab-harness" },
];

/**
 * 管理后台 → 白盒调优工作台（挂载于已有路由 `/admin/enterprise`，避免 routeTree.gen.ts 生成漂移）。
 * 使用四视图分段切换收敛自适应难度路由、场景化路由、7 角色提示词工作台与 Harness 热开关观测。
 */
function WhiteboxWorkbenchPage() {
  const [tab, setTab] = useRouteTab(ANCHOR_TO_TAB, "adaptive");

  return (
    <PageShell
      action={
        <Button
          nativeButton={false}
          render={<Link to="/admin/models" />}
          size="sm"
          variant="outline"
        >
          <IconArrowLeft className="size-4" />
          {"返回模型设置"}
        </Button>
      }
      description="白盒化调优 AI 推理路由、思考强度、多角色系统提示词版本、内置高影响能力开关与脱敏观测记录。"
      title="白盒调优工作台"
    >
      <div className="space-y-6" data-testid="whitebox-workbench-page">
        <SettingsTabs
          ariaLabel="白盒调优工作台模块"
          items={WORKBENCH_TABS}
          onChange={setTab}
          value={tab}
        />

        {tab === "adaptive" ? (
          <AdaptiveRoutingPanel />
        ) : tab === "scenario" ? (
          <ScenarioRoutingPanel />
        ) : tab === "prompts" ? (
          <PromptWorkbench />
        ) : (
          <HarnessAndObservationPanel />
        )}
      </div>
    </PageShell>
  );
}
