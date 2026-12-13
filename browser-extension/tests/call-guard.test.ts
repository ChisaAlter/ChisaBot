import { describe, expect, test } from "bun:test";
import {
  checkExplicitTabScope,
  evaluateLocalCallRisk,
  planSafeNavigationTarget,
} from "../src/background/call-guard";

describe("checkExplicitTabScope", () => {
  test("allows tabs inside controlledTabIds or currently attached activeTab", () => {
    expect(
      checkExplicitTabScope(12, {
        attached: false,
        activeTab: null,
        controlledTabIds: [11, 12],
      }),
    ).toEqual({ allowed: true });

    expect(
      checkExplicitTabScope(20, {
        attached: true,
        activeTab: {
          tabId: 20,
          windowId: 1,
          title: "Attached",
          url: "https://example.com",
          inBotGroup: false,
        },
        controlledTabIds: [],
      }),
    ).toEqual({ allowed: true });
  });

  test("rejects unattached tabs outside the bot tab group", () => {
    const res = checkExplicitTabScope(99, {
      attached: false,
      activeTab: {
        tabId: 99,
        windowId: 1,
        title: "Detached User Tab",
        url: "https://example.com",
        inBotGroup: false,
      },
      controlledTabIds: [11, 12],
    });
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("#99");
  });
});

describe("planSafeNavigationTarget", () => {
  const baseSnapshot = {
    attached: true,
    activeTab: {
      tabId: 10,
      windowId: 1,
      title: "Work",
      url: "https://docs.example.com",
      inBotGroup: true,
    },
    controlledTabIds: [10, 11],
  };

  test("denies blocked destination URLs before opening any new tab", () => {
    const plan = planSafeNavigationTarget({
      targetUrl: "https://bank.example.com/transfer",
      newTab: true,
      explicitTabId: null,
      candidateTabId: 10,
      candidateCurrentUrl: "https://docs.example.com",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: ["bank.example.com"],
    });
    expect(plan.ok).toBe(false);
    expect(plan.mode).toBe("deny");

    const chromeUrlPlan = planSafeNavigationTarget({
      targetUrl: "chrome://settings",
      newTab: true,
      explicitTabId: null,
      candidateTabId: 10,
      candidateCurrentUrl: "https://docs.example.com",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: [],
    });
    expect(chromeUrlPlan.ok).toBe(false);
    expect(chromeUrlPlan.mode).toBe("deny");
  });

  test("enforces explicit tab scope and refuses hijacking a blocked explicit tab", () => {
    const outOfGroup = planSafeNavigationTarget({
      targetUrl: "https://example.com",
      newTab: false,
      explicitTabId: 77,
      candidateTabId: 77,
      candidateCurrentUrl: "https://example.org",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: [],
    });
    expect(outOfGroup.ok).toBe(false);
    expect(outOfGroup.mode).toBe("deny");

    const blockedExplicit = planSafeNavigationTarget({
      targetUrl: "https://example.com",
      newTab: false,
      explicitTabId: 10,
      candidateTabId: 10,
      candidateCurrentUrl: "https://bank.example.com/login",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: ["bank.example.com"],
    });
    expect(blockedExplicit.ok).toBe(false);
    expect(blockedExplicit.mode).toBe("deny");

    const allowedExplicit = planSafeNavigationTarget({
      targetUrl: "https://example.com",
      newTab: false,
      explicitTabId: 11,
      candidateTabId: 11,
      candidateCurrentUrl: "https://docs.example.com",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: ["bank.example.com"],
    });
    expect(allowedExplicit).toEqual({
      ok: true,
      mode: "reuse_tab",
      targetTabId: 11,
    });
  });

  test("isolates into a new controlled tab when active candidate tab is on a blocked origin", () => {
    const isolated = planSafeNavigationTarget({
      targetUrl: "https://example.com/search",
      newTab: false,
      explicitTabId: null,
      candidateTabId: 10,
      candidateCurrentUrl: "https://bank.example.com/account",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: ["bank.example.com"],
    });
    expect(isolated).toEqual({ ok: true, mode: "open_new_tab" });

    const noCandidate = planSafeNavigationTarget({
      targetUrl: "https://example.com/search",
      newTab: false,
      explicitTabId: null,
      candidateTabId: null,
      candidateCurrentUrl: null,
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: [],
    });
    expect(noCandidate).toEqual({ ok: true, mode: "open_new_tab" });

    const reusable = planSafeNavigationTarget({
      targetUrl: "https://example.com/search",
      newTab: false,
      explicitTabId: null,
      candidateTabId: 10,
      candidateCurrentUrl: "https://docs.example.com",
      tabGroupSnapshot: baseSnapshot,
      blockedDomains: ["bank.example.com"],
    });
    expect(reusable).toEqual({ ok: true, mode: "reuse_tab", targetTabId: 10 });
  });
});

describe("evaluateLocalCallRisk", () => {
  test("denies non-navigation operations on blocked current tabs", () => {
    const risk = evaluateLocalCallRisk({
      tier: "full",
      operation: "browser_click",
      currentTabUrl: "https://bank.example.com/pay",
      blockedDomains: ["bank.example.com"],
    });
    expect(risk.decision).toBe("deny");
    expect(risk.category).toBe("blocked_origin");
    expect(risk.locked).toBe(true);
  });

  test("allows safe navigation away from a blocked active tab when no explicitTabId is targeted, but denies explicitTabId on blocked tab", () => {
    const implicitNav = evaluateLocalCallRisk({
      tier: "cautious",
      operation: "browser_navigate",
      targetUrl: "https://example.com",
      currentTabUrl: "https://bank.example.com/pay",
      explicitTabId: null,
      blockedDomains: ["bank.example.com"],
    });
    expect(implicitNav.decision).toBe("allow");

    const explicitNav = evaluateLocalCallRisk({
      tier: "cautious",
      operation: "browser_navigate",
      targetUrl: "https://example.com",
      currentTabUrl: "https://bank.example.com/pay",
      explicitTabId: 10,
      blockedDomains: ["bank.example.com"],
    });
    expect(explicitNav.decision).toBe("deny");
    expect(explicitNav.category).toBe("blocked_origin");
  });

  test("delegates action risk assessment for high-risk form submission", () => {
    const risk = evaluateLocalCallRisk({
      tier: "cautious",
      operation: "browser_click",
      currentTabUrl: "https://shop.example.com/checkout",
      element: { ref: "e1", role: "button", name: "立即支付" },
      blockedDomains: [],
    });
    expect(risk.decision).toBe("ask");
  });
});
