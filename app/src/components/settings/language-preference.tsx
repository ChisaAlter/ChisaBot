import { SettingsRow } from "@/components/settings/settings-primitives";
import { type GlassTabItem, GlassTabs } from "@/components/ui/liquid-glass";
import {
  type Locale,
  type MessageKey,
  SUPPORTED_LOCALES,
  setLocale,
  useLocale,
  useT,
} from "@/lib/i18n";

/**
 * Interface language preference (Settings → General). Switching applies immediately, persists to
 * localStorage, updates `<html lang>`, and re-renders every component subscribed through `useT`.
 */
export function LanguagePreference() {
  const t = useT();
  const locale = useLocale();
  const items: readonly GlassTabItem<Locale>[] = SUPPORTED_LOCALES.map(
    (value) => ({
      value,
      label: t(`settings.general.language.${value}` as MessageKey),
      testId: `language-${value}`,
    }),
  );

  return (
    <SettingsRow
      actions={
        <GlassTabs<Locale>
          ariaLabel={t("settings.general.language.aria")}
          items={items}
          onValueChange={(next) => setLocale(next)}
          role="radiogroup"
          size="default"
          testId="language-tabs"
          value={locale}
        />
      }
      description={t("settings.general.language.description")}
      kind="control"
      settingItem="general.language"
      testId="language-preference-row"
      title={t("settings.general.language.title")}
    />
  );
}
