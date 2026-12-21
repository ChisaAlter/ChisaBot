import {
  createFileRoute,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { useState } from "react";
import { PageRows, PageShell } from "@/components/layout/page-shell";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { BusySendModePreference } from "@/components/settings/busy-send-mode-preference";
import { PrivacyMaskPreference } from "@/components/settings/privacy-mask-preference";
import { SettingsRow } from "@/components/settings/settings-primitives";
import { ShowThinkingPreference } from "@/components/settings/show-thinking-preference";
import { StandingInstructions } from "@/components/settings/standing-instructions";
import { toast } from "@/components/ui/toast";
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
import { pageHead } from "@/lib/page-title";
import { pcBridge, usePcLocal } from "@/lib/pc-bridge";
import {
  DESKTOP_PREFERENCES,
  generalSectionForHash,
} from "@/lib/settings/registry";
import { decodeSettingsHash } from "@/lib/settings/tab-hash";

const CHEATSHEET_HOTKEYS = [...ALL_HOTKEYS, ...LIGHTBOX_HOTKEYS];

export const Route = createFileRoute("/_authed/settings/")({
  head: () => pageHead("设置"),
  beforeLoad: ({ location }) => {
    if (
      decodeSettingsHash(location.hash) ===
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
  loader: ({ context }) => {
    void import("@/lib/settings/queries")
      .then(({ instructionsQueryOptions }) =>
        context.queryClient.prefetchQuery(instructionsQueryOptions()),
      )
      .catch(() => undefined);
  },
  component: RouteComponent,
});

function RouteComponent() {
  const section = useRouterState({
    select: ({ location }) => generalSectionForHash(location.hash),
  });
  return (
    <PageShell key={section.id} title={section.title}>
      {section.id === "appearance" && <AppearancePreferences />}
      {section.id === "personalization" && <StandingInstructions />}
      {section.id === "shortcuts" && <ShortcutPreferences />}
      {section.id === "general" && (
        <PageRows className="preference-rows">
          <DesktopPreferences />
          <BusySendModePreference />
          <ShowThinkingPreference />
          <PrivacyMaskPreference />
        </PageRows>
      )}
    </PageShell>
  );
}

type DesktopPreference = (typeof DESKTOP_PREFERENCES)[number]["id"];

function DesktopPreferences({ shortcuts = false }: { shortcuts?: boolean }) {
  const [local, setLocal] = usePcLocal();
  const [saving, setSaving] = useState(false);
  const bridge = pcBridge();
  if (!local || !bridge) return null;

  async function save(id: DesktopPreference, checked: boolean) {
    if (saving || !bridge) return;
    setSaving(true);
    try {
      setLocal(await bridge.setLocal({ [id]: checked }));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "设置保存失败");
    } finally {
      setSaving(false);
    }
  }

  return DESKTOP_PREFERENCES.map(({ id, title, description }) => {
    const checked = local[id];
    if (
      typeof checked !== "boolean" ||
      (id === "quickAskEnabled") !== shortcuts
    )
      return null;
    if (id === "autoUpdate" && local.update?.supported === false) return null;
    return (
      <SettingsRow
        checked={checked}
        description={
          shortcuts && local.quickAskShortcutLabel
            ? `在任意应用中按 ${local.quickAskShortcutLabel} 打开随手问。`
            : description
        }
        disabled={saving}
        key={id}
        kind="toggle"
        onCheckedChange={(next) => void save(id, next)}
        settingItem={`general.${id}`}
        title={title}
      />
    );
  });
}

function ShortcutPreferences() {
  const overrides = useHotkeyOverrides();
  const singleKeyShortcutsEnabled = useSingleKeyShortcutsEnabled();
  const customizedCount = Object.keys(overrides).length;
  const singleKeyCount = CHEATSHEET_HOTKEYS.filter((hotkey) =>
    isCharacterOnlyCombo(
      (overrides as Record<string, HotkeyCombo | undefined>)[hotkey.id] ??
        hotkey.combo,
    ),
  ).length;
  const hotkeysDescription = customizedCount
    ? `共 ${CHEATSHEET_HOTKEYS.length} 个快捷键，已自定义 ${customizedCount} 个。`
    : `查看或修改全部 ${CHEATSHEET_HOTKEYS.length} 个快捷键。`;

  return (
    <PageRows className="preference-rows">
      <DesktopPreferences shortcuts />
      <SettingsRow
        checked={singleKeyShortcutsEnabled}
        description={`已${singleKeyShortcutsEnabled ? "启用" : "停用"} ${singleKeyCount} 个单字符快捷键，包括 + 和 −。`}
        kind="toggle"
        onCheckedChange={setSingleKeyShortcutsEnabled}
        settingItem="general.single-key-shortcuts"
        testId="single-key-shortcuts-row"
        title="启用单字符快捷键"
      />
      <SettingsRow
        description={hotkeysDescription}
        kind="action"
        onClick={openShortcutsDialog}
        settingItem="general.hotkeys"
        title="键盘快捷键"
        value="自定义"
      />
    </PageRows>
  );
}
