import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { stripCommentsAndStrings } from "../../shared/guard-lexer";

const ROOT = path.join(import.meta.dir, "../..");

export const VM_SLICE_ALLOWLIST = new Set([
  "login.check.js",
  "recovery.check.js",
  "voice-audio.check.js",
]);

export const FILE_LINE_LIMITS: Record<string, number> = {
  "server/src/workers/service.ts": 950,
  "server/tests/bg-loops-io-perf.test.ts": 1100,
  "app/src/components/rich-previews/pdf-preview.tsx": 380,
};

function collectFiles(
  dir: string,
  predicate: (name: string) => boolean,
): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return collectFiles(full, predicate);
    return predicate(name) ? [full] : [];
  });
}

export function findVmSliceViolations(
  files: readonly { rel: string; source: string }[],
): { extra: string[]; stale: string[] } {
  const vmMatched = new Set<string>();
  for (const file of files) {
    if (/\bvm\.runInNewContext\b/.test(stripCommentsAndStrings(file.source))) {
      vmMatched.add(file.rel);
    }
  }
  const extra = [...vmMatched]
    .filter((rel) => !VM_SLICE_ALLOWLIST.has(rel))
    .sort();
  const stale = [...VM_SLICE_ALLOWLIST]
    .filter((rel) => !vmMatched.has(rel))
    .sort();
  return { extra, stale };
}

export function findComposerDomHackViolations(
  files: readonly { rel: string; source: string }[],
): string[] {
  const hits: string[] = [];
  for (const file of files) {
    if (file.source.includes("data-model-picker-trigger")) {
      hits.push(`${file.rel}:data-model-picker-trigger`);
    }
    if (
      file.rel === "components/channels/composer/composer.tsx" &&
      /\bMutationObserver\b/.test(stripCommentsAndStrings(file.source))
    ) {
      hits.push(`${file.rel}:MutationObserver`);
    }
  }
  return hits;
}

export function findChannelEventOverInvalidation(source: string): string[] {
  const matches = stripCommentsAndStrings(source).match(/\bconfirmKeys\.all\b/g);
  return matches ? [...matches] : [];
}

export function findOversizedFiles(
  entries: readonly { rel: string; lines: number }[],
): string[] {
  const exceeded: string[] = [];
  for (const entry of entries) {
    const limit = FILE_LINE_LIMITS[entry.rel];
    if (limit !== undefined && entry.lines > limit) {
      exceeded.push(`${entry.rel}: ${entry.lines} > ${limit}`);
    }
  }
  return exceeded;
}

describe("maintenance & architecture hygiene guards", () => {
  test("pc/test vm.runInNewContext 白名单严格锁定，禁止新增源码切片执行并防清单腐烂", () => {
    const pcTestDir = path.join(ROOT, "pc/test");
    const files = collectFiles(pcTestDir, (name) => name.endsWith(".js")).map(
      (file) => ({
        rel: path.relative(pcTestDir, file).replaceAll("\\", "/"),
        source: readFileSync(file, "utf8"),
      }),
    );
    expect(findVmSliceViolations(files)).toEqual({ extra: [], stale: [] });
  });

  test("前端禁止重新引入 data-model-picker-trigger 与 composer.tsx MutationObserver DOM 桥接", () => {
    const appSrcDir = path.join(ROOT, "app/src");
    const files = collectFiles(
      appSrcDir,
      (name) =>
        /\.(?:tsx?|css)$/.test(name) && !/\.test\.tsx?$/.test(name),
    ).map((file) => ({
      rel: path.relative(appSrcDir, file).replaceAll("\\", "/"),
      source: readFileSync(file, "utf8"),
    }));
    expect(findComposerDomHackViolations(files)).toEqual([]);
  });

  test("use-channel-events.ts 禁止整棵失效 confirmKeys.all，须走精细失效边界", () => {
    const source = readFileSync(
      path.join(ROOT, "app/src/lib/channels/use-channel-events.ts"),
      "utf8",
    );
    expect(findChannelEventOverInvalidation(source)).toEqual([]);
  });

  test("拆分重构后的热点文件保持体积上限，防止职责重新膨胀", () => {
    const measured = Object.keys(FILE_LINE_LIMITS).map((rel) => ({
      rel,
      lines: readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/).length,
    }));
    expect(findOversizedFiles(measured)).toEqual([]);
  });

  test("负向校验：四项门禁均可准确拦截违例", () => {
    expect(
      findVmSliceViolations([
        { rel: "login.check.js", source: "vm.runInNewContext('a', {});" },
        { rel: "recovery.check.js", source: "vm.runInNewContext('b', {});" },
        { rel: "voice-audio.check.js", source: "vm.runInNewContext('c', {});" },
        { rel: "new-slice.check.js", source: "vm.runInNewContext('x', {});" },
      ]),
    ).toEqual({ extra: ["new-slice.check.js"], stale: [] });

    expect(
      findVmSliceViolations([
        { rel: "login.check.js", source: "vm.runInNewContext('a', {});" },
        { rel: "recovery.check.js", source: "vm.runInNewContext('b', {});" },
      ]),
    ).toEqual({ extra: [], stale: ["voice-audio.check.js"] });

    expect(
      findComposerDomHackViolations([
        {
          rel: "components/agents/model-picker.tsx",
          source: '<button data-model-picker-trigger="true" />',
        },
        {
          rel: "components/channels/composer/composer.tsx",
          source: "const obs = new MutationObserver(() => {});",
        },
      ]),
    ).toEqual([
      "components/agents/model-picker.tsx:data-model-picker-trigger",
      "components/channels/composer/composer.tsx:MutationObserver",
    ]);

    expect(
      findChannelEventOverInvalidation(
        "void queryClient.invalidateQueries({ queryKey: confirmKeys.all });",
      ),
    ).toEqual(["confirmKeys.all"]);

    expect(
      findOversizedFiles([
        { rel: "server/src/workers/service.ts", lines: 951 },
      ]),
    ).toEqual(["server/src/workers/service.ts: 951 > 950"]);
  });
});
