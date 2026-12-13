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

export type BundleVerificationInput = {
  html: string;
  entryFileName: string;
  entryRawBytes: number;
  entryGzipBytes: number;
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
  const html = readFileSync(htmlPath, "utf8");
  const entrySrc = extractEntryScriptSrc(html);
  if (!entrySrc) {
    return {
      ok: false,
      errors: [`Could not find <script type="module" src="..."> in ${htmlPath}`],
      globalPreloads: extractStaticModulePreloads(html),
    };
  }
  const relativeEntry = entrySrc.replace(/^\/+/, "");
  const entryPath = path.join(distDir, relativeEntry);
  const rawBuffer = readFileSync(entryPath);
  const gzipBuffer = Bun.gzipSync(rawBuffer);

  const result = verifyBundleArtifacts({
    html,
    entryFileName: relativeEntry,
    entryRawBytes: rawBuffer.byteLength,
    entryGzipBytes: gzipBuffer.byteLength,
  });
  const assets = path.join(distDir, "assets");
  for (const name of readdirSync(assets)) {
    if (!name.endsWith(".gz")) continue;
    const file = path.join(assets, name);
    try {
      const raw = readFileSync(file.slice(0, -3));
      if (gunzipSync(readFileSync(file)).equals(raw)) continue;
    } catch {
      // Corrupt, missing or stale originals are all invalid build outputs.
    }
    result.errors.push(`Compressed asset does not match the final output: ${name}`);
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
    process.exit(1);
  }
  console.log(
    `OK: Bundle verified (${relativeEntry}: ${(rawBytes / 1000).toFixed(2)} kB raw, ${(gzipBytes / 1000).toFixed(2)} kB gzip; ${result.globalPreloads.length} global preloads).`,
  );
}
