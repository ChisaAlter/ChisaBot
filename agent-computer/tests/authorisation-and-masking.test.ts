import { describe, expect, test } from "bun:test";
import type { Page } from "playwright";
import type { SnapshotElement } from "../src/aria-snapshot";
import {
  actsOnTheComputer,
  isOpenPath,
  matchesToken,
  mutatesBrowser,
  offeredToken,
} from "../src/authorisation";
import { CaptureBusyError, captureMaskedScreenshot } from "../src/capture-gate";
import {
  isSensitiveElement,
  MASKED_VALUE,
  markElementSecret,
  maskSensitiveValues,
  mayHoldTypedValue,
  SECRET_ATTRIBUTE,
  SENSITIVE_FIELD_SELECTOR,
  sensitiveRefs,
} from "../src/secret-masking";

describe("masked screenshot capture", () => {
  const unavailable = new Error(
    "Protocol error (Page.captureScreenshot): Unable to capture screenshot",
  );

  function pageWithCapture(screenshot: Page["screenshot"]) {
    return {
      isClosed: () => false,
      locator: (selector: string) => selector,
      screenshot,
    } as unknown as Page;
  }

  test("retries an unavailable first frame with masks and the remaining timeout", async () => {
    const timeouts: number[] = [];
    const page = pageWithCapture(async (options) => {
      expect(options?.mask).toHaveLength(1);
      expect(String(options?.mask?.[0])).toBe(SENSITIVE_FIELD_SELECTOR);
      timeouts.push(options?.timeout ?? 0);
      if (timeouts.length === 1) throw unavailable;
      return Buffer.from("frame");
    });
    const result = await captureMaskedScreenshot(page, () => false);
    expect(result.toString()).toBe("frame");
    expect(timeouts).toHaveLength(2);
    expect(timeouts[0]).toBe(15_000);
    expect(timeouts[1]).toBeGreaterThan(0);
    expect(timeouts[1]).toBeLessThan(15_000);
  });

  test("yields to a live cast and propagates unrelated failures immediately", async () => {
    let attempts = 0;
    const page = pageWithCapture(async () => {
      attempts++;
      if (attempts === 1) throw unavailable;
      throw new Error("Target page closed");
    });
    await expect(
      captureMaskedScreenshot(page, () => true),
    ).rejects.toBeInstanceOf(CaptureBusyError);
    await expect(captureMaskedScreenshot(page, () => false)).rejects.toThrow(
      "Target page closed",
    );
    expect(attempts).toBe(2);
  });
});

describe("agent-computer/authorisation", () => {
  test("matchesToken rejects empty, length-mismatched, and content-mismatched tokens", () => {
    expect(matchesToken("secret-123", "secret-123")).toBe(true);
    expect(matchesToken("", "")).toBe(false);
    expect(matchesToken("", "secret-123")).toBe(false);
    expect(matchesToken("secret-123", "")).toBe(false);
    expect(matchesToken("secret-123", "secret-124")).toBe(false);
    expect(matchesToken("secret-123", "secret-1234")).toBe(false);
  });

  test("offeredToken trims /stream query tokens, prefers x-chisabot-computer-token, and trims Bearer headers", () => {
    expect(
      offeredToken(
        new Headers({ "x-chisabot-computer-token": "header-ignored-on-stream" }),
        new URL("http://127.0.0.1:8080/stream?token=%20stream-tok%20"),
      ),
    ).toBe("stream-tok");

    expect(
      offeredToken(
        new Headers(),
        new URL("http://127.0.0.1:8080/stream"),
      ),
    ).toBe("");

    expect(
      offeredToken(
        new Headers({
          "x-chisabot-computer-token": "  direct-header  ",
          authorization: "Bearer fallback",
        }),
        new URL("http://127.0.0.1:8080/click"),
      ),
    ).toBe("direct-header");

    expect(
      offeredToken(
        new Headers({ authorization: "bearer    bearer-tok   " }),
        new URL("http://127.0.0.1:8080/click"),
      ),
    ).toBe("bearer-tok");
  });

  test("isOpenPath, actsOnTheComputer, and mutatesBrowser classify all endpoints accurately", () => {
    expect(isOpenPath("/health")).toBe(true);
    expect(isOpenPath("/status")).toBe(false);
    expect(isOpenPath("/health/extra")).toBe(false);

    const expectedActing = [
      "/navigate",
      "/click",
      "/type",
      "/key",
      "/scroll",
      "/exec",
      "/files/write",
      "/files/write-bytes",
      "/sign-in/fill",
      "/tabs/new",
      "/tabs/activate",
      "/tabs/close",
    ];
    for (const p of expectedActing) {
      expect(actsOnTheComputer(p)).toBe(true);
    }
    for (const readOnly of ["/health", "/files/read", "/files/list", "/snapshot", "/read"]) {
      expect(actsOnTheComputer(readOnly)).toBe(false);
    }

    for (const mut of ["/click", "/type", "/key", "/scroll"]) {
      expect(mutatesBrowser(mut)).toBe(true);
    }
    for (const nonMut of ["/navigate", "/exec", "/files/write", "/snapshot"]) {
      expect(mutatesBrowser(nonMut)).toBe(false);
    }
  });
});

describe("agent-computer/secret-masking", () => {
  test("SENSITIVE_FIELD_SELECTOR, mayHoldTypedValue, and maskSensitiveValues mask only sensitive values", () => {
    expect(SENSITIVE_FIELD_SELECTOR).toContain("input[type=password]");
    expect(SENSITIVE_FIELD_SELECTOR).toContain('autocomplete~="one-time-code"');
    expect(SENSITIVE_FIELD_SELECTOR).toContain('autocomplete~="current-password"');
    expect(SENSITIVE_FIELD_SELECTOR).toContain('autocomplete~="new-password"');
    expect(SENSITIVE_FIELD_SELECTOR).toContain('autocomplete~="cc-number"');
    expect(SENSITIVE_FIELD_SELECTOR).toContain('autocomplete~="cc-csc"');
    expect(SENSITIVE_FIELD_SELECTOR).toContain(`[${SECRET_ATTRIBUTE}]`);

    const elements: SnapshotElement[] = [
      { ref: "e1", role: "textbox", name: "Password", value: "hunter2" },
      { ref: "e2", role: "searchbox", name: "Search", value: "cats" },
      { ref: "e3", role: "textbox", name: "Empty" },
      { ref: "e4", role: "button", name: "Submit", value: "Submit" },
      { ref: "e5", role: "combobox", name: "OTP", value: "123456" },
      { ref: "e6", role: "spinbutton", name: "CVV", value: "999" },
    ];

    expect(elements.filter(mayHoldTypedValue).map((e) => e.ref)).toEqual([
      "e1",
      "e2",
      "e5",
      "e6",
    ]);

    const masked = maskSensitiveValues(elements, new Set(["e1", "e3", "e5"]));
    expect(masked[0]?.value).toBe(MASKED_VALUE);
    expect(masked[1]?.value).toBe("cats");
    expect(masked[2]?.value).toBeUndefined();
    expect(masked[4]?.value).toBe(MASKED_VALUE);
  });

  test("isSensitiveElement and markElementSecret operate cleanly on DOM element stubs", () => {
    const attrs = new Map<string, string>();
    const styles = new Map<string, { value: string; priority: string }>();
    const stubEl = {
      matches: (sel: string) => sel.includes("input[type=password]"),
      setAttribute: (name: string, val: string) => attrs.set(name, val),
      style: {
        setProperty: (prop: string, val: string, priority: string) =>
          styles.set(prop, { value: val, priority }),
      },
    } as unknown as Element;

    expect(isSensitiveElement(stubEl, SENSITIVE_FIELD_SELECTOR)).toBe(true);
    markElementSecret(stubEl, SECRET_ATTRIBUTE);
    expect(attrs.get(SECRET_ATTRIBUTE)).toBe("true");
    expect(styles.get("-webkit-text-security")).toEqual({
      value: "disc",
      priority: "important",
    });
  });

  test("sensitiveRefs fails closed when Playwright locator.evaluate throws or rejects", async () => {
    const elements: SnapshotElement[] = [
      { ref: "e-pass", role: "textbox", name: "Password", value: "secret" },
      { ref: "e-plain", role: "textbox", name: "Username", value: "alice" },
      { ref: "e-err", role: "textbox", name: "TimeoutField", value: "maybe-secret" },
      { ref: "e-btn", role: "button", name: "Sign in", value: "Sign in" },
    ];

    const lookedUp: string[] = [];
    const stubPage = {
      locator(selector: string) {
        lookedUp.push(selector);
        return {
          async evaluate(_fn: unknown, _arg: unknown) {
            if (selector === "aria-ref=e-pass") return true;
            if (selector === "aria-ref=e-plain") return false;
            throw new Error("locator timed out");
          },
        };
      },
    } as unknown as Page;

    const refs = await sensitiveRefs(stubPage, elements);
    expect(lookedUp).not.toContain("aria-ref=e-btn");
    expect(refs.has("e-pass")).toBe(true);
    expect(refs.has("e-plain")).toBe(false);
    // Fail-closed: throwing/timing-out locator is treated as sensitive
    expect(refs.has("e-err")).toBe(true);
  });
});
