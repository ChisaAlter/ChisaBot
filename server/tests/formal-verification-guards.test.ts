import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { exploreModel } from "../../shared/verification/model-checker";

const ROOT = path.resolve(import.meta.dir, "../..");

/**
 * Legacy formal tests that predated the `numRuns >= 300` rule.
 * Shrink-only floor: existing files cannot lower their `numRuns`, and any new
 * `formal-*.test.ts` file must run `fast-check` with `numRuns >= 300`.
 */
const LEGACY_MIN_NUM_RUNS: Record<string, number> = {
  "server/tests/formal-browser-companion.test.ts": 200,
  "server/tests/formal-computer-takeover.test.ts": 100,
  "server/tests/formal-local-event-retention.test.ts": 100,
  "server/tests/formal-memory-visibility.test.ts": 40,
  "server/tests/formal-quota-keypool.test.ts": 200,
};

function discoverFormalTests(): string[] {
  const dirs = ["server/tests", "app/tests"];
  const found: string[] = [];
  for (const dir of dirs) {
    for (const name of readdirSync(path.join(ROOT, dir))) {
      if (
        /^formal-.*\.test\.ts$/.test(name) &&
        name !== "formal-verification-guards.test.ts"
      ) {
        found.push(`${dir}/${name}`);
      }
    }
  }
  return found.sort();
}

export function auditFormalTestSource(
  rel: string,
  source: string,
): { violations: string[] } {
  const violations: string[] = [];
  const exploreCalls = [...source.matchAll(/\bexploreModel\s*\(/g)].length;
  const failedInvariantChecks = [...source.matchAll(/\bfailedInvariant\b/g)]
    .length;
  const okFalseChecks = [
    ...source.matchAll(/\.ok\s*\)\s*\.toBe\(\s*false\s*\)|\.ok\s*===\s*false/g),
  ].length;
  const distinctTargets = new Set<string>();
  for (const m of source.matchAll(
    /failedInvariant\s*\)\s*\.toBe\(\s*["']([^"']+)["']\s*,?\s*\)/g,
  )) {
    if (m[1]) distinctTargets.add(m[1]);
  }
  for (const m of source.matchAll(
    /\[([\s\S]*?)\]\s*\)\s*\.toContain\(\s*[^)]*failedInvariant\s*,?\s*\)/g,
  )) {
    for (const s of (m[1] ?? "").matchAll(/["']([^"']+)["']/g)) {
      if (s[1]) distinctTargets.add(s[1]);
    }
  }

  if (exploreCalls < 2) {
    violations.push(
      `${rel}: must inject and kill >= 2 faulty mutants via exploreModel() (found ${exploreCalls})`,
    );
  }
  if (failedInvariantChecks < 2) {
    violations.push(
      `${rel}: must assert counterexample.failedInvariant for >= 2 mutants (found ${failedInvariantChecks})`,
    );
  }
  if (distinctTargets.size < 2) {
    violations.push(
      `${rel}: must kill >= 2 distinct named invariants (found ${distinctTargets.size}: ${[...distinctTargets].join(", ")})`,
    );
  }
  if (okFalseChecks < 2) {
    violations.push(
      `${rel}: must assert result.ok === false for >= 2 mutants (found ${okFalseChecks})`,
    );
  }

  const numRunsFloor = LEGACY_MIN_NUM_RUNS[rel] ?? 300;
  for (const match of source.matchAll(/\bnumRuns\s*:\s*(\d+)/g)) {
    const value = Number(match[1]);
    if (value < numRunsFloor) {
      violations.push(
        `${rel}: fast-check numRuns=${value} is below required minimum ${numRunsFloor}`,
      );
    }
  }

  return { violations };
}

describe("formal verification contract guards", () => {
  test("every formal-*.test.ts satisfies double-mutant-kill and fast-check numRuns contracts", () => {
    const files = discoverFormalTests();
    expect(files.length).toBeGreaterThanOrEqual(9);

    const violations = files.flatMap(
      (rel) =>
        auditFormalTestSource(rel, readFileSync(path.join(ROOT, rel), "utf8"))
          .violations,
    );
    expect(violations).toEqual([]);
  });

  test("CI executes all formal-*.test.ts dynamically via bun run test:formal (no manual drift)", () => {
    const ci = readFileSync(
      path.join(ROOT, ".github/workflows/chisabot.yml"),
      "utf8",
    );
    expect(ci).toContain("bun run test:formal");
  });

  test("negative calibration: catches missing second mutant kill, duplicate invariant target, or lowered numRuns", () => {
    const weak = auditFormalTestSource(
      "server/tests/formal-new-machine.test.ts",
      `
      const r1 = exploreModel(faulty1);
      expect(r1.ok).toBe(false);
      expect(r1.counterexample?.failedInvariant).toBe("inv1");
      const r2 = exploreModel(faulty2);
      expect(r2.ok).toBe(false);
      expect(r2.counterexample?.failedInvariant).toBe("inv1");
      fc.assert(prop, { numRuns: 50 });
      `,
    );
    expect(weak.violations).toHaveLength(2);
    expect(
      weak.violations.some((v) => v.includes("distinct named invariants")),
    ).toBe(true);
    expect(weak.violations.some((v) => v.includes("numRuns=50"))).toBe(true);

    const singleMutant = auditFormalTestSource(
      "server/tests/formal-single.test.ts",
      `
      const r = exploreModel(faulty1);
      expect(r.ok).toBe(false);
      expect(r.counterexample?.failedInvariant).toBe("inv1");
      `,
    );
    expect(singleMutant.violations).toHaveLength(4);
  });

  test("exploreModel reports deadTransitions for unexercised model branches", () => {
    const res = exploreModel({
      name: "dead-branch-check",
      initial: () => ({ n: 0 }),
      canonicalize: (s) => String(s.n),
      transitions: [
        { name: "inc", guard: (s) => s.n < 2, apply: (s) => ({ n: s.n + 1 }) },
        { name: "neverFires", guard: () => false, apply: (s) => s },
      ],
      invariants: [{ name: "bounded", check: (s) => s.n <= 2 }],
      isTerminal: (s) => s.n === 2,
    });
    expect(res.ok).toBe(true);
    expect(res.firedTransitions.inc).toBe(2);
    expect(res.deadTransitions).toEqual(["neverFires"]);
  });
});
