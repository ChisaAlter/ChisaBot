import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const TESTS_DIR = path.join(ROOT, "server", "tests");

if (!existsSync(TESTS_DIR)) {
  console.error("Server tests directory not found: server/tests");
  process.exit(1);
}

function collectNonFormalTests(dirAbs: string): string[] {
  const out: string[] = [];
  const stack = [dirAbs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (
        entry.isFile() &&
        entry.name.endsWith(".test.ts") &&
        !entry.name.startsWith("formal-")
      ) {
        out.push(path.relative(ROOT, full).split(path.sep).join("/"));
      }
    }
  }
  return out.sort();
}

const files = collectNonFormalTests(TESTS_DIR);

if (files.length === 0) {
  console.error(
    "No non-formal server test files found under server/tests (excluding formal-*.test.ts).",
  );
  process.exit(1);
}

console.log(
  `Running ${files.length} non-formal server test suite(s) (formal-*.test.ts excluded; run \`bun run test:formal\` or \`bun run check:full\` to include formal verification).`,
);

const extraArgs = process.argv.slice(2);
const result = Bun.spawnSync(
  ["bun", "test", "--timeout", "60000", ...extraArgs, ...files],
  {
    cwd: ROOT,
    stdio: ["inherit", "inherit", "inherit"],
  },
);

if (result.exitCode !== 0) {
  process.exit(result.exitCode ?? 1);
}
