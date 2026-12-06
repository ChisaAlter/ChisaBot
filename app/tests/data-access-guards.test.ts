import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { stripCommentsAndStrings } from "../../shared/guard-lexer";
import { client, tryClient } from "../src/lib/client";

const APP_SRC = path.resolve(import.meta.dir, "../src");

/**
 * Only `query-client.ts` owns the app-wide TanStack Query cache.
 * `link-preview-query.ts` is the sole documented exception (isolated preview cache).
 */
const QUERY_CLIENT_ALLOWLIST = new Set([
  "query-client.ts",
  "components/rich-previews/link-preview-query.ts",
]);

/**
 * Shrink-only allowlist of legacy routes/components that still pass an inline
 * `useQuery({ queryKey: [...] })` array instead of a `queries.ts` options factory.
 * New call sites must export a `queryOptions` factory from `app/src/lib/<entity>/queries.ts`.
 */
const INLINE_USE_QUERY_ALLOWLIST = new Set([
  "components/agents/bot-thread-history.tsx",
  "components/rich-previews/rich-previews.tsx",
  "components/settings/client-update-section.tsx",
  "components/settings/security-audit-card.tsx",
  "routes/_authed/settings/connection.tsx",
  "routes/_authed/settings/memory.tsx",
]);

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walkTsFiles(full));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) {
      out.push(full);
    }
  }
  return out;
}

export function findRelativeLibImports(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  return [
    ...withoutComments.matchAll(/from\s+["']((?:\.\.\/)+lib\/[^"']+)["']/g),
  ].map((m) => m[1] ?? "");
}

export function findNewQueryClientCalls(source: string): number {
  return [...stripCommentsAndStrings(source).matchAll(/\bnew\s+QueryClient\s*\(/g)]
    .length;
}

export function findKeysExportedInMutations(source: string): string[] {
  return [
    ...stripCommentsAndStrings(source).matchAll(
      /\bexport\s+const\s+(\w+Keys)\b/g,
    ),
  ].map((m) => m[1] ?? "");
}

export function findLoadingPageEmpty(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  return [
    ...withoutComments.matchAll(
      /<PageEmpty[^>]*>[^<]*(?:Loading|加载中|正在加载)[^<]*<\/PageEmpty>/gi,
    ),
  ].map((m) => m[0]);
}

export function findInlineUseQueryKeys(source: string): number {
  return [
    ...stripCommentsAndStrings(source).matchAll(
      /\buseQuery\s*\(\s*\{\s*queryKey\s*:\s*\[/g,
    ),
  ].length;
}

export function findClientStringifiedBody(source: string): string[] {
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/.*$/gm, "");
  return [
    ...withoutComments.matchAll(
      /\b(?:try)?client\s*(?:<[^>]*>)?\s*\([\s\S]{0,240}?body\s*:\s*(?:JSON\.stringify\(|["'`])/g,
    ),
  ].map((m) => m[0].slice(0, 80));
}

export function findSecretReadFields(source: string): string[] {
  return [
    ...stripCommentsAndStrings(source).matchAll(
      /\b(plaintext|secretValue|apiKey|privateKey|passwordHash|rawToken)\s*\??\s*:\s*string\b/g,
    ),
  ].map((m) => m[1] ?? "");
}

describe("frontend data-access mechanical guards", () => {
  const files = walkTsFiles(APP_SRC).map((full) => ({
    rel: path.relative(APP_SRC, full).replaceAll("\\", "/"),
    source: readFileSync(full, "utf8"),
  }));

  test("client() and tryClient() reject pre-stringified string bodies at runtime", async () => {
    await expect(
      client("/api/example", {
        method: "POST",
        body: JSON.stringify({ ok: true }) as unknown as object,
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      tryClient("/api/example", {
        method: "POST",
        body: '{"raw":1}' as unknown as object,
      }),
    ).rejects.toThrow(TypeError);
  });

  test("no client/tryClient call passes body: JSON.stringify(...) or a string literal", () => {
    const offenders = files
      .filter(({ source }) => findClientStringifiedBody(source).length > 0)
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  test("new QueryClient() is locked to query-client.ts and documented preview cache", () => {
    const present = new Set(
      files
        .filter(({ source }) => findNewQueryClientCalls(source) > 0)
        .map(({ rel }) => rel),
    );
    const extra = [...present]
      .filter((rel) => !QUERY_CLIENT_ALLOWLIST.has(rel))
      .sort();
    const stale = [...QUERY_CLIENT_ALLOWLIST]
      .filter((rel) => !present.has(rel))
      .sort();
    expect({ extra, stale }).toEqual({ extra: [], stale: [] });
  });

  test("all app/src imports targeting lib/ use the @/lib/ alias (zero ../lib/ traversals)", () => {
    const offenders = files
      .flatMap(({ rel, source }) =>
        findRelativeLibImports(source).map((spec) => `${rel} -> ${spec}`),
      )
      .sort();
    expect(offenders).toEqual([]);
  });

  test("mutations.ts never defines *Keys factories (keys live in queries.ts)", () => {
    const offenders = files
      .filter(({ rel }) => rel.startsWith("lib/") && rel.endsWith("/mutations.ts"))
      .flatMap(({ rel, source }) =>
        findKeysExportedInMutations(source).map((key) => `${rel}:${key}`),
      );
    expect(offenders).toEqual([]);
  });

  test("PageEmpty never displays Loading / 正在加载 placeholder text (use PageSkeleton)", () => {
    const offenders = files
      .filter(({ source }) => findLoadingPageEmpty(source).length > 0)
      .map(({ rel }) => rel);
    expect(offenders).toEqual([]);
  });

  test("queries.ts read types never expose raw secret fields", () => {
    const offenders = files
      .filter(({ rel }) => rel.startsWith("lib/") && rel.endsWith("/queries.ts"))
      .flatMap(({ rel, source }) =>
        findSecretReadFields(source).map((field) => `${rel}:${field}`),
      );
    expect(offenders).toEqual([]);
  });

  test("no new inline useQuery({ queryKey: [...] }) in routes/ or components/ (shrink-only allowlist)", () => {
    const present = new Set(
      files
        .filter(
          ({ rel, source }) =>
            (rel.startsWith("routes/") || rel.startsWith("components/")) &&
            findInlineUseQueryKeys(source) > 0,
        )
        .map(({ rel }) => rel),
    );
    const extra = [...present]
      .filter((rel) => !INLINE_USE_QUERY_ALLOWLIST.has(rel))
      .sort();
    const stale = [...INLINE_USE_QUERY_ALLOWLIST]
      .filter((rel) => !present.has(rel))
      .sort();
    expect({ extra, stale }).toEqual({ extra: [], stale: [] });
  });

  test("negative calibration: every guard catches synthetic violations", () => {
    expect(
      findRelativeLibImports('import { x } from "../../lib/agents/queries";'),
    ).toEqual(["../../lib/agents/queries"]);
    expect(findNewQueryClientCalls("const qc = new QueryClient();")).toBe(1);
    expect(
      findKeysExportedInMutations('export const widgetKeys = { all: ["w"] };'),
    ).toEqual(["widgetKeys"]);
    expect(
      findLoadingPageEmpty("<PageEmpty>Loading credentials…</PageEmpty>"),
    ).toHaveLength(1);
    expect(
      findLoadingPageEmpty("<PageEmpty>正在加载列表…</PageEmpty>"),
    ).toHaveLength(1);
    expect(
      findInlineUseQueryKeys('useQuery({ queryKey: ["widgets"], queryFn })'),
    ).toBe(1);
    expect(
      findClientStringifiedBody(
        'client("/api/x", { method: "POST", body: JSON.stringify(payload) })',
      ),
    ).toHaveLength(1);
    expect(
      findSecretReadFields("export type CredView = { id: string; plaintext: string };"),
    ).toEqual(["plaintext"]);
  });
});
