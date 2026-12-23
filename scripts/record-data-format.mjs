#!/usr/bin/env node
/**
 * Records the data format a release writes/reads into server/data-format-released.json.
 *
 * Run before tagging a release: `bun scripts/record-data-format.mjs`
 * Verify in CI/local checks: `bun scripts/record-data-format.mjs --check`
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "server", "src", "data-format.ts");
const releasedPath = join(root, "server", "data-format-released.json");
const packagePath = join(root, "package.json");

const source = readFileSync(sourcePath, "utf8");
const match = source.match(
  /export const DATA_FORMAT = \{\s*writes:\s*(\d+),\s*reads:\s*(\d+)\s*\} as const;/,
);
if (!match) {
  console.error(
    "record-data-format: could not find DATA_FORMAT = { writes, reads } in server/src/data-format.ts",
  );
  process.exit(1);
}
const writes = Number(match[1]);
const reads = Number(match[2]);
const version = JSON.parse(readFileSync(packagePath, "utf8")).version;
const record = { version, writes, reads };
const serialized = `${JSON.stringify(record, null, 2)}\n`;

if (process.argv.includes("--check")) {
  let current;
  try {
    current = JSON.parse(readFileSync(releasedPath, "utf8"));
  } catch {
    console.error(
      "record-data-format: server/data-format-released.json is missing; run `bun scripts/record-data-format.mjs`",
    );
    process.exit(1);
  }
  if (
    current.version !== version ||
    current.writes !== writes ||
    current.reads !== reads
  ) {
    console.error(
      `record-data-format: released record ${JSON.stringify(current)} does not match current ${JSON.stringify(record)}. Run \`bun scripts/record-data-format.mjs\` before releasing.`,
    );
    process.exit(1);
  }
  console.log(`record-data-format: ok (${version}, writes=${writes}, reads=${reads})`);
  process.exit(0);
}

writeFileSync(releasedPath, serialized);
console.log(`record-data-format: wrote ${releasedPath} (${version}, writes=${writes}, reads=${reads})`);
