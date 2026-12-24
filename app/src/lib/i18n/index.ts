import { useCallback, useSyncExternalStore } from "react";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";
import { en } from "./messages/en";
import { type MessageDictionary, type MessageKey, zhCN } from "./messages/zh-CN";

export type { MessageKey } from "./messages/zh-CN";

export const SUPPORTED_LOCALES = ["zh-CN", "en"] as const;
export type Locale = (typeof SUPPORTED_LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "zh-CN";
export const LOCALE_STORAGE_KEY = "chisabot.locale";

export const LOCALE_LABELS: Record<Locale, string> = {
  "zh-CN": "简体中文",
  en: "English",
};

const MESSAGES: Record<Locale, MessageDictionary> = {
  "zh-CN": zhCN,
  en,
};

export type TranslateParams = Record<string, string | number>;

export function normalizeLocale(value: string | null | undefined): Locale | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === "en" || normalized.startsWith("en-") || normalized.startsWith("en_")) {
    return "en";
  }
  if (normalized === "zh" || normalized.startsWith("zh-") || normalized.startsWith("zh_")) {
    return "zh-CN";
  }
  return null;
}

export function hasMessage(key: string): key is MessageKey {
  return Object.hasOwn(zhCN, key);
}

/**
 * Locale detection order: saved preference → browser languages → zh-CN.
 * The saved preference always wins so a manual switch survives reloads.
 */
export function detectLocale(): Locale {
  const stored = normalizeLocale(readStoredPreference(LOCALE_STORAGE_KEY));
  if (stored) return stored;
  if (typeof navigator !== "undefined") {
    const candidates = [...(navigator.languages ?? []), navigator.language];
    for (const candidate of candidates) {
      const normalized = normalizeLocale(candidate);
      if (normalized) return normalized;
    }
  }
  return DEFAULT_LOCALE;
}

let currentLocale: Locale = detectLocale();
const listeners = new Set<() => void>();

function notifyLocaleListeners(): void {
  for (const listener of listeners) listener();
}

function applyDocumentLang(): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = currentLocale;
  }
}

export function getLocale(): Locale {
  return currentLocale;
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function setLocale(locale: Locale | string): Locale {
  const next = normalizeLocale(locale) ?? DEFAULT_LOCALE;
  writeStoredPreference(LOCALE_STORAGE_KEY, next);
  if (next === currentLocale) {
    applyDocumentLang();
    return currentLocale;
  }
  currentLocale = next;
  applyDocumentLang();
  notifyLocaleListeners();
  return currentLocale;
}

let installed = false;

/** Apply the detected locale to `<html lang>` and keep tabs in sync through storage events. */
export function installLocale(): void {
  applyDocumentLang();
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("storage", (event) => {
    if (event.key !== LOCALE_STORAGE_KEY) return;
    const next = normalizeLocale(event.newValue) ?? DEFAULT_LOCALE;
    if (next === currentLocale) return;
    currentLocale = next;
    applyDocumentLang();
    notifyLocaleListeners();
  });
}

/** Test helper: reset module state and storage to a known locale. */
export function resetLocaleForTests(locale: Locale = DEFAULT_LOCALE): void {
  currentLocale = locale;
  try {
    window.localStorage.removeItem(LOCALE_STORAGE_KEY);
  } catch {
    // Storage may be unavailable in a test environment; module state still resets.
  }
  applyDocumentLang();
  notifyLocaleListeners();
}

export function t(
  key: MessageKey,
  params?: TranslateParams,
  locale: Locale = currentLocale,
): string {
  const table = MESSAGES[locale] ?? MESSAGES[DEFAULT_LOCALE];
  const pluralKey = (
    params?.count === 1 ? `${key}.one` : key
  ) as MessageKey;
  const resolved =
    table[pluralKey] && MESSAGES[DEFAULT_LOCALE][pluralKey]
      ? pluralKey
      : key;
  const template = table[resolved] || MESSAGES[DEFAULT_LOCALE][resolved] || key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribeLocale, getLocale, getLocale);
}

export function useT(): (key: MessageKey, params?: TranslateParams) => string {
  const locale = useLocale();
  return useCallback(
    (key: MessageKey, params?: TranslateParams) => t(key, params, locale),
    [locale],
  );
}

export function formatNumber(
  value: number | bigint,
  options?: Intl.NumberFormatOptions,
  locale: Locale = currentLocale,
): string {
  return new Intl.NumberFormat(locale, options).format(value);
}
