import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  findDictionaryIssues,
  findUnknownSourceKeys,
  type I18nIssue,
} from "../app/src/lib/i18n/check";
import { en } from "../app/src/lib/i18n/messages/en";
import { zhCN } from "../app/src/lib/i18n/messages/zh-CN";

const ROOT = path.resolve(import.meta.dir, "..");
const APP_SRC = path.join(ROOT, "app/src");
const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx"]);

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const stats = statSync(full);
    if (stats.isDirectory()) {
      files.push(...collectSourceFiles(full));
      continue;
    }
    if (entry.includes(".test.") || entry === "routeTree.gen.ts") continue;
    if (SOURCE_EXTENSIONS.has(path.extname(entry))) files.push(full);
  }
  return files;
}

const IMPORT_PATTERN =
  /(?:from\s+|import\s*)["'][^"']*(?:lib\/i18n|page-title)[^"']*["']/;

function main(): number {
  const issues: I18nIssue[] = [];
  issues.push(...findDictionaryIssues(zhCN, en));

  const sources = collectSourceFiles(APP_SRC)
    .map((file) => ({
      file: path.relative(ROOT, file),
      text: readFileSync(file, "utf8"),
    }))
    .filter(({ text }) => IMPORT_PATTERN.test(text));
  issues.push(...findUnknownSourceKeys(sources, zhCN));

  const zhCount = Object.keys(zhCN).length;
  const enCount = Object.keys(en).length;
  if (issues.length > 0) {
    for (const issue of issues) {
      console.error(`i18n: [${issue.kind}] ${issue.key} — ${issue.detail}`);
    }
    console.error(
      `i18n check failed: ${issues.length} issue(s) across ${zhCount} zh-CN keys / ${enCount} en keys`,
    );
    return 1;
  }
  console.log(
    `i18n check passed: ${zhCount} zh-CN keys, ${enCount} en keys, ${sources.length} source files scanned`,
  );
  return 0;
}

process.exit(main());
