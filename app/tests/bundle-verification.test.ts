import { describe, expect, test } from "bun:test";
import {
  extractEntryScriptSrc,
  extractRoutePreloadMap,
  extractStaticModulePreloads,
  FIRST_SCREEN_GZIP_BUDGETS,
  MAX_CHAT_SHELL_COMBINED_GZIP_BYTES,
  MAX_ENTRY_GZIP_BYTES,
  MAX_ENTRY_RAW_BYTES,
  MAX_GLOBAL_PRELOAD_GZIP_BYTES,
  MAX_GLOBAL_PRELOAD_RAW_BYTES,
  MAX_INDEX_HTML_GZIP_BYTES,
  MAX_INDEX_HTML_RAW_BYTES,
  MAX_MAIN_CSS_GZIP_BYTES,
  MAX_MAIN_CSS_RAW_BYTES,
  MAX_SHELL_CHAT_GZIP_BYTES,
  MAX_SHELL_CHAT_RAW_BYTES,
  MAX_SHELL_COMMON_GZIP_BYTES,
  MAX_SHELL_COMMON_RAW_BYTES,
  MAX_SHELL_SETTINGS_GZIP_BYTES,
  MAX_SHELL_SETTINGS_RAW_BYTES,
  ROUTE_PRELOAD_BUDGETS,
  verifyBundleArtifacts,
} from "../scripts/verify-bundle";

function makeHtml(options: {
  globalPreloads?: string[];
  preloadMap?: Record<string, string[]>;
  entrySrc?: string;
}): string {
  const {
    globalPreloads = [
      "/assets/vendor-react-AAA.js",
      "/assets/vendor-icons-BBB.js",
    ],
    preloadMap = {
      chat: [
        "assets/route-shell-CCC.js",
        "assets/validate-DDD.js",
        "assets/vendor-conversation-EEE.js",
      ],
      settings: ["assets/route-shell-CCC.js", "assets/route-settings-FFF.js"],
      admin: ["assets/route-shell-CCC.js", "assets/route-admin-GGG.js"],
    },
    entrySrc = "/assets/index-HHH.js",
  } = options;

  const inlineScript = `<script>(function(){var m=${JSON.stringify(preloadMap)};var p=location.pathname;})();</script>`;
  const preloadTags = globalPreloads
    .map((href) => `<link rel="modulepreload" crossorigin href="${href}">`)
    .join("\n");

  return `<!doctype html><html><head>${inlineScript}<script type="module" crossorigin src="${entrySrc}"></script>\n${preloadTags}</head><body></body></html>`;
}

describe("verify-bundle production guard", () => {
  test("passes when global preloads exclude chat schema chunks and entry chunk is within budget", () => {
    const html = makeHtml({});
    expect(extractEntryScriptSrc(html)).toBe("/assets/index-HHH.js");
    expect(extractStaticModulePreloads(html)).toEqual([
      "/assets/vendor-react-AAA.js",
      "/assets/vendor-icons-BBB.js",
    ]);
    expect(extractRoutePreloadMap(html)?.chat).toContain(
      "assets/vendor-conversation-EEE.js",
    );

    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 403_460,
      entryGzipBytes: 138_570,
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("fails when index.html globally preloads vendor-conversation or validate", () => {
    const html = makeHtml({
      globalPreloads: [
        "/assets/vendor-react-AAA.js",
        "/assets/validate-BQICDL5i.js",
        "/assets/vendor-conversation-Krh3tO_1.js",
      ],
    });
    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 400_000,
      entryGzipBytes: 135_000,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("validate");
    expect(result.errors[1]).toContain("vendor-conversation");
  });

  test("fails when main entry chunk exceeds raw or gzip budget", () => {
    const html = makeHtml({});
    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-BIG.js",
      entryRawBytes: MAX_ENTRY_RAW_BYTES,
      entryGzipBytes: MAX_ENTRY_GZIP_BYTES + 1,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("raw size");
    expect(result.errors[1]).toContain("gzip size");
  });

  test("fails when settings or admin routePreloadMap includes chat schema chunks", () => {
    const html = makeHtml({
      preloadMap: {
        chat: ["assets/validate-DDD.js", "assets/vendor-conversation-EEE.js"],
        settings: ["assets/validate-DDD.js"],
        admin: ["assets/vendor-conversation-EEE.js"],
      },
    });
    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 400_000,
      entryGzipBytes: 135_000,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("routePreloadMap.settings");
    expect(result.errors[1]).toContain("routePreloadMap.admin");
  });

  test("fails when compose routePreloadMap includes vendor-markdown or rich-previews", () => {
    const html = makeHtml({
      preloadMap: {
        chat: ["assets/validate-DDD.js", "assets/vendor-conversation-EEE.js"],
        compose: [
          "assets/provider-AAA.js",
          "assets/vendor-markdown-BBB.js",
          "assets/rich-previews-CCC.js",
        ],
        settings: ["assets/route-shell-CCC.js"],
        admin: ["assets/route-shell-CCC.js"],
      },
    });
    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 400_000,
      entryGzipBytes: 135_000,
    });
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]).toContain("routePreloadMap.compose");
    expect(result.errors[0]).toContain("vendor-markdown");
    expect(result.errors[1]).toContain("routePreloadMap.compose");
    expect(result.errors[1]).toContain("rich-previews");
  });

  test("fails when compose or chat preloads shell-settings or async motion-features", () => {
    const html = makeHtml({
      globalPreloads: [
        "/assets/vendor-react-AAA.js",
        "/assets/motion-features-ZZZ.js",
      ],
      preloadMap: {
        compose: [
          "assets/shell-chat-AAA.js",
          "assets/shell-settings-BBB.js",
          "assets/motion-features-ZZZ.js",
        ],
        chat: [
          "assets/validate-DDD.js",
          "assets/vendor-conversation-EEE.js",
          "assets/shell-settings-BBB.js",
        ],
        settings: [
          "assets/route-shell-CCC.js",
          "assets/shell-chat-AAA.js",
          "assets/motion-features-ZZZ.js",
        ],
        admin: ["assets/route-shell-CCC.js", "assets/shell-settings-BBB.js"],
      },
    });
    const result = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 400_000,
      entryGzipBytes: 135_000,
    });
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("motion-features"))).toBe(true);
    expect(
      result.errors.some(
        (e) =>
          e.includes("routePreloadMap.compose") && e.includes("shell-settings"),
      ),
    ).toBe(true);
    expect(
      result.errors.some(
        (e) =>
          e.includes("routePreloadMap.chat") && e.includes("shell-settings"),
      ),
    ).toBe(true);
    expect(
      result.errors.some(
        (e) =>
          e.includes("routePreloadMap.settings") && e.includes("shell-chat"),
      ),
    ).toBe(true);
  });

  test("enforces shell chunk raw, gzip, and combined chat shell budgets", () => {
    const html = makeHtml({});
    const okResult = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 150_000,
      entryGzipBytes: 50_000,
      shellChunks: {
        "shell-chat": {
          fileName: "assets/shell-chat-AAA.js",
          rawBytes: 88_000,
          gzipBytes: 31_000,
        },
        "shell-settings": {
          fileName: "assets/shell-settings-BBB.js",
          rawBytes: 43_000,
          gzipBytes: 17_000,
        },
        "shell-common": {
          fileName: "assets/shell-common-CCC.js",
          rawBytes: 22_000,
          gzipBytes: 9_000,
        },
      },
    });
    expect(okResult.ok).toBe(true);

    const failResult = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 150_000,
      entryGzipBytes: 50_000,
      shellChunks: {
        "shell-chat": {
          fileName: "assets/shell-chat-AAA.js",
          rawBytes: MAX_SHELL_CHAT_RAW_BYTES + 1,
          gzipBytes: MAX_SHELL_CHAT_GZIP_BYTES + 1,
        },
        "shell-settings": {
          fileName: "assets/shell-settings-BBB.js",
          rawBytes: MAX_SHELL_SETTINGS_RAW_BYTES + 1,
          gzipBytes: MAX_SHELL_SETTINGS_GZIP_BYTES + 1,
        },
        "shell-common": {
          fileName: "assets/shell-common-CCC.js",
          rawBytes: MAX_SHELL_COMMON_RAW_BYTES + 1,
          gzipBytes: MAX_SHELL_COMMON_GZIP_BYTES + 1,
        },
      },
    });
    expect(failResult.ok).toBe(false);
    expect(failResult.errors.length).toBeGreaterThanOrEqual(6);

    const combinedFail = verifyBundleArtifacts({
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 150_000,
      entryGzipBytes: 50_000,
      shellChunks: {
        "shell-chat": {
          fileName: "assets/shell-chat-AAA.js",
          rawBytes: 120_000,
          gzipBytes: MAX_SHELL_CHAT_GZIP_BYTES,
        },
        "shell-settings": {
          fileName: "assets/shell-settings-BBB.js",
          rawBytes: 40_000,
          gzipBytes: 15_000,
        },
        "shell-common": {
          fileName: "assets/shell-common-CCC.js",
          rawBytes: 80_000,
          gzipBytes:
            MAX_CHAT_SHELL_COMBINED_GZIP_BYTES - MAX_SHELL_CHAT_GZIP_BYTES + 1,
        },
      },
    });
    expect(combinedFail.ok).toBe(false);
    expect(
      combinedFail.errors.some((e) => e.includes("Combined chat shell gzip")),
    ).toBe(true);
  });
});

describe("verify-bundle first-screen budgets", () => {
  const html = makeHtml({});

  function makeBudgetInput() {
    return {
      html,
      entryFileName: "assets/index-HHH.js",
      entryRawBytes: 400_000,
      entryGzipBytes: 135_000,
      globalPreloadMeasurements: [
        {
          fileName: "assets/vendor-react-AAA.js",
          rawBytes: 200_000,
          gzipBytes: 65_000,
        },
      ],
      routePreloadMeasurements: Object.fromEntries(
        Object.keys(ROUTE_PRELOAD_BUDGETS).map((group) => [
          group,
          { files: 10, rawBytes: 500_000, gzipBytes: 150_000 },
        ]),
      ),
      mainCss: {
        fileName: "assets/index-CCC.css",
        rawBytes: 800_000,
        gzipBytes: 140_000,
      },
      indexHtml: { rawBytes: 30_000, gzipBytes: 10_000 },
      firstScreenGzipBytes: Object.fromEntries(
        Object.keys(FIRST_SCREEN_GZIP_BUDGETS).map((group) => [group, 500_000]),
      ),
    };
  }

  test("passes when route, CSS, HTML, global preload, and first-screen budgets are met", () => {
    const result = verifyBundleArtifacts(makeBudgetInput());
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
  });

  test("fails when a route preload group exceeds raw or gzip budget", () => {
    const input = makeBudgetInput();
    const chatBudget = ROUTE_PRELOAD_BUDGETS.chat;
    if (!chatBudget) throw new Error("missing chat route preload budget");
    input.routePreloadMeasurements.chat = {
      files: 40,
      rawBytes: chatBudget.maxRawBytes + 1,
      gzipBytes: chatBudget.maxGzipBytes + 1,
    };
    const result = verifyBundleArtifacts(input);
    expect(result.ok).toBe(false);
    expect(
      result.errors.some(
        (error) =>
          error.includes("routePreloadMap.chat raw size") &&
          error.includes("exceeds budget"),
      ),
    ).toBe(true);
    expect(
      result.errors.some(
        (error) =>
          error.includes("routePreloadMap.chat gzip size") &&
          error.includes("exceeds budget"),
      ),
    ).toBe(true);
  });

  test("fails when global preloads, main CSS, or index.html exceed budget", () => {
    const input = makeBudgetInput();
    input.globalPreloadMeasurements = [
      {
        fileName: "assets/vendor-react-AAA.js",
        rawBytes: MAX_GLOBAL_PRELOAD_RAW_BYTES + 1,
        gzipBytes: MAX_GLOBAL_PRELOAD_GZIP_BYTES + 1,
      },
    ];
    input.mainCss = {
      fileName: "assets/index-CCC.css",
      rawBytes: MAX_MAIN_CSS_RAW_BYTES + 1,
      gzipBytes: MAX_MAIN_CSS_GZIP_BYTES + 1,
    };
    input.indexHtml = {
      rawBytes: MAX_INDEX_HTML_RAW_BYTES + 1,
      gzipBytes: MAX_INDEX_HTML_GZIP_BYTES + 1,
    };
    const result = verifyBundleArtifacts(input);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("Global modulepreload raw"))).toBe(true);
    expect(result.errors.some((e) => e.includes("Global modulepreload gzip"))).toBe(true);
    expect(result.errors.some((e) => e.includes("Main stylesheet"))).toBe(true);
    expect(result.errors.some((e) => e.includes("index.html raw"))).toBe(true);
    expect(result.errors.some((e) => e.includes("index.html gzip"))).toBe(true);
  });

  test("fails when the combined first-screen gzip budget is exceeded or a group is missing", () => {
    const input = makeBudgetInput();
    const chatFirstScreenBudget = FIRST_SCREEN_GZIP_BUDGETS.chat;
    if (chatFirstScreenBudget === undefined) {
      throw new Error("missing chat first-screen budget");
    }
    input.firstScreenGzipBytes.chat = chatFirstScreenBudget + 1;
    delete input.firstScreenGzipBytes.admin;
    const result = verifyBundleArtifacts(input);
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes('First-screen gzip size for "chat"')),
    ).toBe(true);
    expect(
      result.errors.some((e) => e.includes('Missing first-screen gzip measurement for group "admin"')),
    ).toBe(true);
  });

  test("fails when a route preload measurement is missing", () => {
    const input = makeBudgetInput();
    delete (input.routePreloadMeasurements as Record<string, unknown>).bots;
    const result = verifyBundleArtifacts(input);
    expect(result.ok).toBe(false);
    expect(
      result.errors.some((e) => e.includes('Missing route preload measurement for group "bots"')),
    ).toBe(true);
  });
});
