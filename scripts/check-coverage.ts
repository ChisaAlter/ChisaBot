import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");

const APP_CORE_TESTS = [
  "app/tests/queue-dock.test.tsx",
  "app/tests/inbox-fallback-persistence.test.ts",
  "app/tests/retest3-fixes.test.tsx",
  "app/tests/interrupt-client-fixes.test.tsx",
  "app/tests/review-client-fixes.test.tsx",
  "app/tests/chat-core-bugfixes.test.tsx",
  "app/tests/retest2-fixes.test.tsx",
  "app/tests/retest-interrupt-fixes.test.tsx",
  "app/tests/turn-handoff-ux.test.tsx",
];

const SERVER_CORE_TESTS = [
  "server/tests/thread-inbox-queue.test.ts",
  "server/tests/inbox-contract.test.ts",
  "server/tests/interrupt-inbox-regressions.test.ts",
  "server/tests/api-version-negotiation.test.ts",
];

const FILE_THRESHOLDS: ReadonlyArray<{ suffix: string; minLines: number }> = [
  { suffix: "shared/inbox.ts", minLines: 80 },
  { suffix: "app/src/lib/conversations/thread-inbox.ts", minLines: 60 },
  { suffix: "server/src/thread-inbox.ts", minLines: 50 },
  { suffix: "server/src/local-conversations/inbox-routes.ts", minLines: 40 },
];

const OVERALL_MIN_LINES = 20;

type CoverageSummary = {
  lh: number;
  lf: number;
};

function runCoverage(
  label: string,
  args: string[],
  coverageDir: string,
): void {
  const result = spawnSync(
    process.execPath,
    [
      "test",
      "--timeout",
      "60000",
      "--coverage",
      "--coverage-reporter=lcov",
      "--coverage-dir",
      coverageDir,
      ...args,
    ],
    { cwd: ROOT, stdio: "inherit", env: process.env },
  );
  if (result.status !== 0) {
    console.error(`Coverage run failed for ${label} (exit ${result.status ?? 1}).`);
    process.exit(result.status ?? 1);
  }
}

function parseLcov(file: string): Map<string, CoverageSummary> {
  const out = new Map<string, CoverageSummary>();
  if (!existsSync(file)) return out;
  const text = readFileSync(file, "utf8");
  for (const block of text.split("end_of_record")) {
    const sf = /SF:(.*)/.exec(block)?.[1];
    if (!sf) continue;
    const normalized = sf.split("\\").join("/");
    const lf = Number(/LF:(\d+)/.exec(block)?.[1] ?? 0);
    const lh = Number(/LH:(\d+)/.exec(block)?.[1] ?? 0);
    const prev = out.get(normalized);
    out.set(normalized, {
      lf: (prev?.lf ?? 0) + lf,
      lh: (prev?.lh ?? 0) + lh,
    });
  }
  return out;
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "chisabot-coverage-"));
const appDir = path.join(tempRoot, "app");
const serverDir = path.join(tempRoot, "server");

try {
  runCoverage(
    "app core",
    ["--preload", "./app/tests/preload-dom.ts", ...APP_CORE_TESTS],
    appDir,
  );
  runCoverage("server core", SERVER_CORE_TESTS, serverDir);

  const merged = new Map<string, CoverageSummary>();
  for (const dir of [appDir, serverDir]) {
    for (const [file, summary] of parseLcov(path.join(dir, "lcov.info"))) {
      const prev = merged.get(file);
      merged.set(file, {
        lf: (prev?.lf ?? 0) + summary.lf,
        lh: (prev?.lh ?? 0) + summary.lh,
      });
    }
  }

  let totalLh = 0;
  let totalLf = 0;
  for (const summary of merged.values()) {
    totalLh += summary.lh;
    totalLf += summary.lf;
  }
  const overall = totalLf > 0 ? (100 * totalLh) / totalLf : 0;
  const failures: string[] = [];

  for (const { suffix, minLines } of FILE_THRESHOLDS) {
    const entry = [...merged.entries()].find(([file]) =>
      file.endsWith(suffix),
    );
    if (!entry) {
      failures.push(`${suffix}: no coverage data (expected >= ${minLines}% lines)`);
      continue;
    }
    const [file, summary] = entry;
    const pct = summary.lf > 0 ? (100 * summary.lh) / summary.lf : 0;
    console.log(
      `coverage ${file}: ${pct.toFixed(1)}% lines (${summary.lh}/${summary.lf}, min ${minLines}%)`,
    );
    if (pct < minLines) {
      failures.push(
        `${suffix}: ${pct.toFixed(1)}% lines is below threshold ${minLines}%`,
      );
    }
  }
  console.log(
    `coverage overall: ${overall.toFixed(1)}% lines (${totalLh}/${totalLf}, min ${OVERALL_MIN_LINES}%)`,
  );
  if (overall < OVERALL_MIN_LINES) {
    failures.push(
      `overall: ${overall.toFixed(1)}% lines is below threshold ${OVERALL_MIN_LINES}%`,
    );
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`::error::coverage: ${failure}`);
    process.exit(1);
  }
  console.log("OK: coverage gate passed.");
} finally {
  rmSync(tempRoot, { recursive: true, force: true });
}
