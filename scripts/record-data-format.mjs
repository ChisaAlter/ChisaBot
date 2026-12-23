#!/usr/bin/env node
/**
 * Records the data format a release writes/reads into server/data-format-released.json.
 *
 * Run before tagging a release: `bun scripts/record-data-format.mjs`
 * Verify in CI/local checks: `bun scripts/record-data-format.mjs --check`
 *
 * The released record keeps the previous release in `previous` so the two-version rule
 * ("raise reads in one release, then raise writes in a later release") is enforced instead of
 * being silently overwritten by the next release.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sourcePath = join(root, "server", "src", "data-format.ts");
const releasedPath = join(root, "server", "data-format-released.json");
const packagePath = join(root, "package.json");

function readDataFormat() {
  const source = readFileSync(sourcePath, "utf8");
  const sf = ts.createSourceFile(
    sourcePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let result = null;
  const visit = (node) => {
    if (result) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "DATA_FORMAT" &&
      node.initializer
    ) {
      let init = node.initializer;
      while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init)) {
        init = init.expression;
      }
      if (ts.isObjectLiteralExpression(init)) {
        const values = {};
        for (const prop of init.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const name =
            ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name)
              ? prop.name.text
              : null;
          if (name !== "writes" && name !== "reads") continue;
          if (ts.isNumericLiteral(prop.initializer)) {
            values[name] = Number(prop.initializer.text);
          }
        }
        if (
          typeof values.writes === "number" &&
          typeof values.reads === "number"
        ) {
          result = { writes: values.writes, reads: values.reads };
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (!result) {
    console.error(
      "record-data-format: could not find DATA_FORMAT = { writes, reads } in server/src/data-format.ts",
    );
    process.exit(1);
  }
  return result;
}

function validateRecord(record) {
  const errors = [];
  const checkPair = (label, writes, reads) => {
    if (!Number.isSafeInteger(writes) || writes < 1) {
      errors.push(`${label} writes must be a positive integer`);
    }
    if (!Number.isSafeInteger(reads) || reads < 1) {
      errors.push(`${label} reads must be a positive integer`);
    }
    if (
      Number.isSafeInteger(writes) &&
      Number.isSafeInteger(reads) &&
      reads < writes
    ) {
      errors.push(`${label} reads (${reads}) must be >= writes (${writes})`);
    }
  };
  checkPair("current", record.writes, record.reads);
  if (record.previous) {
    checkPair("previous", record.previous.writes, record.previous.reads);
    if (record.previous.version === record.version) {
      errors.push("previous release version must differ from current version");
    }
    if (record.writes < record.previous.writes) {
      errors.push(
        `writes must not decrease (previous ${record.previous.writes}, current ${record.writes})`,
      );
    }
    if (record.reads < record.previous.reads) {
      errors.push(
        `reads must not decrease (previous ${record.previous.reads}, current ${record.reads})`,
      );
    }
    if (
      record.writes > record.previous.writes &&
      record.previous.reads < record.writes
    ) {
      errors.push(
        `two-version rule violated: previous release ${record.previous.version} reads ${record.previous.reads}, but current writes ${record.writes}; raise reads in a prior release first`,
      );
    }
  } else if (record.writes > 1 || record.reads > 1) {
    errors.push(
      "previous release record is required once writes or reads exceed 1",
    );
  }
  return errors;
}

function readReleasedRecord() {
  try {
    return JSON.parse(readFileSync(releasedPath, "utf8"));
  } catch {
    return null;
  }
}

const { writes, reads } = readDataFormat();
const version = JSON.parse(readFileSync(packagePath, "utf8")).version;
const current = { version, writes, reads };

if (process.argv.includes("--check")) {
  const released = readReleasedRecord();
  if (!released) {
    console.error(
      "record-data-format: server/data-format-released.json is missing; run `bun scripts/record-data-format.mjs`",
    );
    process.exit(1);
  }
  const errors = validateRecord(released);
  if (
    released.version !== version ||
    released.writes !== writes ||
    released.reads !== reads
  ) {
    errors.push(
      `released record ${JSON.stringify(released)} does not match current ${JSON.stringify(current)}. Run \`bun scripts/record-data-format.mjs\` before releasing.`,
    );
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`record-data-format: ${error}`);
    process.exit(1);
  }
  console.log(
    `record-data-format: ok (${version}, writes=${writes}, reads=${reads}${
      released.previous
        ? `, previous=${released.previous.version} writes=${released.previous.writes} reads=${released.previous.reads}`
        : ""
    })`,
  );
  process.exit(0);
}

const existing = readReleasedRecord();
let next;
if (existing) {
  const existingErrors = validateRecord(existing);
  if (existingErrors.length > 0) {
    for (const error of existingErrors) {
      console.error(`record-data-format: existing record: ${error}`);
    }
    process.exit(1);
  }
  if (
    existing.version === version &&
    existing.writes === writes &&
    existing.reads === reads
  ) {
    console.log(
      `record-data-format: already recorded (${version}, writes=${writes}, reads=${reads})`,
    );
    process.exit(0);
  }
  if (existing.version === version) {
    console.error(
      `record-data-format: DATA_FORMAT changed without bumping package.json version (${version}); bump the version before recording so the previous release stays in the record`,
    );
    process.exit(1);
  }
  next = {
    version,
    writes,
    reads,
    previous: {
      version: existing.version,
      writes: existing.writes,
      reads: existing.reads,
    },
  };
} else {
  next = current;
}

const errors = validateRecord(next);
if (errors.length > 0) {
  for (const error of errors) console.error(`record-data-format: ${error}`);
  process.exit(1);
}

writeFileSync(releasedPath, `${JSON.stringify(next, null, 2)}\n`);
console.log(
  `record-data-format: wrote ${releasedPath} (${version}, writes=${writes}, reads=${reads}${
    next.previous
      ? `, previous=${next.previous.version} writes=${next.previous.writes} reads=${next.previous.reads}`
      : ""
  })`,
);
