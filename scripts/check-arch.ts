import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(import.meta.dir, "..");
const SOURCE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", "target", "build", "build-stage", "out", "release"]);
const SQL_KEYWORDS = ["CREATE TABLE", "SELECT ", "UPDATE "] as const;

type Violation = { rule: string; file: string; line?: number; message: string };
type ImportRef = { specifier: string; resolved: string | null; line: number };
const violations: Violation[] = [];

const toPosix = (p: string): string => p.split(path.sep).join("/");
const relPath = (abs: string): string => toPosix(path.relative(ROOT, abs));
const lineOf = (sf: ts.SourceFile, node: ts.Node): number =>
  sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
const isTextNode = (
  n: ts.Node,
): n is ts.StringLiteralLike | ts.TemplateHead | ts.TemplateMiddle | ts.TemplateTail =>
  ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n);
const addViolation = (rule: string, file: string, message: string, line?: number) => {
  violations.push({ rule, file, line, message });
};

function collectFiles(dirAbs: string, filter: (name: string) => boolean): string[] {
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
  return { text, sf: ts.createSourceFile(absFile, text, ts.ScriptTarget.Latest, true, kind) };
}

function extractImports(absFile: string, sf: ts.SourceFile): ImportRef[] {
  const refs: ImportRef[] = [];
  const dir = path.dirname(absFile);
  const record = (specifier: string, node: ts.Node) => {
    const resolved = specifier.startsWith(".") ? toPosix(path.relative(ROOT, path.resolve(dir, specifier))) : null;
    refs.push({ specifier, resolved, line: lineOf(sf, node) });
  };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text, node.moduleSpecifier);
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const first = node.arguments[0];
      const isDyn = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isReq = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDyn || isReq) && first && ts.isStringLiteralLike(first)) record(first.text, first);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      record(node.argument.literal.text, node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

function pointsIntoArea(ref: ImportRef, area: "app" | "server"): boolean {
  if (ref.resolved) return ref.resolved === area || ref.resolved.startsWith(`${area}/`);
  const spec = toPosix(ref.specifier);
  return spec === area || spec.startsWith(`${area}/`) || spec.startsWith(`@${area}/`);
}

function checkCrossBoundaryImports(): void {
  const scopes: Array<{ dir: string; banned: readonly ("app" | "server")[] }> = [
    { dir: path.join(ROOT, "app", "src"), banned: ["server"] },
    { dir: path.join(ROOT, "shared"), banned: ["app", "server"] },
  ];
  for (const { dir, banned } of scopes) {
    for (const file of collectFiles(dir, (n) => SOURCE_EXTS.has(path.extname(n)))) {
      const { sf } = parseSource(file);
      for (const ref of extractImports(file, sf)) {
        const hit = banned.find((area) => pointsIntoArea(ref, area));
        if (hit) addViolation("Rule 1 (cross-boundary)", relPath(file), `${relPath(dir)}/** must not import ${hit}/** ("${ref.specifier}")`, ref.line);
      }
    }
  }
}

function checkDomainRedLines(): void {
  const indexAbs = path.join(ROOT, "server", "src", "index.ts");
  if (!existsSync(indexAbs)) {
    addViolation("Rule 2 (domain-red-line)", "server/src/index.ts", "server/src/index.ts must exist");
  } else {
    const { text, sf } = parseSource(indexAbs);
    const lines = text.split("\n").length;
    if (lines > 800) addViolation("Rule 2 (domain-red-line)", "server/src/index.ts", `server/src/index.ts has ${lines} lines (limit: 800)`);
    const visitSql = (node: ts.Node) => {
      if (isTextNode(node)) {
        const upper = node.text.toUpperCase();
        for (const kw of SQL_KEYWORDS) {
          if (upper.includes(kw)) {
            addViolation("Rule 2 (domain-red-line)", "server/src/index.ts", `Inline SQL literal forbidden ("${kw.trim()}")`, lineOf(sf, node));
          }
        }
      }
      ts.forEachChild(node, visitSql);
    };
    visitSql(sf);
  }

  const storeDir = path.join(ROOT, "server", "src", "plugins", "store");
  for (const name of ["grant-store.ts", "policy-store.ts", "audit-store.ts"]) {
    const abs = path.join(storeDir, name);
    if (!existsSync(abs)) addViolation("Rule 2 (plugin-store-layers)", relPath(abs), `Missing required layer file: ${name}`);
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
          addViolation("Rule 2 (plugin-store-layers)", relPath(abs), `${fromName} must not import ${banned} ("${ref.specifier}")`, ref.line);
        }
      }
    }
  }
}

function collectExprStrings(node: ts.Node, bindings: ReadonlyMap<string, string[]>, seen: Set<string>): string[] {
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
    if (norm === "src" || norm.startsWith("src/") || norm.endsWith("/src") || norm.includes("/src/")) return "src/";
  }
  return null;
}

function checkNoSourceScanningTests(): void {
  for (const root of [path.join(ROOT, "server", "tests"), path.join(ROOT, "app", "tests")]) {
    for (const file of collectFiles(root, (n) => SOURCE_EXTS.has(path.extname(n)))) {
      const { sf } = parseSource(file);
      const bindings = new Map<string, string[]>();
      const bindVisit = (n: ts.Node) => {
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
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
            (ts.isPropertyAccessExpression(callee) && callee.name.text === "readFileSync");
          const arg0 = n.arguments[0];
          const hit = isRead && arg0 ? isSourceOrCssPath(collectExprStrings(arg0, bindings, new Set())) : null;
          if (hit) addViolation("Rule 3 (no-patch-guard-tests)", relPath(file), `Test must not use readFileSync to scan ${hit} files`, lineOf(sf, n));
        }
        ts.forEachChild(n, callVisit);
      };
      callVisit(sf);
    }
  }
}

function extractMarkdownLinks(text: string): Array<{ target: string; line: number }> {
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

function checkDocsLinks(): void {
  const mdFiles: string[] = [];
  const readme = path.join(ROOT, "README.md");
  if (existsSync(readme)) mdFiles.push(readme);
  const docsDir = path.join(ROOT, "docs");
  if (existsSync(docsDir) && statSync(docsDir).isDirectory()) {
    mdFiles.push(...collectFiles(docsDir, (n) => n.endsWith(".md")));
  }
  for (const mdFile of mdFiles) {
    const baseDir = path.dirname(mdFile);
    for (const { target, line } of extractMarkdownLinks(readFileSync(mdFile, "utf8"))) {
      const stripped = (target.split(/\s+/)[0] ?? "").replace(/^<|>$/g, "");
      if (!stripped || stripped.startsWith("#") || /^(https?:|mailto:|tel:|data:)/i.test(stripped)) continue;
      const cleanPath = stripped.split("#")[0]?.split("?")[0] ?? "";
      if (!cleanPath) continue;
      let decoded = cleanPath;
      try {
        decoded = decodeURIComponent(cleanPath);
      } catch {}
      const resolved = decoded.startsWith("/") ? path.join(ROOT, decoded.slice(1)) : path.resolve(baseDir, decoded);
      if (!existsSync(resolved)) addViolation("Rule 4 (docs-links)", relPath(mdFile), `Broken relative markdown link: "${target}"`, line);
    }
  }
}

checkCrossBoundaryImports();
checkDomainRedLines();
checkNoSourceScanningTests();
checkDocsLinks();

if (violations.length > 0) {
  console.error(`Architecture check failed with ${violations.length} violation(s):`);
  for (const v of violations) {
    console.error(`  [${v.rule}] ${v.line ? `${v.file}:${v.line}` : v.file} — ${v.message}`);
  }
  process.exit(1);
}
console.log("OK: AST architecture guard passed (all 4 rules clean).");
