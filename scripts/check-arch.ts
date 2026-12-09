import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import * as csstree from "css-tree";
import ts from "typescript";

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
]);
const SQL_KEYWORDS = ["CREATE TABLE", "SELECT ", "UPDATE "] as const;

type Violation = { rule: string; file: string; line?: number; message: string };
type ImportRef = {
  specifier: string;
  resolved: string | null;
  line: number;
  isTypeOnly: boolean;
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
    refs.push({ specifier, resolved, line: lineOf(sf, node), isTypeOnly });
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

function checkCrossBoundaryImports(): void {
  const scopes: Array<{ dir: string; banned: readonly ("app" | "server")[] }> =
    [
      { dir: path.join(ROOT, "app", "src"), banned: ["server"] },
      { dir: path.join(ROOT, "shared"), banned: ["app", "server"] },
    ];
  for (const { dir, banned } of scopes) {
    for (const file of collectFiles(dir, (n) =>
      SOURCE_EXTS.has(path.extname(n)),
    )) {
      const { sf } = parseSource(file);
      for (const ref of extractImports(file, sf)) {
        const hit = banned.find((area) => pointsIntoArea(ref, area));
        if (hit)
          addViolation(
            "Rule 1 (cross-boundary)",
            relPath(file),
            `${relPath(dir)}/** must not import ${hit}/** ("${ref.specifier}")`,
            ref.line,
          );
      }
    }
  }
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
    const lines = text.split("\n").length;
    if (lines > 800)
      addViolation(
        "Rule 2 (domain-red-line)",
        "server/src/index.ts",
        `server/src/index.ts has ${lines} lines (limit: 800)`,
      );
    const visitSql = (node: ts.Node) => {
      if (isTextNode(node)) {
        const upper = node.text.toUpperCase();
        for (const kw of SQL_KEYWORDS) {
          if (upper.includes(kw)) {
            addViolation(
              "Rule 2 (domain-red-line)",
              "server/src/index.ts",
              `Inline SQL literal forbidden ("${kw.trim()}")`,
              lineOf(sf, node),
            );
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

function checkNoSourceScanningTests(): void {
  for (const root of [
    path.join(ROOT, "server", "tests"),
    path.join(ROOT, "app", "tests"),
  ]) {
    for (const file of collectFiles(root, (n) =>
      SOURCE_EXTS.has(path.extname(n)),
    )) {
      const { sf } = parseSource(file);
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
            addViolation(
              "Rule 3 (no-patch-guard-tests)",
              relPath(file),
              `Test must not use readFileSync to scan ${hit} files`,
              lineOf(sf, n),
            );
        }
        ts.forEachChild(n, callVisit);
      };
      callVisit(sf);
    }
  }
}

function extractMarkdownLinks(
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
    for (const { target, line } of extractMarkdownLinks(
      readFileSync(mdFile, "utf8"),
    )) {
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
      } catch {}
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
}

function checkNoRuntimeCapabilityDuckTyping(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  for (const file of collectFiles(serverSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const { sf } = parseSource(file);
    const visit = (node: ts.Node) => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
        ts.isStringLiteralLike(node.left) &&
        BANNED_RUNTIME_CAP_PROPS.has(node.left.text)
      ) {
        addViolation(
          "Rule 5 (no-runtime-capability-duck-typing)",
          relPath(file),
          `Runtime capability duck-typing ("${node.left.text}" in ...) is forbidden; use an explicit typed protocol or capability guard`,
          lineOf(sf, node),
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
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

function checkPureKernelHostGlobals(sf: ts.SourceFile, rel: string): void {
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
      addViolation(
        "Rule 6 (pure-kernel-zero-io)",
        rel,
        `Pure kernel must not reference ambient host/IO global "${node.text}"`,
        lineOf(sf, node),
      );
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
}

function checkPureKernelZeroIo(): void {
  const serverSrc = path.join(ROOT, "server", "src");
  for (const file of collectFiles(serverSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (!isPureKernelFile(rel)) continue;
    const { sf } = parseSource(file);
    for (const ref of extractImports(file, sf)) {
      if (ref.isTypeOnly) continue;
      if (!ref.specifier.startsWith(".") || !ref.resolved) {
        addViolation(
          "Rule 6 (pure-kernel-zero-io)",
          rel,
          `Pure kernel must not have non-type runtime import "${ref.specifier}" (zero node:*, DB, RxJS, or I/O dependencies allowed)`,
          ref.line,
        );
        continue;
      }
      const targetNoExt = ref.resolved.replace(/\.(tsx?|mts|cts)$/, "");
      if (!isAllowedPureKernelRuntimeTarget(targetNoExt)) {
        addViolation(
          "Rule 6 (pure-kernel-zero-io)",
          rel,
          `Pure kernel must not runtime-import stateful/IO module "${ref.specifier}" (resolved: "${targetNoExt}")`,
          ref.line,
        );
      }
    }
    checkPureKernelHostGlobals(sf, rel);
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
    if (isRouteDefinitionFile(sf)) {
      routeModulesNoExt.add(noExt);
    } else {
      nonRouteFilesNoExt.add(noExt);
    }

    const base = path.basename(file);
    if (base.startsWith("__root.")) continue;

    const exportedLocals = findExportedLocalIdentifiers(sf);
    if (exportedLocals.size === 0) continue;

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

  const appSrcDir = path.join(ROOT, "app", "src");
  for (const file of collectFiles(appSrcDir, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    if (rel === "app/src/routeTree.gen.ts") continue;
    const { sf } = parseSource(file);
    for (const ref of extractImports(file, sf)) {
      if (ref.isTypeOnly) continue;
      const target = resolveAppImportTarget(ref);
      if (
        target &&
        matchesRouteModulePath(target, routeModulesNoExt, nonRouteFilesNoExt)
      ) {
        addViolation(
          "Rule 7 (route-code-splitting)",
          rel,
          `Non-type runtime import from route module "${ref.specifier}" is forbidden outside app/src/routeTree.gen.ts and app/tests/**; extract shared code to app/src/components/ or app/src/lib/`,
          ref.line,
        );
      }
    }
  }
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

function checkCanonicalZIndexTokens(): void {
  const appSrc = path.join(ROOT, "app", "src");

  for (const file of collectFiles(appSrc, (n) => n.endsWith(".css"))) {
    const rel = relPath(file);
    const text = readFileSync(file, "utf8");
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
        addViolation(
          "Rule 8 (canonical-z-index-tokens)",
          rel,
          `Global z-index "${val}" must use a canonical var(--z-*) token (local bounds: -${LOCAL_Z_INDEX_MAX}..${LOCAL_Z_INDEX_MAX})`,
          node.loc?.start.line,
        );
      },
    });
  }

  for (const file of collectFiles(appSrc, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    const { sf } = parseSource(file);
    const visit = (node: ts.Node): void => {
      if (isTextNode(node)) {
        const tokens = node.text.split(/\s+/);
        for (const token of tokens) {
          if (!token) continue;
          if (RAW_TAILWIND_ARBITRARY_Z_RE.test(token)) {
            addViolation(
              "Rule 8 (canonical-z-index-tokens)",
              rel,
              `Raw arbitrary Tailwind z-index class "${token}" is forbidden; use a canonical z-* token utility (e.g. z-modal, z-popover)`,
              lineOf(sf, node),
            );
            continue;
          }
          const numMatch = RAW_TAILWIND_NUMERIC_Z_RE.exec(token);
          if (numMatch) {
            const n = Number(numMatch[1]);
            if (n > LOCAL_Z_INDEX_MAX) {
              addViolation(
                "Rule 8 (canonical-z-index-tokens)",
                rel,
                `Raw numeric Tailwind z-index class "${token}" exceeds local bound (${LOCAL_Z_INDEX_MAX}); use a canonical z-* token utility`,
                lineOf(sf, node),
              );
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
              addViolation(
                "Rule 8 (canonical-z-index-tokens)",
                rel,
                `Inline style zIndex: ${value} exceeds local bound (${LOCAL_Z_INDEX_MAX}); use a canonical z-* token class or var(--z-*)`,
                lineOf(sf, numNode),
              );
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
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

if (import.meta.main) {
  checkCrossBoundaryImports();
  checkDomainRedLines();
  checkNoSourceScanningTests();
  checkDocsLinks();
  checkNoRuntimeCapabilityDuckTyping();
  checkPureKernelZeroIo();
  checkRouteCodeSplittingGuards();
  checkCanonicalZIndexTokens();
  checkNoDeprecatedZodV3();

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
  console.log("OK: AST architecture guard passed (all 9 rules clean).");
}
