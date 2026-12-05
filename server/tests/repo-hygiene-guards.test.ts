import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "../..");

/**
 * Biome 2.6 does not auto-enable React rules when root package.json omits `react`,
 * so these explicit error rules in biome.json must never be dropped or weakened.
 */
const REQUIRED_BIOME_ERROR_RULES: readonly [string, string][] = [
  ["style", "noNonNullAssertion"],
  ["style", "useTemplate"],
  ["complexity", "noUselessFragments"],
  ["security", "noDangerouslySetInnerHtml"],
  ["suspicious", "noArrayIndexKey"],
  ["correctness", "useExhaustiveDependencies"],
];

const STRAY_ROOT_SCRIPT_RE = /\.(?:[cm]?[jt]s|py|sh|ps1|bat|cmd)$/i;

export function findMissingBiomeRules(config: {
  linter?: { rules?: Record<string, Record<string, unknown>> };
}): string[] {
  const rules = config.linter?.rules ?? {};
  const missing: string[] = [];
  for (const [group, rule] of REQUIRED_BIOME_ERROR_RULES) {
    const setting = rules[group]?.[rule];
    const level =
      typeof setting === "string"
        ? setting
        : typeof setting === "object" && setting !== null && "level" in setting
          ? (setting as { level?: unknown }).level
          : undefined;
    if (level !== "error") {
      missing.push(`${group}.${rule} (expected "error", got ${String(level)})`);
    }
  }
  return missing;
}

export function findStrayRootScripts(entries: readonly string[]): string[] {
  return entries.filter((name) => STRAY_ROOT_SCRIPT_RE.test(name)).sort();
}

describe("repository hygiene and lint-config guards", () => {
  test("biome.json keeps required React, safety, and strictness rules enabled at error level", () => {
    const config = JSON.parse(
      readFileSync(path.join(ROOT, "biome.json"), "utf8"),
    ) as { linter?: { rules?: Record<string, Record<string, unknown>> } };
    expect(findMissingBiomeRules(config)).toEqual([]);
  });

  test("no stray temporary scripts left in repository root", () => {
    expect(findStrayRootScripts(readdirSync(ROOT))).toEqual([]);
  });

  test("negative calibration: catches weakened biome.json rule and stray root debug script", () => {
    expect(
      findMissingBiomeRules({
        linter: {
          rules: {
            style: { noNonNullAssertion: "warn", useTemplate: "error" },
            complexity: { noUselessFragments: "error" },
            security: { noDangerouslySetInnerHtml: "error" },
            suspicious: { noArrayIndexKey: "error" },
          },
        },
      }),
    ).toEqual([
      'style.noNonNullAssertion (expected "error", got warn)',
      'correctness.useExhaustiveDependencies (expected "error", got undefined)',
    ]);

    expect(
      findStrayRootScripts(["AGENTS.md", "package.json", "debug-repro.mjs", "tmp.py"]),
    ).toEqual(["debug-repro.mjs", "tmp.py"]);
  });
});
