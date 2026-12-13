import { afterEach, describe, expect, test } from "bun:test";
import type { Locator, Page } from "playwright";
import {
  classifyChallenge,
  collectChallengeDomSignal,
  detectChallenge,
} from "../src/challenge";
import { createControl } from "../src/control";
import {
  collectActionProbeSnapshot,
  collectVisibleNoticeSnapshot,
  diffNewLimitNotice,
  LIMIT_NOTICE_MAX_LENGTH,
  LIMIT_NOTICE_SELECTOR,
} from "../src/limit-notice";
import { resolveNativeSelectKind } from "../src/native-select";
import { collectPageInspection, inspectPage } from "../src/readable-text";
import { classifySiteBlock } from "../src/site-block";

type FakeElementSpec = {
  tagName: string;
  textContent?: string;
  attributes?: Record<string, string>;
  classes?: string[];
  id?: string;
  style?: { display?: string; visibility?: string; opacity?: string };
  rect?: { width: number; height: number; top?: number; left?: number };
  matchesSelectors?: string[];
  hasExcludedDescendant?: boolean;
  closestLabelText?: string;
  closestSelect?: boolean;
  multiple?: boolean;
};

type FakeDomCounters = {
  getComputedStyleCalls: number;
  getBoundingClientRectCalls: number;
  rectCallsByElement: Map<object, number>;
  innerTextReads: number;
};

function createFakeDom(options: {
  url?: string;
  title?: string;
  innerText?: string;
  cloneInnerText?: string;
  elements?: FakeElementSpec[];
}) {
  const counters: FakeDomCounters = {
    getComputedStyleCalls: 0,
    getBoundingClientRectCalls: 0,
    rectCallsByElement: new Map(),
    innerTextReads: 0,
  };

  const elements = (options.elements ?? []).map((spec) => {
    const attrs = new Map<string, string>(Object.entries(spec.attributes ?? {}));
    const classSet = new Set((spec.classes ?? []).map((c) => c.toLowerCase()));
    const rectVal = spec.rect ?? { width: 200, height: 40, top: 10, left: 10 };
    const top = rectVal.top ?? 10;
    const left = rectVal.left ?? 10;
    const node = {
      tagName: spec.tagName.toUpperCase(),
      id: spec.id ?? "",
      className: (spec.classes ?? []).join(" "),
      textContent: spec.textContent ?? "",
      multiple: spec.multiple ?? false,
      __style: {
        display: spec.style?.display ?? "block",
        visibility: spec.style?.visibility ?? "visible",
        opacity: spec.style?.opacity ?? "1",
      },
      getAttribute(name: string) {
        if (name === "class") return (spec.classes ?? []).join(" ") || null;
        if (name === "id") return spec.id ?? null;
        return attrs.get(name) ?? null;
      },
      getBoundingClientRect() {
        counters.getBoundingClientRectCalls += 1;
        counters.rectCallsByElement.set(
          node,
          (counters.rectCallsByElement.get(node) ?? 0) + 1,
        );
        return {
          width: rectVal.width,
          height: rectVal.height,
          top,
          left,
          bottom: top + rectVal.height,
          right: left + rectVal.width,
          x: left,
          y: top,
          toJSON() {
            return {};
          },
        } as DOMRect;
      },
      matches(selector: string) {
        if (spec.matchesSelectors?.some((s) => selector.includes(s))) {
          return true;
        }
        const tag = spec.tagName.toLowerCase();
        if (
          selector.includes("input, textarea, select") &&
          (tag === "input" || tag === "textarea" || tag === "select")
        ) {
          return true;
        }
        return false;
      },
      querySelector(selector: string) {
        if (
          spec.hasExcludedDescendant &&
          selector.includes("input, textarea, select")
        ) {
          return {};
        }
        return null;
      },
      closest(selector: string) {
        if (selector === "label" && spec.closestLabelText != null) {
          return { textContent: spec.closestLabelText };
        }
        if (selector === "select" && spec.closestSelect) {
          return { tagName: "SELECT" };
        }
        return null;
      },
      __matchesQuery(selector: string): boolean {
        const tag = spec.tagName.toLowerCase();
        const role = attrs.get("role")?.toLowerCase() ?? "";
        const classList = [...classSet].join(" ");
        const parts = selector.split(",").map((p) => p.trim());
        for (const part of parts) {
          if (part === "iframe[src]" && tag === "iframe" && attrs.has("src"))
            return true;
          if (part === "canvas" && tag === "canvas") return true;
          if (part === "button" && tag === "button") return true;
          if (
            part === 'input[type="checkbox"]' &&
            tag === "input" &&
            attrs.get("type") === "checkbox"
          ) {
            return true;
          }
          if (part === '[role="checkbox"]' && role === "checkbox") return true;
          if (part === '[role="dialog"]' && role === "dialog") return true;
          if (part === '[role="alert"]' && role === "alert") return true;
          if (part === '[role="status"]' && role === "status") return true;
          if (part === "[aria-live]" && attrs.has("aria-live")) return true;
          if (
            part === '[aria-modal="true"]' &&
            attrs.get("aria-modal") === "true"
          ) {
            return true;
          }
          if (part.startsWith(".") && classSet.has(part.slice(1).toLowerCase()))
            return true;
          if (part.startsWith("#") && spec.id === part.slice(1)) return true;
          const classSub = /^\[class\*="([^"]+)"(?:\s+i)?\]$/i.exec(part);
          if (classSub?.[1] && classList.includes(classSub[1].toLowerCase())) {
            return true;
          }
          const imgAlt = /^img\[alt\*="([^"]+)"\]$/.exec(part);
          if (
            imgAlt?.[1] &&
            tag === "img" &&
            (attrs.get("alt") ?? "").includes(imgAlt[1])
          ) {
            return true;
          }
          const imgSrc = /^img\[src\*="([^"]+)"(?:\s+i)?\]$/i.exec(part);
          if (
            imgSrc?.[1] &&
            tag === "img" &&
            (attrs.get("src") ?? "")
              .toLowerCase()
              .includes(imgSrc[1].toLowerCase())
          ) {
            return true;
          }
        }
        return false;
      },
    };
    return node;
  });

  const body = {
    get innerText() {
      counters.innerTextReads += 1;
      return options.innerText ?? "";
    },
    cloneNode() {
      return {
        querySelectorAll() {
          return [];
        },
        innerText: options.cloneInnerText ?? "",
      };
    },
    append() {},
  };

  const doc = {
    title: options.title ?? "Example Title",
    body,
    documentElement: { append() {} },
    getElementById() {
      return null;
    },
    createElement() {
      return {
        id: "",
        style: { cssText: "" },
        textContent: "",
        setAttribute() {},
        append() {},
      };
    },
    querySelectorAll(selector: string) {
      return elements.filter((el) => el.__matchesQuery(selector));
    },
  };

  const prev = {
    document: globalThis.document,
    location: globalThis.location,
    getComputedStyle: globalThis.getComputedStyle,
    innerHeight: globalThis.innerHeight,
    innerWidth: globalThis.innerWidth,
    matchMedia: globalThis.matchMedia,
  };

  Object.defineProperty(globalThis, "document", {
    value: doc,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "location", {
    value: { href: options.url ?? "https://example.com/app" },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "getComputedStyle", {
    value: (el: { __style: Record<string, string> }) => {
      counters.getComputedStyleCalls += 1;
      return el.__style;
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "innerHeight", {
    value: 900,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "innerWidth", {
    value: 1440,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "matchMedia", {
    value: () => ({ matches: false }),
    configurable: true,
    writable: true,
  });

  return {
    counters,
    elements,
    restore() {
      Object.defineProperty(globalThis, "document", {
        value: prev.document,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "location", {
        value: prev.location,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "getComputedStyle", {
        value: prev.getComputedStyle,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "innerHeight", {
        value: prev.innerHeight,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "innerWidth", {
        value: prev.innerWidth,
        configurable: true,
        writable: true,
      });
      Object.defineProperty(globalThis, "matchMedia", {
        value: prev.matchMedia,
        configurable: true,
        writable: true,
      });
    },
  };
}

let activeRestore: (() => void) | null = null;

afterEach(() => {
  activeRestore?.();
  activeRestore = null;
});

function makeFakePage(url: string) {
  let evaluateCalls = 0;
  let titleCalls = 0;
  const page = {
    url: () => url,
    title: async () => {
      titleCalls += 1;
      return document.title;
    },
    evaluate: async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
      evaluateCalls += 1;
      return fn(arg);
    },
  } as unknown as Page;
  return {
    page,
    stats: () => ({ evaluateCalls, titleCalls }),
  };
}

describe("agent-computer page evaluation consolidation & DOM layout pre-filtering", () => {
  test("inspectPage consolidates /navigate and /read into 1 page.evaluate, 1 innerText read, and 0 title calls", async () => {
    const elements: FakeElementSpec[] = [];
    // Synthetic page with 2,000+ DOM nodes and 150+ notice/button/overlay/qr elements
    for (let i = 0; i < 1800; i += 1) {
      elements.push({ tagName: "div", textContent: `Item ${i}` });
    }
    for (let i = 0; i < 120; i += 1) {
      elements.push({
        tagName: "button",
        textContent: `Normal Action ${i}`,
      });
    }
    for (let i = 0; i < 60; i += 1) {
      elements.push({
        tagName: "div",
        classes: ["notice", "toast", "modal"],
        textContent: `Saved draft #${i}`,
      });
    }
    for (let i = 0; i < 30; i += 1) {
      elements.push({
        tagName: "canvas",
        classes: ["chart-qr-canvas"],
        rect: { width: 120, height: 120 },
      });
    }
    for (let i = 0; i < 15; i += 1) {
      elements.push({
        tagName: "iframe",
        attributes: { src: `https://cdn.example.com/embed/${i}` },
      });
    }

    const dom = createFakeDom({
      url: "https://example.com/dashboard",
      title: "Dashboard",
      innerText: "Welcome to Dashboard\n\n\n\nAll systems normal.\n".repeat(40),
      elements,
    });
    activeRestore = dom.restore;

    const { page, stats } = makeFakePage("https://example.com/dashboard");
    const control = createControl();
    const res = await inspectPage(page, control, { textLimit: 6000 });

    expect(stats().evaluateCalls).toBe(1);
    expect(stats().titleCalls).toBe(0);
    expect(dom.counters.innerTextReads).toBe(1);
    // Pre-filtering skips getComputedStyle and getBoundingClientRect on all non-matching nodes and guarded QR scan
    expect(dom.counters.getComputedStyleCalls).toBe(0);
    expect(dom.counters.getBoundingClientRectCalls).toBe(0);
    expect(res.title).toBe("Dashboard");
    expect(res.url).toBe("https://example.com/dashboard");
    expect(res.text).toContain("Welcome to Dashboard");
    expect(res.truncated).toBe(false);
    expect(res.siteBlock).toBeUndefined();
    expect(res.challenge).toBeUndefined();
  });

  test("inspectPage preserves clone fallback when body.innerText is empty", async () => {
    const dom = createFakeDom({
      url: "https://example.com/empty-live",
      title: "Clone Fallback",
      innerText: "   ",
      cloneInnerText: "Recovered from cloned body",
    });
    activeRestore = dom.restore;

    const { page, stats } = makeFakePage("https://example.com/empty-live");
    const res = await inspectPage(page, createControl(), { textLimit: 6000 });

    expect(stats().evaluateCalls).toBe(1);
    expect(dom.counters.innerTextReads).toBe(1);
    expect(res.text).toBe("Recovered from cloned body");
  });

  test("inspectPage classifies siteBlock in Bun and only calls showBanner when blocked", async () => {
    const dom = createFakeDom({
      url: "https://shop.example.com/item",
      title: "Attention Required! | Cloudflare",
      innerText:
        "Sorry, you have been blocked\nYou are unable to access shop.example.com\nCloudflare Ray ID: 123abc",
    });
    activeRestore = dom.restore;

    const { page, stats } = makeFakePage("https://shop.example.com/item");
    const res = await inspectPage(page, createControl(), { textLimit: 6000 });

    expect(res.siteBlock?.kind).toBe("cloudflare-block");
    expect(res.siteBlock?.site).toBe("shop.example.com");
    expect(
      classifySiteBlock({
        title: "Attention Required! | Cloudflare",
        text: "Sorry, you have been blocked\nYou are unable to access shop.example.com\nCloudflare Ray ID: 123abc",
        url: "https://shop.example.com/item",
      }),
    ).toEqual(res.siteBlock);
    // 1 for inspectPage + 1 for showBanner
    expect(stats().evaluateCalls).toBe(2);
    expect(dom.counters.innerTextReads).toBe(1);
  });

  test("inspectPage skips challenge DOM scan when cfMitigated is 'challenge'", async () => {
    const dom = createFakeDom({
      url: "https://protected.example.com/",
      title: "Just a moment...",
      innerText: "Checking your browser",
      elements: [
        {
          tagName: "div",
          classes: ["modal"],
          textContent: "请完成人机验证",
          rect: { width: 320, height: 220 },
        },
      ],
    });
    activeRestore = dom.restore;

    const { page, stats } = makeFakePage("https://protected.example.com/");
    const res = await inspectPage(page, createControl(), {
      textLimit: 6000,
      cfMitigated: "challenge",
      toolCallId: "tc-cf-1",
    });

    expect(stats().evaluateCalls).toBe(1);
    expect(dom.counters.getComputedStyleCalls).toBe(0);
    expect(dom.counters.getBoundingClientRectCalls).toBe(0);
    expect(res.challenge?.kind).toBe("cloudflare");
    expect(res.challenge?.requestId).toBeTruthy();
  });

  test("collectChallengeDomSignal caches element rects, pre-filters controls/overlays, and guards QR scan", async () => {
    const dom = createFakeDom({
      url: "https://cn.example.com/login",
      title: "登录",
      innerText: "请使用手机扫码登录",
      elements: [
        // Non-matching overlay should trigger 0 layout calls
        {
          tagName: "div",
          attributes: { role: "dialog" },
          textContent: "Cookie preferences",
          rect: { width: 400, height: 300 },
        },
        // Matching overlay should read rect only once (cached across visible + size check)
        {
          tagName: "div",
          attributes: { role: "dialog" },
          textContent: "请按住滑块完成安全验证",
          rect: { width: 320, height: 200 },
        },
        // Matching visible QR canvas on short page
        {
          tagName: "canvas",
          classes: ["qrcode"],
          rect: { width: 160, height: 160 },
        },
        // Non-matching button should trigger 0 layout calls
        {
          tagName: "button",
          textContent: "Cancel",
        },
      ],
    });
    activeRestore = dom.restore;

    const signal = collectChallengeDomSignal();
    expect(signal.hasBlockingOverlay).toBe(true);
    expect(signal.hasQrLogin).toBe(true);
    expect(signal.visibleChallengeControl).toBe(false);

    // Matching overlay rect was read exactly once (cached between visible() and width/height check)
    const matchingOverlay = dom.elements[1];
    expect(matchingOverlay).toBeDefined();
    expect(dom.counters.rectCallsByElement.get(matchingOverlay as object)).toBe(
      1,
    );
    // Non-matching overlay and button had 0 rect reads
    expect(
      dom.counters.rectCallsByElement.get(dom.elements[0] as object) ?? 0,
    ).toBe(0);
    expect(
      dom.counters.rectCallsByElement.get(dom.elements[3] as object) ?? 0,
    ).toBe(0);

    const classified = classifyChallenge(signal);
    expect(classified?.kind).toBe("cn-captcha");

    // Standalone detectChallenge (used by POST /snapshot) produces identical classification
    const { page } = makeFakePage("https://cn.example.com/login");
    const detected = await detectChallenge(page, createControl());
    expect(detected?.kind).toBe("cn-captcha");
  });

  test("collectVisibleNoticeSnapshot and collectActionProbeSnapshot pre-filter text before layout reads", () => {
    const elements: FakeElementSpec[] = [];
    for (let i = 0; i < 116; i += 1) {
      elements.push({
        tagName: "div",
        classes: ["toast"],
        textContent: `Normal notification #${i}`,
      });
    }
    // Hidden matching notice must NOT shadow a subsequent visible matching notice
    elements.push({
      tagName: "div",
      classes: ["toast"],
      textContent: "操作过于频繁，请稍后再试",
      style: { display: "none" },
    });
    elements.push({
      tagName: "div",
      classes: ["toast"],
      textContent: "操作过于频繁，请稍后再试",
      style: { display: "block" },
      rect: { width: 240, height: 36 },
    });
    // Visible human challenge checkbox for merged post-action probe
    elements.push({
      tagName: "button",
      attributes: { "aria-label": "Verify you are human" },
      rect: { width: 140, height: 40 },
    });

    const dom = createFakeDom({
      title: "Submit Form",
      innerText: "Please verify that you are a human to continue",
      elements,
    });
    activeRestore = dom.restore;

    const before = collectActionProbeSnapshot({
      selector: LIMIT_NOTICE_SELECTOR,
      maxLength: LIMIT_NOTICE_MAX_LENGTH,
      includeChallenge: false,
    });
    // Only the 2 limit-matching nodes triggered getComputedStyle, and only the 1 visible one triggered getBoundingClientRect
    expect(dom.counters.getComputedStyleCalls).toBe(2);
    expect(dom.counters.getBoundingClientRectCalls).toBe(1);
    expect(dom.counters.innerTextReads).toBe(0);
    expect(before.notices).toEqual(["操作过于频繁，请稍后再试"]);
    expect(before.challengeSignal).toBeUndefined();

    // Direct collectVisibleNoticeSnapshot matches the same filtered notices
    const direct = collectVisibleNoticeSnapshot({
      selector: LIMIT_NOTICE_SELECTOR,
      maxLength: LIMIT_NOTICE_MAX_LENGTH,
    });
    expect(direct.notices).toEqual(["操作过于频繁，请稍后再试"]);
    expect(diffNewLimitNotice([], direct.notices)).toBe(
      "操作过于频繁，请稍后再试",
    );

    // Merged post-action probe collects notices + challenge in 1 evaluation
    const after = collectActionProbeSnapshot({
      selector: LIMIT_NOTICE_SELECTOR,
      maxLength: LIMIT_NOTICE_MAX_LENGTH,
      includeChallenge: true,
    });
    expect(after.notices).toEqual(["操作过于频繁，请稍后再试"]);
    expect(after.challengeSignal?.visibleChallengeControl).toBe(true);
    expect(
      after.challengeSignal
        ? classifyChallenge(after.challengeSignal)?.kind
        : undefined,
    ).toBe("visible-challenge");
  });

  test("resolveNativeSelectKind checks existence and native select kind in 1 evaluateAll round-trip", async () => {
    const makeLocator = (elements: FakeElementSpec[]) => {
      let evaluateAllCalls = 0;
      const nodes = elements.map((spec) => ({
        tagName: spec.tagName.toUpperCase(),
        multiple: spec.multiple ?? false,
        closest: (sel: string) =>
          sel === "select" && spec.closestSelect ? { tagName: "SELECT" } : null,
      }));
      const locator = {
        evaluateAll: async (fn: (els: unknown[]) => unknown) => {
          evaluateAllCalls += 1;
          return fn(nodes);
        },
      } as unknown as Locator;
      return { locator, calls: () => evaluateAllCalls };
    };

    const missing = makeLocator([]);
    expect(await resolveNativeSelectKind(missing.locator)).toEqual({
      exists: false,
      kind: null,
    });
    expect(missing.calls()).toBe(1);

    const singleSelect = makeLocator([{ tagName: "select", multiple: false }]);
    expect(await resolveNativeSelectKind(singleSelect.locator)).toEqual({
      exists: true,
      kind: "select",
    });
    expect(singleSelect.calls()).toBe(1);

    const multiSelect = makeLocator([{ tagName: "select", multiple: true }]);
    expect(await resolveNativeSelectKind(multiSelect.locator)).toEqual({
      exists: true,
      kind: null,
    });
    expect(multiSelect.calls()).toBe(1);

    const option = makeLocator([{ tagName: "option", closestSelect: true }]);
    expect(await resolveNativeSelectKind(option.locator)).toEqual({
      exists: true,
      kind: "option",
    });
    expect(option.calls()).toBe(1);

    const button = makeLocator([{ tagName: "button" }]);
    expect(await resolveNativeSelectKind(button.locator)).toEqual({
      exists: true,
      kind: null,
    });
    expect(button.calls()).toBe(1);
  });

  test("collectPageInspection standalone matches inspectPage rawText and challenge signal", () => {
    const dom = createFakeDom({
      url: "https://example.com/article",
      title: "Article",
      innerText: "Hello world",
    });
    activeRestore = dom.restore;

    const raw = collectPageInspection({ skipChallenge: false });
    expect(raw.url).toBe("https://example.com/article");
    expect(raw.title).toBe("Article");
    expect(raw.rawText).toBe("Hello world");
    expect(raw.challengeSignal?.text).toBe("Hello world");
    expect(dom.counters.innerTextReads).toBe(1);
  });
});
