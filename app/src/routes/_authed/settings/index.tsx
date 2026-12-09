import { pageHead } from "@/lib/page-title";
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
import { SettingsRow } from "@/components/settings/settings-primitives";
import { ShowThinkingPreference } from "@/components/settings/show-thinking-preference";
import { StandingInstructions } from "@/components/settings/standing-instructions";
import {
  setSingleKeyShortcutsEnabled,
  useSingleKeyShortcutsEnabled,
} from "@/lib/hotkeys/hotkey-preferences";
import {
  ALL_HOTKEYS,
  type HotkeyCombo,
  isCharacterOnlyCombo,
  LIGHTBOX_HOTKEYS,
  useHotkeyOverrides,
} from "@/lib/hotkeys/hotkeys";
import { openShortcutsDialog } from "@/lib/hotkeys/use-hotkey";

const CHEATSHEET_HOTKEYS = [...ALL_HOTKEYS, ...LIGHTBOX_HOTKEYS];

export const Route = createFileRoute("/_authed/settings/")({
  head: () => pageHead("通用设置"),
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
  const singleKeyShortcutsEnabled = useSingleKeyShortcutsEnabled();
  const customizedCount = Object.keys(overrides).length;
  const singleKeyCount = CHEATSHEET_HOTKEYS.filter((hotkey) =>
    isCharacterOnlyCombo(
      (overrides as Record<string, HotkeyCombo | undefined>)[hotkey.id] ??
        hotkey.combo,
    ),
  ).length;
  const singleKeyStateText = singleKeyShortcutsEnabled
    ? `${singleKeyCount} 个单字符快捷键已开启`
    : `${singleKeyCount} 个单字符快捷键已关闭`;
  const hotkeysDescription =
    customizedCount > 0
      ? `共 ${CHEATSHEET_HOTKEYS.length} 个，已自定义 ${customizedCount} 个，其中 ${singleKeyStateText}，支持自定义修改。`
      : `共 ${CHEATSHEET_HOTKEYS.length} 个，其中 ${singleKeyStateText}，支持自定义修改。`;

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
      <PageSection
        description={"管理应用快捷键与单字符快捷操作，偏好保存在此浏览器。"}
        title={"快捷键"}
      >
        <PageRows>
          <SettingsRow
            checked={singleKeyShortcutsEnabled}
            description={
              "关闭后将禁用无需 Ctrl / Alt 修饰键的单字符快捷键（Shift+N、Shift+T 及看图缩放键 + / - / 0），避免语音输入或误触触发操作。"
            }
            icon={IconKeyboard}
            kind="toggle"
            onCheckedChange={setSingleKeyShortcutsEnabled}
            settingItem="general.single-key-shortcuts"
            testId="single-key-shortcuts-row"
            title="启用单字符快捷键"
          />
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
