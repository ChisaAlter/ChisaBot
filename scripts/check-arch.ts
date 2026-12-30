import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as csstree from "css-tree";
import ts from "typescript";
import { IM_PLATFORMS } from "../shared/im";
import { collectRepoViolations } from "./check-docs-config";
import { LEGACY_TASK_CLASSES } from "./legacy-task-classes";

const ROOT = path.resolve(import.meta.dir, "..");
const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".git",
  "target",
  "build",
  "build-stage",
  "out",
  "release",
  "web-bundle",
]);
const SQL_KEYWORDS = ["CREATE TABLE", "SELECT ", "UPDATE "] as const;

export type Violation = { rule: string; file: string; line?: number; message: string };
type ImportRef = {
  specifier: string;
  resolved: string | null;
  line: number;
  isTypeOnly: boolean;
  dynamic: boolean;
};
const violations: Violation[] = [];

const BANNED_RUNTIME_CAP_PROPS = new Set([
  "executionSettled",
  "acknowledgesStop",
  "pushMidTurn",
  "updateMidTurnQueue",
  "inspectExecutionPhase",
]);

const EXPLICIT_PURE_KERNELS = new Set([
  "server/src/conversations/dsh-settlement-kernel.ts",
  "server/src/agents/core-switching-state.ts",
]);

const BANNED_PURE_KERNEL_GLOBALS = new Set([
  "process",
  "console",
  "fetch",
  "Bun",
  "Deno",
  "globalThis",
  "window",
  "document",
  "setTimeout",
  "setInterval",
]);

const toPosix = (p: string): string => p.split(path.sep).join("/");
const relPath = (abs: string): string => toPosix(path.relative(ROOT, abs));
const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const isTextNode = (
  n: ts.Node,
): n is
  | ts.StringLiteralLike
  | ts.TemplateHead
  | ts.TemplateMiddle
  | ts.TemplateTail =>
  ts.isStringLiteralLike(n) ||
  ts.isTemplateHead(n) ||
  ts.isTemplateMiddle(n) ||
  ts.isTemplateTail(n);
const addViolation = (
  rule: string,
  file: string,
  message: string,
  line?: number,
) => {
  violations.push({ rule, file, line, message });
};

function collectFiles(
  dirAbs: string,
  filter: (name: string) => boolean,
): string[] {
  if (!existsSync(dirAbs)) return [];
  const out: string[] = [];
  const stack = [dirAbs];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(full);
      } else if (entry.isFile() && filter(entry.name)) out.push(full);
    }
  }
  return out.sort();
}

function parseSource(absFile: string): { text: string; sf: ts.SourceFile } {
  const text = readFileSync(absFile, "utf8");
  const kind = absFile.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  return {
    text,
    sf: ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true, kind),
  };
}

function extractImports(absFile: string, sf: ts.SourceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  const dir = path.dirname(absFile);
  const record = (specifier: string, node: ts.Node, isTypeOnly: boolean) => {
    const resolved = specifier.startsWith(".")
      ? toPosix(path.relative(ROOT, path.resolve(dir, specifier)))
      : null;
    refs.push({
      specifier, resolved, line: lineOf(sf, node), isTypeOnly,
      dynamic: ts.isCallExpression(node.parent) &&
        node.parent.expression.kind === ts.SyntaxKind.ImportKeyword,
    });
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      const named =
        clause &&
        !clause.name &&
        clause.namedBindings &&
        ts.isNamedImports(clause.namedBindings)
          ? clause.namedBindings
          : null;
      const namedOnly =
        named !== null &&
        named.elements.length > 0 &&
        named.elements.every((el) => el.isTypeOnly);
      record(
        node.moduleSpecifier.text,
        node.moduleSpecifier,
        Boolean(clause?.isTypeOnly) || namedOnly,
      );
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const named =
        node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause
          : null;
      const namedOnly =
        named !== null &&
        named.elements.length > 0 &&
        named.elements.every((el) => el.isTypeOnly);
      record(
        node.moduleSpecifier.text,
        node.moduleSpecifier,
        Boolean(node.isTypeOnly) || namedOnly,
      );
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const first = node.arguments[0];
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isReq =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDyn || isReq) && first && ts.isStringLiteralLike(first))
        record(first.text, first, false);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      record(node.argument.literal.text, node.argument.literal, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

function pointsIntoArea(ref: ImportRef, area: "app" | "server"): boolean {
  if (ref.resolved)
    return ref.resolved === area || ref.resolved.startsWith(`${area}/`);
  const spec = toPosix(ref.specifier);
  return (
    spec === area || spec.startsWith(`${area}/`) || spec.startsWith(`@${area}/`)
  );
}

export function staticCycles(graph: ReadonlyMap<string, readonly string[]>): string[][] {
  const done = new Set<string>();
  const stack: string[] = [];
  const active = new Map<string, number>();
  const cycles: string[][] = [];
  function visit(file: string) {
    if (done.has(file)) return;
    const start = active.get(file);
    if (start !== undefined) {
      cycles.push([...stack.slice(start), file]);
      return;
    }
    active.set(file, stack.length);
    stack.push(file);
    for (const child of graph.get(file) ?? []) visit(child);
    stack.pop();
    active.delete(file);
    done.add(file);
  }
  for (const file of graph.keys()) visit(file);
  return cycles;
}

export type ImportRefLike = Pick<
  ImportRef,
  "specifier" | "resolved" | "line" | "isTypeOnly" | "dynamic"
>;

/**
 * Rule 1 cycle detection over one source area. Type-only imports are erased at
 * runtime and do not create a module cycle; dynamic imports do (they still
 * evaluate the target module), so both static and dynamic edges are included.
 */
export function findImportCycleViolations(
  area: "app/src" | "server/src" | "shared",
  entries: ReadonlyArray<{ rel: string; refs: readonly ImportRefLike[] }>,
): Violation[] {
  const names = new Set(entries.map((entry) => entry.rel));
  const graph = new Map<string, string[]>();
  for (const { rel, refs } of entries) {
    const edges: string[] = [];
    graph.set(rel, edges);
    for (const ref of refs) {
      if (ref.isTypeOnly) continue;
      const target = resolveModuleTarget(area, ref);
      if (!target) continue;
      const resolved = resolveModuleFile(target, names);
      if (resolved) edges.push(resolved);
    }
  }
  return staticCycles(graph).map((cycle) => ({
    rule: "Rule 1 (import-cycle)",
    file: cycle[0] ?? area,
    message: cycle.join(" → "),
  }));
}

function resolveModuleTarget(
  area: "app/src" | "server/src" | "shared",
  ref: ImportRefLike,
): string | null {
  if (ref.resolved) return ref.resolved;
  if (area === "app/src") return resolveAppImportTarget(ref as ImportRef);
  return null;
}

function resolveModuleFile(
  target: string,
  names: ReadonlySet<string>,
): string | null {
  const base = target.replace(/\.js$/, "");
  return [
    target,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.mts`,
    `${base}.cts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ].find((candidate) => names.has(candidate)) ?? null;
}

function checkCrossBoundaryImports(): void {
  const scopes: Array<{
    area: "app/src" | "server/src" | "shared";
    dir: string;
    banned: readonly ("app" | "server")[];
  }> = [
    { area: "app/src", dir: path.join(ROOT, "app", "src"), banned: ["server"] },
    { area: "server/src", dir: path.join(ROOT, "server", "src"), banned: ["app"] },
    { area: "shared", dir: path.join(ROOT, "shared"), banned: ["app", "server"] },
  ];
  for (const { area, dir, banned } of scopes) {
    const files = collectFiles(dir, (n) => SOURCE_EXTS.has(path.extname(n)));
    const entries: Array<{ rel: string; refs: ImportRefLike[] }> = [];
    for (const file of files) {
      const { sf } = parseSource(file);
      const rel = relPath(file);
      const refs = extractImports(file, sf);
      entries.push({ rel, refs });
      for (const ref of refs) {
        const hit = banned.find((target) => pointsIntoArea(ref, target));
        if (hit)
          addViolation(
            "Rule 1 (cross-boundary)",
            rel,
            `${area}/** must not import ${hit}/** ("${ref.specifier}")`,
            ref.line,
          );
        if (
          area === "app/src" &&
          !ref.isTypeOnly &&
          /^app\/src\/lib\/(?:.*\/)?(?:api|keys|queries|types)\.tsx?$/.test(rel)
        ) {
          const target = resolveAppImportTarget(ref);
          if (target?.startsWith("app/src/components/"))
            addViolation(
              "Rule 1 (data-layer)",
              rel,
              `View dependency: ${ref.specifier}`,
              ref.line,
            );
        }
      }
    }
    for (const violation of findImportCycleViolations(area, entries))
      addViolation(violation.rule, violation.file, violation.message, violation.line);
  }
}

export const RUNTIME_WIRING_MAX_LINES = 800;

export function findRuntimeWiringViolations(
  relFile: string,
  text: string,
  sourceFile?: ts.SourceFile,
): Violation[] {
  const sf =
    sourceFile ??
    ts.createSourceFile(
      relFile,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
  const found: Violation[] = [];
  const lines = text.split("\n").length;
  if (lines > RUNTIME_WIRING_MAX_LINES) {
    found.push({
      rule: "Rule 2 (domain-red-line)",
      file: relFile,
      message: `${relFile} has ${lines} lines (limit: ${RUNTIME_WIRING_MAX_LINES})`,
    });
  }
  const visitSql = (node: ts.Node) => {
    if (isTextNode(node)) {
      const upper = node.text.toUpperCase();
      for (const kw of SQL_KEYWORDS) {
        if (upper.includes(kw)) {
          found.push({
            rule: "Rule 2 (domain-red-line)",
            file: relFile,
            line: lineOf(sf, node),
            message: `Inline SQL literal forbidden ("${kw.trim()}")`,
          });
        }
      }
    }
    ts.forEachChild(node, visitSql);
  };
  visitSql(sf);
  return found;
}

function checkDomainRedLines(): void {
  const indexAbs = path.join(ROOT, "server", "src", "index.ts");
  if (!existsSync(indexAbs)) {
    addViolation(
      "Rule 2 (domain-red-line)",
      "server/src/index.ts",
      "server/src/index.ts must exist",
    );
  } else {
    const { text, sf } = parseSource(indexAbs);
    for (const v of findRuntimeWiringViolations("server/src/index.ts", text, sf))
      violations.push(v);
  }

  const runtimeDir = path.join(ROOT, "server", "src", "runtime");
  if (existsSync(runtimeDir)) {
    for (const file of collectFiles(runtimeDir, (n) => n.endsWith(".ts"))) {
      const { text, sf } = parseSource(file);
      for (const v of findRuntimeWiringViolations(relPath(file), text, sf))
        violations.push(v);
    }
  }

  const storeDir = path.join(ROOT, "server", "src", "plugins", "store");
  for (const name of ["grant-store.ts", "policy-store.ts", "audit-store.ts"]) {
    const abs = path.join(storeDir, name);
    if (!existsSync(abs))
      addViolation(
        "Rule 2 (plugin-store-layers)",
        relPath(abs),
        `Missing required layer file: ${name}`,
      );
  }
  const layerRules: Array<[string, readonly string[]]> = [
    ["audit-store.ts", ["grant-store", "policy-store"]],
    ["grant-store.ts", ["policy-store"]],
  ];
  for (const [fromName, forbidden] of layerRules) {
    const abs = path.join(storeDir, fromName);
    if (!existsSync(abs)) continue;
    const { sf } = parseSource(abs);
    for (const ref of extractImports(abs, sf)) {
      const target = (ref.resolved ?? ref.specifier).replace(/\.tsx?$/, "");
      for (const banned of forbidden) {
        if (target.endsWith(`/${banned}`) || target === banned) {
          addViolation(
            "Rule 2 (plugin-store-layers)",
            relPath(abs),
            `${fromName} must not import ${banned} ("${ref.specifier}")`,
            ref.line,
          );
        }
      }
    }
  }
}

function collectExprStrings(
  node: ts.Node,
  bindings: ReadonlyMap<string, string[]>,
  seen: Set<string>,
): string[] {
  const parts: string[] = [];
  const walk = (n: ts.Node) => {
    if (isTextNode(n)) parts.push(n.text);
    else if (ts.isIdentifier(n) && !seen.has(n.text)) {
      const bound = bindings.get(n.text);
      if (bound) {
        seen.add(n.text);
        parts.push(...bound);
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(node);
  return parts;
}

function isSourceOrCssPath(fragments: readonly string[]): string | null {
  for (const raw of [...fragments, fragments.map(toPosix).join("/")]) {
    const norm = toPosix(raw).toLowerCase();
    if (norm.includes(".css")) return ".css";
    if (
      norm === "src" ||
      norm.startsWith("src/") ||
      norm.endsWith("/src") ||
      norm.includes("/src/")
    )
      return "src/";
  }
  return null;
}

export function findSourceScanningTestViolations(
  rel: string,
  text: string,
): Violation[] {
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Violation[] = [];
  const bindings = new Map<string, string[]>();
  const bindVisit = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.initializer
    ) {
      const vals = collectExprStrings(n.initializer, bindings, new Set());
      if (vals.length > 0) bindings.set(n.name.text, vals);
    }
    ts.forEachChild(n, bindVisit);
  };
  bindVisit(sf);
  const callVisit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && n.arguments.length >= 1) {
      const callee = n.expression;
      const isRead =
        (ts.isIdentifier(callee) && callee.text === "readFileSync") ||
        (ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "readFileSync");
      const arg0 = n.arguments[0];
      const hit =
        isRead && arg0
          ? isSourceOrCssPath(collectExprStrings(arg0, bindings, new Set()))
          : null;
      if (hit)
        found.push({
          rule: "Rule 3 (no-patch-guard-tests)",
          file: rel,
          line: lineOf(sf, n),
          message: `Test must not use readFileSync to scan ${hit} files`,
        });
    }
    ts.forEachChild(n, callVisit);
  };
  callVisit(sf);
  return found;
}

function checkNoSourceScanningTests(): void {
  for (const root of [
    path.join(ROOT, "server", "tests"),
    path.join(ROOT, "app", "tests"),
  ]) {
    for (const file of collectFiles(root, (n) =>
      SOURCE_EXTS.has(path.extname(n)),
    )) {
      const { text } = parseSource(file);
      for (const v of findSourceScanningTestViolations(relPath(file), text))
        violations.push(v);
    }
  }
}

export function extractMarkdownLinks(
  text: string,
): Array<{ target: string; line: number }> {
  const links: Array<{ target: string; line: number }> = [];
  const lines = text.split(/\r?\n/);
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    let inCode = false;
    for (let j = 0; j < line.length; j++) {
      if (line[j] === "`") {
        inCode = !inCode;
        continue;
      }
      if (inCode || line[j] !== "]" || line[j + 1] !== "(") continue;
      let end = j + 2;
      let depth = 1;
      while (end < line.length && depth > 0) {
        if (line[end] === "(") depth++;
        else if (line[end] === ")") depth--;
        if (depth > 0) end++;
      }
      if (depth === 0) {
        const raw = line.slice(j + 2, end).trim();
        if (raw.length > 0) links.push({ target: raw, line: i + 1 });
        j = end;
      }
    }
  }
  return links;
}

export function projectDocsInLine(line: string): string[] {
  // Keep anchors in product help links. URLs to other projects have a different root.
  const local = line.replaceAll("https://github.com/ChisaAlter/ChisaBot/blob/main/", "")
    .replace(/https?:\/\/[^\s"'`]+/g, "");
  return [...local.matchAll(/\bdocs\/(?:[\w-]+\/)*[\w.-]+\.md\b(?:#[\p{L}\p{N}_-]+)?/gu)]
    .map(([name]) => name);
}

export function guideHeadings(markdown: string): Set<string> {
  const anchors = new Set<string>();
  for (const match of markdown.matchAll(/^#{1,6} +(.+)$/gm)) {
    anchors.add(match[1].trim().toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").replaceAll(" ", "-"));
  }
  return anchors;
}

/**
 * Rule 36: docs/configuration.md, .env.example and the environment keys the server reads
 * (extracted with the TypeScript AST) must agree in both directions. Prevents the doc from
 * re-acquiring phantom variables or missing keys as the code moves.
 */
function checkDocsConfigParity(): void {
  for (const violation of collectRepoViolations()) {
    violations.push({
      rule: "Rule 36 (docs-config)",
      file: violation.key.startsWith("env-example") ? ".env.example" : "docs/configuration.md",
      message: `${violation.key} — ${violation.message}`,
    });
  }
}

function checkDocsLinks(): void {
  const mdFiles = ["README.md", "AGENTS.md", "CHANGELOG.md", "DESIGN.md"]
    .map((name) => path.join(ROOT, name));
  mdFiles.push(...collectFiles(path.join(ROOT, "app/src/vendor"), (name) => name === "README.md"));
  const docsDir = path.join(ROOT, "docs");
  if (existsSync(docsDir) && statSync(docsDir).isDirectory()) {
    mdFiles.push(...collectFiles(docsDir, (n) => n.endsWith(".md")));
  }
  const guides = new Map<string, Set<string>>();
  for (const mdFile of mdFiles) {
    if (!existsSync(mdFile)) {
      addViolation("Rule 4 (docs-links)", relPath(mdFile), "Missing documentation");
      continue;
    }
    const baseDir = path.dirname(mdFile);
    const text = readFileSync(mdFile, "utf8");
    guides.set(relPath(mdFile), guideHeadings(text));
    const links = extractMarkdownLinks(text);
    if (mdFile === path.join(ROOT, "README.md")) {
      for (const [index, line] of text.split("\n").entries()) {
        for (const match of line.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["']/g)) {
          links.push({ target: match[1], line: index + 1 });
        }
      }
    }
    for (const { target, line } of links) {
      const stripped = (target.split(/\s+/)[0] ?? "").replace(/^<|>$/g, "");
      if (
        !stripped ||
        stripped.startsWith("#") ||
        /^(https?:|mailto:|tel:|data:)/i.test(stripped)
      )
        continue;
      const cleanPath = stripped.split("#")[0]?.split("?")[0] ?? "";
      if (!cleanPath) continue;
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch { /* ignore: malformed percent-encoding falls back to the raw path */ }
      const resolved = decoded.startsWith("/")
        ? path.join(ROOT, decoded.slice(1))
        : path.resolve(baseDir, decoded);
      if (!existsSync(resolved))
        addViolation(
          "Rule 4 (docs-links)",
          relPath(mdFile),
          `Broken relative markdown link: "${target}"`,
          line,
        );
    }
  }
  const sources = ["app/src", "server/src", "server/scripts", "pc/src", "pc/scripts",
    "agent-computer/src", "browser-extension/src", "runtime/dsh/src", "shared", "examples",
    "scripts", "deploy", ".github/workflows"].flatMap((dir) =>
      collectFiles(path.join(ROOT, dir), (name) =>
        !name.includes(".test.") && /\.(?:[cm]?[jt]sx?|css|html|sh|py|example|ya?ml|service)$/.test(name)));
  const boardFiles = new Set(["ROADMAP.md", "BACKLOG.md"]);
  const testNames = new Set(
    ["app/tests", "server/tests", "agent-computer/tests", "browser-extension/tests", "pc/test", "scripts", "deploy"]
      .flatMap((dir) => collectFiles(path.join(ROOT, dir), (name) => name.includes(".test.")))
      .map((file) => path.basename(file)),
  );
  for (const file of [...sources, ...[".env.example", "Dockerfile", "app/vite.config.ts",
    "app/public/sw.js", "deploy/Dockerfile.zh", "server/tsconfig.json"].map((p) => path.join(ROOT, p))]) {
    const rel = relPath(file);
    const board = rel.startsWith("server/src/task-center/") ||
      rel === "app/src/components/task-center/source-settings.tsx";
    const text = readFileSync(file, "utf8");
    if (!text.includes("docs/") && !text.includes(".test.")) continue;
    for (const [index, line] of text.split("\n").entries()) {
      if (line.includes(".test.")) {
        for (const [test] of line.matchAll(/\b[\w-][\w.-]*\.test\.[cm]?[jt]sx?\b/g)) {
          if (!testNames.has(test))
            addViolation("Rule 4 (docs-links)", rel, `Missing referenced test: ${test}`, index + 1);
        }
      }
      if (!line.includes("docs/")) continue;
      for (const target of projectDocsInLine(line)) {
        const [name, section] = target.split("#");
        if (board && boardFiles.has(name.slice("docs/".length))) continue;
        if (!guides.has(name)) {
          addViolation("Rule 4 (docs-links)", rel, `Missing project guide: ${name}`, index + 1);
        } else if (section && !guides.get(name)?.has(section)) {
          addViolation("Rule 4 (docs-links)", rel, `Missing guide section: ${target}`, index + 1);
        }
      }
    }
  }
  const headings = guides.get("docs/im.md");
  for (const platform of IM_PLATFORMS) {
    if (!headings?.has(platform.docAnchor)) {
      addViolation("Rule 4 (docs-links)", "docs/im.md", `Missing IM section: ${platform.docAnchor}`);
    }
  }
}

export function findRuntimeCapabilityDuckTypingViolations(
  rel: string,
  text: string,
): Violation[] {
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      ts.isStringLiteralLike(node.left) &&
      BANNED_RUNTIME_CAP_PROPS.has(node.left.text)
    ) {
      found.push({
        rule: "Rule 5 (no-runtime-capability-duck-typing)",
        file: rel,
        line: lineOf(sf, node),
        message: `Runtime capability duck-typing ("${node.left.text}" in ...) is forbidden; use an explicit typed protocol or capability guard`,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkNoRuntimeCapabilityDuckTyping(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  for (const file of collectFiles(serverSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const { text } = parseSource(file);
    for (const v of findRuntimeCapabilityDuckTypingViolations(relPath(file), text))
      violations.push(v);
  }
}

function isPureKernelFile(rel: string): boolean {
  if (EXPLICIT_PURE_KERNELS.has(rel)) return true;
  return /^server\/src\/.*-(kernel|state-machine)\.(ts|tsx|mts|cts)$/.test(rel);
}

function isAllowedPureKernelRuntimeTarget(targetNoExt: string): boolean {
  if (targetNoExt === "shared" || targetNoExt.startsWith("shared/"))
    return true;
  if (
    targetNoExt.startsWith("server/src/db/") ||
    targetNoExt.startsWith("server/src/runtime/")
  )
    return false;
  if (EXPLICIT_PURE_KERNELS.has(`${targetNoExt}.ts`)) return true;
  return /^server\/src\/.*-(kernel|state-machine|types)$/.test(targetNoExt);
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) {
      collectBindingNames(el.name, out);
    }
  }
}

function collectLocalScopeNames(
  statements: readonly ts.Statement[],
  out: Set<string>,
): void {
  for (const stmt of statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, out);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      out.add(stmt.name.text);
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.isTypeOnly) continue;
      if (clause.name) out.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          out.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            if (!spec.isTypeOnly) out.add(spec.name.text);
          }
        }
      }
    }
  }
}

function isValueIdentifierReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node)
    return false;
  if (ts.isQualifiedName(parent) && parent.right === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (
    (ts.isMethodDeclaration(parent) ||
      ts.isPropertyDeclaration(parent) ||
      ts.isPropertySignature(parent) ||
      ts.isMethodSignature(parent) ||
      ts.isGetAccessorDeclaration(parent) ||
      ts.isSetAccessorDeclaration(parent) ||
      ts.isEnumMember(parent) ||
      ts.isJsxAttribute(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (ts.isLabeledStatement(parent) && parent.label === node) return false;
  if (
    (ts.isBreakStatement(parent) || ts.isContinueStatement(parent)) &&
    parent.label === node
  ) {
    return false;
  }
  if (
    (ts.isVariableDeclaration(parent) || ts.isParameter(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (
    ts.isBindingElement(parent) &&
    (parent.name === node || parent.propertyName === node)
  ) {
    return false;
  }
  if (
    (ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isClassExpression(parent) ||
      ts.isEnumDeclaration(parent)) &&
    parent.name === node
  ) {
    return false;
  }
  if (
    ts.isExportSpecifier(parent) &&
    parent.propertyName &&
    parent.name === node
  ) {
    return false;
  }
  return true;
}

export function findPureKernelHostGlobalViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const visit = (node: ts.Node, scope: ReadonlySet<string>): void => {
    if (
      ts.isTypeNode(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeParameterDeclaration(node) ||
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      (ts.isExportDeclaration(node) &&
        (node.isTypeOnly || Boolean(node.moduleSpecifier)))
    ) {
      return;
    }

    if (
      ts.isIdentifier(node) &&
      BANNED_PURE_KERNEL_GLOBALS.has(node.text) &&
      !scope.has(node.text) &&
      isValueIdentifierReference(node)
    ) {
      found.push({
        rule: "Rule 6 (pure-kernel-zero-io)",
        file: rel,
        line: lineOf(sf, node),
        message: `Pure kernel must not reference ambient host/IO global "${node.text}"`,
      });
      return;
    }

    let nextScope = scope;
    if (
      ts.isSourceFile(node) ||
      ts.isBlock(node) ||
      ts.isModuleBlock(node) ||
      ts.isCaseClause(node) ||
      ts.isDefaultClause(node)
    ) {
      const childScope = new Set(scope);
      collectLocalScopeNames(node.statements, childScope);
      nextScope = childScope;
    } else if (ts.isFunctionLike(node)) {
      const childScope = new Set(scope);
      if (node.name && ts.isIdentifier(node.name)) {
        childScope.add(node.name.text);
      }
      for (const param of node.parameters) {
        collectBindingNames(param.name, childScope);
      }
      nextScope = childScope;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const childScope = new Set(scope);
      collectBindingNames(node.variableDeclaration.name, childScope);
      nextScope = childScope;
    } else if (
      (ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      const childScope = new Set(scope);
      for (const decl of node.initializer.declarations) {
        collectBindingNames(decl.name, childScope);
      }
      nextScope = childScope;
    } else if (
      (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
      node.name
    ) {
      const childScope = new Set(scope);
      childScope.add(node.name.text);
      nextScope = childScope;
    }

    ts.forEachChild(node, (child) => visit(child, nextScope));
  };

  visit(sf, new Set());
  return found;
}

export function findPureKernelZeroIoViolations(
  rel: string,
  text: string,
): Violation[] {
  if (!isPureKernelFile(rel)) return [];
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Violation[] = [];
  const abs = path.join(ROOT, rel);
  for (const ref of extractImports(abs, sf)) {
    if (ref.isTypeOnly) continue;
    if (!ref.specifier.startsWith(".") || !ref.resolved) {
      found.push({
        rule: "Rule 6 (pure-kernel-zero-io)",
        file: rel,
        line: ref.line,
        message: `Pure kernel must not have non-type runtime import "${ref.specifier}" (zero node:*, DB, RxJS, or I/O dependencies allowed)`,
      });
      continue;
    }
    const targetNoExt = ref.resolved.replace(/.(tsx?|mts|cts)$/, "");
    if (!isAllowedPureKernelRuntimeTarget(targetNoExt)) {
      found.push({
        rule: "Rule 6 (pure-kernel-zero-io)",
        file: rel,
        line: ref.line,
        message: `Pure kernel must not runtime-import stateful/IO module "${ref.specifier}" (resolved: "${targetNoExt}")`,
      });
    }
  }
  found.push(...findPureKernelHostGlobalViolations(sf, rel));
  return found;
}

function checkPureKernelZeroIo(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  for (const file of collectFiles(serverSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (!isPureKernelFile(rel)) continue;
    const { text } = parseSource(file);
    for (const v of findPureKernelZeroIoViolations(rel, text))
      violations.push(v);
  }
}

function hasExportModifier(node: ts.HasModifiers): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function getPropertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  return null;
}

function findExportedLocalIdentifiers(sf: ts.SourceFile): Map<string, number> {
  const exported = new Map<string, number>();
  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt)) &&
      stmt.name &&
      hasExportModifier(stmt)
    ) {
      exported.set(stmt.name.text, lineOf(sf, stmt));
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      const names = new Set<string>();
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, names);
      }
      const line = lineOf(sf, stmt);
      for (const name of names) exported.set(name, line);
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly) continue;
        const localName = spec.propertyName?.text ?? spec.name.text;
        exported.set(localName, lineOf(sf, spec));
      }
    } else if (
      ts.isExportAssignment(stmt) &&
      !stmt.isExportEquals &&
      ts.isIdentifier(stmt.expression)
    ) {
      exported.set(stmt.expression.text, lineOf(sf, stmt));
    }
  }
  return exported;
}

function isPascalCaseComponentName(name: string): boolean {
  return (
    name !== "Route" &&
    /^[A-Z][A-Za-z0-9]*$/.test(name) &&
    /[a-z]/.test(name)
  );
}

function containsJsxNode(node: ts.Node): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isJsxElement(n) ||
      ts.isJsxSelfClosingElement(n) ||
      ts.isJsxFragment(n)
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function isReactComponentExpression(expr: ts.Expression | undefined): boolean {
  if (!expr) return false;
  if (
    ts.isParenthesizedExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  ) {
    return isReactComponentExpression(expr.expression);
  }
  if (
    ts.isArrowFunction(expr) ||
    ts.isFunctionExpression(expr) ||
    ts.isClassExpression(expr)
  ) {
    return containsJsxNode(expr);
  }
  if (ts.isCallExpression(expr)) {
    const callee = expr.expression;
    const calleeName = ts.isIdentifier(callee)
      ? callee.text
      : ts.isPropertyAccessExpression(callee)
        ? callee.name.text
        : null;
    if (
      calleeName === "memo" ||
      calleeName === "forwardRef" ||
      calleeName === "lazyPart"
    ) {
      return true;
    }
  }
  return false;
}

export function findExportedRouteComponents(
  sf: ts.SourceFile,
): Array<{ name: string; line: number }> {
  const localComponentDecls = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      stmt.name &&
      containsJsxNode(stmt)
    ) {
      localComponentDecls.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          isReactComponentExpression(decl.initializer)
        ) {
          localComponentDecls.add(decl.name.text);
        }
      }
    }
  }

  const results: Array<{ name: string; line: number }> = [];
  for (const stmt of sf.statements) {
    if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) &&
      hasExportModifier(stmt)
    ) {
      const name = stmt.name?.text ?? "default";
      if (
        name !== "Route" &&
        (isPascalCaseComponentName(name) || containsJsxNode(stmt))
      ) {
        results.push({ name, line: lineOf(sf, stmt) });
      }
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) continue;
        const name = decl.name.text;
        if (
          name !== "Route" &&
          (isPascalCaseComponentName(name) ||
            isReactComponentExpression(decl.initializer))
        ) {
          results.push({ name, line: lineOf(sf, decl) });
        }
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.isTypeOnly &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly) continue;
        const exportedName = spec.name.text;
        const localName = spec.propertyName?.text ?? exportedName;
        if (
          exportedName !== "Route" &&
          (isPascalCaseComponentName(exportedName) ||
            (!stmt.moduleSpecifier && localComponentDecls.has(localName)))
        ) {
          results.push({ name: exportedName, line: lineOf(sf, spec) });
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      if (ts.isIdentifier(stmt.expression)) {
        const name = stmt.expression.text;
        if (
          name !== "Route" &&
          (isPascalCaseComponentName(name) || localComponentDecls.has(name))
        ) {
          results.push({ name, line: lineOf(sf, stmt) });
        }
      } else if (isReactComponentExpression(stmt.expression)) {
        results.push({ name: "default", line: lineOf(sf, stmt) });
      }
    }
  }
  return results;
}

function isRouteDefinitionFile(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : null;
      if (
        calleeName === "createFileRoute" ||
        calleeName === "createRootRoute" ||
        calleeName === "createRootRouteWithContext"
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function resolveAppImportTarget(ref: ImportRef): string | null {
  if (ref.resolved) return ref.resolved;
  const spec = toPosix(ref.specifier);
  if (spec.startsWith("@/")) return `app/src/${spec.slice(2)}`;
  if (spec.startsWith("app/src/")) return spec;
  return null;
}

function matchesRouteModulePath(
  target: string,
  routeModulesNoExt: ReadonlySet<string>,
  nonRouteFilesNoExt: ReadonlySet<string>,
): boolean {
  const clean = target.replace(/\.(tsx?|mts|cts)$/, "");
  if (clean !== "app/src/routes" && !clean.startsWith("app/src/routes/")) {
    return false;
  }
  if (routeModulesNoExt.has(clean) || routeModulesNoExt.has(`${clean}/index`)) {
    return true;
  }
  if (
    nonRouteFilesNoExt.has(clean) ||
    nonRouteFilesNoExt.has(`${clean}/index`)
  ) {
    return false;
  }
  return false;
}

function checkRouteCodeSplittingGuards(): void {
  const routesDir = path.join(ROOT, "app", "src", "routes");
  const routeFiles = collectFiles(routesDir, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  );
  const routeModulesNoExt = new Set<string>();
  const nonRouteFilesNoExt = new Set<string>();

  for (const file of routeFiles) {
    const rel = relPath(file);
    const noExt = rel.replace(/\.(tsx?|mts|cts)$/, "");
    const { sf } = parseSource(file);
    const isRouteFile = isRouteDefinitionFile(sf);
    if (isRouteFile) {
      routeModulesNoExt.add(noExt);
    } else {
      nonRouteFilesNoExt.add(noExt);
    }

    const base = path.basename(file);
    if (base.startsWith("__root.")) continue;

    const reportedComponents = new Set<string>();
    const exportedLocals = findExportedLocalIdentifiers(sf);
    if (exportedLocals.size > 0) {
      const visit = (node: ts.Node) => {
        if (
          ts.isCallExpression(node) &&
          ts.isCallExpression(node.expression) &&
          node.arguments.length >= 1
        ) {
          const outerCallee = node.expression.expression;
          const isCreateFileRoute =
            (ts.isIdentifier(outerCallee) &&
              outerCallee.text === "createFileRoute") ||
            (ts.isPropertyAccessExpression(outerCallee) &&
              outerCallee.name.text === "createFileRoute");
          if (isCreateFileRoute) {
            const routeIdArg = node.expression.arguments[0];
            const routeId =
              routeIdArg && ts.isStringLiteralLike(routeIdArg)
                ? routeIdArg.text
                : null;
            if (routeId === "/" || routeId?.startsWith("/__root")) return;

            const optionsArg = node.arguments[0];
            if (optionsArg && ts.isObjectLiteralExpression(optionsArg)) {
              for (const prop of optionsArg.properties) {
                let componentIdent: string | null = null;
                if (
                  ts.isPropertyAssignment(prop) &&
                  getPropertyNameText(prop.name) === "component" &&
                  ts.isIdentifier(prop.initializer)
                ) {
                  componentIdent = prop.initializer.text;
                } else if (
                  ts.isShorthandPropertyAssignment(prop) &&
                  prop.name.text === "component"
                ) {
                  componentIdent = prop.name.text;
                }
                if (componentIdent) {
                  const exportLine = exportedLocals.get(componentIdent);
                  if (exportLine !== undefined) {
                    reportedComponents.add(componentIdent);
                    addViolation(
                      "Rule 7 (route-code-splitting)",
                      rel,
                      `Route component "${componentIdent}" must not be exported (blocks TanStack Router autoCodeSplitting); remove the export keyword or move shared UI to app/src/components/`,
                      exportLine,
                    );
                  }
                }
              }
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    if (isRouteFile) {
      for (const comp of findExportedRouteComponents(sf)) {
        if (reportedComponents.has(comp.name)) continue;
        reportedComponents.add(comp.name);
        addViolation(
          "Rule 7 (route-code-splitting)",
          rel,
          `Exported React component "${comp.name}" in non-root route file must not be exported (blocks TanStack Router autoCodeSplitting and pulls UI primitives into the entry chunk); remove the export keyword or move shared UI to app/src/components/`,
          comp.line,
        );
      }
    }
  }

  const appSrcDir = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrcDir, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (rel === "app/src/routeTree.gen.ts") continue;
    const { text } = parseSource(file);
    for (const v of findRouteModuleImportViolations(
      rel,
      text,
      routeModulesNoExt,
      nonRouteFilesNoExt,
    ))
      violations.push(v);
  }
}

export function findRouteModuleImportViolations(
  rel: string,
  text: string,
  routeModulesNoExt: ReadonlySet<string>,
  nonRouteFilesNoExt: ReadonlySet<string>,
): Violation[] {
  if (rel === "app/src/routeTree.gen.ts") return [];
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Violation[] = [];
  for (const ref of extractImports(path.join(ROOT, rel), sf)) {
    if (ref.isTypeOnly) continue;
    const target = resolveAppImportTarget(ref);
    if (
      target &&
      matchesRouteModulePath(target, routeModulesNoExt, nonRouteFilesNoExt)
    ) {
      found.push({
        rule: "Rule 7 (route-code-splitting)",
        file: rel,
        line: ref.line,
        message: `Non-type runtime import from route module "${ref.specifier}" is forbidden outside app/src/routeTree.gen.ts and app/tests/**; extract shared code to app/src/components/ or app/src/lib/`,
      });
    }
  }
  return found;
}

const LOCAL_Z_INDEX_MAX = 10;
const ALLOWED_CSS_Z_KEYWORDS = new Set([
  "auto",
  "inherit",
  "initial",
  "unset",
  "revert",
  "revert-layer",
]);
const CANONICAL_CSS_Z_VAR_RE = /^var\(--z-[a-z0-9-]+(?:\s*,\s*[^)]+)?\)$/i;
const RAW_TAILWIND_ARBITRARY_Z_RE = /(?:^|:)!?-?z-\[[^\]]+\]$/;
const RAW_TAILWIND_NUMERIC_Z_RE = /(?:^|:)!?-?z-(\d+)$/;

function extractNumericLiteral(expr: ts.Expression): number | null {
  if (ts.isNumericLiteral(expr)) return Number(expr.text);
  if (
    ts.isPrefixUnaryExpression(expr) &&
    (expr.operator === ts.SyntaxKind.MinusToken ||
      expr.operator === ts.SyntaxKind.PlusToken) &&
    ts.isNumericLiteral(expr.operand)
  ) {
    const n = Number(expr.operand.text);
    return expr.operator === ts.SyntaxKind.MinusToken ? -n : n;
  }
  return null;
}

function collectZIndexLiteralNumbers(
  expr: ts.Expression,
  out: Array<{ value: number; node: ts.Node }>,
): void {
  const direct = extractNumericLiteral(expr);
  if (direct !== null) {
    out.push({ value: direct, node: expr });
    return;
  }
  if (ts.isParenthesizedExpression(expr)) {
    collectZIndexLiteralNumbers(expr.expression, out);
  } else if (ts.isConditionalExpression(expr)) {
    collectZIndexLiteralNumbers(expr.whenTrue, out);
    collectZIndexLiteralNumbers(expr.whenFalse, out);
  } else if (
    ts.isAsExpression(expr) ||
    ts.isSatisfiesExpression(expr) ||
    ts.isTypeAssertionExpression(expr)
  ) {
    collectZIndexLiteralNumbers(expr.expression, out);
  }
}

export function findCssZIndexViolations(
  rel: string,
  text: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(text, { positions: true });
  csstree.walk(ast, {
    visit: "Declaration",
    enter(node) {
      if (node.property.toLowerCase() !== "z-index") return;
      const val = csstree.generate(node.value).trim();
      const lower = val.toLowerCase();
      if (ALLOWED_CSS_Z_KEYWORDS.has(lower)) return;
      if (CANONICAL_CSS_Z_VAR_RE.test(val)) return;
      const num = Number(val);
      if (Number.isInteger(num) && Math.abs(num) <= LOCAL_Z_INDEX_MAX) return;
      found.push({
        rule: "Rule 8 (canonical-z-index-tokens)",
        file: rel,
        line: node.loc?.start.line,
        message: `Global z-index "${val}" must use a canonical var(--z-*) token (local bounds: -${LOCAL_Z_INDEX_MAX}..${LOCAL_Z_INDEX_MAX})`,
      });
    },
  });
  return found;
}

export function findZIndexLadderViolations(
  rel: string,
  cssText: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });
  let prev: { name: string; value: number } | null = null;
  csstree.walk(ast, {
    visit: "Declaration",
    enter(node) {
      if (!node.property.startsWith("--z-")) return;
      const value = Number(csstree.generate(node.value).trim());
      if (!Number.isInteger(value)) return;
      if (prev && value <= prev.value) {
        found.push({
          rule: "Rule 8 (canonical-z-index-tokens)",
          file: rel,
          line: node.loc?.start.line,
          message: `z-index token ${node.property} (${value}) must be greater than ${prev.name} (${prev.value}) in the ladder`,
        });
      }
      prev = { name: node.property, value };
    },
  });
  return found;
}

export function findZIndexTokenViolations(
  rel: string,
  text: string,
): Violation[] {
  const sf = ts.createSourceFile(
    rel,
    text,
    ts.ScriptTarget.Latest,
    true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: Violation[] = [];
  const visit = (node: ts.Node): void => {
    if (isTextNode(node)) {
      const tokens = node.text.split(/s+/);
      for (const token of tokens) {
        if (!token) continue;
        if (RAW_TAILWIND_ARBITRARY_Z_RE.test(token)) {
          found.push({
            rule: "Rule 8 (canonical-z-index-tokens)",
            file: rel,
            line: lineOf(sf, node),
            message: `Raw arbitrary Tailwind z-index class "${token}" is forbidden; use a canonical z-* token utility (e.g. z-modal, z-popover)`,
          });
          continue;
        }
        const numMatch = RAW_TAILWIND_NUMERIC_Z_RE.exec(token);
        if (numMatch) {
          const n = Number(numMatch[1]);
          if (n > LOCAL_Z_INDEX_MAX) {
            found.push({
              rule: "Rule 8 (canonical-z-index-tokens)",
              file: rel,
              line: lineOf(sf, node),
              message: `Raw numeric Tailwind z-index class "${token}" exceeds local bound (${LOCAL_Z_INDEX_MAX}); use a canonical z-* token utility`,
            });
          }
        }
      }
    } else if (ts.isPropertyAssignment(node)) {
      const propName =
        ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text
          : null;
      if (propName === "zIndex") {
        const nums: Array<{ value: number; node: ts.Node }> = [];
        collectZIndexLiteralNumbers(node.initializer, nums);
        for (const { value, node: numNode } of nums) {
          if (Math.abs(value) > LOCAL_Z_INDEX_MAX) {
            found.push({
              rule: "Rule 8 (canonical-z-index-tokens)",
              file: rel,
              line: lineOf(sf, numNode),
              message: `Inline style zIndex: ${value} exceeds local bound (${LOCAL_Z_INDEX_MAX}); use a canonical z-* token class or var(--z-*)`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkCanonicalZIndexTokens(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
    for (const v of findCssZIndexViolations(rel, text)) violations.push(v);
    if (rel === "app/src/styles/tokens.css") {
      for (const v of findZIndexLadderViolations(rel, text)) violations.push(v);
    }
  }
  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    const { text } = parseSource(file);
    for (const v of findZIndexTokenViolations(rel, text)) violations.push(v);
  }
}

const DEPRECATED_ZOD_OBJECT_METHODS = new Set(["strict", "passthrough"]);
const DEPRECATED_ZOD_STRING_METHODS = new Set([
  "email",
  "url",
  "uuid",
  "datetime",
]);
const ZOD_DERIVATION_METHODS = new Set([
  "partial",
  "pick",
  "omit",
  "extend",
  "merge",
  "required",
]);

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function collectZodIdentifiers(sf: ts.SourceFile): Set<string> {
  const ids = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteral(stmt.moduleSpecifier) ||
      !stmt.importClause ||
      stmt.importClause.isTypeOnly
    ) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    if (spec !== "zod" && !spec.startsWith("zod/")) continue;
    const clause = stmt.importClause;
    if (clause.name) ids.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        ids.add(clause.namedBindings.name.text);
      } else {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) ids.add(el.name.text);
        }
      }
    }
  }
  return ids;
}

function inspectChain(expr: ts.Expression): {
  root: ts.Expression;
  methods: string[];
  hasCall: boolean;
} {
  const methods: string[] = [];
  let hasCall = false;
  let current = unwrapExpr(expr);
  while (true) {
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression)
    ) {
      hasCall = true;
      methods.push(current.expression.name.text);
      current = unwrapExpr(current.expression.expression);
    } else if (ts.isPropertyAccessExpression(current)) {
      current = unwrapExpr(current.expression);
    } else {
      break;
    }
  }
  return { root: current, methods, hasCall };
}

function isZodNamespaceAccess(
  expr: ts.Expression,
  zodIds: ReadonlySet<string>,
): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isIdentifier(unwrapped) && zodIds.has(unwrapped.text)) return true;
  if (
    ts.isPropertyAccessExpression(unwrapped) &&
    ts.isIdentifier(unwrapped.expression) &&
    zodIds.has(unwrapped.expression.text)
  ) {
    return true;
  }
  return false;
}

function isZodSchemaExpr(
  expr: ts.Expression,
  zodIds: ReadonlySet<string>,
  schemaVars: ReadonlySet<string>,
): boolean {
  if (isZodNamespaceAccess(expr, zodIds)) return false;
  const { root, hasCall } = inspectChain(expr);
  if (ts.isIdentifier(root)) {
    if (zodIds.has(root.text) && hasCall) return true;
    if (schemaVars.has(root.text)) return true;
  }
  return false;
}

export function findDeprecatedZodV3Violations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const zodIds = collectZodIdentifiers(sf);
  const schemaVars = new Set<string>();

  const collectVars = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isZodSchemaExpr(node.initializer, zodIds, schemaVars)
    ) {
      schemaVars.add(node.name.text);
    }
    ts.forEachChild(node, collectVars);
  };
  if (zodIds.size > 0) collectVars(sf);

  const replacementFor = (method: string): string => {
    switch (method) {
      case "strict":
        return "z.strictObject(...)";
      case "passthrough":
        return "z.looseObject(...)";
      case "datetime":
        return "z.iso.datetime(...)";
      default:
        return `z.${method}(...)`;
    }
  };

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression)
    ) {
      const method = node.expression.name.text;
      const recv = node.expression.expression;
      if (DEPRECATED_ZOD_STRING_METHODS.has(method)) {
        if (isZodSchemaExpr(recv, zodIds, schemaVars)) {
          found.push({
            rule: "Rule 9 (no-deprecated-zod-v3)",
            file: rel,
            line: lineOf(sf, node.expression.name),
            message: `Deprecated Zod v3 method ".${method}()" is forbidden; use ${replacementFor(method)}`,
          });
        }
      } else if (DEPRECATED_ZOD_OBJECT_METHODS.has(method)) {
        const { root, methods } = inspectChain(recv);
        const isSchemaLike =
          isZodSchemaExpr(recv, zodIds, schemaVars) ||
          methods.some((m) => ZOD_DERIVATION_METHODS.has(m)) ||
          (ts.isIdentifier(root) && /Schema$/i.test(root.text));
        if (isSchemaLike) {
          found.push({
            rule: "Rule 9 (no-deprecated-zod-v3)",
            file: rel,
            line: lineOf(sf, node.expression.name),
            message: `Deprecated Zod v3 method ".${method}()" is forbidden; use ${replacementFor(method)}`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkNoDeprecatedZodV3(): void {
  const roots = [
    path.join(ROOT, "server", "src"),
    path.join(ROOT, "shared"),
    path.join(ROOT, "app", "src"),
  ];
  for (const dir of roots) {
    for (const file of collectFiles(dir, (n) =>
      SOURCE_EXTS.has(path.extname(n)),
    )) {
      const { sf } = parseSource(file);
      for (const v of findDeprecatedZodV3Violations(sf, relPath(file))) {
        violations.push(v);
      }
    }
  }
}

// ============================================================================
// Rules 10–17: Frontend Canonical Layout, Design System, GPU Budget & IPC Guards
// ============================================================================

const JS_EXTS = new Set([".js", ".mjs", ".cjs"]);

const isVendorFile = (rel: string): boolean =>
  rel.startsWith("app/src/vendor/") || rel.includes("/vendor/");

const RULE10_PAGE_SHELL_EXEMPT_ROUTES = new Set([
  "app/src/routes/_authed/_app.tsx",
  "app/src/routes/_authed/admin/route.tsx",
  "app/src/routes/_authed/settings/route.tsx",
  "app/src/routes/_authed/_app/index.tsx",
  "app/src/routes/_authed/_app/bot.tsx",
  "app/src/routes/_authed/onboarding.tsx",
]);

function isRule10ExemptRoute(rel: string): boolean {
  if (RULE10_PAGE_SHELL_EXEMPT_ROUTES.has(rel)) return true;
  if (rel.startsWith("app/src/routes/_authed/_app/channel/")) return true;
  return false;
}

function collectJsxTagNames(sf: ts.SourceFile): Set<string> {
  const tags = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (ts.isIdentifier(node.tagName)) tags.add(node.tagName.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tags;
}

function getRouteCreateOptions(
  sf: ts.SourceFile,
): ts.ObjectLiteralExpression | null {
  let found: ts.ObjectLiteralExpression | null = null;
  const visit = (node: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(node) &&
      ts.isCallExpression(node.expression) &&
      node.arguments.length >= 1
    ) {
      const outer = node.expression.expression;
      const isCreate =
        (ts.isIdentifier(outer) && outer.text === "createFileRoute") ||
        (ts.isPropertyAccessExpression(outer) &&
          outer.name.text === "createFileRoute");
      if (isCreate) {
        const arg0 = node.arguments[0];
        if (arg0 && ts.isObjectLiteralExpression(arg0)) {
          found = arg0;
          return;
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function routeOptionsHasComponent(opt: ts.ObjectLiteralExpression): boolean {
  for (const prop of opt.properties) {
    if (
      (ts.isPropertyAssignment(prop) ||
        ts.isShorthandPropertyAssignment(prop) ||
        ts.isMethodDeclaration(prop)) &&
      getPropertyNameText(prop.name) === "component"
    ) {
      return true;
    }
  }
  return false;
}

function isPureRedirectOrOutletRoute(tags: ReadonlySet<string>): boolean {
  if (tags.size === 0) return true;
  for (const tag of tags) {
    if (tag !== "Outlet" && tag !== "Navigate") return false;
  }
  return true;
}

function resolveAppModuleFile(fromAbs: string, spec: string): string | null {
  let base: string | null = null;
  if (spec.startsWith("@/")) {
    base = path.join(ROOT, "app", "src", spec.slice(2));
  } else if (spec.startsWith(".")) {
    base = path.resolve(path.dirname(fromAbs), spec);
  } else {
    return null;
  }
  const candidates = [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    path.join(base, "index.tsx"),
    path.join(base, "index.ts"),
  ];
  for (const cand of candidates) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  return null;
}

export type ModuleLookup = (
  fromRel: string,
  specifier: string,
) => { rel: string; sf: ts.SourceFile } | null;

function sourceRendersPageShell(
  rel: string,
  sf: ts.SourceFile,
  lookup: ModuleLookup,
  visited = new Set<string>(),
  depth = 0,
): boolean {
  if (visited.has(rel) || depth > 3) return false;
  visited.add(rel);
  const tags = collectJsxTagNames(sf);
  if (tags.has("PageShell")) return true;

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      !stmt.importClause?.isTypeOnly
    ) {
      const spec = stmt.moduleSpecifier.text;
      const target = lookup(rel, spec);
      if (
        target &&
        (target.rel.startsWith("app/src/components/") ||
          target.rel.startsWith("app/src/routes/"))
      ) {
        if (
          sourceRendersPageShell(
            target.rel,
            target.sf,
            lookup,
            visited,
            depth + 1,
          )
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

export function findCanonicalPageShellViolations(
  rel: string,
  sf: ts.SourceFile,
  lookup: ModuleLookup,
): Violation[] {
  if (
    !rel.startsWith("app/src/routes/_authed/") ||
    isRule10ExemptRoute(rel)
  ) {
    return [];
  }
  const options = getRouteCreateOptions(sf);
  if (!options) return [];
  if (!routeOptionsHasComponent(options)) return [];

  const tags = collectJsxTagNames(sf);
  if (isPureRedirectOrOutletRoute(tags)) return [];

  if (!sourceRendersPageShell(rel, sf, lookup)) {
    return [
      {
        rule: "Rule 10 (ui-canonical-page-shell)",
        file: rel,
        line: lineOf(sf, options),
        message:
          "Authenticated non-exempt page route must render <PageShell> (directly or via its imported page component)",
      },
    ];
  }
  return [];
}

function checkCanonicalPageShell(): void {
  const authedDir = path.join(ROOT, "app", "src", "routes", "_authed");
  const cache = new Map<string, ts.SourceFile>();
  const getParsed = (abs: string): ts.SourceFile => {
    const cached = cache.get(abs);
    if (cached) return cached;
    const { sf } = parseSource(abs);
    cache.set(abs, sf);
    return sf;
  };
  const lookup: ModuleLookup = (fromRel, specifier) => {
    const fromAbs = path.join(ROOT, fromRel);
    const resolved = resolveAppModuleFile(fromAbs, specifier);
    if (!resolved) return null;
    return { rel: relPath(resolved), sf: getParsed(resolved) };
  };

  for (const file of collectFiles(authedDir, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    for (const v of findCanonicalPageShellViolations(
      rel,
      getParsed(file),
      lookup,
    )) {
      violations.push(v);
    }
  }
}

const BANNED_SKYGLASS_IMPORTS = new Set(["SettingRow", "ListRow"]);
const BANNED_LEGACY_CLASSNAMES = new Set([
  "sg-segmented",
  "sg-segmented-item",
  "sg-srow",
  "sg-lrow",
  "glass-mini-island",
  "glass-mini-peek",
]);

// Existing task-center classes are a per-file ceiling, not a reusable vocabulary.
function taskClassBudget(rel: string, found: Violation[]) {
  const limits = LEGACY_TASK_CLASSES[rel];
  const seen = new Map<string, number>();
  return (token: string, line?: number) => {
    const count = (seen.get(token) ?? 0) + 1;
    seen.set(token, count);
    const limit = limits?.[token] ?? 0;
    if (count > limit) {
      found.push({
        rule: "Rule 11 (ui-no-legacy-dialect)",
        file: rel,
        line,
        message: `Legacy class "${token}" exceeds its migration budget (${count}/${limit}); use canonical UI primitives`,
      });
    }
  };
}

function collectClassNameTextNodes(
  attr: ts.JsxAttribute,
): Array<{ text: string; node: ts.Node }> {
  const out: Array<{ text: string; node: ts.Node }> = [];
  if (!attr.initializer) return out;
  const visit = (node: ts.Node) => {
    if (isTextNode(node)) {
      out.push({ text: node.text, node });
    }
    ts.forEachChild(node, visit);
  };
  visit(attr.initializer);
  return out;
}

function isSkyglassSpecifier(specifier: string, fromRel: string): boolean {
  const norm = toPosix(specifier).replace(/\.(tsx?|mts|cts)$/, "");
  if (norm === "@/components/ui/skyglass" || norm.endsWith("/ui/skyglass")) {
    return true;
  }
  if (norm.startsWith(".")) {
    const resolved = toPosix(
      path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), norm)),
    );
    return resolved === "app/src/components/ui/skyglass";
  }
  return false;
}

function isMiniRailCssSpecifier(specifier: string, fromRel: string): boolean {
  const norm = toPosix(specifier);
  if (
    norm === "@/components/layout/mini-rail.css" ||
    norm.endsWith("/mini-rail.css") ||
    norm === "mini-rail.css"
  ) {
    return true;
  }
  if (norm.startsWith(".")) {
    const resolved = toPosix(
      path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), norm)),
    );
    return resolved === "app/src/components/layout/mini-rail.css";
  }
  return false;
}

export function findLegacyDialectViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const checkTaskClass = taskClassBudget(rel, found);
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      if (isMiniRailCssSpecifier(spec, rel)) {
        found.push({
          rule: "Rule 11 (ui-no-legacy-dialect)",
          file: rel,
          line: lineOf(sf, node.moduleSpecifier),
          message: `Legacy stylesheet import "${spec}" is forbidden; mini-rail styles live in app/src/styles.css`,
        });
      }
      if (
        isSkyglassSpecifier(spec, rel) &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        for (const el of node.importClause.namedBindings.elements) {
          const importedName = el.propertyName?.text ?? el.name.text;
          if (BANNED_SKYGLASS_IMPORTS.has(importedName)) {
            found.push({
              rule: "Rule 11 (ui-no-legacy-dialect)",
              file: rel,
              line: lineOf(sf, el),
              message: `Deprecated skyglass export "${importedName}" is forbidden; use SettingsRow from "@/components/settings/settings-primitives"`,
            });
          }
        }
      }
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      isSkyglassSpecifier(node.moduleSpecifier.text, rel) &&
      node.exportClause &&
      ts.isNamedExports(node.exportClause)
    ) {
      for (const el of node.exportClause.elements) {
        const exportedName = el.propertyName?.text ?? el.name.text;
        if (BANNED_SKYGLASS_IMPORTS.has(exportedName)) {
          found.push({
            rule: "Rule 11 (ui-no-legacy-dialect)",
            file: rel,
            line: lineOf(sf, el),
            message: `Re-exporting deprecated skyglass symbol "${exportedName}" is forbidden`,
          });
        }
      }
    } else if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "className"
    ) {
      for (const { text, node: txtNode } of collectClassNameTextNodes(node)) {
        const tokens = text.split(/\s+/);
        for (const [index, token] of tokens.entries()) {
          if (!token) continue;
          if (token.startsWith("tc-")) {
            // Only a complete registered template may generate a class dynamically.
            const computed =
              index === tokens.length - 1 &&
              (ts.isTemplateHead(txtNode) || ts.isTemplateMiddle(txtNode));
            checkTaskClass(
              computed ? txtNode.parent.getText(sf) : token,
              lineOf(sf, txtNode),
            );
          }
          if (BANNED_LEGACY_CLASSNAMES.has(token)) {
            found.push({
              rule: "Rule 11 (ui-no-legacy-dialect)",
              file: rel,
              line: lineOf(sf, txtNode),
              message: `Legacy dialect className "${token}" is forbidden; use canonical UI primitives`,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkNoLegacyDialect(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const v of findLegacyDialectViolations(sf, rel)) {
      violations.push(v);
    }
  }
}

export const STYLES_CSS_MAX_LINES = 13911;

const ALLOWED_COMPONENT_CSS_FILES = new Set([
  "app/src/components/agents/orb/agent-orb.css",
  "app/src/components/chat/turn-timeline.css",
  "app/src/components/magpie/magpie-install.css",
  "app/src/components/panels/tasks-rail-card.css",
  "app/src/components/rich-previews/link-card.css",
  "app/src/components/settings/wallpaper-crop-dialog.css",
  "app/src/components/task-center/task-center.css",
]);

const CSS_OVERRIDE_LAYER_ALLOWLIST = new Set([
  "app/src/styles/materials.css",
  "app/src/perf-noblur.css",
  "app/src/a11y-modes.css",
]);

const CSS_MODULE_OWNERS = [
  "app/src/styles/composer.css",
  "app/src/styles/shell-rail.css",
  "app/src/styles/settings-dialog.css",
  "app/src/styles/transcript.css",
  "app/src/styles/misc.css",
] as const;
const LG_CANONICAL_OWNERS = new Set<string>(CSS_MODULE_OWNERS);
const SHELL_CARD_CANONICAL_OWNERS = new Set([
  "app/src/styles.css",
  ...CSS_MODULE_OWNERS,
]);
const SHELL_CARD_CLASSES = new Set(["page-rows", "sg-card", "a-monolith"]);

function isReducedMotionMedia(atrule: csstree.Atrule): boolean {
  if (atrule.name.toLowerCase() !== "media" || !atrule.prelude) return false;
  return csstree
    .generate(atrule.prelude)
    .toLowerCase()
    .includes("prefers-reduced-motion");
}

function collectSelectorClasses(selector: csstree.CssNode): string[] {
  const classes: string[] = [];
  csstree.walk(selector, {
    visit: "ClassSelector",
    enter(cls) {
      classes.push(cls.name);
    },
  });
  return classes;
}

export function findCssSingleOwnerViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const override = CSS_OVERRIDE_LAYER_ALLOWLIST.has(rel);
  const found: Violation[] = [];
  const checkTaskClass = taskClassBudget(rel, found);
  const ast = csstree.parse(cssText, { positions: true });
  let reducedMotionDepth = 0;

  csstree.walk(ast, {
    enter(node: csstree.CssNode) {
      if (node.type === "Atrule" && isReducedMotionMedia(node)) {
        reducedMotionDepth++;
        return;
      }
      if (node.type === "ClassSelector") {
        const token = csstree.ident.decode(node.name);
        if (token.startsWith("tc-")) checkTaskClass(token, node.loc?.start.line);
      }
      if (override || node.type !== "Rule") return;
      if (reducedMotionDepth > 0) return;

      const selectors: csstree.Selector[] = [];
      csstree.walk(node.prelude, {
        visit: "Selector",
        enter(sel) {
          selectors.push(sel);
        },
      });

      for (const sel of selectors) {
        const classes = collectSelectorClasses(sel);
        const lgClasses = classes.filter((c) => c.startsWith("lg-"));
        if (lgClasses.length > 0 && !LG_CANONICAL_OWNERS.has(rel)) {
          const hasMiniLens = classes.includes("mini-lens");
          const hasNonLgScope = classes.some((c) => !c.startsWith("lg-"));
          if (!hasMiniLens && !hasNonLgScope) {
            found.push({
              rule: "Rule 12 (css-single-owner-and-ratchet)",
              file: rel,
              line: sel.loc?.start.line ?? node.loc?.start.line,
              message: `Standalone ".lg-*" primitive selector "${csstree.generate(sel)}" must only be defined in styles/{composer,shell-rail,settings-dialog,transcript,misc}.css`,
            });
          }
        }

        if (!SHELL_CARD_CANONICAL_OWNERS.has(rel)) {
          const hit = classes.find((c) => SHELL_CARD_CLASSES.has(c));
          if (hit) {
            found.push({
              rule: "Rule 12 (css-single-owner-and-ratchet)",
              file: rel,
              line: sel.loc?.start.line ?? node.loc?.start.line,
              message: `Canonical shell/card primitive ".${hit}" must not be redefined outside styles.css and styles/{composer,shell-rail,settings-dialog,transcript,misc}.css`,
            });
          }
        }
      }
    },
    leave(node: csstree.CssNode) {
      if (node.type === "Atrule" && isReducedMotionMedia(node)) {
        reducedMotionDepth--;
      }
    },
  });

  return found;
}

export function findComponentCssAllowlistViolations(
  cssRelPaths: readonly string[],
): Violation[] {
  const found: Violation[] = [];
  for (const rel of cssRelPaths) {
    if (
      rel.startsWith("app/src/components/") &&
      !ALLOWED_COMPONENT_CSS_FILES.has(rel)
    ) {
      found.push({
        rule: "Rule 12 (css-single-owner-and-ratchet)",
        file: rel,
        message:
          "Adding new standalone CSS files under app/src/components/** is forbidden; reuse canonical design tokens and styles",
      });
    }
  }
  return found;
}

export function findStylesCssRatchetViolations(
  cssText: string,
  maxLines = STYLES_CSS_MAX_LINES,
): Violation[] {
  const lineCount =
    cssText.length === 0
      ? 0
      : cssText.split("\n").length - (cssText.endsWith("\n") ? 1 : 0);
  if (lineCount > maxLines) {
    return [
      {
        rule: "Rule 12 (css-single-owner-and-ratchet)",
        file: "app/src/styles.css",
        message: `app/src/styles.css has ${lineCount} lines (ratchet limit: ${maxLines}); remove dead rules instead of growing styles.css`,
      },
    ];
  }
  return [];
}

function checkCssSingleOwnerAndRatchet(): void {
  const appSrc = path.join(ROOT, "app", "src");
  const cssFiles = collectFiles(appSrc, (n) => n.endsWith(".css")).filter(
    (f) => !isVendorFile(relPath(f)),
  );
  const cssRelPaths = cssFiles.map(relPath);

  for (const v of findComponentCssAllowlistViolations(cssRelPaths)) {
    violations.push(v);
  }
  for (const file of cssFiles) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
    for (const v of findCssSingleOwnerViolations(text, rel)) {
      violations.push(v);
    }
    if (rel === "app/src/styles.css") {
      for (const v of findStylesCssRatchetViolations(text)) {
        violations.push(v);
      }
    }
  }
}

const PC_UI_TOKEN_CARD_CLASSES = new Set(["qa-panel", "auth-card", "sg-card"]);
const COLOR_BG_BORDER_PROPS = new Set([
  "background",
  "background-color",
  "border",
  "border-color",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
]);

export function findPcUiTokenSyncViolations(
  cssText: string,
  rel: string,
): Violation[] {
  if (rel === "pc/src/ui/skyglass-tokens.css") return [];
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      const classes = collectSelectorClasses(rule.prelude);
      const targetClass = classes.find((c) => PC_UI_TOKEN_CARD_CLASSES.has(c));
      if (!targetClass) return;

      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          const prop = decl.property.toLowerCase();
          if (!COLOR_BG_BORDER_PROPS.has(prop)) return;
          let hasRgba = false;
          csstree.walk(decl.value, {
            visit: "Function",
            enter(fn) {
              if (fn.name.toLowerCase() === "rgba") hasRgba = true;
            },
          });
          if (hasRgba) {
            found.push({
              rule: "Rule 13 (pc-ui-token-sync)",
              file: rel,
              line: decl.loc?.start.line,
              message: `Hardcoded rgba(...) on ".${targetClass}" (${prop}) is forbidden; consume skyglass-tokens.css variables`,
            });
          }
        },
      });
    },
  });

  return found;
}

function checkPcUiTokenSync(): void {
  const pcUiDir = path.join(ROOT, "pc", "src", "ui");
  for (const file of collectFiles(pcUiDir, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
    for (const v of findPcUiTokenSyncViolations(text, rel)) {
      violations.push(v);
    }
  }
}

const BACKDROP_FILTER_ALLOWLIST = new Set([
  "app/src/styles/materials.css",
  "app/src/perf-noblur.css",
  "pc/src/ui/login.css",
]);
const MAX_BACKDROP_BLUR_PX = 16;

function selectorIsOpticsOptIn(sel: csstree.Selector): boolean {
  let matched = false;
  csstree.walk(sel, {
    visit: "AttributeSelector",
    enter(attr) {
      if (attr.name.name.toLowerCase() !== "data-optics" || !attr.value) return;
      const raw =
        attr.value.type === "String"
          ? attr.value.value
          : attr.value.type === "Identifier"
            ? attr.value.name
            : "";
      if (raw === "crisp" || raw === "vivid") matched = true;
    },
  });
  return matched;
}

function ruleIsOpticsOptIn(prelude: csstree.CssNode): boolean {
  const selectors: csstree.Selector[] = [];
  csstree.walk(prelude, {
    visit: "Selector",
    enter(sel) {
      selectors.push(sel);
    },
  });
  return selectors.length > 0 && selectors.every(selectorIsOpticsOptIn);
}

export function findCssGpuBackdropBudgetViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      const optInOptics = ruleIsOpticsOptIn(rule.prelude);
      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          const prop = decl.property.toLowerCase();
          if (prop === "-webkit-backdrop-filter") {
            found.push({
              rule: "Rule 14 (css-gpu-backdrop-budget)",
              file: rel,
              line: decl.loc?.start.line,
              message:
                "Prefixed -webkit-backdrop-filter is forbidden; use unprefixed backdrop-filter within the allowlist",
            });
            return;
          }

          if (prop !== "backdrop-filter" && prop !== "--surface-blur") return;

          const val = csstree.generate(decl.value).trim();
          const valLower = val.toLowerCase();

          if (
            prop === "backdrop-filter" &&
            valLower !== "none" &&
            !BACKDROP_FILTER_ALLOWLIST.has(rel)
          ) {
            found.push({
              rule: "Rule 14 (css-gpu-backdrop-budget)",
              file: rel,
              line: decl.loc?.start.line,
              message: `Non-none backdrop-filter ("${val}") is forbidden outside the controlled material allowlist`,
            });
          }

          csstree.walk(decl.value, {
            enter(node: csstree.CssNode) {
              if (
                node.type === "Function" &&
                node.name.toLowerCase() === "blur"
              ) {
                csstree.walk(node, {
                  visit: "Dimension",
                  enter(dim) {
                    if (
                      dim.unit.toLowerCase() === "px" &&
                      Number(dim.value) > MAX_BACKDROP_BLUR_PX
                    ) {
                      found.push({
                        rule: "Rule 14 (css-gpu-backdrop-budget)",
                        file: rel,
                        line: decl.loc?.start.line,
                        message: `Backdrop blur(${dim.value}px) exceeds GPU budget limit (${MAX_BACKDROP_BLUR_PX}px)`,
                      });
                    }
                  },
                });
              } else if (node.type === "Url") {
                const rawUrl = node.value.trim().replace(/^["']|["']$/g, "");
                if (rawUrl.startsWith("#") && !optInOptics) {
                  found.push({
                    rule: "Rule 14 (css-gpu-backdrop-budget)",
                    file: rel,
                    line: decl.loc?.start.line,
                    message: `SVG backdrop filter url(${rawUrl}) is forbidden on default selectors; scope to [data-optics="crisp"] or [data-optics="vivid"]`,
                  });
                }
              }
            },
          });
        },
      });
    },
  });

  return found;
}

function checkCssGpuBackdropBudget(): void {
  const roots = [
    path.join(ROOT, "app", "src"),
    path.join(ROOT, "pc", "src", "ui"),
  ];
  for (const dir of roots) {
    for (const file of collectFiles(dir, (n) => n.endsWith(".css"))) {
      const rel = relPath(file);
      if (isVendorFile(rel)) continue;
      const text = readFileSync(file, "utf8");
      for (const v of findCssGpuBackdropBudgetViolations(text, rel)) {
        violations.push(v);
      }
    }
  }
}

const BANNED_WILL_CHANGE_LAYOUT_PROPS = new Set([
  "width",
  "height",
  "top",
  "left",
  "right",
  "bottom",
  "margin",
  "margin-top",
  "margin-right",
  "margin-bottom",
  "margin-left",
  "padding",
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-radius",
]);

const TOP_LEVEL_SHELL_CLASSES = new Set([
  "a-monolith",
  "a-top-brand-slot",
  "dyn-shell",
  "island-mount",
]);

const BANNED_SHELL_TRANSITION_PROPS = new Set([
  "width",
  "height",
  "left",
  "top",
  "padding",
  "padding-left",
  "padding-right",
  "padding-top",
  "padding-bottom",
]);

function selectorTargetsTopLevelShell(sel: csstree.Selector): boolean {
  // Inspect only the rightmost compound selector (the element actually styled by the rule).
  const nodes: csstree.CssNode[] = [];
  sel.children.forEach((child) => {
    nodes.push(child);
  });
  let start = 0;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i]?.type === "Combinator") {
      start = i + 1;
      break;
    }
  }
  for (let i = start; i < nodes.length; i++) {
    const part = nodes[i];
    if (!part) continue;
    if (
      part.type === "ClassSelector" &&
      TOP_LEVEL_SHELL_CLASSES.has(part.name)
    ) {
      return true;
    }
    if (
      part.type === "AttributeSelector" &&
      part.name.name.toLowerCase() === "data-slot" &&
      part.value
    ) {
      const val =
        part.value.type === "String"
          ? part.value.value
          : part.value.type === "Identifier"
            ? part.value.name
            : "";
      if (val === "sidebar") return true;
    }
  }
  return false;
}

export function findCssNoLayoutAnimationViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      let targetsShell = false;
      csstree.walk(rule.prelude, {
        visit: "Selector",
        enter(sel) {
          if (selectorTargetsTopLevelShell(sel)) targetsShell = true;
        },
      });

      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          const prop = decl.property.toLowerCase();
          if (prop === "will-change") {
            csstree.walk(decl.value, {
              visit: "Identifier",
              enter(id) {
                const name = id.name.toLowerCase();
                if (BANNED_WILL_CHANGE_LAYOUT_PROPS.has(name)) {
                  found.push({
                    rule: "Rule 15 (css-no-layout-animation)",
                    file: rel,
                    line: decl.loc?.start.line,
                    message: `will-change layout property "${name}" is forbidden; promote only GPU compositor properties (transform, opacity)`,
                  });
                }
              },
            });
          } else if (prop === "transition" || prop === "transition-property") {
            csstree.walk(decl.value, {
              visit: "Identifier",
              enter(id) {
                const name = id.name.toLowerCase();
                if (name === "all") {
                  found.push({
                    rule: "Rule 15 (css-no-layout-animation)",
                    file: rel,
                    line: decl.loc?.start.line,
                    message: `"${prop}: all" is forbidden; list explicit non-layout transition properties`,
                  });
                } else if (
                  targetsShell &&
                  BANNED_SHELL_TRANSITION_PROPS.has(name)
                ) {
                  found.push({
                    rule: "Rule 15 (css-no-layout-animation)",
                    file: rel,
                    line: decl.loc?.start.line,
                    message: `Shell layout transition on "${name}" is forbidden; animate transform/opacity instead`,
                  });
                }
              },
            });
          }
        },
      });
    },
  });

  return found;
}

function getJsxStaticStringAttr(
  attrs: ts.JsxAttributes,
  attrName: string,
): { value: string; node: ts.Node } | null {
  for (const prop of attrs.properties) {
    if (!ts.isJsxAttribute(prop) || prop.name.getText() !== attrName) continue;
    if (!prop.initializer) return null;
    if (ts.isStringLiteral(prop.initializer)) {
      return { value: prop.initializer.text, node: prop.initializer };
    }
    if (
      ts.isJsxExpression(prop.initializer) &&
      prop.initializer.expression &&
      ts.isStringLiteralLike(prop.initializer.expression)
    ) {
      return {
        value: prop.initializer.expression.text,
        node: prop.initializer.expression,
      };
    }
  }
  return null;
}

export function findTsxNoLayoutAnimationViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      let hasMonolithClass = false;
      for (const prop of node.attributes.properties) {
        if (
          ts.isJsxAttribute(prop) &&
          ts.isIdentifier(prop.name) &&
          prop.name.text === "className"
        ) {
          for (const { text, node: txtNode } of collectClassNameTextNodes(
            prop,
          )) {
            for (const rawToken of text.split(/\s+/)) {
              if (!rawToken) continue;
              const base = (rawToken.split(":").pop() ?? rawToken).replace(
                /^!/,
                "",
              );
              if (base === "a-monolith") hasMonolithClass = true;
              if (base === "transition-all") {
                found.push({
                  rule: "Rule 15 (css-no-layout-animation)",
                  file: rel,
                  line: lineOf(sf, txtNode),
                  message: `Tailwind class "${rawToken}" is forbidden; list explicit GPU transition utilities`,
                });
              } else if (
                base === "backdrop-blur" ||
                (base.startsWith("backdrop-blur-") &&
                  base !== "backdrop-blur-none")
              ) {
                found.push({
                  rule: "Rule 15 (css-no-layout-animation)",
                  file: rel,
                  line: lineOf(sf, txtNode),
                  message: `Raw Tailwind "${rawToken}" is forbidden; use canonical data-surface tokens`,
                });
              }
            }
          }
        }
      }
      if (hasMonolithClass) {
        const surface = getJsxStaticStringAttr(node.attributes, "data-surface");
        if (surface && surface.value === "panel") {
          found.push({
            rule: "Rule 15 (css-no-layout-animation)",
            file: rel,
            line: lineOf(sf, surface.node),
            message:
              'Element with "a-monolith" must not set data-surface="panel" (avoids full-viewport backdrop-filter root)',
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkNoLayoutAnimation(): void {
  for (const dir of [
    path.join(ROOT, "app", "src"),
    path.join(ROOT, "pc", "src", "ui"),
  ]) {
    for (const file of collectFiles(dir, (n) => n.endsWith(".css"))) {
      const rel = relPath(file);
      if (isVendorFile(rel)) continue;
      for (const v of findCssNoLayoutAnimationViolations(
        readFileSync(file, "utf8"),
        rel,
      )) {
        violations.push(v);
      }
    }
  }
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const v of findTsxNoLayoutAnimationViolations(sf, rel)) {
      violations.push(v);
    }
  }
}

function compoundSegmentInfo(segment: readonly csstree.CssNode[]): {
  isRootAncestor: boolean;
  isThemeSwitchFreeze: boolean;
  hasUniversal: boolean;
} {
  let isRootAncestor = false;
  let isThemeSwitchFreeze = false;
  let hasUniversal = false;

  for (const part of segment) {
    if (part.type === "TypeSelector") {
      const lower = part.name.toLowerCase();
      if (lower === "html" || lower === "body") isRootAncestor = true;
      if (lower === "*") hasUniversal = true;
    } else if (
      part.type === "PseudoClassSelector" &&
      part.name.toLowerCase() === "root"
    ) {
      isRootAncestor = true;
    } else if (
      part.type === "AttributeSelector" &&
      part.name.name.toLowerCase() === "data-theme-switching"
    ) {
      isThemeSwitchFreeze = true;
    }
  }
  return { isRootAncestor, isThemeSwitchFreeze, hasUniversal };
}

export function findCssUniversalAncestorViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      if (rule.prelude.type !== "SelectorList") return;
      rule.prelude.children.forEach((selNode) => {
        if (selNode.type !== "Selector") return;
        const segments: csstree.CssNode[][] = [[]];
        const combinators: string[] = [];

        selNode.children.forEach((child) => {
          if (child.type === "Combinator") {
            combinators.push(child.name);
            segments.push([]);
          } else {
            segments[segments.length - 1]?.push(child);
          }
        });

        for (let i = 1; i < segments.length; i++) {
          const comb = combinators[i - 1];
          const prev = segments[i - 1];
          const curr = segments[i];
          if (!prev || !curr) continue;
          if (comb !== " ") continue;
          const currInfo = compoundSegmentInfo(curr);
          if (!currInfo.hasUniversal) continue;
          const prevInfo = compoundSegmentInfo(prev);
          if (prevInfo.isRootAncestor && !prevInfo.isThemeSwitchFreeze) {
            found.push({
              rule: "Rule 16 (css-no-universal-ancestor-selector)",
              file: rel,
              line: selNode.loc?.start.line ?? rule.loc?.start.line,
              message: `Root-ancestor universal descendant selector "${csstree.generate(selNode)}" triggers full-DOM style invalidation; target explicit selectors instead`,
            });
          }
        }
      });
    },
  });

  return found;
}

function checkCssUniversalAncestorSelector(): void {
  for (const dir of [
    path.join(ROOT, "app", "src"),
    path.join(ROOT, "pc", "src", "ui"),
  ]) {
    for (const file of collectFiles(dir, (n) => n.endsWith(".css"))) {
      const rel = relPath(file);
      if (isVendorFile(rel)) continue;
      for (const v of findCssUniversalAncestorViolations(
        readFileSync(file, "utf8"),
        rel,
      )) {
        violations.push(v);
      }
    }
  }
}

function isDocumentRootTargetExpr(
  expr: ts.Expression,
  rootVars: ReadonlySet<string>,
): boolean {
  const u = unwrapExpr(expr);
  if (ts.isIdentifier(u) && rootVars.has(u.text)) return true;
  if (ts.isPropertyAccessExpression(u)) {
    const prop = u.name.text;
    if (prop !== "body" && prop !== "documentElement") return false;
    const obj = unwrapExpr(u.expression);
    if (ts.isIdentifier(obj) && obj.text === "document") return true;
    if (
      ts.isPropertyAccessExpression(obj) &&
      ts.isIdentifier(obj.expression) &&
      (obj.expression.text === "window" ||
        obj.expression.text === "globalThis") &&
      obj.name.text === "document"
    ) {
      return true;
    }
  }
  return false;
}

function optionsEnablesSubtreeOrChildList(
  expr: ts.Expression,
  objVars: ReadonlyMap<string, ts.ObjectLiteralExpression>,
): boolean {
  const u = unwrapExpr(expr);
  const obj = ts.isObjectLiteralExpression(u)
    ? u
    : ts.isIdentifier(u)
      ? objVars.get(u.text)
      : undefined;
  if (!obj) return false;
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyNameText(prop.name);
    if (key === "childList" || key === "subtree") {
      if (unwrapExpr(prop.initializer).kind === ts.SyntaxKind.TrueKeyword) {
        return true;
      }
    }
  }
  return false;
}

export function findGlobalMutationObserverViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const rootVars = new Set<string>();
  const objVars = new Map<string, ts.ObjectLiteralExpression>();

  const collectBindings = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = unwrapExpr(node.initializer);
      if (isDocumentRootTargetExpr(init, rootVars)) {
        rootVars.add(node.name.text);
      } else if (ts.isObjectLiteralExpression(init)) {
        objVars.set(node.name.text, init);
      }
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sf);

  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "observe" &&
      node.arguments.length >= 2
    ) {
      const target = node.arguments[0];
      const opts = node.arguments[1];
      if (
        target &&
        opts &&
        isDocumentRootTargetExpr(target, rootVars) &&
        optionsEnablesSubtreeOrChildList(opts, objVars)
      ) {
        found.push({
          rule: "Rule 17 (runtime-no-global-mo-or-sync-ipc)",
          file: rel,
          line: lineOf(sf, node),
          message:
            "Global MutationObserver on document.body/documentElement with childList/subtree is forbidden (attributes-only observation is allowed)",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

export function findPcSyncIpcViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "sendSync"
    ) {
      found.push({
        rule: "Rule 17 (runtime-no-global-mo-or-sync-ipc)",
        file: rel,
        line: lineOf(sf, node.expression.name),
        message:
          "Synchronous Electron IPC (.sendSync) is forbidden; pass boot data via additionalArguments or async invoke/on",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkRuntimeNoGlobalMoOrSyncIpc(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const v of findGlobalMutationObserverViolations(sf, rel)) {
      violations.push(v);
    }
  }
  const pcSrc = path.join(ROOT, "pc", "src");
  for (const file of collectFiles(pcSrc, (n) =>
    JS_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
    const sf = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.JS,
    );
    for (const v of findPcSyncIpcViolations(sf, rel)) {
      violations.push(v);
    }
  }
}

// ============================================================================
// Rule 18: CSS Form-Control Resting Border Contracts (WCAG 1.4.11)
// ============================================================================

const FORM_CONTROL_SLOTS = new Set([
  "input",
  "textarea",
  "select-trigger",
  "input-group",
]);

const FAINT_BORDER_TOKEN_RE =
  /\bvar\(\s*--(?:line-strong|line|stroke)\b/i;
const LOW_ALPHA_RGBA_RE =
  /^rgba\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+\s*,\s*([\d.]+)\s*\)$/i;

function splitSelectorSubject(selectorText: string): {
  ancestorPart: string;
  subjectPart: string;
} {
  let depth = 0;
  let lastCombinatorIdx = -1;
  for (let i = 0; i < selectorText.length; i++) {
    const ch = selectorText[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (depth === 0 && (ch === " " || ch === ">" || ch === "+" || ch === "~")) {
      lastCombinatorIdx = i;
    }
  }
  if (lastCombinatorIdx === -1) {
    return { ancestorPart: "", subjectPart: selectorText.trim() };
  }
  return {
    ancestorPart: selectorText.slice(0, lastCombinatorIdx).trim(),
    subjectPart: selectorText.slice(lastCombinatorIdx + 1).trim(),
  };
}

function stripPseudoCall(selectorText: string, pseudoName: string): string {
  const needle = `:${pseudoName}(`;
  let result = "";
  let i = 0;
  const lower = selectorText.toLowerCase();
  while (i < selectorText.length) {
    if (lower.startsWith(needle, i)) {
      let depth = 0;
      let j = i + needle.length - 1;
      for (; j < selectorText.length; j++) {
        if (selectorText[j] === "(") depth++;
        else if (selectorText[j] === ")") {
          depth--;
          if (depth === 0) {
            j++;
            break;
          }
        }
      }
      i = j;
    } else {
      result += selectorText[i];
      i++;
    }
  }
  return result;
}

function getTopLevelSelectors(
  prelude: csstree.CssNode,
): Array<{ text: string; line: number | undefined }> {
  const result: Array<{ text: string; line: number | undefined }> = [];
  if (prelude.type === "SelectorList") {
    prelude.children.forEach((child) => {
      if (child.type === "Selector") {
        result.push({
          text: csstree.generate(child).trim(),
          line: child.loc?.start.line,
        });
      }
    });
  }
  return result;
}

function selectorTargetsFormControlSlot(selectorText: string): boolean {
  const { subjectPart } = splitSelectorSubject(selectorText);
  const effectiveSubject = stripPseudoCall(subjectPart, "not");
  for (const slot of FORM_CONTROL_SLOTS) {
    if (
      effectiveSubject.includes(`[data-slot="${slot}"]`) ||
      effectiveSubject.includes(`[data-slot='${slot}']`) ||
      effectiveSubject.includes(`[data-slot=${slot}]`)
    ) {
      return true;
    }
  }
  return false;
}

function isFaintControlBorderValue(val: string): boolean {
  const trimmed = val.trim();
  if (FAINT_BORDER_TOKEN_RE.test(trimmed)) return true;
  const rgbaMatch = LOW_ALPHA_RGBA_RE.exec(trimmed);
  if (rgbaMatch) {
    const alpha = Number(rgbaMatch[1]);
    if (Number.isFinite(alpha) && alpha < 0.35) return true;
  }
  return false;
}

export function findCssFormControlContractViolations(
  cssText: string,
  rel: string,
): Violation[] {
  if (CSS_OVERRIDE_LAYER_ALLOWLIST.has(rel)) return [];
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  // Enforce unlayered resting border-color contract on form control slots.
  // Focus border/outline/ring prohibition is enforced project-wide by Rule 21.
  let layerDepth = 0;
  csstree.walk(ast, {
    enter(node: csstree.CssNode) {
      if (node.type === "Atrule" && node.name.toLowerCase() === "layer") {
        layerDepth++;
        return;
      }
      if (node.type !== "Rule") return;

      const selectors = getTopLevelSelectors(node.prelude).map((s) => ({
        text: s.text,
        line: s.line ?? node.loc?.start.line,
      }));

      if (layerDepth === 0) {
        const slotSelectors = selectors.filter((s) =>
          selectorTargetsFormControlSlot(s.text),
        );
        if (slotSelectors.length > 0) {
          csstree.walk(node.block, {
            visit: "Declaration",
            enter(decl) {
              const prop = decl.property.toLowerCase();
              if (prop !== "border-color" && prop !== "border") return;
              const val = csstree.generate(decl.value).trim();
              if (isFaintControlBorderValue(val)) {
                found.push({
                  rule: "Rule 18 (css-form-control-border-and-focus-contracts)",
                  file: rel,
                  line: decl.loc?.start.line ?? node.loc?.start.line,
                  message: `Unlayered form-control slot rule "${slotSelectors[0].text}" must not override border with faint token/color "${val}" (use Tailwind border-input / var(--input))`,
                });
              }
            },
          });
        }
      }
    },
    leave(node: csstree.CssNode) {
      if (node.type === "Atrule" && node.name.toLowerCase() === "layer") {
        layerDepth--;
      }
    },
  });

  return found;
}

function checkCssFormControlContracts(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const text = readFileSync(file, "utf8");
    for (const v of findCssFormControlContractViolations(text, rel)) {
      violations.push(v);
    }
  }
}

/* ── Rule 19: Layer 2b semantic color tokens & WCAG 2.2 AA contrast contracts ── */

const SEMANTIC_COLOR_PROPS = new Set([
  "color",
  "background",
  "background-color",
  "border",
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
]);

type Layer2bContrastPair = {
  fg: string;
  bg: string;
  minRatio: number;
  label: string;
};

const LAYER_2B_CONTRAST_PAIRS: readonly Layer2bContrastPair[] = [
  {
    fg: "--task-info-ink",
    bg: "--task-info",
    minRatio: 4.5,
    label: "task-info button/badge rest",
  },
  {
    fg: "--task-info-ink",
    bg: "--task-info-hover",
    minRatio: 4.5,
    label: "task-info button hover",
  },
  {
    fg: "--sem-success-ink",
    bg: "--sem-success",
    minRatio: 4.5,
    label: "solid success button",
  },
  {
    fg: "--sem-warn-ink",
    bg: "--sem-warn",
    minRatio: 4.5,
    label: "solid warning badge/button",
  },
  {
    fg: "--sem-star-ink",
    bg: "--sem-star-bg",
    minRatio: 3.0,
    label: "main-bot star icon",
  },
];

const LAYER_2B_INLINE_SURFACE_CHECKS: Record<
  "light" | "dark",
  readonly { fg: string; surfaceHex: string; minRatio: number; label: string }[]
> = {
  light: [
    {
      fg: "--sem-success",
      surfaceHex: "#ffffff",
      minRatio: 4.5,
      label: "inline success text on light surface (#ffffff)",
    },
    {
      fg: "--sem-success",
      surfaceHex: "#f5f5f7",
      minRatio: 4.5,
      label: "inline success text on light muted surface (#f5f5f7)",
    },
  ],
  dark: [
    {
      fg: "--sem-success",
      surfaceHex: "#161e2c",
      minRatio: 4.5,
      label: "inline success text on dark surface (#161e2c)",
    },
  ],
};

const LAYER_2B_THEME_INVARIANT_TOKENS = new Set([
  "--task-info",
  "--task-info-hover",
  "--task-info-ink",
  "--sem-success",
  "--sem-success-ink",
  "--sem-warn",
  "--sem-warn-ink",
  "--sem-star-bg",
  "--sem-star-ink",
]);

function parseHexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.startsWith("#") ? hex.slice(1) : hex;
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0] + clean[0], 16);
    const g = Number.parseInt(clean[1] + clean[1], 16);
    const b = Number.parseInt(clean[2] + clean[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b];
  }
  return null;
}

function srgbChannelToLinear(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(rgb: [number, number, number]): number {
  const [r, g, b] = rgb;
  return (
    0.2126 * srgbChannelToLinear(r) +
    0.7152 * srgbChannelToLinear(g) +
    0.0722 * srgbChannelToLinear(b)
  );
}

export function wcagContrastRatio(
  hexA: string,
  hexB: string,
): number | null {
  const rgbA = parseHexToRgb(hexA);
  const rgbB = parseHexToRgb(hexB);
  if (!rgbA || !rgbB) return null;
  const lumA = relativeLuminance(rgbA);
  const lumB = relativeLuminance(rgbB);
  const lighter = Math.max(lumA, lumB);
  const darker = Math.min(lumA, lumB);
  return (lighter + 0.05) / (darker + 0.05);
}

function selectorMatchesMigratedSemanticFamily(
  selector: csstree.Selector,
): boolean {
  const classes = new Set<string>();
  const attrs = new Map<string, Set<string>>();

  csstree.walk(selector, {
    enter(node: csstree.CssNode) {
      if (node.type === "ClassSelector") {
        classes.add(node.name);
      } else if (node.type === "AttributeSelector") {
        const attrName = node.name.name.toLowerCase();
        let attrVal = "";
        if (node.value?.type === "String") {
          attrVal = node.value.value;
        } else if (node.value?.type === "Identifier") {
          attrVal = node.value.name;
        }
        const existing = attrs.get(attrName) ?? new Set<string>();
        existing.add(attrVal);
        attrs.set(attrName, existing);
      }
    },
  });

  const hasAttr = (name: string, val: string): boolean =>
    attrs.get(name)?.has(val) ?? false;

  if (classes.has("computer-files-upload-btn")) return true;
  if (classes.has("computer-files-banner-btn") && classes.has("is-primary")) {
    return true;
  }
  if (classes.has("glass-bot-star")) return true;
  if (classes.has("glass-bot-badge")) return true;
  if (hasAttr("data-slot", "button") && hasAttr("data-btn-state", "success")) {
    return true;
  }
  if (classes.has("async-raw") && hasAttr("data-btn-state", "success")) {
    return true;
  }
  if (classes.has("chat-msg-action") && hasAttr("data-btn-state", "success")) {
    return true;
  }
  if (
    classes.has("page-loader-card") &&
    hasAttr("data-btn-state", "success")
  ) {
    return true;
  }
  if (classes.has("page-loader-steps") && hasAttr("data-step", "done")) {
    return true;
  }
  return false;
}

export function findSemanticColorTokenViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      if (rule.prelude.type !== "SelectorList") return;
      const matchedSelectors: string[] = [];
      rule.prelude.children.forEach((child) => {
        if (
          child.type === "Selector" &&
          selectorMatchesMigratedSemanticFamily(child)
        ) {
          matchedSelectors.push(csstree.generate(child).trim());
        }
      });
      if (matchedSelectors.length === 0) return;

      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          const prop = decl.property.toLowerCase();
          if (!SEMANTIC_COLOR_PROPS.has(prop)) return;
          const hashes: string[] = [];
          csstree.walk(decl.value, {
            visit: "Hash",
            enter(hash) {
              hashes.push(`#${hash.value}`);
            },
          });
          if (hashes.length > 0) {
            found.push({
              rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
              file: rel,
              line: decl.loc?.start.line ?? rule.loc?.start.line,
              message: `Migrated selector "${matchedSelectors[0]}" must use Layer 2b semantic CSS tokens instead of raw hex ${hashes.join(", ")} on "${prop}"`,
            });
          }
        },
      });
    },
  });

  return found;
}

function extractDeclarationHex(value: csstree.CssNode): string | null {
  const hashes: string[] = [];
  let hasFunction = false;
  csstree.walk(value, {
    enter(node: csstree.CssNode) {
      if (node.type === "Hash") hashes.push(`#${node.value}`);
      if (node.type === "Function") hasFunction = true;
    },
  });
  if (hasFunction || hashes.length !== 1) return null;
  return hashes[0];
}

function selectorHasDataThemeAttr(selector: csstree.Selector): boolean {
  let hasTheme = false;
  csstree.walk(selector, {
    visit: "AttributeSelector",
    enter(attr) {
      if (attr.name.name.toLowerCase() === "data-theme") {
        hasTheme = true;
      }
    },
  });
  return hasTheme;
}

export function findSemanticTokenContrastViolations(
  tokensCssText: string,
  rel = "app/src/styles/tokens.css",
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(tokensCssText, {
    positions: true,
    parseCustomProperty: true,
  });

  const modeTokens: Record<
    "light" | "dark",
    Map<string, { hex: string | null; line?: number }>
  > = {
    light: new Map(),
    dark: new Map(),
  };

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      if (rule.prelude.type !== "SelectorList") return;
      let isLightRoot = false;
      let isDarkRoot = false;
      let isThemeScoped = false;

      rule.prelude.children.forEach((child) => {
        if (child.type !== "Selector") return;
        const text = csstree.generate(child).trim();
        if (text === ":root") isLightRoot = true;
        if (text === "html.dark" || text === ".dark") isDarkRoot = true;
        if (selectorHasDataThemeAttr(child)) isThemeScoped = true;
      });

      if (!isLightRoot && !isDarkRoot && !isThemeScoped) return;

      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          if (!decl.property.startsWith("--")) return;
          const prop = decl.property;
          const line = decl.loc?.start.line ?? rule.loc?.start.line;
          if (isThemeScoped && LAYER_2B_THEME_INVARIANT_TOKENS.has(prop)) {
            found.push({
              rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
              file: rel,
              line,
              message: `Layer 2b theme-invariant token "${prop}" must not be overridden inside a [data-theme] block`,
            });
          }
          const hex = extractDeclarationHex(decl.value);
          if (isLightRoot) modeTokens.light.set(prop, { hex, line });
          if (isDarkRoot) modeTokens.dark.set(prop, { hex, line });
        },
      });
    },
  });

  for (const mode of ["light", "dark"] as const) {
    const tokens = modeTokens[mode];
    for (const pair of LAYER_2B_CONTRAST_PAIRS) {
      const fgEntry = tokens.get(pair.fg);
      const bgEntry = tokens.get(pair.bg);
      if (!fgEntry?.hex || !bgEntry?.hex) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: fgEntry?.line ?? bgEntry?.line,
          message: `Missing or non-hex Layer 2b token pair (${pair.fg} / ${pair.bg}) in ${mode} mode`,
        });
        continue;
      }
      const ratio = wcagContrastRatio(fgEntry.hex, bgEntry.hex);
      if (ratio === null || ratio < pair.minRatio) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: fgEntry.line ?? bgEntry.line,
          message: `Layer 2b ${mode} pair ${pair.fg} (${fgEntry.hex}) on ${pair.bg} (${bgEntry.hex}) for ${pair.label} measures ${ratio === null ? "invalid" : `${ratio.toFixed(2)}:1`}, below WCAG 2.2 minimum ${pair.minRatio.toFixed(1)}:1`,
        });
      }
    }

    for (const check of LAYER_2B_INLINE_SURFACE_CHECKS[mode]) {
      const fgEntry = tokens.get(check.fg);
      if (!fgEntry?.hex) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: fgEntry?.line,
          message: `Missing or non-hex Layer 2b token ${check.fg} in ${mode} mode`,
        });
        continue;
      }
      const ratio = wcagContrastRatio(fgEntry.hex, check.surfaceHex);
      if (ratio === null || ratio < check.minRatio) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: fgEntry.line,
          message: `Layer 2b ${mode} token ${check.fg} (${fgEntry.hex}) for ${check.label} measures ${ratio === null ? "invalid" : `${ratio.toFixed(2)}:1`}, below WCAG 2.2 minimum ${check.minRatio.toFixed(1)}:1`,
        });
      }
    }
  }

  return found;
}

const BUILTIN_THEME_IDS = [
  "sky",
  "aurora",
  "porcelain",
  "deepseek",
  "claude",
  "cossui",
] as const;

const LIGHT_ACCENT_SURFACE_TOKENS = [
  "--stage-bg",
  "--card-bg",
  "--chrome-bg",
  "--control-bg",
  "--inset",
] as const;

function parseThemeBlockSelector(
  selectorText: string,
): { theme: string; mode: "light" | "dark" } | null {
  const normalized = selectorText.trim();
  if (normalized === ":root") {
    return { theme: "sky", mode: "light" };
  }
  if (normalized === "html.dark" || normalized === ".dark") {
    return { theme: "sky", mode: "dark" };
  }
  const darkMatch =
    /^(?:html)?\.dark\[data-theme=["']([a-z0-9-]+)["']\]$/i.exec(normalized);
  if (darkMatch?.[1]) {
    return { theme: darkMatch[1].toLowerCase(), mode: "dark" };
  }
  const lightMatch = /^(?:html)?\[data-theme=["']([a-z0-9-]+)["']\]$/i.exec(
    normalized,
  );
  if (lightMatch?.[1]) {
    return { theme: lightMatch[1].toLowerCase(), mode: "light" };
  }
  return null;
}

export function findBuiltInThemeAccentContrastViolations(
  tokensCssText: string,
  rel = "app/src/styles/tokens.css",
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(tokensCssText, {
    positions: true,
    parseCustomProperty: true,
  });

  const blocks = new Map<
    string,
    Map<string, { hex: string | null; line?: number }>
  >();
  const getBlock = (key: string) => {
    let map = blocks.get(key);
    if (!map) {
      map = new Map();
      blocks.set(key, map);
    }
    return map;
  };

  csstree.walk(ast, {
    visit: "Rule",
    enter(rule) {
      if (rule.prelude.type !== "SelectorList") return;
      const targets: Array<{ theme: string; mode: "light" | "dark" }> = [];
      rule.prelude.children.forEach((child) => {
        if (child.type !== "Selector") return;
        const parsed = parseThemeBlockSelector(csstree.generate(child));
        if (parsed) targets.push(parsed);
      });
      if (targets.length === 0) return;

      csstree.walk(rule.block, {
        visit: "Declaration",
        enter(decl) {
          if (!decl.property.startsWith("--")) return;
          const hex = extractDeclarationHex(decl.value);
          if (!hex) return;
          const line = decl.loc?.start.line ?? rule.loc?.start.line;
          for (const target of targets) {
            getBlock(`${target.mode}:${target.theme}`).set(decl.property, {
              hex,
              line,
            });
          }
        },
      });
    },
  });

  const mergeTheme = (mode: "light" | "dark", theme: string) => {
    const merged = new Map(blocks.get(`${mode}:sky`) ?? []);
    if (theme !== "sky") {
      for (const [k, v] of blocks.get(`${mode}:${theme}`) ?? []) {
        merged.set(k, v);
      }
    }
    return merged;
  };

  for (const theme of BUILTIN_THEME_IDS) {
    for (const mode of ["light", "dark"] as const) {
      const tokens = mergeTheme(mode, theme);
      const accent = tokens.get("--accent");
      const onAccent = tokens.get("--ink-on-accent");
      if (!accent?.hex || !onAccent?.hex) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: accent?.line ?? onAccent?.line,
          message: `Missing --accent or --ink-on-accent hex token for built-in ${mode} theme "${theme}"`,
        });
        continue;
      }
      const onAccentRatio = wcagContrastRatio(onAccent.hex, accent.hex);
      if (onAccentRatio === null || onAccentRatio < 4.5) {
        found.push({
          rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
          file: rel,
          line: accent.line ?? onAccent.line,
          message: `Built-in ${mode} theme "${theme}" --ink-on-accent (${onAccent.hex}) on --accent (${accent.hex}) measures ${onAccentRatio === null ? "invalid" : `${onAccentRatio.toFixed(2)}:1`}, below WCAG 2.2 AA 4.5:1`,
        });
      }

      if (mode === "light") {
        const accentInk = tokens.get("--accent-ink");
        for (const surfaceProp of LIGHT_ACCENT_SURFACE_TOKENS) {
          const surface = tokens.get(surfaceProp);
          if (!surface?.hex) continue;
          // `sky` 默认浅色保留既定 #2563eb，在主表面均 >= 4.5:1，--inset (#ececef) 4.38:1 由 --accent-ink 承载正文对比度。
          const minAccentRatio =
            theme === "sky" && surfaceProp === "--inset" ? 3.0 : 4.5;
          const accentRatio = wcagContrastRatio(accent.hex, surface.hex);
          if (accentRatio === null || accentRatio < minAccentRatio) {
            found.push({
              rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
              file: rel,
              line: accent.line ?? surface.line,
              message: `Built-in light theme "${theme}" --accent (${accent.hex}) on ${surfaceProp} (${surface.hex}) measures ${accentRatio === null ? "invalid" : `${accentRatio.toFixed(2)}:1`}, below WCAG 2.2 minimum ${minAccentRatio.toFixed(1)}:1`,
            });
          }
          if (accentInk?.hex) {
            const inkRatio = wcagContrastRatio(accentInk.hex, surface.hex);
            if (inkRatio === null || inkRatio < 4.5) {
              found.push({
                rule: "Rule 19 (css-semantic-color-tokens-and-contrast)",
                file: rel,
                line: accentInk.line ?? surface.line,
                message: `Built-in light theme "${theme}" --accent-ink (${accentInk.hex}) on ${surfaceProp} (${surface.hex}) measures ${inkRatio === null ? "invalid" : `${inkRatio.toFixed(2)}:1`}, below WCAG 2.2 AA 4.5:1`,
              });
            }
          }
        }
      }
    }
  }

  return found;
}

function checkCssSemanticColorContracts(): void {
  const tokensPath = path.join(ROOT, "app", "src", "styles", "tokens.css");
  const tokensRel = relPath(tokensPath);
  const tokensText = readFileSync(tokensPath, "utf8");
  for (const v of findSemanticTokenContrastViolations(tokensText, tokensRel)) {
    violations.push(v);
  }
  for (const v of findBuiltInThemeAccentContrastViolations(
    tokensText,
    tokensRel,
  )) {
    violations.push(v);
  }

  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const text = readFileSync(file, "utf8");
    for (const v of findSemanticColorTokenViolations(text, rel)) {
      violations.push(v);
    }
  }
}

// ── Rule 20: Inline DDL ratchet (server/src/**) ────────────────────────────
const INLINE_DDL_RE = /\b(?:CREATE|ALTER)\s+TABLE\b/i;

/**
 * Frozen legacy allowlist of `server/src/**` files that still contain inline
 * `CREATE TABLE` / `ALTER TABLE` literals outside `server/src/db/runtime-tables/**`.
 * Strictly shrinking ratchet: removing inline DDL from a listed file requires
 * removing it here too; adding inline DDL to any unlisted file fails CI.
 */
export const LEGACY_INLINE_DDL_ALLOWLIST: ReadonlySet<string> = new Set([
  "server/src/admin/execution-node-store.ts",
  "server/src/admin/harness-settings.ts",
  "server/src/agents/context-policy-store.ts",
  "server/src/agents/routing-log.ts",
  "server/src/agents/scenario-route-log.ts",
  "server/src/audio/speech-settings.ts",
  "server/src/bot-avatars/service.ts",
  "server/src/bot-threads.ts",
  "server/src/browser-bookmarks/service.ts",
  "server/src/chat-files/library-service.ts",
  "server/src/chat-files/media-models.ts",
  "server/src/chat-files/media-pool-service.ts",
  "server/src/chat-files/service.ts",
  "server/src/chat-shots.ts",
  "server/src/composer/index.ts",
  "server/src/conversations/bindings.ts",
  "server/src/conversations/commands.ts",
  "server/src/conversations/interactions.ts",
  "server/src/conversations/run-journal.ts",
  "server/src/conversations/tool-operations.ts",
  "server/src/devices/store.ts",
  "server/src/github/service.ts",
  "server/src/im/delivery.ts",
  "server/src/im/service.ts",
  "server/src/image-dims/index.ts",
  "server/src/link-preview/service.ts",
  "server/src/local-conversations.ts",
  "server/src/memory-notes/service.ts",
  "server/src/memory-notes/tidy.ts",
  "server/src/pages/service.ts",
  "server/src/personal-sources/delivery.ts",
  "server/src/personal-sources/service.ts",
  "server/src/plugins/app-package.ts",
  "server/src/plugins/mcp-enhancements.ts",
  "server/src/prompts/workbench-store.ts",
  "server/src/schedules/service.ts",
  "server/src/sharing/service.ts",
  "server/src/skills-chisa/version-store.ts",
  "server/src/task-center/proactive-gate.ts",
  "server/src/task-center/roots.ts",
  "server/src/task-center/service.ts",
  "server/src/thread-inbox.ts",
  "server/src/thread-truncate.ts",
  "server/src/vault/service.ts",
  "server/src/web/search-settings.ts",
  "server/src/workers/repository.ts",
]);

function isPermittedRuntimeDdlFile(relFile: string): boolean {
  return (
    relFile.startsWith("server/src/db/runtime-tables/") ||
    relFile === "server/src/db/pglite-client.ts"
  );
}

export function findInlineDdlViolations(
  sf: ts.SourceFile,
  relFile: string,
  allowlist: ReadonlySet<string> = LEGACY_INLINE_DDL_ALLOWLIST,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("server/src/")) return [];
  if (isPermittedRuntimeDdlFile(normalized)) return [];

  const hitLines: number[] = [];
  const visit = (node: ts.Node) => {
    if (isTextNode(node) && INLINE_DDL_RE.test(node.text)) {
      hitLines.push(lineOf(sf, node));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const isAllowed = allowlist.has(normalized);
  if (hitLines.length > 0 && !isAllowed) {
    return hitLines.map((line) => ({
      rule: "Rule 20 (inline-ddl-ratchet)",
      file: normalized,
      line,
      message:
        "Inline CREATE/ALTER TABLE literal forbidden outside server/src/db/runtime-tables/**; place runtime schema DDL in a domain module under server/src/db/runtime-tables/.",
    }));
  }
  if (hitLines.length === 0 && isAllowed) {
    return [
      {
        rule: "Rule 20 (inline-ddl-ratchet)",
        file: normalized,
        message:
          "Legacy inline DDL allowlist entry no longer contains CREATE/ALTER TABLE literals; remove it from LEGACY_INLINE_DDL_ALLOWLIST to tighten the ratchet.",
      },
    ];
  }
  return [];
}

function checkInlineDdlRatchet(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  const seenFiles = new Set<string>();
  for (const file of collectFiles(serverSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    seenFiles.add(rel);
    const { sf } = parseSource(file);
    for (const v of findInlineDdlViolations(sf, rel)) {
      violations.push(v);
    }
  }
  for (const entry of LEGACY_INLINE_DDL_ALLOWLIST) {
    if (!seenFiles.has(entry)) {
      addViolation(
        "Rule 20 (inline-ddl-ratchet)",
        entry,
        "Stale entry in LEGACY_INLINE_DDL_ALLOWLIST does not exist on disk; remove it.",
      );
    }
  }
}

// ============================================================================
// Rules 21–23: Frontend UX Copy, Focus-Visible Modality & Feedback Surface Guards
// ============================================================================

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

const NON_RENDERED_JSX_ATTRS: ReadonlySet<string> = new Set([
  "className",
  "class",
  "style",
  "key",
  "id",
  "ref",
  "slot",
  "d",
  "viewBox",
  "points",
  "transform",
  "fill",
  "stroke",
  "clipPath",
  "mask",
  "filter",
  "xmlns",
  "href",
  "src",
  "srcSet",
  "to",
  "from",
  "params",
  "search",
  "hash",
  "target",
  "rel",
  "download",
  "type",
  "name",
  "htmlFor",
  "for",
  "form",
  "pattern",
  "accept",
  "autoComplete",
  "inputMode",
  "enterKeyHint",
  "role",
  "aria-labelledby",
  "aria-describedby",
  "aria-controls",
  "aria-owns",
  "aria-activedescendant",
  "testId",
]);

function isNonRenderedJsxAttrName(attrName: string): boolean {
  if (NON_RENDERED_JSX_ATTRS.has(attrName)) return true;
  if (attrName.startsWith("data-")) return true;
  if (/^on[A-Z]/.test(attrName)) return true;
  return false;
}

function hasIsolatedSingleEmDash(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) !== 0x2014) continue;
    const prevIsEm = i > 0 && text.charCodeAt(i - 1) === 0x2014;
    const nextIsEm = i + 1 < text.length && text.charCodeAt(i + 1) === 0x2014;
    if (!prevIsEm && !nextIsEm) return true;
  }
  return false;
}

export function findJsxCjkSingleEmDashViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (
    !normalized.startsWith("app/src/") ||
    !normalized.endsWith(".tsx") ||
    isVendorFile(normalized)
  ) {
    return [];
  }

  const found: Violation[] = [];
  const reportIfMixed = (text: string, node: ts.Node) => {
    if (CJK_CHAR_RE.test(text) && hasIsolatedSingleEmDash(text)) {
      found.push({
        rule: "Rule 21 (jsx-cjk-no-single-em-dash)",
        file: normalized,
        line: lineOf(sf, node),
        message:
          'JSX Chinese copy must not mix isolated single English em-dash "—" (\\u2014); use standard Chinese punctuation (，/：/——/·) or rewrite naturally',
      });
    }
  };

  const inspectJsxAttributes = (attrs: ts.JsxAttributes) => {
    for (const prop of attrs.properties) {
      if (ts.isJsxAttribute(prop)) {
        if (!prop.initializer) continue;
        const attrName = prop.name.getText(sf);
        const rendered = !isNonRenderedJsxAttrName(attrName);
        visit(prop.initializer, rendered);
      } else if (ts.isJsxSpreadAttribute(prop)) {
        visit(prop.expression, false);
      }
    }
  };

  const inspectJsxChildren = (children: ts.NodeArray<ts.JsxChild>) => {
    for (const child of children) {
      if (ts.isJsxText(child)) {
        reportIfMixed(child.text, child);
      } else if (ts.isJsxExpression(child)) {
        if (child.expression) visit(child.expression, true);
      } else {
        visit(child, false);
      }
    }
  };

  const visit = (node: ts.Node, inRenderedText: boolean) => {
    if (ts.isJsxElement(node)) {
      inspectJsxAttributes(node.openingElement.attributes);
      inspectJsxChildren(node.children);
      return;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      inspectJsxAttributes(node.attributes);
      return;
    }
    if (ts.isJsxFragment(node)) {
      inspectJsxChildren(node.children);
      return;
    }
    if (inRenderedText) {
      if (ts.isStringLiteralLike(node)) {
        reportIfMixed(node.text, node);
        return;
      }
      if (ts.isTemplateExpression(node)) {
        const combinedStatic = [
          node.head.text,
          ...node.templateSpans.map((span) => span.literal.text),
        ].join(" ");
        reportIfMixed(combinedStatic, node);
        for (const span of node.templateSpans) {
          visit(span.expression, true);
        }
        return;
      }
      if (ts.isCallExpression(node)) {
        visit(node.expression, false);
        for (const arg of node.arguments) {
          visit(arg, false);
        }
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, inRenderedText));
  };

  visit(sf, false);
  return found;
}

export const FOCUS_VISIBLE_MATCHES_ALLOWLIST: ReadonlySet<string> = new Set([
  "app/src/lib/focus-modality.ts",
  "app/src/components/layout/toggle-tip.tsx",
  "app/src/components/rich-previews/link-card.tsx",
]);

function exprContainsFocusVisibleSelector(
  expr: ts.Expression,
  stringBindings: ReadonlyMap<string, string>,
): boolean {
  const unwrapped = unwrapExpr(expr);
  if (ts.isStringLiteralLike(unwrapped)) {
    return unwrapped.text.includes(":focus-visible");
  }
  if (ts.isTemplateExpression(unwrapped)) {
    if (unwrapped.head.text.includes(":focus-visible")) return true;
    return unwrapped.templateSpans.some((span) =>
      span.literal.text.includes(":focus-visible"),
    );
  }
  if (ts.isIdentifier(unwrapped)) {
    const bound = stringBindings.get(unwrapped.text);
    return bound ? bound.includes(":focus-visible") : false;
  }
  return false;
}

export function findRawFocusVisibleMatchesViolations(
  sf: ts.SourceFile,
  relFile: string,
  allowlist: ReadonlySet<string> = FOCUS_VISIBLE_MATCHES_ALLOWLIST,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("app/src/") || isVendorFile(normalized)) return [];
  if (allowlist.has(normalized)) return [];

  const stringBindings = new Map<string, string>();
  const collectStrings = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer
    ) {
      const init = unwrapExpr(node.initializer);
      if (ts.isStringLiteralLike(init)) {
        stringBindings.set(node.name.text, init.text);
      }
    }
    ts.forEachChild(node, collectStrings);
  };
  collectStrings(sf);

  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpr(node.expression);
      const isMatchesCall =
        (ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "matches") ||
        (ts.isElementAccessExpression(callee) &&
          callee.argumentExpression !== undefined &&
          ts.isStringLiteralLike(callee.argumentExpression) &&
          callee.argumentExpression.text === "matches");
      const arg0 = node.arguments[0];
      if (
        isMatchesCall &&
        arg0 &&
        exprContainsFocusVisibleSelector(arg0, stringBindings)
      ) {
        found.push({
          rule: "Rule 22 (ui-no-raw-focus-visible-matches)",
          file: normalized,
          line: lineOf(sf, node),
          message:
            'Direct DOM .matches(":focus-visible") query is forbidden outside focus/lazy-trigger primitives; use focus-modality or CSS :focus-visible',
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function jsxAttrContainsStringToken(
  attr: ts.JsxAttribute,
  predicate: (text: string) => boolean,
): boolean {
  if (!attr.initializer) return false;
  let matched = false;
  const visit = (node: ts.Node) => {
    if (matched) return;
    if (isTextNode(node) && predicate(node.text)) {
      matched = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(attr.initializer);
  return matched;
}

function hasTailwindFixedPositionClass(text: string): boolean {
  for (const rawToken of text.split(/\s+/)) {
    if (!rawToken) continue;
    const base = (rawToken.split(":").pop() ?? rawToken).replace(/^!/, "");
    if (base === "fixed") return true;
  }
  return false;
}

function jsxStyleAttrHasFixedPosition(attr: ts.JsxAttribute): boolean {
  if (!attr.initializer || !ts.isJsxExpression(attr.initializer)) return false;
  let hasFixed = false;
  const visit = (node: ts.Node) => {
    if (hasFixed) return;
    if (
      ts.isPropertyAssignment(node) &&
      getPropertyNameText(node.name) === "position"
    ) {
      const val = unwrapExpr(node.initializer);
      if (ts.isStringLiteralLike(val) && val.text.trim() === "fixed") {
        hasFixed = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(attr.initializer);
  return hasFixed;
}

export function findFloatingRawAlertBannerViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("app/src/routes/") || isVendorFile(normalized)) {
    return [];
  }

  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = ts.isIdentifier(node.tagName) ? node.tagName.text : null;
      if (tagName && /^[a-z]/.test(tagName)) {
        let hasRoleAlert = false;
        let hasFixedPosition = false;

        for (const prop of node.attributes.properties) {
          if (!ts.isJsxAttribute(prop)) continue;
          const attrName = prop.name.getText(sf);
          if (attrName === "role") {
            if (
              jsxAttrContainsStringToken(prop, (txt) =>
                txt.trim().split(/\s+/).includes("alert"),
              )
            ) {
              hasRoleAlert = true;
            }
          } else if (attrName === "className") {
            if (
              jsxAttrContainsStringToken(prop, hasTailwindFixedPositionClass)
            ) {
              hasFixedPosition = true;
            }
          } else if (attrName === "style") {
            if (jsxStyleAttrHasFixedPosition(prop)) {
              hasFixedPosition = true;
            }
          }
        }

        if (hasRoleAlert && hasFixedPosition) {
          found.push({
            rule: "Rule 23 (ui-no-floating-raw-alert-banner)",
            file: normalized,
            line: lineOf(sf, node),
            message: `Raw floating global alert element <${tagName} role="alert"> with fixed positioning is forbidden in route files; use canonical Toast, ErrorCard, Dialog, or inline field status`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkFrontendUxCopyAndSurfaceGuards(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const v of findJsxCjkSingleEmDashViolations(sf, rel)) {
      violations.push(v);
    }
    for (const v of findRawFocusVisibleMatchesViolations(sf, rel)) {
      violations.push(v);
    }
    for (const v of findFloatingRawAlertBannerViolations(sf, rel)) {
      violations.push(v);
    }
  }
}

// ── Rule 24: Project-wide prohibition on focus outlines, rings, and borders ──

const FOCUS_PSEUDO_CLASSES = new Set([
  "focus",
  "focus-visible",
  "focus-within",
]);

const FOCUS_BORDER_SHORTHAND_PROPS = new Set([
  "border",
  "border-top",
  "border-right",
  "border-bottom",
  "border-left",
  "border-inline",
  "border-inline-start",
  "border-inline-end",
  "border-block",
  "border-block-start",
  "border-block-end",
]);

const FOCUS_BORDER_COLOR_PROPS = new Set([
  "border-color",
  "border-top-color",
  "border-right-color",
  "border-bottom-color",
  "border-left-color",
  "border-inline-color",
  "border-inline-start-color",
  "border-inline-end-color",
  "border-block-color",
  "border-block-start-color",
  "border-block-end-color",
]);

const FOCUS_BORDER_WIDTH_PROPS = new Set([
  "border-width",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "border-inline-width",
  "border-inline-start-width",
  "border-inline-end-width",
  "border-block-width",
  "border-block-start-width",
  "border-block-end-width",
]);

const FOCUS_BORDER_STYLE_PROPS = new Set([
  "border-style",
  "border-top-style",
  "border-right-style",
  "border-bottom-style",
  "border-left-style",
  "border-inline-style",
  "border-inline-start-style",
  "border-inline-end-style",
  "border-block-style",
  "border-block-start-style",
  "border-block-end-style",
]);

const ZERO_LENGTH_RE = /^0(?:px|em|rem|%)?$/i;
const ZERO_BOX_SHADOW_RE =
  /^(?:inset\s+)?0(?:px)?(?:\s+0(?:px)?){1,3}(?:\s*(?:#0000|rgba\(\s*0\s*,\s*0\s*,\s*0\s*,\s*0\s*\))|\s+transparent)?$/i;

function selectorHasActiveFocusPseudo(selector: csstree.Selector): boolean {
  let hasFocus = false;
  let notDepth = 0;
  csstree.walk(selector, {
    enter(node: csstree.CssNode) {
      if (node.type === "PseudoClassSelector") {
        const name = node.name.toLowerCase();
        if (name === "not") {
          notDepth++;
          return;
        }
        if (notDepth === 0 && FOCUS_PSEUDO_CLASSES.has(name)) {
          hasFocus = true;
        }
      }
    },
    leave(node: csstree.CssNode) {
      if (
        node.type === "PseudoClassSelector" &&
        node.name.toLowerCase() === "not"
      ) {
        notDepth--;
      }
    },
  });
  return hasFocus;
}

function getActiveFocusSelectors(prelude: csstree.CssNode): string[] {
  const matched: string[] = [];
  if (prelude.type === "SelectorList") {
    prelude.children.forEach((child) => {
      if (child.type === "Selector" && selectorHasActiveFocusPseudo(child)) {
        matched.push(csstree.generate(child).trim());
      }
    });
  }
  return matched;
}

function isAllowedFocusOutlineSuppression(prop: string, val: string): boolean {
  const normalized = val.replace(/\s+/g, " ").trim().toLowerCase();
  if (prop === "outline") {
    return (
      normalized === "none" ||
      ZERO_LENGTH_RE.test(normalized) ||
      normalized === "0 none" ||
      normalized === "0px none"
    );
  }
  if (prop === "outline-style") return normalized === "none";
  if (prop === "outline-width" || prop === "outline-offset") {
    return ZERO_LENGTH_RE.test(normalized);
  }
  if (prop === "outline-color") return normalized === "transparent";
  return false;
}

function isAllowedFocusBoxShadowSuppression(val: string): boolean {
  const normalized = val.replace(/\s+/g, " ").trim().toLowerCase();
  return normalized === "none" || ZERO_BOX_SHADOW_RE.test(normalized);
}

/* Rule 24 窄豁免：仅 .glass-composer 的聚焦上浮投影（elevation drop shadow）。
 * 规则意图是禁光晕式 focus-ring（`0 0 0 Npx color`，零偏移圆环描边），
 * 而带正 Y 偏移/负 spread 的上浮投影是悬浮高程，不是 ring：
 * 用户 2026-12-11（commit 1f0571ff）与 2026-12-27 两次明确要求 composer 聚焦悬浮阴影。
 * ring 模式、其他选择器的 focus 阴影、focus 边框仍一律禁止。 */
const GLASS_COMPOSER_FOCUS_RE = /\.glass-composer\b/;
/* 光晕 ring 层：x/y 偏移皆零（`0 0 …` 或 `inset 0 0 …` 开头的阴影层），
 * 正是 Rule 24 要禁的 focus-ring 形态；带非零偏移的上浮投影不匹配。 */
const FOCUS_RING_LAYER_RE = /(?:^|,)\s*(?:inset\s+)?0(?:px)?\s+0(?:px)?(?:\s|,|$)/;

function isAllowedComposerElevationShadow(
  focusLabel: string,
  val: string,
): boolean {
  if (!GLASS_COMPOSER_FOCUS_RE.test(focusLabel)) return false;
  const normalized = val.replace(/\s+/g, " ").trim().toLowerCase();
  if (normalized === "none" || normalized.length === 0) return false;
  return !FOCUS_RING_LAYER_RE.test(normalized);
}

function isAllowedFocusBorderSuppression(prop: string, val: string): boolean {
  const normalized = val.replace(/\s+/g, " ").trim().toLowerCase();
  if (FOCUS_BORDER_COLOR_PROPS.has(prop)) {
    return normalized === "transparent";
  }
  if (FOCUS_BORDER_STYLE_PROPS.has(prop)) {
    return normalized === "none";
  }
  if (FOCUS_BORDER_WIDTH_PROPS.has(prop)) {
    return ZERO_LENGTH_RE.test(normalized);
  }
  if (FOCUS_BORDER_SHORTHAND_PROPS.has(prop)) {
    return (
      normalized === "none" ||
      ZERO_LENGTH_RE.test(normalized) ||
      normalized === "0 none" ||
      normalized === "0px none" ||
      normalized === "0 solid transparent" ||
      normalized === "0px solid transparent" ||
      normalized === "none transparent"
    );
  }
  return false;
}

function walkCssFocusViolations(
  ast: csstree.CssNode,
  rel: string,
  found: Violation[],
  lineOffset: number,
  inheritedFocusLabel?: string,
): void {
  const focusStack: string[] = inheritedFocusLabel ? [inheritedFocusLabel] : [];

  csstree.walk(ast, {
    enter(node: csstree.CssNode) {
      if (node.type !== "Rule") return;
      const focusSelectors = getActiveFocusSelectors(node.prelude);
      const activeFocusLabel =
        focusSelectors[0] ?? focusStack[focusStack.length - 1];
      if (focusSelectors.length > 0) {
        focusStack.push(focusSelectors[0]);
      }

      node.block.children.forEach((child) => {
        if (child.type === "Raw" && child.value.includes("{")) {
          try {
            const nestedAst = csstree.parse(child.value, { positions: true });
            const childOffset = lineOffset + ((child.loc?.start.line ?? 1) - 1);
            walkCssFocusViolations(
              nestedAst,
              rel,
              found,
              childOffset,
              activeFocusLabel,
            );
          } catch {
            // Ignore non-CSS raw fragments.
          }
          return;
        }
        if (!activeFocusLabel || child.type !== "Declaration") return;
        const prop = child.property.toLowerCase();
        const rawVal = csstree.generate(child.value).trim();
        const rawLine = child.loc?.start.line ?? node.loc?.start.line;
        const line = rawLine !== undefined ? rawLine + lineOffset : undefined;

        if (
          prop === "outline" ||
          prop === "outline-style" ||
          prop === "outline-width" ||
          prop === "outline-color" ||
          prop === "outline-offset"
        ) {
          if (!isAllowedFocusOutlineSuppression(prop, rawVal)) {
            found.push({
              rule: "Rule 24 (no-focus-border)",
              file: rel,
              line,
              message: `Focus rule "${activeFocusLabel}" must not apply "${prop}: ${rawVal}" (focus outlines are forbidden; use outline: none)`,
            });
          }
        } else if (prop === "box-shadow") {
          if (
            !isAllowedFocusBoxShadowSuppression(rawVal) &&
            !isAllowedComposerElevationShadow(activeFocusLabel, rawVal)
          ) {
            found.push({
              rule: "Rule 24 (no-focus-border)",
              file: rel,
              line,
              message: `Focus rule "${activeFocusLabel}" must not apply focus-ring "box-shadow: ${rawVal}"`,
            });
          }
        } else if (
          FOCUS_BORDER_SHORTHAND_PROPS.has(prop) ||
          FOCUS_BORDER_COLOR_PROPS.has(prop) ||
          FOCUS_BORDER_WIDTH_PROPS.has(prop) ||
          FOCUS_BORDER_STYLE_PROPS.has(prop)
        ) {
          if (!isAllowedFocusBorderSuppression(prop, rawVal)) {
            found.push({
              rule: "Rule 24 (no-focus-border)",
              file: rel,
              line,
              message: `Focus rule "${activeFocusLabel}" must not highlight border via "${prop}: ${rawVal}"`,
            });
          }
        }
      });
    },
    leave(node: csstree.CssNode) {
      if (node.type !== "Rule") return;
      if (getActiveFocusSelectors(node.prelude).length > 0) {
        focusStack.pop();
      }
    },
  });
}

export function findCssNoFocusBorderViolations(
  cssText: string,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true });
  walkCssFocusViolations(ast, rel, found, 0);
  return found;
}

function splitTailwindTopLevelColons(token: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i++) {
    const ch = token[i];
    if (ch === "[" || ch === "(") depth++;
    else if (ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) {
      parts.push(token.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(token.slice(start));
  return parts;
}

const TAILWIND_FOCUS_VARIANT_RE =
  /^(?:(?:peer|group)-)?focus(?:-visible|-within)?(?:\/[\w-]+)?$/i;
const TAILWIND_ALLOWED_FOCUS_BORDER_RE =
  /^border-(?:[trblxyse]-)?(?:0|none|transparent)$/i;
const TAILWIND_FOCUS_RING_SHADOW_RE = /^shadow-\[.*0_0_0_/i;

function isTailwindFocusVariant(variant: string): boolean {
  if (TAILWIND_FOCUS_VARIANT_RE.test(variant)) return true;
  if (/:focus(?:-visible|-within)?\b/i.test(variant)) {
    const strippedNot = stripPseudoCall(variant, "not");
    if (/:focus(?:-visible|-within)?\b/i.test(strippedNot)) return true;
  }
  return false;
}

function isForbiddenTailwindFocusUtility(rawUtil: string): boolean {
  const u = rawUtil.replace(/^!|!$/g, "");
  if (u === "outline" || u.startsWith("outline-")) {
    return (
      u !== "outline-none" &&
      u !== "outline-0" &&
      u !== "outline-offset-0" &&
      u !== "outline-transparent"
    );
  }
  if (u === "ring" || u.startsWith("ring-")) {
    return u !== "ring-0" && u !== "ring-none" && u !== "ring-transparent";
  }
  if (u === "border" || u.startsWith("border-")) {
    if (
      TAILWIND_ALLOWED_FOCUS_BORDER_RE.test(u) ||
      u === "border-collapse" ||
      u === "border-separate" ||
      u.startsWith("border-spacing-")
    ) {
      return false;
    }
    return true;
  }
  if (TAILWIND_FOCUS_RING_SHADOW_RE.test(u)) {
    return true;
  }
  return false;
}

export function findTsxNoFocusBorderViolations(
  sf: ts.SourceFile,
  rel: string,
): Violation[] {
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (isTextNode(node)) {
      const line = lineOf(sf, node);
      for (const rawToken of node.text.split(/\s+/)) {
        if (!rawToken?.includes(":")) continue;
        const parts = splitTailwindTopLevelColons(rawToken);
        if (parts.length < 2) continue;
        const util = parts[parts.length - 1];
        const variants = parts.slice(0, -1);
        if (
          util &&
          variants.some(isTailwindFocusVariant) &&
          isForbiddenTailwindFocusUtility(util)
        ) {
          found.push({
            rule: "Rule 24 (no-focus-border)",
            file: rel,
            line,
            message: `Tailwind focus outline/ring/border utility "${rawToken}" is forbidden (focus borders/outlines/rings are prohibited project-wide)`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function checkNoFocusBorder(): void {
  const cssRoots = [
    path.join(ROOT, "app", "src"),
    path.join(ROOT, "pc", "src"),
    path.join(ROOT, "deploy", "public"),
    path.join(ROOT, "browser-extension", "src"),
    path.join(ROOT, "server", "src"),
    path.join(ROOT, "agent-computer", "src"),
  ];
  for (const dir of cssRoots) {
    for (const file of collectFiles(dir, (n) => n.endsWith(".css"))) {
      const rel = relPath(file);
      if (isVendorFile(rel)) continue;
      for (const v of findCssNoFocusBorderViolations(
        readFileSync(file, "utf8"),
        rel,
      )) {
        violations.push(v);
      }
    }
  }
  const tsxRoots = [
    path.join(ROOT, "app", "src"),
    path.join(ROOT, "browser-extension", "src"),
  ];
  for (const dir of tsxRoots) {
    for (const file of collectFiles(dir, (n) =>
      SOURCE_EXTS.has(path.extname(n)),
    )) {
      const rel = relPath(file);
      if (isVendorFile(rel)) continue;
      const { sf } = parseSource(file);
      for (const v of findTsxNoFocusBorderViolations(sf, rel)) {
        violations.push(v);
      }
    }
  }
}

/* ── Rule 25: Full-matrix skin contrast (6 themes × light/dark × phone overrides) ── */

type RgbaColor = [number, number, number, number];

const CSS_NAMED_COLORS: Record<string, RgbaColor> = {
  black: [0, 0, 0, 1],
  transparent: [0, 0, 0, 0],
  white: [255, 255, 255, 1],
};

const FULL_MATRIX_SURFACES = [
  "--stage-bg",
  "--chrome-bg",
  "--card-bg",
  "--card-bg-elevated",
  "--inset",
  "--control-bg",
  "--surface-solid-panel",
  "--surface-solid-elevated",
  "--surface-solid-bubble",
  "--surface-solid-inset",
  "--surface-solid-control",
] as const;

const FULL_MATRIX_INKS = [
  "--ink-1",
  "--ink-2",
  "--ink-3",
  "--ink-4",
] as const;

const FULL_MATRIX_STATUS = [
  "--sem-success",
  "--sem-warn",
  "--sem-danger",
] as const;

const FULL_MATRIX_STATUS_SURFACES = [
  "--stage-bg",
  "--chrome-bg",
  "--card-bg",
  "--card-bg-elevated",
  "--inset",
] as const;

const FULL_MATRIX_SURFACE_PAIRS: readonly (readonly [string, string])[] = [
  ["--stage-bg", "--chrome-bg"],
  ["--stage-bg", "--card-bg"],
  ["--stage-bg", "--inset"],
  ["--stage-bg", "--control-bg"],
  ["--card-bg", "--card-bg-elevated"],
  ["--card-bg", "--inset"],
  ["--inset", "--control-bg"],
  ["--surface-solid-panel", "--surface-solid-elevated"],
  ["--surface-solid-panel", "--surface-solid-inset"],
];

const SURFACE_DISTINGUISHABILITY_MIN = 1.03;
const SURFACE_DISTINGUISHABILITY_BASELINE_PATH = path.join(
  ROOT,
  "scripts",
  "surface-contrast-baseline.json",
);

const PHONE_MEDIA_RE =
  /max-width:\s*(?:767\.98|767|768)px|width\s*<=\s*(?:767\.98|767|768)px/i;

function discoverMatrixThemes(blocks: ThemeTokenBlocks): string[] {
  const themes = new Set<string>(["sky"]);
  for (const key of blocks.keys()) {
    const [mode, theme] = key.split(":");
    if ((mode === "light" || mode === "dark") && theme) themes.add(theme);
  }
  return [...themes].sort();
}

function readSurfaceContrastBaseline(): Record<string, number> {
  if (!existsSync(SURFACE_DISTINGUISHABILITY_BASELINE_PATH)) return {};
  try {
    const parsed = JSON.parse(
      readFileSync(SURFACE_DISTINGUISHABILITY_BASELINE_PATH, "utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (typeof value === "number" && Number.isFinite(value) && value > 0) {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function parseHexColor(hex: string): RgbaColor | null {
  const clean = hex.replace(/^#/, "");
  if (clean.length === 3) {
    const r = Number.parseInt(clean[0] + clean[0], 16);
    const g = Number.parseInt(clean[1] + clean[1], 16);
    const b = Number.parseInt(clean[2] + clean[2], 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b, 1];
  }
  if (clean.length === 6) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return null;
    return [r, g, b, 1];
  }
  if (clean.length === 8) {
    const r = Number.parseInt(clean.slice(0, 2), 16);
    const g = Number.parseInt(clean.slice(2, 4), 16);
    const b = Number.parseInt(clean.slice(4, 6), 16);
    const a = Number.parseInt(clean.slice(6, 8), 16) / 255;
    if (Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) || Number.isNaN(a)) {
      return null;
    }
    return [r, g, b, a];
  }
  return null;
}

function resolveCssVars(
  value: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): string {
  if (depth > 20) return value;
  let changed = false;
  const next = value.replace(
    /var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+))?\)/g,
    (_match, name: string, fallback?: string) => {
      const resolved = vars.get(name);
      if (resolved !== undefined) {
        changed = true;
        return resolved;
      }
      return fallback ?? "";
    },
  );
  return changed ? resolveCssVars(next, vars, depth + 1) : next;
}

function splitTopLevelCommas(input: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const light = Math.max(0, Math.min(1, l));
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) [r, g, b] = [c, x, 0];
  else if (hue < 120) [r, g, b] = [x, c, 0];
  else if (hue < 180) [r, g, b] = [0, c, x];
  else if (hue < 240) [r, g, b] = [0, x, c];
  else if (hue < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}

function parseCssColor(
  input: string,
  vars: ReadonlyMap<string, string>,
  depth = 0,
): RgbaColor | null {
  if (depth > 20) return null;
  const raw = input.trim();
  if (!raw) return null;
  const resolved = resolveCssVars(raw, vars).trim();
  if (!resolved) return null;
  if (resolved.startsWith("#")) return parseHexColor(resolved);
  const lower = resolved.toLowerCase();
  if (CSS_NAMED_COLORS[lower]) return CSS_NAMED_COLORS[lower];
  if (lower.startsWith("rgb(") || lower.startsWith("rgba(")) {
    const inner = resolved.slice(resolved.indexOf("(") + 1, resolved.lastIndexOf(")")).trim();
    let parts: string[];
    if (inner.includes(",")) {
      parts = inner.split(",").map((part) => part.trim());
    } else {
      const [rgbPart, alphaPart] = inner.split("/").map((part) => part.trim());
      parts = [...(rgbPart ?? "").split(/\s+/), ...(alphaPart ? [alphaPart] : [])];
    }
    if (parts.length < 3) return null;
    const channel = (part: string) =>
      part.endsWith("%") ? Number(part.slice(0, -1)) * 2.55 : Number(part);
    const alpha = (part: string | undefined) => {
      if (part === undefined) return 1;
      return part.endsWith("%") ? Number(part.slice(0, -1)) / 100 : Number(part);
    };
    const r = channel(parts[0] ?? "");
    const g = channel(parts[1] ?? "");
    const b = channel(parts[2] ?? "");
    const a = alpha(parts[3]);
    if ([r, g, b, a].some((value) => Number.isNaN(value))) return null;
    return [r, g, b, a];
  }
  if (lower.startsWith("hsl(") || lower.startsWith("hsla(")) {
    const inner = resolved.slice(resolved.indexOf("(") + 1, resolved.lastIndexOf(")")).trim();
    let parts: string[];
    if (inner.includes(",")) {
      parts = inner.split(",").map((part) => part.trim());
    } else {
      const [hslPart, alphaPart] = inner.split("/").map((part) => part.trim());
      parts = [...(hslPart ?? "").split(/\s+/), ...(alphaPart ? [alphaPart] : [])];
    }
    if (parts.length < 3) return null;
    const h = Number((parts[0] ?? "").replace(/deg$/i, ""));
    const s = Number((parts[1] ?? "").replace(/%$/, "")) / 100;
    const l = Number((parts[2] ?? "").replace(/%$/, "")) / 100;
    const aPart = parts[3];
    const a = aPart === undefined ? 1 : aPart.endsWith("%") ? Number(aPart.slice(0, -1)) / 100 : Number(aPart);
    if ([h, s, l, a].some((value) => Number.isNaN(value))) return null;
    const [r, g, b] = hslToRgb(h, s, l);
    return [r, g, b, a];
  }
  if (lower.startsWith("color-mix(")) {
    const inner = resolved.slice(resolved.indexOf("(") + 1, resolved.lastIndexOf(")"));
    const args = splitTopLevelCommas(inner);
    if (args.length < 3) return null;
    const space = (args[0] ?? "").toLowerCase().replace(/^in\s+/, "").trim();
    if (space !== "srgb") return null;
    const parseArg = (arg: string): { color: RgbaColor; pct: number } | null => {
      const match = /^(.*?)\s+(\d+(?:\.\d+)?)%$/.exec(arg.trim());
      if (match) {
        const color = parseCssColor(match[1] ?? "", vars, depth + 1);
        return color ? { color, pct: Number(match[2]) } : null;
      }
      const color = parseCssColor(arg, vars, depth + 1);
      return color ? { color, pct: 50 } : null;
    };
    const first = parseArg(args[1] ?? "");
    const second = parseArg(args[2] ?? "");
    if (!first || !second) return null;
    let p1 = first.pct;
    let p2 = second.pct;
    if (p1 === 50 && p2 === 50) {
      p1 = 50;
      p2 = 50;
    } else if (p1 === 50) {
      p1 = 100 - p2;
    } else if (p2 === 50) {
      p2 = 100 - p1;
    }
    const total = p1 + p2;
    if (total <= 0) return null;
    const w1 = p1 / total;
    const w2 = p2 / total;
    const alpha = first.color[3] * w1 + second.color[3] * w2;
    if (alpha <= 0) return [0, 0, 0, 0];
    const channel = (index: 0 | 1 | 2) =>
      (first.color[index] * first.color[3] * w1 +
        second.color[index] * second.color[3] * w2) /
      alpha;
    return [channel(0), channel(1), channel(2), alpha];
  }
  return null;
}

function blendRgbaOver(fg: RgbaColor, bg: RgbaColor): RgbaColor {
  const alpha = fg[3];
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
    1,
  ];
}

function relativeLuminanceRgba(color: RgbaColor): number {
  const channel = (value: number) => {
    const s = value / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel(color[0]) +
    0.7152 * channel(color[1]) +
    0.0722 * channel(color[2])
  );
}

function contrastRatioRgba(fg: RgbaColor, bg: RgbaColor): number {
  const composited = blendRgbaOver(fg, bg);
  const lumFg = relativeLuminanceRgba(composited);
  const lumBg = relativeLuminanceRgba(bg);
  const lighter = Math.max(lumFg, lumBg);
  const darker = Math.min(lumFg, lumBg);
  return (lighter + 0.05) / (darker + 0.05);
}

type ThemeTokenBlocks = Map<string, Map<string, string>>;

function parseThemeTokenBlocks(tokensCssText: string): ThemeTokenBlocks {
  const ast = csstree.parse(tokensCssText, {
    positions: true,
    parseCustomProperty: true,
  });
  const blocks: ThemeTokenBlocks = new Map();
  const getBlock = (key: string): Map<string, string> => {
    let block = blocks.get(key);
    if (!block) {
      block = new Map();
      blocks.set(key, block);
    }
    return block;
  };
  const recordRule = (rule: csstree.Rule, phone: boolean) => {
    if (rule.prelude.type !== "SelectorList") return;
    const targets: Array<{ mode: "light" | "dark"; theme: string }> = [];
    rule.prelude.children.forEach((child) => {
      if (child.type !== "Selector") return;
      const selector = csstree.generate(child).trim();
      if (selector === ":root" || selector === "html:not(.dark)") {
        targets.push({ mode: "light", theme: "sky" });
        return;
      }
      if (selector === "html.dark" || selector === ".dark") {
        targets.push({ mode: "dark", theme: "sky" });
        return;
      }
      const darkMatch =
        /^(?:html)?\.dark\[data-theme=["']([a-z0-9-]+)["']\]$/i.exec(selector);
      if (darkMatch?.[1]) {
        targets.push({ mode: "dark", theme: darkMatch[1].toLowerCase() });
        return;
      }
      const lightMatch = /^(?:html)?\[data-theme=["']([a-z0-9-]+)["']\]$/i.exec(
        selector,
      );
      if (lightMatch?.[1]) {
        targets.push({ mode: "light", theme: lightMatch[1].toLowerCase() });
      }
    });
    if (targets.length === 0) return;
    csstree.walk(rule.block, {
      visit: "Declaration",
      enter(decl) {
        if (!decl.property.startsWith("--")) return;
        const value = csstree.generate(decl.value).trim();
        for (const target of targets) {
          const key = `${target.mode}:${target.theme}${phone ? ":phone" : ""}`;
          getBlock(key).set(decl.property, value);
        }
      },
    });
  };
  const phoneAtRules = new WeakSet<csstree.Atrule>();
  let mediaDepth = 0;
  let phoneDepth = 0;
  csstree.walk(ast, {
    enter(node: csstree.CssNode) {
      if (node.type === "Atrule" && node.name.toLowerCase() === "media") {
        mediaDepth += 1;
      if (
        node.prelude &&
        PHONE_MEDIA_RE.test(csstree.generate(node.prelude))
      ) {
        phoneAtRules.add(node);
        phoneDepth += 1;
      }
      }
      if (node.type === "Rule") {
        if (mediaDepth > 0 && phoneDepth === 0) return;
        recordRule(node, phoneDepth > 0);
      }
    },
    leave(node: csstree.CssNode) {
      if (node.type === "Atrule" && node.name.toLowerCase() === "media") {
        if (phoneAtRules.has(node)) phoneDepth -= 1;
        mediaDepth -= 1;
      }
    },
  });
  return blocks;
}

function resolveThemeTokens(
  blocks: ThemeTokenBlocks,
  mode: "light" | "dark",
  theme: string,
  phone: boolean,
): Map<string, string> {
  const merged = new Map<string, string>(blocks.get("light:sky") ?? []);
  if (mode === "dark") {
    for (const [key, value] of blocks.get("dark:sky") ?? []) {
      merged.set(key, value);
    }
  }
  if (theme !== "sky") {
    for (const [key, value] of blocks.get(`${mode}:${theme}`) ?? []) {
      merged.set(key, value);
    }
  }
  if (phone) {
    for (const [key, value] of blocks.get(`${mode}:${theme}:phone`) ?? []) {
      merged.set(key, value);
    }
  }
  const resolved = new Map<string, string>();
  for (const [key, value] of merged) {
    resolved.set(key, resolveCssVars(value, merged));
  }
  return resolved;
}

export function collectSurfaceDistinguishabilityRatios(
  tokensCssText: string,
): Record<string, number> {
  const blocks = parseThemeTokenBlocks(tokensCssText);
  const themes = discoverMatrixThemes(blocks);
  const hasPhoneOverrides = [...blocks.keys()].some((key) =>
    key.endsWith(":phone"),
  );
  const ratios: Record<string, number> = {};
  for (const mode of ["light", "dark"] as const) {
    for (const theme of themes) {
      const variants: Array<{ phone: boolean }> = [{ phone: false }];
      if (hasPhoneOverrides) variants.push({ phone: true });
      for (const variant of variants) {
        const tokens = resolveThemeTokens(blocks, mode, theme, variant.phone);
        const surfaces = new Map<string, RgbaColor>();
        for (const surface of FULL_MATRIX_SURFACES) {
          const value = tokens.get(surface);
          const color =
            value === undefined ? null : parseCssColor(value, tokens);
          if (color) surfaces.set(surface, color);
        }
        for (const [first, second] of FULL_MATRIX_SURFACE_PAIRS) {
          const a = surfaces.get(first);
          const b = surfaces.get(second);
          if (!a || !b) continue;
          const ratio = contrastRatioRgba(a, b);
          if (ratio < SURFACE_DISTINGUISHABILITY_MIN) {
            const floorKey = `${mode}:${theme}${variant.phone ? ":phone" : ""}:${first}/${second}`;
            ratios[floorKey] = ratio;
          }
        }
      }
    }
  }
  return ratios;
}

function writeSurfaceContrastBaseline(): boolean {
  const tokensPath = path.join(ROOT, "app", "src", "styles", "tokens.css");
  const ratios = collectSurfaceDistinguishabilityRatios(
    readFileSync(tokensPath, "utf8"),
  );
  const existing = readSurfaceContrastBaseline();
  const next: Record<string, number> = {};
  const errors: string[] = [];
  for (const [key, ratio] of Object.entries(ratios).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const floor = Math.floor(ratio * 1000) / 1000;
    const previous = existing[key];
    if (previous !== undefined && floor > previous) {
      errors.push(
        `${key}: current ${ratio.toFixed(3)}:1 would raise baseline floor ${previous.toFixed(3)}:1; --write-surface-baseline can only lower floors`,
      );
      continue;
    }
    next[key] = floor;
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`  ${error}`);
    return false;
  }
  writeFileSync(
    SURFACE_DISTINGUISHABILITY_BASELINE_PATH,
    `${JSON.stringify(next, null, 2)}\n`,
    "utf8",
  );
  return true;
}

export function findFullMatrixContrastViolations(
  tokensCssText: string,
  rel = "app/src/styles/tokens.css",
  floors: Readonly<Record<string, number>> = {},
): Violation[] {
  const found: Violation[] = [];
  const blocks = parseThemeTokenBlocks(tokensCssText);
  const themes = discoverMatrixThemes(blocks);
  const hasPhoneOverrides = [...blocks.keys()].some((key) =>
    key.endsWith(":phone"),
  );
  const rule = "Rule 25 (css-full-matrix-contrast)";

  for (const mode of ["light", "dark"] as const) {
    for (const theme of themes) {
      const variants: Array<{ phone: boolean; suffix: string }> = [
        { phone: false, suffix: "" },
      ];
      if (hasPhoneOverrides) {
        variants.push({ phone: true, suffix: " (phone)" });
      }
      for (const variant of variants) {
        const tokens = resolveThemeTokens(blocks, mode, theme, variant.phone);
        const label = `${mode}:${theme}${variant.suffix}`;
        const colorOf = (token: string): RgbaColor | null => {
          const value = tokens.get(token);
          if (value === undefined) return null;
          return parseCssColor(value, tokens);
        };
        const required = [
          ...FULL_MATRIX_SURFACES,
          ...FULL_MATRIX_INKS,
          ...FULL_MATRIX_STATUS,
          "--accent",
          "--accent-ink",
          "--accent-ring",
          "--focus",
        ];
        const missing = required.filter((token) => !tokens.has(token));
        if (missing.length > 0) {
          found.push({
            rule,
            file: rel,
            message: `Theme ${label} is missing required matrix token(s): ${missing.join(", ")}`,
          });
          continue;
        }
        const surfaces = new Map<string, RgbaColor>();
        for (const surface of FULL_MATRIX_SURFACES) {
          const color = colorOf(surface);
          if (!color) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} token ${surface} is not a resolvable color (${tokens.get(surface) ?? "missing"})`,
            });
            continue;
          }
          surfaces.set(surface, color);
        }
        if (surfaces.size === 0) continue;

        for (const ink of FULL_MATRIX_INKS) {
          const fg = colorOf(ink);
          if (!fg) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} token ${ink} is not a resolvable color`,
            });
            continue;
          }
          for (const [surface, bg] of surfaces) {
            const ratio = contrastRatioRgba(fg, bg);
            if (ratio < 4.5) {
              found.push({
                rule,
                file: rel,
                message: `Theme ${label} ${ink} on ${surface} measures ${ratio.toFixed(2)}:1, below WCAG 2.2 AA 4.5:1`,
              });
            }
          }
        }

        for (const status of FULL_MATRIX_STATUS) {
          const fg = colorOf(status);
          if (!fg) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} token ${status} is not a resolvable color`,
            });
            continue;
          }
          for (const surface of FULL_MATRIX_STATUS_SURFACES) {
            const bg = surfaces.get(surface);
            if (!bg) continue;
            const ratio = contrastRatioRgba(fg, bg);
            if (ratio < 4.5) {
              found.push({
                rule,
                file: rel,
                message: `Theme ${label} ${status} on ${surface} measures ${ratio.toFixed(2)}:1, below WCAG 2.2 AA 4.5:1`,
              });
            }
          }
        }

        const accent = colorOf("--accent");
        const accentInk = colorOf("--accent-ink");
        const accentRing = colorOf("--accent-ring");
        const focus = colorOf("--focus");
        if (accent) {
          for (const [surface, bg] of surfaces) {
            const ratio = contrastRatioRgba(accent, bg);
            if (ratio < 3.0) {
              found.push({
                rule,
                file: rel,
                message: `Theme ${label} --accent on ${surface} measures ${ratio.toFixed(2)}:1, below non-text minimum 3.0:1`,
              });
            }
          }
        }
        if (accentInk) {
          for (const [surface, bg] of surfaces) {
            const ratio = contrastRatioRgba(accentInk, bg);
            if (ratio < 4.5) {
              found.push({
                rule,
                file: rel,
                message: `Theme ${label} --accent-ink on ${surface} measures ${ratio.toFixed(2)}:1, below WCAG 2.2 AA 4.5:1`,
              });
            }
          }
        }
        if (accentRing) {
          for (const [surface, bg] of surfaces) {
            const ratio = contrastRatioRgba(accentRing, bg);
            if (ratio < 3.0) {
              found.push({
                rule,
                file: rel,
                message: `Theme ${label} focus ring (--accent-ring) on ${surface} measures ${ratio.toFixed(2)}:1, below non-text minimum 3.0:1`,
              });
            }
          }
        }
        if (accentRing && focus) {
          const same =
            Math.abs(accentRing[0] - focus[0]) < 0.5 &&
            Math.abs(accentRing[1] - focus[1]) < 0.5 &&
            Math.abs(accentRing[2] - focus[2]) < 0.5 &&
            Math.abs(accentRing[3] - focus[3]) < 0.01;
          if (!same) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} --focus must resolve to --accent-ring`,
            });
          }
        }

        for (const [first, second] of FULL_MATRIX_SURFACE_PAIRS) {
          const a = surfaces.get(first);
          const b = surfaces.get(second);
          if (!a || !b) continue;
          const ratio = contrastRatioRgba(a, b);
          const floorKey = `${mode}:${theme}${variant.phone ? ":phone" : ""}:${first}/${second}`;
          const floor = floors[floorKey];
          if (ratio >= SURFACE_DISTINGUISHABILITY_MIN) {
            if (floor !== undefined) {
          found.push({
            rule,
            file: rel,
                message: `Theme ${label} surfaces ${first} and ${second} now pass (${ratio.toFixed(3)}:1); remove stale baseline floor ${floor.toFixed(3)}:1 from scripts/surface-contrast-baseline.json`,
          });
        }
            continue;
          }
          if (floor === undefined) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} surfaces ${first} and ${second} are not distinguishable (${ratio.toFixed(3)}:1, minimum ${SURFACE_DISTINGUISHABILITY_MIN.toFixed(2)}:1) and have no baseline floor`,
            });
            continue;
          }
          if (floor > SURFACE_DISTINGUISHABILITY_MIN) {
            found.push({
              rule,
              file: rel,
              message: `Baseline floor for ${floorKey} is ${floor.toFixed(3)}:1, above the ${SURFACE_DISTINGUISHABILITY_MIN.toFixed(2)}:1 minimum; floors may only lower`,
            });
            continue;
          }
          if (ratio < floor) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} surfaces ${first} and ${second} dropped to ${ratio.toFixed(3)}:1, below baseline floor ${floor.toFixed(3)}:1`,
            });
            continue;
          }
          if (ratio > floor + 0.001) {
            found.push({
              rule,
              file: rel,
              message: `Theme ${label} surfaces ${first} and ${second} improved to ${ratio.toFixed(3)}:1; lower baseline floor ${floor.toFixed(3)}:1 with \`bun scripts/check-arch.ts --write-surface-baseline\``,
            });
          }
        }
      }
    }
  }
  return found;
}

/* ── Rule 26: Style-debt ratchet (hardcoded colors/radii/springs/curves/!important/z-index) ── */

type StyleDebtCategory =
  | "colors"
  | "radii"
  | "springs"
  | "curves"
  | "importants"
  | "layerSpecks";

const STYLE_DEBT_CATEGORIES: readonly StyleDebtCategory[] = [
  "colors",
  "radii",
  "springs",
  "curves",
  "importants",
  "layerSpecks",
];

type StyleDebtCounts = Record<
  string,
  Partial<Record<StyleDebtCategory, number>>
>;

const STYLE_DEBT_BASELINE_PATH = path.join(
  ROOT,
  "scripts",
  "style-debt-baseline.json",
);

const STYLE_DEBT_COLOR_RE =
  /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/g;
const STYLE_DEBT_ALLOWED_RADII = new Set([
  0, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 999, 9999,
]);

function countStyleDebtMatches(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _match of text.matchAll(pattern)) count += 1;
  return count;
}

function countArbitraryRadiusDebt(text: string): number {
  let count = 0;
  for (const match of text.matchAll(/rounded-\[([^\]]+)\]/g)) {
    const value = match[1] ?? "";
    const px = /^(\d+(?:\.\d+)?)px$/.exec(value);
    if (px) {
      if (!STYLE_DEBT_ALLOWED_RADII.has(Number(px[1]))) count += 1;
      continue;
    }
    if (
      value === "50%" ||
      value === "999px" ||
      value === "9999px" ||
      value.startsWith("var(")
    ) {
      continue;
    }
    count += 1;
  }
  return count;
}

function addStyleDebt(
  counts: StyleDebtCounts,
  file: string,
  category: StyleDebtCategory,
  amount: number,
): void {
  if (amount <= 0) return;
  let entry = counts[file];
  if (!entry) {
    entry = {};
    counts[file] = entry;
  }
  entry[category] = (entry[category] ?? 0) + amount;
}

export function collectStyleDebt(
  rootDir = path.join(ROOT, "app", "src"),
): StyleDebtCounts {
  const counts: StyleDebtCounts = {};
  const files = collectFiles(rootDir, (name) => /\.(?:tsx?|css)$/.test(name));
  for (const file of files) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    if (rel === "app/src/styles/tokens.css") continue;
    const text = readFileSync(file, "utf8");
    if (rel.endsWith(".css")) {
      const ast = csstree.parse(text, {
        positions: true,
        parseCustomProperty: true,
      });
      csstree.walk(ast, {
        visit: "Declaration",
        enter(decl) {
          if (decl.property.startsWith("--")) return;
          const prop = decl.property.toLowerCase();
          const value = csstree.generate(decl.value);
          if (prop === "z-index") {
            const match = /^(\d+)$/.exec(value.trim());
            if (match && Number(match[1]) >= 45) {
              addStyleDebt(counts, rel, "layerSpecks", 1);
            }
          }
          if (prop === "border-radius" || prop.endsWith("-radius")) {
            for (const match of value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
              if (!STYLE_DEBT_ALLOWED_RADII.has(Number(match[1]))) {
                addStyleDebt(counts, rel, "radii", 1);
              }
            }
          }
          if (decl.important) addStyleDebt(counts, rel, "importants", 1);
          addStyleDebt(
            counts,
            rel,
            "curves",
            countStyleDebtMatches(value, /cubic-bezier\(/g),
          );
          addStyleDebt(
            counts,
            rel,
            "colors",
            countStyleDebtMatches(value, STYLE_DEBT_COLOR_RE),
          );
        },
      });
      continue;
    }
    const { sf } = parseSource(file);
    const visit = (node: ts.Node) => {
      if (isTextNode(node)) {
        const textValue = node.text;
        addStyleDebt(
          counts,
          rel,
          "colors",
          countStyleDebtMatches(textValue, STYLE_DEBT_COLOR_RE),
        );
        addStyleDebt(
          counts,
          rel,
          "curves",
          countStyleDebtMatches(textValue, /cubic-bezier\(/g),
        );
        addStyleDebt(counts, rel, "radii", countArbitraryRadiusDebt(textValue));
        addStyleDebt(
          counts,
          rel,
          "importants",
          countStyleDebtMatches(textValue, /!important\b/g),
        );
        for (const match of textValue.matchAll(/\bz-\[(\d+)\]/g)) {
          if (Number(match[1]) >= 45) {
            addStyleDebt(counts, rel, "layerSpecks", 1);
          }
        }
      }
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "type" &&
        ts.isStringLiteral(node.initializer) &&
        node.initializer.text === "spring"
      ) {
        addStyleDebt(counts, rel, "springs", 1);
      }
      if (
        ts.isPropertyAssignment(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "zIndex"
      ) {
        const initializer = unwrapExpr(node.initializer);
        const value = ts.isNumericLiteral(initializer)
          ? Number(initializer.text)
          : ts.isStringLiteralLike(initializer)
            ? Number(initializer.text)
            : Number.NaN;
        if (Number.isFinite(value) && value >= 45) {
          addStyleDebt(counts, rel, "layerSpecks", 1);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return counts;
}

let styleDebtBaselineError: string | null = null;

function canonicalStyleDebtJson(counts: StyleDebtCounts): string {
  const sorted: StyleDebtCounts = {};
  for (const file of Object.keys(counts).sort()) {
    const entry = counts[file] ?? {};
    const sortedEntry: Partial<Record<StyleDebtCategory, number>> = {};
    for (const category of STYLE_DEBT_CATEGORIES) {
      const value = entry[category];
      if (typeof value === "number" && value > 0) sortedEntry[category] = value;
    }
    if (Object.keys(sortedEntry).length > 0) sorted[file] = sortedEntry;
  }
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

function styleDebtChecksum(counts: StyleDebtCounts): string {
  return `sha256:${createHash("sha256").update(canonicalStyleDebtJson(counts)).digest("hex")}`;
}

function readStyleDebtBaseline(): StyleDebtCounts {
  styleDebtBaselineError = null;
  if (!existsSync(STYLE_DEBT_BASELINE_PATH)) return {};
  try {
    const parsed = JSON.parse(
      readFileSync(STYLE_DEBT_BASELINE_PATH, "utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      styleDebtBaselineError =
        "scripts/style-debt-baseline.json is not a JSON object; run --write-style-debt after fixing it";
      return {};
    }
    const { _checksum: checksum, ...entries } = parsed as Record<
      string,
      unknown
    >;
    const counts = entries as StyleDebtCounts;
    if (
      typeof checksum !== "string" ||
      checksum !== styleDebtChecksum(counts)
    ) {
      styleDebtBaselineError =
        "scripts/style-debt-baseline.json checksum mismatch; edit the baseline only through `bun scripts/check-arch.ts --write-style-debt`";
    }
    return counts;
  } catch {
    styleDebtBaselineError =
      "scripts/style-debt-baseline.json is not valid JSON; run --write-style-debt after fixing it";
    return {};
  }
}

export function findStyleDebtViolations(
  current: StyleDebtCounts,
  baseline: StyleDebtCounts,
): Violation[] {
  const found: Violation[] = [];
  const rule = "Rule 26 (style-debt-ratchet)";
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const currentEntry = current[file] ?? {};
    const baselineEntry = baseline[file] ?? {};
    for (const category of STYLE_DEBT_CATEGORIES) {
      const cur = currentEntry[category] ?? 0;
      const base = baselineEntry[category] ?? 0;
      if (cur > base) {
        found.push({
          rule,
          file,
          message: `Style debt increased for ${category}: baseline ${base}, now ${cur}. Remove the new hardcoded value or use a design token.`,
        });
      } else if (cur < base) {
        found.push({
          rule,
          file,
          message: `Style debt decreased for ${category}: baseline ${base}, now ${cur}. Run \`bun scripts/check-arch.ts --write-style-debt\` to lower the baseline.`,
        });
      }
    }
  }
  return found;
}

function writeStyleDebtBaseline(): boolean {
  const current = collectStyleDebt();
  const baseline = readStyleDebtBaseline();
  const next: StyleDebtCounts = {};
  const errors: string[] = [];
  const files = new Set([...Object.keys(current), ...Object.keys(baseline)]);
  for (const file of [...files].sort()) {
    const currentEntry = current[file] ?? {};
    const baselineEntry = baseline[file] ?? {};
    const entry: Partial<Record<StyleDebtCategory, number>> = {};
    for (const category of STYLE_DEBT_CATEGORIES) {
      const cur = currentEntry[category] ?? 0;
      const base = baselineEntry[category] ?? 0;
      if (cur > base) {
        errors.push(
          `${file} ${category}: current ${cur} exceeds baseline ${base}; --write-style-debt can only lower the baseline`,
        );
        continue;
      }
      if (cur > 0) entry[category] = cur;
    }
    if (Object.keys(entry).length > 0) next[file] = entry;
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`  ${error}`);
    return false;
  }
  const sortedNext: StyleDebtCounts = {};
  for (const file of Object.keys(next).sort()) {
    sortedNext[file] = next[file] ?? {};
  }
  writeFileSync(
    STYLE_DEBT_BASELINE_PATH,
    `${JSON.stringify({ _checksum: styleDebtChecksum(sortedNext), ...sortedNext }, null, 2)}\n`,
    "utf8",
  );
  return true;
}

function checkStyleDebtRatchet(): void {
  const current = collectStyleDebt();
  const baseline = readStyleDebtBaseline();
  if (styleDebtBaselineError) {
    violations.push({
      rule: "Rule 26 (style-debt-ratchet)",
      file: "scripts/style-debt-baseline.json",
      message: styleDebtBaselineError,
    });
  }
  for (const violation of findStyleDebtViolations(current, baseline)) {
    violations.push(violation);
  }
}

/* ── Rule 27: Hover-reveal actions must have touch and focus counterparts ── */

const HOVER_VARIANT_RE = /(?:^|:)(group-hover(?:\/[\w-]+)?|hover):(.*)$/;
const TOUCH_VARIANT_TOKEN_RE = /^(?:.*:)?touch:/;
const FOCUS_COUNTERPART_TOKEN_RE =
  /^(?:.*:)?(?:group-)?focus-(?:visible|within)(?:\/[\w-]+)?:/;
const REVEAL_UTILITY_RE =
  /^(?:opacity-|visible$|invisible$|hidden$|block$|flex$|grid$|inline(?:-block|-flex|-grid)?$|table$|contents$|translate-|scale-|rotate-|pointer-events-|max-h-|max-w-|grid-rows-|grid-cols-)/;
const BASE_HIDDEN_TOKEN_RE =
  /^(?:.*:)?(?:opacity-0|invisible|hidden|scale-0|translate-[xy]-full|-translate-[xy]-full|max-h-0|pointer-events-none)$/;

function revealHoverKind(token: string): "group" | "plain" | null {
  const match = HOVER_VARIANT_RE.exec(token);
  if (!match) return null;
  if (!REVEAL_UTILITY_RE.test(match[2] ?? "")) return null;
  return match[1]?.startsWith("group-hover") ? "group" : "plain";
}

function collectClassStrings(
  expr: ts.Expression,
  sf: ts.SourceFile,
  declarations: ReadonlyMap<string, ts.Expression>,
  seen: Set<string> = new Set(),
  onResolved?: (node: ts.Expression) => void,
): string[] {
  const node = unwrapExpr(expr);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [node.text];
  }
  if (ts.isTemplateExpression(node)) {
    return [
      node.head.text,
      ...node.templateSpans.map((span) => span.literal.text),
    ];
  }
  if (ts.isConditionalExpression(node)) {
    return [
      ...collectClassStrings(node.whenTrue, sf, declarations, seen, onResolved),
      ...collectClassStrings(
        node.whenFalse,
        sf,
        declarations,
        seen,
        onResolved,
      ),
    ];
  }
  if (ts.isBinaryExpression(node)) {
    return [
      ...collectClassStrings(node.left, sf, declarations, seen, onResolved),
      ...collectClassStrings(node.right, sf, declarations, seen, onResolved),
    ];
  }
  if (ts.isCallExpression(node)) {
    return node.arguments.flatMap((arg) =>
      ts.isExpression(arg)
        ? collectClassStrings(arg, sf, declarations, seen, onResolved)
        : [],
    );
  }
  if (ts.isArrayLiteralExpression(node)) {
    return node.elements.flatMap((element) =>
      ts.isExpression(element)
        ? collectClassStrings(element, sf, declarations, seen, onResolved)
        : [],
    );
  }
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.flatMap((prop) => {
      if (ts.isPropertyAssignment(prop)) {
        return collectClassStrings(
          prop.initializer,
          sf,
          declarations,
          seen,
          onResolved,
        );
      }
      if (ts.isShorthandPropertyAssignment(prop)) {
        return collectClassStrings(
          prop.name,
          sf,
          declarations,
          seen,
          onResolved,
        );
      }
      return [];
    });
  }
  if (ts.isIdentifier(node)) {
    if (seen.has(node.text)) return [];
    const initializer = declarations.get(node.text);
    if (!initializer) return [];
    onResolved?.(initializer);
    const nextSeen = new Set(seen);
    nextSeen.add(node.text);
    return collectClassStrings(
      initializer,
      sf,
      declarations,
      nextSeen,
      onResolved,
    );
  }
  return [];
}

export function findHoverRevealViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("app/src/") || isVendorFile(normalized)) return [];
  const found: Violation[] = [];
  const seenViolations = new Set<string>();
  const declarations = new Map<string, ts.Expression>();
  const collectDeclarations = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      !declarations.has(node.name.text)
    ) {
      declarations.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, collectDeclarations);
  };
  collectDeclarations(sf);

  const handledRanges: Array<{ start: number; end: number }> = [];
  const checkClassGroup = (strings: string[], lineNode: ts.Node) => {
    const tokens = strings.join(" ").split(/\s+/).filter(Boolean);
    const hasBaseHidden = tokens.some((token) =>
      BASE_HIDDEN_TOKEN_RE.test(token),
        );
    const revealTokens = tokens.filter((token) => {
      const kind = revealHoverKind(token);
      if (!kind) return false;
      return kind === "group" || hasBaseHidden;
    });
    if (revealTokens.length === 0) return;
    const hasTouch = tokens.some((token) => TOUCH_VARIANT_TOKEN_RE.test(token));
        const hasFocus = tokens.some((token) =>
          FOCUS_COUNTERPART_TOKEN_RE.test(token),
        );
    if (hasTouch && hasFocus) return;
          const missing = [
            !hasTouch ? "touch:" : null,
            !hasFocus ? "focus-visible:/focus-within:" : null,
          ].filter(Boolean);
    const line = lineOf(sf, lineNode);
    const key = `${line}:${revealTokens[0]}`;
    if (seenViolations.has(key)) return;
    seenViolations.add(key);
          found.push({
            rule: "Rule 27 (ui-hover-reveal-touch-focus)",
            file: normalized,
      line,
      message: `Hover-reveal class "${revealTokens[0]}" needs ${missing.join(" and ")} counterpart(s) in the same class string`,
    });
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(sf);
        if (name !== "className" && name !== "class") continue;
        if (!attr.initializer) continue;
        let expr: ts.Expression | null = null;
        if (ts.isStringLiteral(attr.initializer)) {
          expr = attr.initializer;
        } else if (
          ts.isJsxExpression(attr.initializer) &&
          attr.initializer.expression
        ) {
          expr = attr.initializer.expression;
        }
        if (!expr) continue;
        const strings = collectClassStrings(
          expr,
          sf,
          declarations,
          new Set(),
          (resolved) => {
            handledRanges.push({
              start: resolved.getStart(sf),
              end: resolved.getEnd(),
          });
          },
        );
        handledRanges.push({ start: expr.getStart(sf), end: expr.getEnd() });
        checkClassGroup(strings, expr);
      }
    }
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpr(node.expression);
      const calleeName = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (
        ["cn", "clsx", "classNames", "twMerge", "twJoin"].includes(calleeName)
      ) {
        const start = node.getStart(sf);
        const end = node.getEnd();
        if (
          !handledRanges.some(
            (range) => start >= range.start && end <= range.end,
          )
        ) {
          const strings = node.arguments.flatMap((arg) =>
            ts.isExpression(arg)
              ? collectClassStrings(arg, sf, declarations)
              : [],
          );
          handledRanges.push({ start, end });
          checkClassGroup(strings, node);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  const visitText = (node: ts.Node) => {
    if (isTextNode(node)) {
      const start = node.getStart(sf);
      if (
        !handledRanges.some(
          (range) => start >= range.start && start < range.end,
        )
      ) {
        checkClassGroup([node.text], node);
      }
    }
    ts.forEachChild(node, visitText);
  };
  visitText(sf);
  return found;
}

/* ── Rule 28: Native <select> is forbidden; use the Select primitive ── */

export function findNativeSelectViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("app/src/") || isVendorFile(normalized)) return [];
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (ts.isIdentifier(node.tagName) && node.tagName.text === "select") {
        found.push({
          rule: "Rule 28 (ui-no-native-select)",
          file: normalized,
          line: lineOf(sf, node),
          message:
            "Native <select> is forbidden; use the shared Select primitive from @/components/ui/select",
        });
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const callee = unwrapExpr(node.expression);
      const isCreateElement =
        (ts.isIdentifier(callee) && callee.text === "createElement") ||
        (ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "createElement");
      const first = node.arguments[0];
      if (
        isCreateElement &&
        first &&
        ts.isStringLiteralLike(first) &&
        first.text === "select"
      ) {
        found.push({
          rule: "Rule 28 (ui-no-native-select)",
          file: normalized,
          line: lineOf(sf, node),
          message:
            "Native select creation is forbidden; use the shared Select primitive from @/components/ui/select",
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/* ── Rule 35: Canonical design tokens are defined once, in tokens.css ── */

/*
 * Geometry / motion tokens (`--chat-content-w`, `--chat-composer-w`, `--chat-reading-*`,
 * `--dur-*`, `--ease-*`, `--rise-*`, `--scale-*`) have exactly one definition site:
 * `app/src/styles/tokens.css`. Re-defining them in another stylesheet forks the design grid —
 * the chat column actually rendered 744px for months while tokens.css documented 736px, and
 * `--ease-spring` had two different cubic-bezier curves fighting in the cascade. Scoped
 * overrides that are part of a component contract are allowlisted below with their reason.
 */
const CANONICAL_TOKEN_REDEFINITIONS: ReadonlyMap<string, RegExp> = new Map([
  // shell-rail.css `.a-monolith[data-has-workbench]` intentionally tightens the
  // composer bottom gap to 10px in the workbench layout — a scoped layout override, not a fork.
  ["app/src/styles/shell-rail.css", /^--chat-composer-bottom-gap$/],
]);

const CANONICAL_TOKEN_NAMES = new Set([
  "--chat-content-w",
  "--chat-composer-w",
  "--chat-reading-lh",
  "--chat-reading-size",
  "--dur-0",
  "--dur-1",
  "--dur-2",
  "--dur-3",
  "--dur-exit",
  "--dur-collapse",
  "--dur-shimmer",
  "--dur-success-hold",
  "--ease-out",
  "--ease-in",
  "--ease-std",
  "--ease-spring",
  "--ease-gel",
  "--ease-spring-island",
  "--rise-sm",
  "--rise-md",
  "--scale-pop",
  "--scale-exit",
  "--scale-press",
  "--chat-composer-bottom-gap",
]);

/*
 * Legitimate mode overrides — values a user or runtime mode may legitimately substitute:
 * reduced-motion zeroes displacement/scale/collapse; perf/static mode zeroes collapse; the
 * reading-size preference re-points `--chat-reading-size` at a step token. Anything else
 * (a raw px/ms/cubic-bezier value, or a var chain not on this list) is a fork of the grid.
 */
const CANONICAL_TOKEN_MODE_OVERRIDES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["--rise-sm", new Set(["0px"])],
  ["--rise-md", new Set(["0px"])],
  ["--scale-pop", new Set(["1"])],
  ["--scale-exit", new Set(["1"])],
  ["--scale-press", new Set(["1"])],
  ["--dur-collapse", new Set(["0ms"])],
  [
    "--chat-reading-size",
    new Set([
      "var(--chat-reading-size-compact)",
      "var(--chat-reading-size-standard)",
      "var(--chat-reading-size-relaxed)",
      "var(--chat-reading-size-large)",
    ]),
  ],
]);

export function findCanonicalTokenRedefinitionViolations(
  rel: string,
  cssText: string,
): Violation[] {
  const normalized = toPosix(rel);
  if (normalized === "app/src/styles/tokens.css") return [];
  if (!normalized.startsWith("app/src/")) return [];
  const allowlist = CANONICAL_TOKEN_REDEFINITIONS.get(normalized);
  const found: Violation[] = [];
  const ast = csstree.parse(cssText, { positions: true, parseCustomProperty: true });
  csstree.walk(ast, {
    visit: "Declaration",
    enter(node) {
      if (!node.property.startsWith("--")) return;
      const name = node.property.trim();
      if (!CANONICAL_TOKEN_NAMES.has(name)) return;
      if (allowlist?.test(name)) return;
      const value = csstree.generate(node.value).trim();
      if (CANONICAL_TOKEN_MODE_OVERRIDES.get(name)?.has(value)) return;
      found.push({
        rule: "Rule 35 (canonical-design-tokens)",
        file: normalized,
        line: node.loc?.start.line,
        message: `${name} is redefined to "${value}" outside tokens.css; canonical geometry/motion tokens have exactly one definition site (app/src/styles/tokens.css). Move the value there or remove this fork.`,
      });
    },
  });
  return found;
}

function checkCanonicalDesignTokens(): void {
  const appSrc = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrc, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
    for (const v of findCanonicalTokenRedefinitionViolations(rel, text)) {
      violations.push(v);
    }
  }
}

/* ── Rule 29: Chat inputs must declare dir="auto" for mixed-direction text ── */

const CHAT_INPUT_TAGS = new Set(["input", "textarea", "Input", "Textarea"]);
const NON_TEXT_INPUT_TYPES = new Set([
  "checkbox",
  "color",
  "date",
  "datetime-local",
  "file",
  "hidden",
  "month",
  "number",
  "password",
  "radio",
  "range",
  "time",
  "week",
]);

function jsxAttrStringValue(attr: ts.JsxAttribute): string | null {
  if (!attr.initializer) return null;
  if (ts.isStringLiteral(attr.initializer)) return attr.initializer.text;
  if (
    ts.isJsxExpression(attr.initializer) &&
    attr.initializer.expression &&
    ts.isStringLiteralLike(attr.initializer.expression)
  ) {
    return attr.initializer.expression.text;
  }
  return null;
}

export function findChatDirAutoViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (
    !normalized.startsWith("app/src/components/channels/") &&
    !normalized.startsWith("app/src/components/chat/")
  ) {
    return [];
  }
  if (isVendorFile(normalized)) return [];
  const found: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = node.tagName.getText(sf);
      let interesting = CHAT_INPUT_TAGS.has(tagName);
      let hasContentEditable = false;
      let roleValue: string | null = null;
      let typeValue: string | null = null;
      let dirValue: string | null = null;
      let hasDir = false;
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(sf);
        if (name === "dir") {
          hasDir = true;
          dirValue = jsxAttrStringValue(attr);
        } else if (name === "contentEditable") {
          const value = jsxAttrStringValue(attr);
          const explicitlyFalse =
            value === "false" ||
            (attr.initializer !== undefined &&
              ts.isJsxExpression(attr.initializer) &&
              attr.initializer.expression !== undefined &&
              attr.initializer.expression.kind === ts.SyntaxKind.FalseKeyword);
          if (!explicitlyFalse) hasContentEditable = true;
        } else if (name === "role") {
          roleValue = jsxAttrStringValue(attr);
        } else if (name === "type") {
          typeValue = jsxAttrStringValue(attr);
        }
      }
      if (
        hasContentEditable ||
        roleValue === "textbox" ||
        roleValue === "combobox"
      ) {
        interesting = true;
      }
      if (!interesting) {
        ts.forEachChild(node, visit);
        return;
      }
      if (typeValue && NON_TEXT_INPUT_TYPES.has(typeValue)) {
        ts.forEachChild(node, visit);
        return;
      }
      if (!hasDir || dirValue !== "auto") {
        found.push({
          rule: "Rule 29 (ui-chat-dir-auto)",
          file: normalized,
          line: lineOf(sf, node),
          message: `Chat input <${tagName}> must declare dir="auto" for mixed-direction text`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/* ── Rule 30: Clipboard access goes through app/src/lib/clipboard.ts ── */

export function findClipboardBypassViolations(
  sf: ts.SourceFile,
  relFile: string,
): Violation[] {
  const normalized = toPosix(relFile);
  if (!normalized.startsWith("app/src/") || isVendorFile(normalized)) return [];
  if (normalized === "app/src/lib/clipboard.ts") return [];
  const found: Violation[] = [];
  const navigatorAliases = new Set<string>();
  const isDirectNavigatorExpr = (expr: ts.Expression): boolean => {
    const text = expr.getText(sf).trim();
    return (
      text === "navigator" ||
      text === "globalThis.navigator" ||
      text === "window.navigator"
    );
  };
  const isNavigatorExpr = (expr: ts.Expression): boolean => {
    const unwrapped = unwrapExpr(expr);
    if (isDirectNavigatorExpr(unwrapped)) return true;
    return ts.isIdentifier(unwrapped) && navigatorAliases.has(unwrapped.text);
  };
  const collectAliases = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isNavigatorExpr(node.initializer)
    ) {
      navigatorAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectAliases);
  };
  for (let pass = 0; pass < 8; pass += 1) {
    const before = navigatorAliases.size;
    collectAliases(sf);
    if (navigatorAliases.size === before) break;
  }
  const clipboardPropertyName = (name: ts.PropertyName): boolean => {
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) {
      return name.text === "clipboard";
    }
    if (ts.isComputedPropertyName(name)) {
      const expr = unwrapExpr(name.expression);
      return ts.isStringLiteralLike(expr) && expr.text === "clipboard";
    }
    return false;
  };
  const visit = (node: ts.Node) => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === "clipboard" &&
      isNavigatorExpr(node.expression)
    ) {
      found.push({
        rule: "Rule 30 (ui-clipboard-helper)",
        file: normalized,
        line: lineOf(sf, node),
        message:
          "Direct navigator.clipboard access is forbidden; use writeClipboard/readClipboard from @/lib/clipboard",
      });
    }
    if (
      ts.isElementAccessExpression(node) &&
      node.argumentExpression &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "clipboard" &&
      isNavigatorExpr(node.expression)
    ) {
      found.push({
        rule: "Rule 30 (ui-clipboard-helper)",
        file: normalized,
        line: lineOf(sf, node),
        message:
          'Direct navigator["clipboard"] access is forbidden; use writeClipboard/readClipboard from @/lib/clipboard',
      });
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      isNavigatorExpr(node.initializer)
    ) {
      for (const element of node.name.elements) {
        const propertyName = element.propertyName ?? element.name;
        if (
          ts.isIdentifier(propertyName) ||
          ts.isStringLiteralLike(propertyName) ||
          ts.isComputedPropertyName(propertyName)
        ) {
          if (clipboardPropertyName(propertyName)) {
            found.push({
              rule: "Rule 30 (ui-clipboard-helper)",
              file: normalized,
              line: lineOf(sf, node),
              message:
                "Destructuring navigator.clipboard is forbidden; use writeClipboard/readClipboard from @/lib/clipboard",
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

/* ── Rule 31: Control scale tokens and button primitive sizes ── */

const CONTROL_SCALE_TOKENS: Readonly<Record<string, string>> = {
  "--ctl-2xs": "24px",
  "--ctl-xs": "28px",
  "--ctl-sm": "32px",
  "--ctl-md": "40px",
  "--ctl-lg": "48px",
};

const CONTROL_SCALE_EXPECTATIONS: Readonly<Record<string, string>> = {
  default: "h-10",
  xs: "h-6",
  sm: "h-8",
  lg: "h-12",
  icon: "size-8",
  "icon-xs": "size-6",
  "icon-sm": "size-7",
  "icon-lg": "size-10",
};

export function findControlScaleViolations(
  buttonSource: string,
  tokensCssText: string,
  relButton = "app/src/components/ui/button.tsx",
  relTokens = "app/src/styles/tokens.css",
  extraControls: ReadonlyArray<{ rel: string; source: string }> = [],
  stylesCssText?: string,
  relStyles = "app/src/styles.css",
): Violation[] {
  const found: Violation[] = [];
  const rule = "Rule 31 (ui-control-scale-tokens)";
  const tokenAst = csstree.parse(tokensCssText, {
    positions: true,
    parseCustomProperty: true,
  });
  const tokenValues = new Map<string, string>();
  csstree.walk(tokenAst, {
    visit: "Declaration",
    enter(decl) {
      if (!decl.property.startsWith("--ctl-")) return;
      if (!tokenValues.has(decl.property)) {
        tokenValues.set(decl.property, csstree.generate(decl.value).trim());
      }
    },
  });
  for (const [token, expected] of Object.entries(CONTROL_SCALE_TOKENS)) {
    const actual = tokenValues.get(token);
    if (actual !== expected) {
      found.push({
        rule,
        file: relTokens,
        message: `Control scale token ${token} must be ${expected} (found ${actual ?? "missing"})`,
      });
    }
  }

  const sf = ts.createSourceFile(
    relButton,
    buttonSource,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  let sizeObject: ts.ObjectLiteralExpression | null = null;
  const findCva = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "cva" &&
      node.arguments.length >= 2
    ) {
      const config = unwrapExpr(node.arguments[1] as ts.Expression);
      if (ts.isObjectLiteralExpression(config)) {
        for (const prop of config.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            getPropertyNameText(prop.name) === "variants" &&
            ts.isObjectLiteralExpression(unwrapExpr(prop.initializer))
          ) {
            const variants = unwrapExpr(
              prop.initializer,
            ) as ts.ObjectLiteralExpression;
            for (const variantProp of variants.properties) {
              if (
                ts.isPropertyAssignment(variantProp) &&
                getPropertyNameText(variantProp.name) === "size" &&
                ts.isObjectLiteralExpression(
                  unwrapExpr(variantProp.initializer),
                )
              ) {
                sizeObject = unwrapExpr(
                  variantProp.initializer,
                ) as ts.ObjectLiteralExpression;
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, findCva);
  };
  findCva(sf);
  if (!sizeObject) {
    found.push({
      rule,
      file: relButton,
      message:
        "Button primitive must define cva size variants backed by the control scale",
    });
  } else {
    const sizeClasses = new Map<string, string>();
    for (const prop of (sizeObject as ts.ObjectLiteralExpression).properties) {
      if (!ts.isPropertyAssignment(prop)) continue;
      const name = getPropertyNameText(prop.name);
      const value = unwrapExpr(prop.initializer);
      if (name && ts.isStringLiteralLike(value)) {
        sizeClasses.set(name, value.text);
      }
    }
    for (const [size, expectedClass] of Object.entries(
      CONTROL_SCALE_EXPECTATIONS,
    )) {
      const classes = sizeClasses.get(size);
      if (classes === undefined) {
        found.push({
          rule,
          file: relButton,
          message: `Button size variant "${size}" is missing`,
        });
        continue;
      }
      if (!classes.split(/\s+/).includes(expectedClass)) {
        found.push({
          rule,
          file: relButton,
          message: `Button size variant "${size}" must use ${expectedClass} from the control scale`,
        });
      }
    }
  }

  const scanRawHex = (source: ts.SourceFile, rel: string) => {
  const visit = (node: ts.Node) => {
    if (isTextNode(node)) {
      const hexes = [...node.text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)].map(
        (match) => match[0],
      );
      if (hexes.length > 0) {
        found.push({
          rule,
            file: rel,
            line: lineOf(source, node),
          message: `Control primitive must use design tokens instead of raw hex ${hexes.join(", ")}`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
    visit(source);
  };
  scanRawHex(sf, relButton);
  for (const control of extraControls) {
    if (control.rel === relButton) continue;
    const controlSf = ts.createSourceFile(
      control.rel,
      control.source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX,
    );
    scanRawHex(controlSf, control.rel);
  }
  if (
    stylesCssText !== undefined &&
    !stylesCssText.includes("var(--ctl-2xs)")
  ) {
    found.push({
      rule,
      file: relStyles,
      message:
        "Control scale token --ctl-2xs must be consumed (for example as a minimum control height)",
    });
  }
  return found;
}

/* ── Rule 32: Composer-above closed allowlist ── */

const COMPOSER_SLOT_ALLOWLIST_PATH = path.join(
  ROOT,
  "scripts",
  "composer-slot-allowlist.json",
);

type ComposerSlotAllowlist = Record<string, Record<string, number>>;

function readComposerSlotAllowlist(): ComposerSlotAllowlist {
  if (!existsSync(COMPOSER_SLOT_ALLOWLIST_PATH)) return {};
  try {
    const parsed = JSON.parse(
      readFileSync(COMPOSER_SLOT_ALLOWLIST_PATH, "utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return parsed as ComposerSlotAllowlist;
  } catch {
    return {};
  }
}

function composerTagKind(tagName: string): string {
  return /^[a-z]/.test(tagName) ? `tag:${tagName}` : `component:${tagName}`;
}

type ComposerSlotNode = ts.JsxChild | ts.Expression;

function composerPathKey(parentPath: string, kind: string): string {
  return parentPath ? `${parentPath}>${kind}` : kind;
}

function addComposerKind(
  counts: Record<string, number>,
  parentPath: string,
  kind: string,
): string {
  const key = composerPathKey(parentPath, kind);
  counts[key] = (counts[key] ?? 0) + 1;
  return key;
}

function collectComposerDeclarations(
  sf: ts.SourceFile,
): Map<string, ts.Expression> {
  const declarations = new Map<string, ts.Expression>();
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      !declarations.has(node.name.text)
    ) {
      declarations.set(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return declarations;
}

function collectJsxElementsInExpression(
  expr: ts.Expression,
  sf: ts.SourceFile,
  out: ts.JsxElement[] = [],
): ts.JsxElement[] {
  const node = unwrapExpr(expr);
  if (ts.isJsxElement(node)) {
    out.push(node);
    return out;
  }
  if (ts.isConditionalExpression(node)) {
    collectJsxElementsInExpression(node.whenTrue, sf, out);
    collectJsxElementsInExpression(node.whenFalse, sf, out);
    return out;
  }
  if (ts.isBinaryExpression(node)) {
    collectJsxElementsInExpression(node.left, sf, out);
    collectJsxElementsInExpression(node.right, sf, out);
    return out;
  }
  if (ts.isParenthesizedExpression(node)) {
    collectJsxElementsInExpression(node.expression, sf, out);
    return out;
  }
  if (ts.isCallExpression(node)) {
    for (const arg of node.arguments) {
      if (ts.isExpression(arg)) collectJsxElementsInExpression(arg, sf, out);
    }
    return out;
  }
  if (ts.isArrowFunction(node) && ts.isExpression(node.body)) {
    collectJsxElementsInExpression(node.body, sf, out);
  }
  return out;
}

function collectComposerExpression(
  expr: ts.Expression,
  sf: ts.SourceFile,
  declarations: ReadonlyMap<string, ts.Expression>,
  parentPath: string,
  counts: Record<string, number>,
  seenIdentifiers: Set<string> = new Set(),
): void {
  const node = unwrapExpr(expr);
  if (ts.isJsxElement(node)) {
    const kind = composerTagKind(node.openingElement.tagName.getText(sf));
    const key = addComposerKind(counts, parentPath, kind);
    collectComposerNodes(
      node.children,
      sf,
      declarations,
      key,
      counts,
      seenIdentifiers,
    );
    return;
  }
  if (ts.isJsxSelfClosingElement(node)) {
    addComposerKind(
      counts,
      parentPath,
      composerTagKind(node.tagName.getText(sf)),
    );
    return;
  }
  if (ts.isIdentifier(node)) {
    const kind = `ident:${node.text}`;
    const key = addComposerKind(counts, parentPath, kind);
    if (seenIdentifiers.has(node.text)) return;
    const initializer = declarations.get(node.text);
    if (!initializer) return;
    const nextSeen = new Set(seenIdentifiers);
    nextSeen.add(node.text);
    collectComposerExpression(
      initializer,
      sf,
      declarations,
      key,
      counts,
      nextSeen,
    );
    return;
  }
  if (ts.isPropertyAccessExpression(node)) {
    addComposerKind(counts, parentPath, `ident:${node.getText(sf)}`);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectComposerExpression(
      node.whenTrue,
      sf,
      declarations,
      parentPath,
      counts,
      seenIdentifiers,
    );
    collectComposerExpression(
      node.whenFalse,
      sf,
      declarations,
      parentPath,
      counts,
      seenIdentifiers,
    );
    return;
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
  ) {
    collectComposerExpression(
      node.right,
      sf,
      declarations,
      parentPath,
      counts,
      seenIdentifiers,
    );
    return;
  }
  if (ts.isCallExpression(node)) {
    const kind = `call:${node.expression.getText(sf)}`;
    const key = addComposerKind(counts, parentPath, kind);
    for (const arg of node.arguments) {
      if (!ts.isExpression(arg)) continue;
      const unwrapped = unwrapExpr(arg);
      if (ts.isArrowFunction(unwrapped)) {
        if (ts.isExpression(unwrapped.body)) {
          collectComposerExpression(
            unwrapped.body,
            sf,
            declarations,
            key,
            counts,
            seenIdentifiers,
          );
  }
      } else if (
        ts.isJsxElement(unwrapped) ||
        ts.isJsxSelfClosingElement(unwrapped)
      ) {
        collectComposerExpression(
          unwrapped,
          sf,
          declarations,
          key,
          counts,
          seenIdentifiers,
        );
  }
  }
    return;
  }
  if (node.kind === ts.SyntaxKind.NullKeyword) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    addComposerKind(counts, parentPath, `text:${node.text}`);
    return;
  }
  if (ts.isArrayLiteralExpression(node)) {
    for (const element of node.elements) {
      if (ts.isExpression(element)) {
        collectComposerExpression(
          element,
          sf,
          declarations,
          parentPath,
          counts,
          seenIdentifiers,
    );
  }
    }
    return;
  }
  addComposerKind(counts, parentPath, `expr:${ts.SyntaxKind[node.kind]}`);
}

function collectComposerNodes(
  nodes: readonly ComposerSlotNode[],
  sf: ts.SourceFile,
  declarations: ReadonlyMap<string, ts.Expression>,
  parentPath: string,
  counts: Record<string, number>,
  seenIdentifiers: Set<string> = new Set(),
): void {
  for (const node of nodes) {
    if (ts.isJsxText(node)) {
      const trimmed = node.text.trim();
      if (trimmed && parentPath === "") {
        addComposerKind(counts, parentPath, `text:${trimmed.slice(0, 40)}`);
      }
      continue;
    }
    if (ts.isJsxExpression(node)) {
      if (!node.expression) continue;
      collectComposerExpression(
        node.expression,
        sf,
        declarations,
        parentPath,
        counts,
        seenIdentifiers,
      );
      continue;
    }
    if (ts.isJsxElement(node)) {
      const kind = composerTagKind(node.openingElement.tagName.getText(sf));
      const key = addComposerKind(counts, parentPath, kind);
      collectComposerNodes(
        node.children,
        sf,
        declarations,
        key,
        counts,
        seenIdentifiers,
      );
      continue;
    }
    if (ts.isJsxSelfClosingElement(node)) {
      addComposerKind(
        counts,
        parentPath,
        composerTagKind(node.tagName.getText(sf)),
      );
      continue;
    }
    if (ts.isJsxFragment(node)) {
      const key = addComposerKind(counts, parentPath, "fragment");
      collectComposerNodes(
        node.children,
        sf,
        declarations,
        key,
        counts,
        seenIdentifiers,
      );
      continue;
    }
    if (ts.isExpression(node)) {
      collectComposerExpression(
        node,
        sf,
        declarations,
        parentPath,
        counts,
        seenIdentifiers,
      );
    }
  }
}

function jsxElementClassName(
  el: ts.JsxElement,
  sf: ts.SourceFile,
): string | null {
  for (const attr of el.openingElement.attributes.properties) {
    if (!ts.isJsxAttribute(attr)) continue;
    if (attr.name.getText(sf) !== "className") continue;
    return jsxAttrStringValue(attr);
  }
  return null;
}

function findComposerSlotElements(
  sf: ts.SourceFile,
  rel: string,
): Array<{ slotKey: string; nodes: readonly ComposerSlotNode[] }> {
  const out: Array<{ slotKey: string; nodes: readonly ComposerSlotNode[] }> =
    [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node)) {
      const tag = node.openingElement.tagName.getText(sf);
      if (
        rel === "app/src/components/channels/conversation-view.tsx" &&
        tag === "ComposerDock"
      ) {
        out.push({ slotKey: `${rel}#ComposerDock`, nodes: node.children });
      }
      if (
        rel === "app/src/components/channels/group-chat-view.tsx" &&
        (jsxElementClassName(node, sf) ?? "").includes(
          "group-chat-composer-box",
        )
      ) {
        const form = node.children.find(
          (child): child is ts.JsxElement =>
            ts.isJsxElement(child) &&
            child.openingElement.tagName.getText(sf) === "form",
        );
        if (form) {
          out.push({
            slotKey: `${rel}#group-chat-composer-box>form`,
            nodes: form.children,
          });
        }
      }
      if (
        rel === "app/src/components/channels/composer/dock.tsx" &&
        (jsxElementClassName(node, sf) ?? "").includes("chat-composer-box")
      ) {
        out.push({ slotKey: `${rel}#chat-composer-box`, nodes: node.children });
      }
    }
    if (
      rel === "app/src/components/channels/channel-chat.tsx" &&
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText(sf) === "ConversationView"
    ) {
      for (const attr of node.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = attr.name.getText(sf);
        if (name !== "notice" && name !== "starters") continue;
        if (
          attr.initializer &&
          ts.isJsxExpression(attr.initializer) &&
          attr.initializer.expression
        ) {
          out.push({
            slotKey: `${rel}#${name}`,
            nodes: [attr.initializer.expression],
          });
        }
      }
    }
    if (
      rel ===
        "app/src/components/channels/channel-chat/use-channel-controls.tsx" &&
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "notice" &&
      node.initializer
    ) {
      const elements = collectJsxElementsInExpression(node.initializer, sf);
      if (elements.length > 0) {
        out.push({
          slotKey: `${rel}#notice`,
          nodes: elements,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function collectComposerSlotCounts(
  sf: ts.SourceFile,
  relFile: string,
): Record<string, Record<string, number>> {
  const normalized = toPosix(relFile);
  const result: Record<string, Record<string, number>> = {};
  const declarations = collectComposerDeclarations(sf);
  for (const { slotKey, nodes } of findComposerSlotElements(sf, normalized)) {
    const counts: Record<string, number> = {};
    collectComposerNodes(nodes, sf, declarations, "", counts);
    result[slotKey] = counts;
  }
  return result;
}

export function findComposerSlotViolations(
  sf: ts.SourceFile,
  relFile: string,
  allowlist: ComposerSlotAllowlist,
): Violation[] {
  const normalized = toPosix(relFile);
  const found: Violation[] = [];
  const rule = "Rule 32 (ui-composer-slot-allowlist)";
  const countsBySlot = collectComposerSlotCounts(sf, normalized);
  for (const [slotKey, counts] of Object.entries(countsBySlot)) {
    const allowed = allowlist[slotKey];
    if (!allowed) {
      found.push({
        rule,
        file: normalized,
        message: `Composer-above slot "${slotKey}" is not in scripts/composer-slot-allowlist.json; new status bars/cards/docks above the composer are forbidden`,
      });
      continue;
    }
    const kinds = new Set([...Object.keys(counts), ...Object.keys(allowed)]);
    for (const kind of [...kinds].sort()) {
      const current = counts[kind] ?? 0;
      const expected = allowed[kind] ?? 0;
      if (current > expected) {
        found.push({
          rule,
          file: normalized,
          message: `Composer-above slot "${slotKey}" gained ${kind} (${expected} → ${current}); update the allowlist only with maintainer sign-off`,
        });
      } else if (current < expected) {
        found.push({
          rule,
          file: normalized,
          message: `Composer-above slot "${slotKey}" allowlist entry ${kind} is stale (${expected} → ${current}); update scripts/composer-slot-allowlist.json`,
        });
      }
    }
  }
  return found;
}

/* ── Rule 33: no silent empty catch blocks ── */

function hasCommentTrivia(text: string, start: number, end: number): boolean {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    false,
    ts.LanguageVariant.Standard,
    text.slice(start, end),
  );
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const body = scanner
        .getTokenText()
        .replace(/^\/\/|^\/\*|\*\/$/g, "")
        .trim();
      if (Array.from(body).length >= 2) return true;
    }
  }
  return false;
}

export function findSilentEmptyCatchViolations(
  sf: ts.SourceFile,
  file: string,
): Violation[] {
  const violations: Violation[] = [];
  const text = sf.getFullText();
  const visit = (node: ts.Node) => {
    if (ts.isCatchClause(node)) {
      const meaningful = node.block.statements.filter((statement) => {
        if (ts.isEmptyStatement(statement)) return false;
        if (
          ts.isExpressionStatement(statement) &&
          ts.isVoidExpression(statement.expression) &&
          ts.isIdentifier(statement.expression.expression)
        ) {
          return false;
        }
        return true;
      });
      if (meaningful.length === 0) {
        const start = node.block.getStart(sf) + 1;
        const end = node.block.getEnd() - 1;
        if (!hasCommentTrivia(text, start, end)) {
          violations.push({
            rule: "Rule 33 (no-silent-empty-catch)",
            file,
            line: lineOf(sf, node),
            message:
              "Empty catch block must log the error or document why ignoring it is safe (e.g. /* ignore: reason */)",
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function checkNoSilentEmptyCatch(): void {
  const files = collectFiles(ROOT, (name) =>
    SOURCE_EXTS.has(path.extname(name)),
  );
  for (const file of files) {
    const rel = relPath(file);
    const { sf } = parseSource(file);
    for (const violation of findSilentEmptyCatchViolations(sf, rel)) {
      violations.push(violation);
    }
  }
}

/* ── Rule 34: server code logs through server/src/lib/logger.ts, never bare console ── */
export function findBareConsoleViolations(
  sf: ts.SourceFile,
  file: string,
): Violation[] {
  if (file === "server/src/lib/logger.ts") return [];
  const violations: Violation[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      node.text === "console" &&
      !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) &&
      !(ts.isPropertyAssignment(node.parent) && node.parent.name === node) &&
      !(ts.isBindingElement(node.parent) && node.parent.name === node) &&
      !(ts.isVariableDeclaration(node.parent) && node.parent.name === node) &&
      !(ts.isParameter(node.parent) && node.parent.name === node) &&
      !(ts.isPropertySignature(node.parent) && node.parent.name === node)
    ) {
      violations.push({
        rule: "Rule 34 (no-bare-console)",
        file,
        line: lineOf(sf, node),
        message:
          "Use server/src/lib/logger.ts instead of bare console.* (structured, redacted, requestId-aware).",
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

function checkNoBareConsole(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  const files = collectFiles(serverSrc, (name) =>
    SOURCE_EXTS.has(path.extname(name)),
  );
  for (const file of files) {
    const rel = relPath(file);
    if (rel === "server/src/lib/logger.ts") continue;
    const { sf } = parseSource(file);
    for (const violation of findBareConsoleViolations(sf, rel)) {
      violations.push(violation);
    }
  }
}

function checkDesignGuards(): void {
  const appSrc = path.join(ROOT, "app", "src");
  const sourceFiles = collectFiles(appSrc, (name) =>
    SOURCE_EXTS.has(path.extname(name)),
  );
  const allowlist = readComposerSlotAllowlist();
  const seenSlots = new Set<string>();
  for (const file of sourceFiles) {
    const rel = relPath(file);
    if (isVendorFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const violation of findHoverRevealViolations(sf, rel)) {
      violations.push(violation);
    }
    for (const violation of findNativeSelectViolations(sf, rel)) {
      violations.push(violation);
    }
    for (const violation of findChatDirAutoViolations(sf, rel)) {
      violations.push(violation);
    }
    for (const violation of findClipboardBypassViolations(sf, rel)) {
      violations.push(violation);
    }
    for (const slotKey of Object.keys(collectComposerSlotCounts(sf, rel))) {
      seenSlots.add(slotKey);
    }
    for (const violation of findComposerSlotViolations(sf, rel, allowlist)) {
      violations.push(violation);
    }
  }
  for (const slotKey of Object.keys(allowlist)) {
    if (!seenSlots.has(slotKey)) {
      violations.push({
        rule: "Rule 32 (ui-composer-slot-allowlist)",
        file: slotKey.split("#")[0] ?? "scripts/composer-slot-allowlist.json",
        message: `Composer-above allowlist entry "${slotKey}" no longer exists; remove it from scripts/composer-slot-allowlist.json`,
      });
    }
  }
  const buttonPath = path.join(
    ROOT,
    "app",
    "src",
    "components",
    "ui",
    "button.tsx",
  );
  const tokensPath = path.join(ROOT, "app", "src", "styles", "tokens.css");
  const stylesPath = path.join(ROOT, "app", "src", "styles.css");
  const uiDir = path.join(ROOT, "app", "src", "components", "ui");
  const extraControls = collectFiles(uiDir, (name) => name.endsWith(".tsx"))
    .map((file) => ({ rel: relPath(file), source: readFileSync(file, "utf8") }))
    .filter((entry) => entry.rel !== relPath(buttonPath));
  for (const violation of findControlScaleViolations(
    readFileSync(buttonPath, "utf8"),
    readFileSync(tokensPath, "utf8"),
    relPath(buttonPath),
    relPath(tokensPath),
    extraControls,
    readFileSync(stylesPath, "utf8"),
    relPath(stylesPath),
  )) {
    violations.push(violation);
  }
}

function checkFullMatrixContrast(): void {
  const tokensPath = path.join(ROOT, "app", "src", "styles", "tokens.css");
  for (const violation of findFullMatrixContrastViolations(
    readFileSync(tokensPath, "utf8"),
    relPath(tokensPath),
    readSurfaceContrastBaseline(),
  )) {
    violations.push(violation);
  }
}

if (import.meta.main) {
  if (process.argv.includes("--write-surface-baseline")) {
    if (!writeSurfaceContrastBaseline()) {
      console.error("Surface contrast baseline was not written.");
      process.exit(1);
    }
    console.log("OK: surface contrast baseline lowered.");
    process.exit(0);
  }
  if (process.argv.includes("--write-style-debt")) {
    if (!writeStyleDebtBaseline()) {
      console.error("Style-debt baseline was not written.");
      process.exit(1);
    }
    console.log("OK: style-debt baseline lowered.");
    process.exit(0);
  }

  checkCrossBoundaryImports();
  checkDomainRedLines();
  checkNoSourceScanningTests();
  checkDocsLinks();
  checkDocsConfigParity();
  checkNoRuntimeCapabilityDuckTyping();
  checkPureKernelZeroIo();
  checkRouteCodeSplittingGuards();
  checkCanonicalZIndexTokens();
  checkNoDeprecatedZodV3();
  checkCanonicalPageShell();
  checkNoLegacyDialect();
  checkCssSingleOwnerAndRatchet();
  checkPcUiTokenSync();
  checkCssGpuBackdropBudget();
  checkNoLayoutAnimation();
  checkCssUniversalAncestorSelector();
  checkRuntimeNoGlobalMoOrSyncIpc();
  checkCssFormControlContracts();
  checkCssSemanticColorContracts();
  checkInlineDdlRatchet();
  checkFrontendUxCopyAndSurfaceGuards();
  checkNoFocusBorder();
  checkFullMatrixContrast();
  checkStyleDebtRatchet();
  checkCanonicalDesignTokens();
  checkDesignGuards();
  checkNoSilentEmptyCatch();
  checkNoBareConsole();

  if (violations.length > 0) {
    console.error(
      `Architecture check failed with ${violations.length} violation(s):`,
    );
    for (const v of violations) {
      console.error(
        `  [${v.rule}] ${v.line ? `${v.file}:${v.line}` : v.file} — ${v.message}`,
      );
    }
    process.exit(1);
  }
  console.log("OK: AST architecture guard passed (all 36 rules clean).");
}
