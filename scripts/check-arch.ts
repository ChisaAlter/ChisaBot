import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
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

const RAW_TAILWIND_PALETTE_RE =
  /(?:^|[\s"'`:])(?:bg|text|border|ring|from|via|to|fill|stroke|outline|decoration|accent|caret|divide|placeholder|shadow)-(?:amber|emerald|sky|violet|orange|cyan|indigo|pink|teal|blue|red|green|yellow|purple|rose|lime|fuchsia)-\d+(?:\/\d+)?(?=$|[\s"'`])/;

const CSS_DIRECT_HEX_RE = /#[0-9a-fA-F]{3,8}\b/;
const STYLES_CSS_HEX_ALLOWLIST_SELECTORS = new Set([".pair-qr"]);

function checkColorTokenGovernance(): void {
  // 7a. Reject raw Tailwind palette classes in app/src/components/**
  const componentsDir = path.join(ROOT, "app", "src", "components");
  for (const file of collectFiles(componentsDir, (n) =>
    SOURCE_EXTS.has(path.extname(n)),
  )) {
    const rel = relPath(file);
    const { sf } = parseSource(file);
    const visit = (node: ts.Node) => {
      if (isTextNode(node)) {
        const match = RAW_TAILWIND_PALETTE_RE.exec(node.text);
        if (match) {
          addViolation(
            "Rule 7 (color-token-governance)",
            rel,
            `Raw Tailwind palette class "${match[0].trim()}" is banned in app/src/components/** — use semantic tokens (warn, success, destructive, info, chart-1..5) instead`,
            lineOf(sf, node),
          );
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // 7b. Reject direct raw hex literals in app/src/styles.css outside var(..., #hex) fallbacks and QR allowlist
  const stylesFile = path.join(ROOT, "app", "src", "styles.css");
  if (!existsSync(stylesFile)) return;
  const rel = relPath(stylesFile);
  const lines = readFileSync(stylesFile, "utf8").split("\n");
  let inComment = false;
  let braceDepth = 0;
  let selectorBuf = "";
  let inAllowedBlock = false;
  let allowedBlockDepth = 0;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    let clean = "";
    let j = 0;
    while (j < raw.length) {
      if (inComment) {
        const end = raw.indexOf("*/", j);
        if (end === -1) {
          j = raw.length;
        } else {
          inComment = false;
          j = end + 2;
        }
      } else {
        const start = raw.indexOf("/*", j);
        if (start === -1) {
          clean += raw.slice(j);
          j = raw.length;
        } else {
          clean += raw.slice(j, start);
          inComment = true;
          j = start + 2;
        }
      }
    }

    // Track selector blocks so explicit allowlist selectors (e.g. .pair-qr) are respected.
    let scanIdx = 0;
    while (scanIdx < clean.length) {
      const openIdx = clean.indexOf("{", scanIdx);
      const closeIdx = clean.indexOf("}", scanIdx);
      if (openIdx === -1 && closeIdx === -1) {
        if (braceDepth === 0) selectorBuf += clean.slice(scanIdx);
        break;
      }
      if (openIdx !== -1 && (closeIdx === -1 || openIdx < closeIdx)) {
        const header = (selectorBuf + clean.slice(scanIdx, openIdx)).trim();
        braceDepth++;
        if (STYLES_CSS_HEX_ALLOWLIST_SELECTORS.has(header)) {
          inAllowedBlock = true;
          allowedBlockDepth = braceDepth;
        }
        selectorBuf = "";
        scanIdx = openIdx + 1;
      } else {
        if (inAllowedBlock && braceDepth === allowedBlockDepth) {
          inAllowedBlock = false;
          allowedBlockDepth = 0;
        }
        braceDepth = Math.max(0, braceDepth - 1);
        selectorBuf = "";
        scanIdx = closeIdx + 1;
      }
    }

    if (inAllowedBlock) continue;
    const withoutVarFallback = clean.replace(/var\([^)]*\)/g, "var()");
    // Only inspect declaration values (after ":") or lines inside a rule block to ignore ID selectors like #sky-root
    const declPart = withoutVarFallback.includes(":")
      ? withoutVarFallback.slice(withoutVarFallback.indexOf(":") + 1)
      : braceDepth > 0
        ? withoutVarFallback
        : "";
    const hexMatch = CSS_DIRECT_HEX_RE.exec(declPart);
    if (hexMatch) {
      addViolation(
        "Rule 7 (color-token-governance)",
        rel,
        `Direct raw hex literal "${hexMatch[0]}" is banned in app/src/styles.css — use an existing semantic token from tokens.css`,
        i + 1,
      );
    }
  }
}

checkCrossBoundaryImports();
checkDomainRedLines();
checkNoSourceScanningTests();
checkDocsLinks();
checkNoRuntimeCapabilityDuckTyping();
checkPureKernelZeroIo();
checkColorTokenGovernance();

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
console.log("OK: AST architecture guard passed (all 7 rules clean).");
