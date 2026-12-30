/**
 * Production bundle verification guard for `app/dist/`.
 *
 * Ensures:
 * 1. `app/dist/index.html` emits zero global `<link rel="modulepreload">` tags for
 *    chat-only schema/conversation chunks (`vendor-conversation`, `validate`).
 * 2. The inline `routePreloadMap` preloads `vendor-conversation` and `validate`
 *    for the `chat` group while omitting them from `settings` and `admin`.
 * 3. The main entry chunk (`assets/index-*.js`) stays within its raw (< 500 kB)
 *    and gzip (<= 150 kB) size budgets.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const MAX_ENTRY_RAW_BYTES = 500_000;
export const MAX_ENTRY_GZIP_BYTES = 150_000;
export const MAX_SHELL_CHAT_RAW_BYTES = 160_000;
export const MAX_SHELL_CHAT_GZIP_BYTES = 60_000;
export const MAX_SHELL_SETTINGS_RAW_BYTES = 90_000;
export const MAX_SHELL_SETTINGS_GZIP_BYTES = 35_000;
export const MAX_SHELL_COMMON_RAW_BYTES = 90_000;
export const MAX_SHELL_COMMON_GZIP_BYTES = 35_000;
export const MAX_CHAT_SHELL_COMBINED_GZIP_BYTES = 105_000;
// Global modulepreloads include the shared i18n dictionary chunk (#948); keep ~3-4% headroom
// over the current build so dictionary additions are caught before they bloat every first screen.
// Wave 2 i18n coverage added ~500 chat/settings/login keys to both dictionaries; the budget was
// raised once to fit them while keeping the same ~3% headroom.
// Wave 3 added ~430 low-frequency chat/settings keys (browser activity, export/share, side chat,
// local agent, crew strip, bot profile); the budget was raised again to fit them while keeping
// the same ~3% headroom.
// Wave 3 i18n residual added ~400 keys for the memory/API token/notification/webhook settings
// pages and chat aria strings; the budget was raised once more to fit them with ~3% headroom.
export const MAX_GLOBAL_PRELOAD_RAW_BYTES = 1_060_000;
export const MAX_GLOBAL_PRELOAD_GZIP_BYTES = 328_000;
export const MAX_MAIN_CSS_RAW_BYTES = 950_000;
export const MAX_MAIN_CSS_GZIP_BYTES = 160_000;
export const MAX_INDEX_HTML_RAW_BYTES = 40_000;
export const MAX_INDEX_HTML_GZIP_BYTES = 15_000;

export type RoutePreloadBudget = {
  maxRawBytes: number;
  maxGzipBytes: number;
};

/** Per-route first-screen preload budgets (raw and gzip), with ~5-8% headroom over the current build. */
export const ROUTE_PRELOAD_BUDGETS: Readonly<
  Record<string, RoutePreloadBudget>
> = {
  compose: { maxRawBytes: 1_300_000, maxGzipBytes: 450_000 },
  chat: { maxRawBytes: 2_400_000, maxGzipBytes: 800_000 },
  settings: { maxRawBytes: 520_000, maxGzipBytes: 195_000 },
  admin: { maxRawBytes: 520_000, maxGzipBytes: 195_000 },
  tasks: { maxRawBytes: 1_900_000, maxGzipBytes: 650_000 },
  workflows: { maxRawBytes: 1_900_000, maxGzipBytes: 650_000 },
  approvals: { maxRawBytes: 750_000, maxGzipBytes: 270_000 },
  bots: { maxRawBytes: 1_900_000, maxGzipBytes: 650_000 },
};

/**
 * Combined first-screen gzip budgets (entry + global preloads + route preloads + CSS + HTML).
 * compose/settings/admin/approvals were raised in Wave 3 to absorb the expanded shared i18n
 * dictionary while keeping ~3% headroom; chat/tasks/workflows/bots budgets are unchanged.
 * Wave 4 added the command palette and voice call sheet/pod keys (~80 keys in both dictionaries),
 * so settings/admin were raised once more to keep the same headroom.
 * Wave 14 added tool-call row binding for waiting-input cards when model-generated call ids repeat
 * (approval/confirm/sign-in/render-ui pairing by occurrence); compose was raised once to fit it
 * while keeping the same ~1% headroom.
 */
export const FIRST_SCREEN_GZIP_BUDGETS: Readonly<Record<string, number>> = {
  // 含 98 工具中英显式词表单模块（约 1% 余量，北辰批准上调）
  compose: 982_000,
  chat: 1_330_000,
  settings: 730_000,
  admin: 730_000,
  tasks: 1_175_000,
  workflows: 1_175_000,
  approvals: 810_000,
  bots: 1_175_000,
};

export type ShellChunkKey = "shell-chat" | "shell-settings" | "shell-common";

export type ShellChunkMeasurement = {
  fileName: string;
  rawBytes: number;
  gzipBytes: number;
};

const SHELL_CHUNK_BUDGETS: Readonly<
  Record<ShellChunkKey, { maxRawBytes: number; maxGzipBytes: number }>
> = {
  "shell-chat": {
    maxRawBytes: MAX_SHELL_CHAT_RAW_BYTES,
    maxGzipBytes: MAX_SHELL_CHAT_GZIP_BYTES,
  },
  "shell-settings": {
    maxRawBytes: MAX_SHELL_SETTINGS_RAW_BYTES,
    maxGzipBytes: MAX_SHELL_SETTINGS_GZIP_BYTES,
  },
  "shell-common": {
    maxRawBytes: MAX_SHELL_COMMON_RAW_BYTES,
    maxGzipBytes: MAX_SHELL_COMMON_GZIP_BYTES,
  },
};

const SHELL_CHAT_CHUNK_PATTERN = /^\/?assets\/shell-chat-[^/]+\.js$/;
const SHELL_SETTINGS_CHUNK_PATTERN = /^\/?assets\/shell-settings-[^/]+\.js$/;
const ASYNC_MOTION_FEATURES_PATTERN = /^\/?assets\/motion-features-[^/]+\.js$/;

const CHAT_AREA_PRELOAD_GROUPS = ["compose", "chat"] as const;

const CHAT_ONLY_CHUNK_PATTERNS: ReadonlyArray<{
  label: string;
  pattern: RegExp;
}> = [
  {
    label: "vendor-conversation",
    pattern: /^\/?assets\/vendor-conversation-[^/]+\.js$/,
  },
  {
    label: "validate",
    pattern: /^\/?assets\/validate-[^/]+\.js$/,
  },
];

const NON_CHAT_PRELOAD_GROUPS = ["settings", "admin"] as const;

const COMPOSE_FORBIDDEN_CHUNK_PATTERNS: ReadonlyArray<{
  label: string;
  pattern: RegExp;
}> = [
  {
    label: "vendor-markdown",
    pattern: /^\/?assets\/vendor-markdown-[^/]+\.js$/,
  },
  {
    label: "rich-previews",
    pattern: /^\/?assets\/rich-previews-[^/]+\.js$/,
  },
];

export function extractStaticModulePreloads(html: string): string[] {
  const results: string[] = [];
  const linkTagRe = /<link\b[^>]*>/gi;
  for (const match of html.matchAll(linkTagRe)) {
    const tag = match[0];
    if (!/\brel=["']modulepreload["']/i.test(tag)) continue;
    const hrefMatch = /\bhref=["']([^"']+)["']/i.exec(tag);
    if (hrefMatch?.[1]) {
      results.push(hrefMatch[1]);
    }
  }
  return results;
}

export function extractEntryScriptSrc(html: string): string | null {
  const scriptTagRe = /<script\b[^>]*>/gi;
  for (const match of html.matchAll(scriptTagRe)) {
    const tag = match[0];
    if (!/\btype=["']module["']/i.test(tag)) continue;
    const srcMatch = /\bsrc=["']([^"']+)["']/i.exec(tag);
    if (srcMatch?.[1]) {
      return srcMatch[1];
    }
  }
  return null;
}

export function extractRoutePreloadMap(
  html: string,
): Record<string, string[]> | null {
  const marker = "(function(){var m=";
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const jsonStart = start + marker.length;
  const end = html.indexOf(";var p=location.pathname;", jsonStart);
  if (end < 0) return null;
  try {
    const parsed = JSON.parse(html.slice(jsonStart, end));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, string[]>;
  } catch {
    return null;
  }
}

export type AssetMeasurement = {
  fileName: string;
  rawBytes: number;
  gzipBytes: number;
};

export type RoutePreloadMeasurement = {
  files: number;
  rawBytes: number;
  gzipBytes: number;
};

export type BundleVerificationInput = {
  html: string;
  entryFileName: string;
  entryRawBytes: number;
  entryGzipBytes: number;
  shellChunks?: Partial<Record<ShellChunkKey, ShellChunkMeasurement>>;
  globalPreloadMeasurements?: AssetMeasurement[];
  routePreloadMeasurements?: Record<string, RoutePreloadMeasurement>;
  mainCss?: AssetMeasurement;
  indexHtml?: { rawBytes: number; gzipBytes: number };
  firstScreenGzipBytes?: Record<string, number>;
};

export type BundleVerificationResult = {
  ok: boolean;
  errors: string[];
  globalPreloads: string[];
};

export function verifyBundleArtifacts(
  input: BundleVerificationInput,
): BundleVerificationResult {
  const errors: string[] = [];
  const globalPreloads = extractStaticModulePreloads(input.html);

  for (const href of globalPreloads) {
    for (const { label, pattern } of CHAT_ONLY_CHUNK_PATTERNS) {
      if (pattern.test(href)) {
        errors.push(
          `Forbidden global modulepreload for "${label}" chunk found in index.html: ${href}`,
        );
      }
    }
    if (ASYNC_MOTION_FEATURES_PATTERN.test(href)) {
      errors.push(
        `Forbidden global modulepreload for async "motion-features" (domMax) chunk found in index.html: ${href}`,
      );
    }
  }

  const preloadMap = extractRoutePreloadMap(input.html);
  if (!preloadMap) {
    errors.push("Missing inline routePreloadMap script in index.html");
  } else {
    const chatPreloads = preloadMap.chat ?? [];
    for (const { label, pattern } of CHAT_ONLY_CHUNK_PATTERNS) {
      if (!chatPreloads.some((file) => pattern.test(file))) {
        errors.push(
          `Expected routePreloadMap.chat to include "${label}" chunk for parallel chat preloading`,
        );
      }
    }
    for (const group of NON_CHAT_PRELOAD_GROUPS) {
      const groupPreloads = preloadMap[group] ?? [];
      for (const file of groupPreloads) {
        for (const { label, pattern } of CHAT_ONLY_CHUNK_PATTERNS) {
          if (pattern.test(file)) {
            errors.push(
              `routePreloadMap.${group} must not preload chat-only "${label}" chunk: ${file}`,
            );
          }
        }
        if (SHELL_CHAT_CHUNK_PATTERN.test(file)) {
          errors.push(
            `routePreloadMap.${group} must not preload "shell-chat" chunk: ${file}`,
          );
        }
        if (ASYNC_MOTION_FEATURES_PATTERN.test(file)) {
          errors.push(
            `routePreloadMap.${group} must not preload async "motion-features" (domMax) chunk: ${file}`,
          );
        }
      }
    }
    for (const group of CHAT_AREA_PRELOAD_GROUPS) {
      const groupPreloads = preloadMap[group] ?? [];
      for (const file of groupPreloads) {
        if (SHELL_SETTINGS_CHUNK_PATTERN.test(file)) {
          errors.push(
            `routePreloadMap.${group} must not preload "shell-settings" chunk: ${file}`,
          );
        }
        if (ASYNC_MOTION_FEATURES_PATTERN.test(file)) {
          errors.push(
            `routePreloadMap.${group} must not preload async "motion-features" (domMax) chunk: ${file}`,
          );
        }
      }
    }
    const composePreloads = preloadMap.compose ?? [];
    for (const file of composePreloads) {
      for (const { label, pattern } of COMPOSE_FORBIDDEN_CHUNK_PATTERNS) {
        if (pattern.test(file)) {
          errors.push(
            `routePreloadMap.compose must not preload "${label}" chunk: ${file}`,
          );
        }
      }
    }
  }

  if (input.shellChunks) {
    for (const key of [
      "shell-chat",
      "shell-settings",
      "shell-common",
    ] as const) {
      const chunk = input.shellChunks[key];
      if (!chunk) {
        errors.push(`Missing expected "${key}" chunk measurement`);
        continue;
      }
      const budget = SHELL_CHUNK_BUDGETS[key];
      if (chunk.rawBytes > budget.maxRawBytes) {
        errors.push(
          `Shell chunk ${chunk.fileName} raw size ${(chunk.rawBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(budget.maxRawBytes / 1000).toFixed(0)} kB)`,
        );
      }
      if (chunk.gzipBytes > budget.maxGzipBytes) {
        errors.push(
          `Shell chunk ${chunk.fileName} gzip size ${(chunk.gzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(budget.maxGzipBytes / 1000).toFixed(0)} kB)`,
        );
      }
    }
    const chatShell = input.shellChunks["shell-chat"];
    const commonShell = input.shellChunks["shell-common"];
    if (chatShell && commonShell) {
      const combinedGzip = chatShell.gzipBytes + commonShell.gzipBytes;
      if (combinedGzip > MAX_CHAT_SHELL_COMBINED_GZIP_BYTES) {
        errors.push(
          `Combined chat shell gzip size ${(combinedGzip / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_CHAT_SHELL_COMBINED_GZIP_BYTES / 1000).toFixed(0)} kB)`,
        );
      }
    }
  }

  if (input.globalPreloadMeasurements) {
    const rawBytes = input.globalPreloadMeasurements.reduce(
      (sum, item) => sum + item.rawBytes,
      0,
    );
    const gzipBytes = input.globalPreloadMeasurements.reduce(
      (sum, item) => sum + item.gzipBytes,
      0,
    );
    if (rawBytes > MAX_GLOBAL_PRELOAD_RAW_BYTES) {
      errors.push(
        `Global modulepreload raw size ${(rawBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_GLOBAL_PRELOAD_RAW_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
    if (gzipBytes > MAX_GLOBAL_PRELOAD_GZIP_BYTES) {
      errors.push(
        `Global modulepreload gzip size ${(gzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_GLOBAL_PRELOAD_GZIP_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
  }

  if (input.routePreloadMeasurements) {
    for (const [group, budget] of Object.entries(ROUTE_PRELOAD_BUDGETS)) {
      const measurement = input.routePreloadMeasurements[group];
      if (!measurement) {
        errors.push(`Missing route preload measurement for group "${group}"`);
        continue;
      }
      if (measurement.rawBytes > budget.maxRawBytes) {
        errors.push(
          `routePreloadMap.${group} raw size ${(measurement.rawBytes / 1000).toFixed(2)} kB (${measurement.files} files) exceeds budget (<= ${(budget.maxRawBytes / 1000).toFixed(0)} kB)`,
        );
      }
      if (measurement.gzipBytes > budget.maxGzipBytes) {
        errors.push(
          `routePreloadMap.${group} gzip size ${(measurement.gzipBytes / 1000).toFixed(2)} kB (${measurement.files} files) exceeds budget (<= ${(budget.maxGzipBytes / 1000).toFixed(0)} kB)`,
        );
      }
    }
  }

  if (input.mainCss) {
    if (input.mainCss.rawBytes > MAX_MAIN_CSS_RAW_BYTES) {
      errors.push(
        `Main stylesheet ${input.mainCss.fileName} raw size ${(input.mainCss.rawBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_MAIN_CSS_RAW_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
    if (input.mainCss.gzipBytes > MAX_MAIN_CSS_GZIP_BYTES) {
      errors.push(
        `Main stylesheet ${input.mainCss.fileName} gzip size ${(input.mainCss.gzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_MAIN_CSS_GZIP_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
  }

  if (input.indexHtml) {
    if (input.indexHtml.rawBytes > MAX_INDEX_HTML_RAW_BYTES) {
      errors.push(
        `index.html raw size ${(input.indexHtml.rawBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_INDEX_HTML_RAW_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
    if (input.indexHtml.gzipBytes > MAX_INDEX_HTML_GZIP_BYTES) {
      errors.push(
        `index.html gzip size ${(input.indexHtml.gzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_INDEX_HTML_GZIP_BYTES / 1000).toFixed(0)} kB)`,
      );
    }
  }

  if (input.firstScreenGzipBytes) {
    for (const [group, budget] of Object.entries(FIRST_SCREEN_GZIP_BUDGETS)) {
      const gzipBytes = input.firstScreenGzipBytes[group];
      if (gzipBytes === undefined) {
        errors.push(
          `Missing first-screen gzip measurement for group "${group}"`,
        );
        continue;
      }
      if (gzipBytes > budget) {
        errors.push(
          `First-screen gzip size for "${group}" ${(gzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(budget / 1000).toFixed(0)} kB)`,
        );
      }
    }
  }

  if (input.entryRawBytes >= MAX_ENTRY_RAW_BYTES) {
    errors.push(
      `Main entry chunk ${input.entryFileName} raw size ${(input.entryRawBytes / 1000).toFixed(2)} kB exceeds budget (< ${(MAX_ENTRY_RAW_BYTES / 1000).toFixed(0)} kB)`,
    );
  }
  if (input.entryGzipBytes > MAX_ENTRY_GZIP_BYTES) {
    errors.push(
      `Main entry chunk ${input.entryFileName} gzip size ${(input.entryGzipBytes / 1000).toFixed(2)} kB exceeds budget (<= ${(MAX_ENTRY_GZIP_BYTES / 1000).toFixed(0)} kB)`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    globalPreloads,
  };
}

export function verifyDistDirectory(distDir: string): BundleVerificationResult {
  const htmlPath = path.join(distDir, "index.html");
  const htmlBuffer = readFileSync(htmlPath);
  const html = htmlBuffer.toString("utf8");
  const entrySrc = extractEntryScriptSrc(html);
  if (!entrySrc) {
    return {
      ok: false,
      errors: [
        `Could not find <script type="module" src="..."> in ${htmlPath}`,
      ],
      globalPreloads: extractStaticModulePreloads(html),
    };
  }
  const relativeEntry = entrySrc.replace(/^\/+/, "");
  const entryPath = path.join(distDir, relativeEntry);
  const rawBuffer = readFileSync(entryPath);
  const gzipBuffer = Bun.gzipSync(rawBuffer);
  const gzipByFile = new Map<string, number>();
  gzipByFile.set(relativeEntry, gzipBuffer.byteLength);
  const measurementCache = new Map<string, AssetMeasurement | null>();
  const errors: string[] = [];

  const readAsset = (relative: string): AssetMeasurement | null => {
    const normalized = relative.replace(/^\/+/, "");
    if (measurementCache.has(normalized)) {
      return measurementCache.get(normalized) ?? null;
    }
    try {
      const buf = readFileSync(path.join(distDir, normalized));
      const gzipBytes = Bun.gzipSync(buf).byteLength;
      gzipByFile.set(normalized, gzipBytes);
      const measurement = {
        fileName: normalized,
        rawBytes: buf.byteLength,
        gzipBytes,
      };
      measurementCache.set(normalized, measurement);
      return measurement;
    } catch {
      errors.push(`Missing asset referenced by index.html: ${normalized}`);
      measurementCache.set(normalized, null);
      return null;
    }
  };

  const assets = path.join(distDir, "assets");
  const assetNames = readdirSync(assets);
  const shellChunks: Partial<Record<ShellChunkKey, ShellChunkMeasurement>> = {};
  const shellPatterns: Array<[ShellChunkKey, RegExp]> = [
    ["shell-chat", /^shell-chat-[^/]+\.js$/],
    ["shell-settings", /^shell-settings-[^/]+\.js$/],
    ["shell-common", /^shell-common-[^/]+\.js$/],
  ];
  for (const [key, pattern] of shellPatterns) {
    const match = assetNames.find((name) => pattern.test(name));
    if (match) {
      const buf = readFileSync(path.join(assets, match));
      shellChunks[key] = {
        fileName: `assets/${match}`,
        rawBytes: buf.byteLength,
        gzipBytes: Bun.gzipSync(buf).byteLength,
      };
    }
  }

  const globalPreloadMeasurements: AssetMeasurement[] = [];
  for (const href of extractStaticModulePreloads(html)) {
    const measurement = readAsset(href);
    if (measurement) globalPreloadMeasurements.push(measurement);
  }

  const preloadMap = extractRoutePreloadMap(html) ?? {};
  const routePreloadMeasurements: Record<string, RoutePreloadMeasurement> = {};
  const routeFilesByGroup: Record<string, string[]> = {};
  for (const [group, files] of Object.entries(preloadMap)) {
    let rawBytes = 0;
    let gzipBytes = 0;
    let count = 0;
    const normalizedFiles: string[] = [];
    for (const file of files) {
      const measurement = readAsset(file);
      if (!measurement) continue;
      rawBytes += measurement.rawBytes;
      gzipBytes += measurement.gzipBytes;
      count += 1;
      normalizedFiles.push(measurement.fileName);
    }
    routePreloadMeasurements[group] = { files: count, rawBytes, gzipBytes };
    routeFilesByGroup[group] = normalizedFiles;
  }

  const stylesheetHrefs = [
    ...html.matchAll(/<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi),
  ]
    .map((match) => /\bhref=["']([^"']+)["']/i.exec(match[0])?.[1])
    .filter((href): href is string => Boolean(href));
  let mainCss: AssetMeasurement | undefined;
  const cssFiles: string[] = [];
  for (const href of stylesheetHrefs) {
    const measurement = readAsset(href);
    if (!measurement) continue;
    cssFiles.push(measurement.fileName);
    mainCss = mainCss
      ? {
          fileName: `${mainCss.fileName}, ${measurement.fileName}`,
          rawBytes: mainCss.rawBytes + measurement.rawBytes,
          gzipBytes: mainCss.gzipBytes + measurement.gzipBytes,
        }
      : measurement;
  }
  if (!mainCss) errors.push("Missing stylesheet link in index.html");

  const indexHtml = {
    rawBytes: htmlBuffer.byteLength,
    gzipBytes: Bun.gzipSync(htmlBuffer).byteLength,
  };
  const firstScreenGzipBytes: Record<string, number> = {};
  for (const [group, files] of Object.entries(routeFilesByGroup)) {
    const unique = new Set<string>([
      relativeEntry,
      ...globalPreloadMeasurements.map((item) => item.fileName),
      ...files,
      ...cssFiles,
    ]);
    let total = indexHtml.gzipBytes;
    for (const file of unique) total += gzipByFile.get(file) ?? 0;
    firstScreenGzipBytes[group] = total;
  }

  const result = verifyBundleArtifacts({
    html,
    entryFileName: relativeEntry,
    entryRawBytes: rawBuffer.byteLength,
    entryGzipBytes: gzipBuffer.byteLength,
    shellChunks,
    globalPreloadMeasurements,
    routePreloadMeasurements,
    ...(mainCss ? { mainCss } : {}),
    indexHtml,
    firstScreenGzipBytes,
  });
  result.errors.push(...errors);
  for (const name of assetNames) {
    if (!name.endsWith(".gz")) continue;
    const file = path.join(assets, name);
    try {
      const raw = readFileSync(file.slice(0, -3));
      if (gunzipSync(readFileSync(file)).equals(raw)) continue;
    } catch {
      // Corrupt, missing or stale originals are all invalid build outputs.
    }
    result.errors.push(
      `Compressed asset does not match the final output: ${name}`,
    );
  }
  return { ...result, ok: !result.errors.length };
}

if (import.meta.main) {
  const distDir = path.resolve(import.meta.dir, "..", "dist");
  const html = readFileSync(path.join(distDir, "index.html"), "utf8");
  const entrySrc = extractEntryScriptSrc(html);
  const relativeEntry = entrySrc?.replace(/^\/+/, "") ?? "";
  const rawBytes = relativeEntry
    ? readFileSync(path.join(distDir, relativeEntry)).byteLength
    : 0;
  const gzipBytes = relativeEntry
    ? Bun.gzipSync(readFileSync(path.join(distDir, relativeEntry))).byteLength
    : 0;

  const result = verifyDistDirectory(distDir);
  if (!result.ok) {
    console.error("FAIL: Production bundle verification failed:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    // 谁超了：超预算时当场给出定位报告（F2），不必手工再跑 first-load。
    try {
      const { analyzeFirstLoad, formatFirstLoadReport } = await import(
        "./first-load-report"
      );
      console.error("");
      console.error(formatFirstLoadReport(analyzeFirstLoad(distDir)));
    } catch {
      console.error(
        "（定位报告生成失败；手动运行 bun run --filter app first-load）",
      );
    }
    process.exit(1);
  }
  console.log(
    `OK: Bundle verified (${relativeEntry}: ${(rawBytes / 1000).toFixed(2)} kB raw, ${(gzipBytes / 1000).toFixed(2)} kB gzip; ${result.globalPreloads.length} global preloads).`,
  );
}
