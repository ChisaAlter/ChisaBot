import {
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { STARTER_TEMPLATES } from "../../shared/starter-templates";
import { ClientError } from "../src/lib/client";
import {
  detectLocale,
  formatNumber,
  getLocale,
  hasMessage,
  LOCALE_STORAGE_KEY,
  normalizeLocale,
  resetLocaleForTests,
  setLocale,
  subscribeLocale,
  t,
} from "../src/lib/i18n";
import {
  extractStaticMessageKeys,
  findDictionaryIssues,
  findUnknownSourceKeys,
} from "../src/lib/i18n/check";
import { en } from "../src/lib/i18n/messages/en";
import { zhCN } from "../src/lib/i18n/messages/zh-CN";
import { localizeStarterTemplate } from "../src/lib/i18n/starter-templates";
import {
  formatDateTime,
  formatMessageTime,
  relativeTime,
} from "../src/lib/relative-time";
import { searchSettings } from "../src/lib/settings/search";
import { presentUserError } from "../src/lib/user-error";

function setBrowserLanguages(languages: string[]): void {
  Object.defineProperty(window.navigator, "language", {
    configurable: true,
    get: () => languages[0] ?? "zh-CN",
  });
  Object.defineProperty(window.navigator, "languages", {
    configurable: true,
    get: () => languages,
  });
}

function restoreBrowserLanguages(): void {
  setBrowserLanguages(["zh-CN"]);
}

beforeEach(() => {
  resetLocaleForTests("zh-CN");
  restoreBrowserLanguages();
});

afterEach(() => {
  resetLocaleForTests("zh-CN");
  restoreBrowserLanguages();
});

describe("i18n core", () => {
  test("t translates, interpolates params, and falls back to zh-CN or the key", () => {
    expect(t("common.retry")).toBe("重试");
    expect(t("common.retry", undefined, "en")).toBe("Retry");
    expect(t("sign.title", { product: "ChisaBot" }, "en")).toBe(
      "Sign in to ChisaBot",
    );
    expect(t("sign.title", { product: "ChisaBot" })).toBe("登录到 ChisaBot");
    expect(t("sign.title", {}, "en")).toBe("Sign in to {product}");
    expect(t("missing.key" as never, undefined, "en")).toBe("missing.key");
    expect(hasMessage("common.retry")).toBe(true);
    expect(hasMessage("missing.key")).toBe(false);
  });

  test("setLocale persists, updates <html lang>, and notifies subscribers", () => {
    let notifications = 0;
    const unsubscribe = subscribeLocale(() => {
      notifications += 1;
    });
    expect(getLocale()).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");

    setLocale("en");
    expect(getLocale()).toBe("en");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("en");
    expect(document.documentElement.lang).toBe("en");
    expect(notifications).toBe(1);

    setLocale("zh-CN");
    expect(getLocale()).toBe("zh-CN");
    expect(window.localStorage.getItem(LOCALE_STORAGE_KEY)).toBe("zh-CN");
    expect(document.documentElement.lang).toBe("zh-CN");
    expect(notifications).toBe(2);
    unsubscribe();
  });

  test("normalizeLocale and detectLocale follow stored preference then browser language", () => {
    expect(normalizeLocale("en-US")).toBe("en");
    expect(normalizeLocale("EN")).toBe("en");
    expect(normalizeLocale("zh-TW")).toBe("zh-CN");
    expect(normalizeLocale("zh-Hans-CN")).toBe("zh-CN");
    expect(normalizeLocale("fr-FR")).toBeNull();
    expect(normalizeLocale(null)).toBeNull();

    setBrowserLanguages(["en-US", "en"]);
    expect(detectLocale()).toBe("en");

    setBrowserLanguages(["zh-TW"]);
    expect(detectLocale()).toBe("zh-CN");

    setBrowserLanguages(["fr-FR"]);
    expect(detectLocale()).toBe("zh-CN");

    window.localStorage.setItem(LOCALE_STORAGE_KEY, "zh-CN");
    setBrowserLanguages(["en-US"]);
    expect(detectLocale()).toBe("zh-CN");
  });

  test("formatNumber follows the active locale", () => {
    expect(formatNumber(1234567, undefined, "zh-CN")).toBe("1,234,567");
    expect(formatNumber(1234567, undefined, "en")).toBe("1,234,567");
    expect(formatNumber(1234.5, { style: "percent" }, "en")).toBe("123,450%");
  });
});

describe("i18n dictionary checks", () => {
  test("zh-CN and en dictionaries have identical non-empty keys", () => {
    expect(Object.keys(zhCN).length).toBeGreaterThan(300);
    expect(findDictionaryIssues(zhCN, en)).toEqual([]);
  });

  test("findDictionaryIssues reports missing, extra, and empty values", () => {
    const issues = findDictionaryIssues(
      { a: "A", b: "B", empty: "  " },
      { a: "A", c: "C", empty: "" },
    );
    expect(issues.map((issue) => `${issue.kind}:${issue.key}`).sort()).toEqual([
      "empty-value:empty",
      "extra-translation:c",
      "missing-translation:b",
    ]);
  });

  test("extractStaticMessageKeys and findUnknownSourceKeys catch unknown keys", () => {
    const source = `
      const a = t("common.retry");
      const b = t('page.sign');
      const c = t(\`chat.welcome\`);
      const d = pageHeadKey("page.settings");
    `;
    expect(extractStaticMessageKeys(source)).toEqual([
      "common.retry",
      "page.sign",
      "chat.welcome",
      "page.settings",
    ]);
    const issues = findUnknownSourceKeys(
      [{ file: "demo.tsx", text: 't("common.retry"); t("missing.key");' }],
      zhCN,
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.key).toBe("missing.key");
    expect(issues[0]?.kind).toBe("unknown-source-key");
  });
});

describe("localized content", () => {
  test("localizeStarterTemplate translates onboarding templates and falls back to zh-CN", () => {
    const template = STARTER_TEMPLATES[0];
    const english = localizeStarterTemplate(template, "en");
    expect(english.name).toBe("Research Analyst");
    expect(english.title).toBe("Research & long-form synthesis");
    expect(english.starterPrompts[0]?.tag).toBe("Industry scan");
    expect(english.starterPrompts[0]?.text).toContain("generative AI");

    const chinese = localizeStarterTemplate(template, "zh-CN");
    expect(chinese.name).toBe(template.name);
    expect(chinese.starterPrompts[0]?.tag).toBe(template.starterPrompts[0]?.tag);
  });

  test("settings search and registry helpers follow the locale", () => {
    const viewer = { admin: true, extras: [], accountsUi: true };
    const englishModels = searchSettings("models", viewer, 12, "en");
    expect(englishModels.some((hit) => hit.id === "models")).toBe(true);
    expect(englishModels.find((hit) => hit.id === "models")?.title).toBe(
      "Models",
    );
    const englishLanguage = searchSettings("language", viewer, 12, "en");
    expect(
      englishLanguage.some((hit) => hit.id === "general.language"),
    ).toBe(true);
    expect(
      englishLanguage.find((hit) => hit.id === "general.language")?.title,
    ).toBe("Language");

    const chineseModels = searchSettings("模型", viewer, 12, "zh-CN");
    expect(chineseModels.some((hit) => hit.id === "models")).toBe(true);
    expect(chineseModels.find((hit) => hit.id === "models")?.title).toBe("模型");
  });
});

describe("locale-aware date, time, and errors", () => {
  const now = new Date(2026, 11, 11, 11, 4, 30).getTime();

  function localIso(
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second = 0,
  ): string {
    return new Date(year, month - 1, day, hour, minute, second).toISOString();
  }

  test("relative-time helpers render English copy when locale is en", () => {
    setLocale("en");
    expect(formatMessageTime(localIso(2026, 12, 11, 11, 4, 30), now)).toBe(
      "just now",
    );
    expect(formatMessageTime(localIso(2026, 12, 10, 23, 30), now)).toBe(
      "yesterday 23:30",
    );
    expect(formatMessageTime(localIso(2026, 12, 8, 16, 8), now)).toBe(
      "Dec 8, 16:08",
    );
    expect(formatMessageTime(localIso(2025, 12, 9, 8, 2), now)).toBe(
      "Dec 9, 2025, 08:02",
    );
    expect(relativeTime(localIso(2026, 12, 11, 10, 59), now)).toBe(
      "5 min ago",
    );
    expect(relativeTime(localIso(2026, 12, 11, 8, 0), now)).toBe("3 hr ago");
    expect(relativeTime(localIso(2026, 12, 10, 23, 50), now)).toBe("yesterday");
    expect(relativeTime(localIso(2026, 12, 9, 14, 23), now)).toBe(
      "2 days ago",
    );
    expect(relativeTime(localIso(2026, 12, 8, 16, 0), now)).toBe("3 days ago");
    expect(relativeTime(localIso(2026, 12, 1, 10, 0), now)).toBe("Dec 1");
    expect(relativeTime(localIso(2025, 12, 1, 10, 0), now)).toBe(
      "Dec 1, 2025",
    );
    const iso = localIso(2026, 12, 13, 19, 30, 45);
    expect(formatDateTime(iso)).toBe(
      new Date(Date.parse(iso)).toLocaleString("en", { hour12: false }),
    );
  });

  test("presentUserError returns English summaries when locale is en", () => {
    setLocale("en");
    expect(presentUserError(new ClientError("Unauthorized", 401)).summary).toBe(
      "Your session has expired. Sign in again and retry.",
    );
    expect(presentUserError(new ClientError("Forbidden", 403)).summary).toBe(
      "Your account doesn't have permission to do this.",
    );
    expect(presentUserError(new ClientError("Missing", 404)).summary).toBe(
      "The requested item doesn't exist or has been removed.",
    );
    expect(presentUserError(new ClientError("Slow down", 429)).summary).toBe(
      "Too many requests. Please try again shortly.",
    );
    expect(presentUserError(new ClientError("Boom", 500)).summary).toBe(
      "The service is temporarily unavailable. Please try again shortly.",
    );
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(presentUserError(abort).summary).toBe(
      "The request timed out. Check your network and try again.",
    );
    expect(presentUserError(new TypeError("Failed to fetch")).summary).toBe(
      "Couldn't reach the service. Check your network and try again.",
    );
    expect(presentUserError(null).summary).toBe(
      "Something went wrong. Please try again.",
    );
  });
});
