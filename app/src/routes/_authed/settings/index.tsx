import { IconKeyboard } from "@tabler/icons-react";
import {
  createFileRoute,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import {
  PageRows,
  PageSection,
  PageShell,
} from "@/components/layout/page-shell";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { PrivacyMaskPreference } from "@/components/settings/privacy-mask-preference";
import {
  SettingsRow,
} from "@/components/settings/settings-primitives";
import { ShowThinkingPreference } from "@/components/settings/show-thinking-preference";
import { StandingInstructions } from "@/components/settings/standing-instructions";
import { ALL_HOTKEYS, useHotkeyOverrides } from "@/lib/hotkeys/hotkeys";
import { openShortcutsDialog } from "@/lib/hotkeys/use-hotkey";

export const Route = createFileRoute("/_authed/settings/")({
  beforeLoad: ({ location }) => {
    if (
      decodeURIComponent(location.hash.replace(/^#/, "")) ===
      "find=general.notifications"
    ) {
      throw redirect({
        to: "/settings/notifications",
        search: { tab: "preferences" },
        hash: "find=notifications.preferences",
        replace: true,
      });
    }
  },
  component: RouteComponent,
});

function RouteComponent() {
  const hash = useRouterState({ select: (state) => state.location.hash });
  const opticsTargeted =
    decodeURIComponent(hash.replace(/^#/, "")) === "find=general.optics";
  const overrides = useHotkeyOverrides();
  const customizedCount = Object.keys(overrides).length;
  const hotkeysDescription =
    customizedCount > 0
      ? `共 ${ALL_HOTKEYS.length} 个，已自定义 ${customizedCount} 个，支持自定义修改。`
      : `共 ${ALL_HOTKEYS.length} 个，支持自定义修改。`;

  return (
    <PageShell
      description={"外观与对话偏好保存在此浏览器，常驻指令跟随账号。"}
      title={"通用"}
    >
      <AppearancePreferences defaultOpticsOpen={opticsTargeted} />
      <PageSection
        description={"对话显示偏好与屏幕敏感信息遮罩，保存在此浏览器。"}
        title={"对话与隐私"}
      >
        <PageRows>
          <ShowThinkingPreference />
          <PrivacyMaskPreference />
        </PageRows>
      </PageSection>
      <StandingInstructions />
      <PageSection description={"在 ChisaBot 任意位置可用。"} title={"快捷键"}>
        <PageRows>
          <SettingsRow
            description={hotkeysDescription}
            icon={IconKeyboard}
            kind="action"
            onClick={openShortcutsDialog}
            settingItem="general.hotkeys"
            title="键盘快捷键"
            value="查看与自定义"
          />
        </PageRows>
      </PageSection>
    </PageShell>
  );
}
