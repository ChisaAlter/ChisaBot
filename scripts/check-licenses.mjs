#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const errors = [];
const warnings = [];

function read(path) {
  try {
    return readFileSync(join(root, path), "utf8");
  } catch {
    return "";
  }
}

for (const file of ["LICENSE", "NOTICE", "docs/THIRD_PARTY_NOTICES.md", "docs/platform-licensing.md"]) {
  if (!existsSync(join(root, file))) errors.push(`missing required file: ${file}`);
}

const notices = read("docs/THIRD_PARTY_NOTICES.md");
const required = [
  "MPL-2.0",
  "LibreOffice",
  "@deepseek-ai/dsh",
  "steel-browser",
  "Chrome DevTools",
  "DS-Bot",
  "T3 Code",
  "LoopForge",
  "DoroBot",
  "@json-render",
  "streamdown",
  "drizzle-orm",
  "@electric-sql/pglite",
  "playwright-core",
  "sharp",
  "Electron",
  "Chromium",
  "Playwright",
];
for (const token of required) {
  if (!notices.includes(token)) errors.push(`THIRD_PARTY_NOTICES.md missing attribution: ${token}`);
}

const notice = read("NOTICE");
for (const token of ["MPL-2.0", "LibreOffice", "MIT License"]) {
  if (!notice.includes(token)) errors.push(`NOTICE missing: ${token}`);
}

const manifests = [
  "package.json",
  "app/package.json",
  "server/package.json",
  "agent-computer/package.json",
  "pc/package.json",
  "runtime/dsh/package.json",
  "browser-extension/package.json",
];
const disallowed = /(^|\s)(A?GPL|SSPL|EUPL|CPAL)/i;
for (const manifest of manifests) {
  let pkg;
  try {
    pkg = JSON.parse(read(manifest));
  } catch {
    continue;
  }
  for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
    if (disallowed.test(String(version))) {
      errors.push(`${manifest}: disallowed license expression for ${name}: ${version}`);
    }
  }
}

if (warnings.length) for (const w of warnings) console.warn(`warning: ${w}`);
if (errors.length) {
  for (const e of errors) console.error(`error: ${e}`);
  process.exit(1);
}
console.log("License notices and declarations check passed.");
