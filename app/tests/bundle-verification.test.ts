import { describe, expect, test } from "bun:test";
import {
  extractEntryScriptSrc,
  extractRoutePreloadMap,
  extractStaticModulePreloads,
  MAX_ENTRY_GZIP_BYTES,
  MAX_ENTRY_RAW_BYTES,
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
});
