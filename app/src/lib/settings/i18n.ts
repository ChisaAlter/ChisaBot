import { getLocale, hasMessage, type Locale, t } from "@/lib/i18n";
import {
  GENERAL_SECTIONS,
  groupLabel,
  type SettingsGroupId,
  type SettingsItem,
  type SettingsPage,
} from "./registry";

function splitKeywords(value: string): string[] {
  return value
    .split(/[\s,，]+/)
    .map((word) => word.trim())
    .filter(Boolean);
}

export function settingsGroupLabel(
  id: SettingsGroupId,
  locale: Locale = getLocale(),
): string | null {
  const key = `settings.group.${id}`;
  if (hasMessage(key)) return t(key, undefined, locale);
  return groupLabel(id);
}

export function settingsPageTitle(
  page: SettingsPage,
  locale: Locale = getLocale(),
): string {
  const key = `settings.page.${page.id}.title`;
  return hasMessage(key) ? t(key, undefined, locale) : page.title;
}

export function settingsPageSub(
  page: SettingsPage,
  locale: Locale = getLocale(),
): string {
  const key = `settings.page.${page.id}.sub`;
  return hasMessage(key) ? t(key, undefined, locale) : page.sub;
}

export function settingsPageKeywords(
  page: SettingsPage,
  locale: Locale = getLocale(),
): string[] {
  const key = `settings.page.${page.id}.keywords`;
  if (!hasMessage(key)) return [...page.keywords];
  return [...new Set([...page.keywords, ...splitKeywords(t(key, undefined, locale))])];
}

export function settingsItemTitle(
  pageId: string,
  item: SettingsItem,
  locale: Locale = getLocale(),
): string {
  const key = `settings.item.${pageId}.${item.id}.title`;
  return hasMessage(key) ? t(key, undefined, locale) : item.title;
}

export function settingsItemDescription(
  pageId: string,
  item: SettingsItem,
  locale: Locale = getLocale(),
): string {
  const key = `settings.item.${pageId}.${item.id}.description`;
  return hasMessage(key) ? t(key, undefined, locale) : item.description;
}

export function settingsItemKeywords(
  pageId: string,
  item: SettingsItem,
  locale: Locale = getLocale(),
): string[] {
  const base = item.keywords ?? [];
  const key = `settings.item.${pageId}.${item.id}.keywords`;
  if (!hasMessage(key)) return [...base];
  return [...new Set([...base, ...splitKeywords(t(key, undefined, locale))])];
}

/** Text used to locate a setting row in the DOM; follows the localized title when translated. */
export function settingsItemFind(
  pageId: string,
  item: SettingsItem,
  locale: Locale = getLocale(),
): string {
  const findKey = `settings.item.${pageId}.${item.id}.find`;
  if (hasMessage(findKey)) return t(findKey, undefined, locale);
  const titleKey = `settings.item.${pageId}.${item.id}.title`;
  if (hasMessage(titleKey)) return t(titleKey, undefined, locale);
  return item.find ?? item.title;
}

export function generalSectionTitle(
  sectionId: string,
  fallback: string,
  locale: Locale = getLocale(),
): string {
  const key = `settings.section.${sectionId}`;
  return hasMessage(key) ? t(key, undefined, locale) : fallback;
}

export function generalSectionTitleForHash(
  hash: string,
  locale: Locale = getLocale(),
): string {
  const section =
    GENERAL_SECTIONS.find((candidate) => candidate.id === hash) ??
    GENERAL_SECTIONS[0];
  return generalSectionTitle(section.id, section.title, locale);
}
