import {
  createFileRoute,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { useState } from "react";
import { PageRows, PageShell } from "@/components/layout/page-shell";
import { AppearancePreferences } from "@/components/settings/appearance-preferences";
import { BusySendModePreference } from "@/components/settings/busy-send-mode-preference";
import { ContinueUnfinishedWorkPreference } from "@/components/settings/continue-unfinished-work-preference";
import { LanguagePreference } from "@/components/settings/language-preference";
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
import { type MessageKey, useLocale, useT } from "@/lib/i18n";
import { pageHeadKey } from "@/lib/page-title";
import { pcBridge, usePcLocal } from "@/lib/pc-bridge";
import { generalSectionTitle } from "@/lib/settings/i18n";
import {
  DESKTOP_PREFERENCES,
  generalSectionForHash,
} from "@/lib/settings/registry";
import { decodeSettingsHash } from "@/lib/settings/tab-hash";

const CHEATSHEET_HOTKEYS = [...ALL_HOTKEYS, ...LIGHTBOX_HOTKEYS];

export const Route = createFileRoute("/_authed/settings/")({
  head: () => pageHeadKey("page.settings"),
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
  const t = useT();
  const locale = useLocale();
  const section = useRouterState({
    select: ({ location }) => generalSectionForHash(location.hash),
  });
  return (
    <PageShell
      key={section.id}
      title={generalSectionTitle(section.id, section.title, locale)}
    >
      {section.id === "appearance" && <AppearancePreferences />}
      {section.id === "personalization" && <StandingInstructions />}
      {section.id === "shortcuts" && <ShortcutPreferences />}
      {section.id === "general" && (
        <PageRows className="preference-rows">
          <LanguagePreference />
          <DesktopPreferences />
          <BusySendModePreference />
          <ContinueUnfinishedWorkPreference />
          <ShowThinkingPreference />
          <PrivacyMaskPreference />
          <SettingsRow
            description={t("settings.general.composerLink.description")}
            kind="action"
            linkProps={{ to: "/settings/composer" }}
            title={t("settings.general.composerLink.title")}
          />
        </PageRows>
      )}
    </PageShell>
  );
}

type DesktopPreference = (typeof DESKTOP_PREFERENCES)[number]["id"];

function DesktopPreferences({ shortcuts = false }: { shortcuts?: boolean }) {
  const t = useT();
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
      toast.error(
        error instanceof Error
          ? error.message
          : t("settings.general.desktop.saveFailed"),
      );
    } finally {
      setSaving(false);
    }
  }

  return DESKTOP_PREFERENCES.map(({ id }) => {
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
            ? t("settings.general.desktop.quickAskEnabled.descriptionWithShortcut", {
                shortcut: local.quickAskShortcutLabel,
              })
            : t(`settings.general.desktop.${id}.description` as MessageKey)
        }
        disabled={saving}
        key={id}
        kind="toggle"
        onCheckedChange={(next) => void save(id, next)}
        settingItem={`general.${id}`}
        title={t(`settings.general.desktop.${id}.title` as MessageKey)}
      />
    );
  });
}

function ShortcutPreferences() {
  const t = useT();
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
    ? t("settings.general.shortcuts.hotkeys.descriptionCustomized", {
        total: CHEATSHEET_HOTKEYS.length,
        customized: customizedCount,
      })
    : t("settings.general.shortcuts.hotkeys.descriptionDefault", {
        total: CHEATSHEET_HOTKEYS.length,
      });

  return (
    <PageRows className="preference-rows">
      <DesktopPreferences shortcuts />
      <SettingsRow
        checked={singleKeyShortcutsEnabled}
        description={t(
          singleKeyShortcutsEnabled
            ? "settings.general.shortcuts.singleKey.enabled"
            : "settings.general.shortcuts.singleKey.disabled",
          { count: singleKeyCount },
        )}
        kind="toggle"
        onCheckedChange={setSingleKeyShortcutsEnabled}
        settingItem="general.single-key-shortcuts"
        testId="single-key-shortcuts-row"
        title={t("settings.general.shortcuts.singleKey.title")}
      />
      <SettingsRow
        description={hotkeysDescription}
        kind="action"
        onClick={openShortcutsDialog}
        settingItem="general.hotkeys"
        title={t("settings.general.shortcuts.hotkeys.title")}
        value={t("settings.general.shortcuts.hotkeys.value")}
      />
    </PageRows>
  );
}
