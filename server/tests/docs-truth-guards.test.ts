import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { SERVER_TEST_QUARANTINE } from "../../scripts/test-quarantine";

const ROOT = path.join(import.meta.dir, "../..");

test("package.json fast gate (bun run check) wires check:guards including cross-surface and formal guards", () => {
  const pkg = JSON.parse(
    readFileSync(path.join(ROOT, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  expect(pkg.scripts?.check).toContain("check:guards");
  expect(pkg.scripts?.["check:guards"]).toContain(
    "server/tests/no-cross-surface-imports.test.ts",
  );
  expect(pkg.scripts?.["check:guards"]).toContain(
    "server/tests/formal-verification-guards.test.ts",
  );
});

test("CI 门禁步骤中引用的守卫测试路径在仓库中全部真实存在", () => {
  const ci = readFileSync(
    path.join(ROOT, ".github/workflows/chisabot.yml"),
    "utf8",
  );
  const sectionStart = ci.indexOf(
    "Architecture, truth and release script guards",
  );
  expect(sectionStart).toBeGreaterThan(-1);

  const nextStep = ci.indexOf("      - name:", sectionStart + 1);
  const section = ci.slice(sectionStart, nextStep > 0 ? nextStep : undefined);
  const referencedPaths = [
    ...section.matchAll(
      /\b((?:app|server|shared|scripts|pc)\/[^\s]+\.test\.tsx?)\b/g,
    ),
  ].flatMap((match) => (match[1] ? [match[1]] : []));

  expect(referencedPaths.length).toBeGreaterThanOrEqual(12);
  const missing = referencedPaths.filter(
    (rel) => !existsSync(path.join(ROOT, rel)),
  );
  expect(missing).toEqual([]);
});

test("scripts/test-quarantine.ts 不得积压未清零的隔离测试", () => {
  expect(Object.keys(SERVER_TEST_QUARANTINE)).toEqual([]);
});

test("环境变量文档与 config.ts 真实默认值保持一致（防 docs 与代码再次漂移）", () => {
  const configSrc = readFileSync(
    path.join(ROOT, "server/src/config.ts"),
    "utf8",
  );
  // config.ts 中 accountsUi 实际规则是：`!["0", "false"].includes(...)`，即默认开启
  expect(configSrc).toContain('accountsUi: !["0", "false"].includes(');

  const staleAccountsDocs = [
    "docs/accounts.md",
    "docs/friend-deploy.md",
    "docs/features.md",
    "docs/configuration.md",
    "docs/architecture.md",
    "docs/settings-ia.md",
    "deploy/friend.env.example",
  ];
  for (const rel of staleAccountsDocs) {
    const abs = path.join(ROOT, rel);
    if (!existsSync(abs)) continue;
    const content = readFileSync(abs, "utf8");
    expect(content).not.toMatch(
      /CHISABOT_ACCOUNTS_UI=1[^。\n]*(?:才显示|打开入口|默认关闭)/,
    );
    expect(content).not.toMatch(
      /默认关闭.*CHISABOT_ACCOUNTS_UI|CHISABOT_ACCOUNTS_UI.*（默认关闭）/,
    );
  }
});
