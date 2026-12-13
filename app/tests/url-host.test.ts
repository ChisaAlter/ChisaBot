import { describe, expect, test } from "bun:test";
import {
  extractUrlHost,
  urlHost,
  urlHostname,
} from "../../shared/net/url-host";
import { describeWorkerStep } from "../../shared/work-step";
import { hostOf as queryHostOf } from "../src/components/rich-previews/link-preview-query";
import { hostOf as richPreviewsHostOf } from "../src/components/rich-previews/rich-previews";
import { describeComputerCall } from "../src/lib/conversations/computer-activity";
import { domainOf } from "../src/lib/conversations/json-render/rich-utils";
import { linkHost } from "../src/lib/rich-previews/link-fields";

describe("shared/net/url-host", () => {
  test("urlHost preserves port and switches between url and empty parse fallbacks", () => {
    expect(urlHost("https://example.com:8443/path?a=1")).toBe(
      "example.com:8443",
    );
    expect(urlHost("http://www.example.com/")).toBe("www.example.com");
    expect(urlHost("https://example.com:443/default-port")).toBe("example.com");
    expect(urlHost("about:blank")).toBe("");
    expect(urlHost("not-a-url")).toBe("not-a-url");
    expect(urlHost("not-a-url", "empty")).toBe("");
    expect(urlHost("", "empty")).toBe("");
    expect(urlHost("   ")).toBe("   ");
  });

  test("urlHostname drops port, strips www. by default, and honors stripWww/fallback options", () => {
    expect(urlHostname("https://www.Example.com:8443/docs")).toBe(
      "example.com",
    );
    expect(urlHostname("http://WWW.github.com/ChisaAlter")).toBe("github.com");
    expect(urlHostname("https://sub.www.example.com/")).toBe(
      "sub.www.example.com",
    );
    expect(
      urlHostname("https://www.example.com:8080/", { stripWww: false }),
    ).toBe("www.example.com");
    expect(urlHostname("file:///tmp/demo.txt")).toBe("");
    expect(
      urlHostname("file:///tmp/demo.txt", {
        fallback: "url",
        fallbackOnEmpty: true,
      }),
    ).toBe("file:///tmp/demo.txt");
    expect(urlHostname("invalid://[bad")).toBe("");
    expect(urlHostname("invalid://[bad", { fallback: "url" })).toBe(
      "invalid://[bad",
    );
  });

  test("extractUrlHost handles non-string inputs, workspace.local formatter, and custom fallbacks", () => {
    expect(extractUrlHost(null, { nonStringFallback: "网页" })).toBe("网页");
    expect(extractUrlHost(undefined, { nonStringFallback: "网页" })).toBe(
      "网页",
    );
    expect(extractUrlHost(12345, { nonStringFallback: "网页" })).toBe("网页");

    const wsLabel = extractUrlHost(
      "https://workspace.local/reports/%E6%9C%88%E6%8A%A5.pdf",
      {
        includePort: false,
        stripWww: true,
        nonStringFallback: "网页",
        formatWorkspaceLocal: (u) =>
          `工作区的 ${decodeURIComponent(u.pathname.replace(/^\//, "")) || "页面"}`,
        fallback: (raw) => raw.slice(0, 40),
      },
    );
    expect(wsLabel).toBe("工作区的 reports/月报.pdf");

    // Malformed percent-encoding inside formatWorkspaceLocal falls back cleanly
    const brokenWs = "https://workspace.local/%E0%A4%A/very-long-invalid-percent-path";
    const wsFallback = extractUrlHost(brokenWs, {
      includePort: false,
      stripWww: true,
      formatWorkspaceLocal: (u) =>
        `工作区的 ${decodeURIComponent(u.pathname.replace(/^\//, "")) || "页面"}`,
      fallback: (raw) => raw.slice(0, 40),
    });
    expect(wsFallback).toBe(brokenWs.slice(0, 40));

    // Empty host with fallbackOnEmpty
    expect(
      extractUrlHost("mailto:user@example.com", {
        includePort: true,
        fallback: "url",
        fallbackOnEmpty: true,
      }),
    ).toBe("mailto:user@example.com");
    expect(
      extractUrlHost("mailto:user@example.com", {
        includePort: true,
        fallback: "url",
        fallbackOnEmpty: false,
      }),
    ).toBe("");
  });

  test("preserves exact contracts across app and shared delegates", () => {
    expect(domainOf("https://www.example.com:8080/a")).toBe("example.com");
    expect(domainOf("not-a-url")).toBe("");

    expect(queryHostOf("https://www.github.com:443/ChisaAlter")).toBe(
      "github.com",
    );
    expect(queryHostOf("not-a-url")).toBe("not-a-url");
    expect(richPreviewsHostOf).toBe(queryHostOf);

    expect(linkHost("https://WWW.Docs.Example.com/page")).toBe(
      "docs.example.com",
    );
    expect(linkHost("bad url")).toBe("bad url");

    // shared/work-step.ts: static workspace.local label and 40-char ellipsis clip
    expect(
      describeWorkerStep("computer_navigate", {
        url: "https://workspace.local/index.html",
      }),
    ).toBe("正在打开 工作区里的页面");
    expect(describeWorkerStep("computer_navigate", {})).toBe("正在打开 网页");
    const longBad = "x".repeat(50);
    expect(
      describeWorkerStep("computer_navigate", { url: longBad }),
    ).toBe(`正在打开 ${"x".repeat(39)}…`);

    // app/src/lib/conversations/computer-activity.ts: decoded workspace.local pathname and 40-char plain slice
    expect(
      describeComputerCall("/navigate", {
        url: "https://workspace.local/reports/q4.html",
      }),
    ).toBe("正在打开 工作区的 reports/q4.html");
    expect(
      describeComputerCall("/navigate", {
        url: "https://workspace.local/",
      }),
    ).toBe("正在打开 工作区的 页面");
    expect(describeComputerCall("/navigate", { url: 42 })).toBe("正在打开 网页");
    expect(describeComputerCall("/navigate", { url: longBad })).toBe(
      `正在打开 ${"x".repeat(40)}`,
    );
  });
});
