import { type Dirent, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

export const RESOLVE_EXTENSIONS = [
  ...SOURCE_EXTENSIONS,
  ".json",
  ".css",
] as const;

export const LINTABLE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".jsonc",
  ".css",
  ".html",
  ".vue",
  ".svelte",
  ".graphql",
  ".gql",
]);

const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "build-stage",
  "out",
  "release",
  "target",
  "coverage",
  ".runtime",
  "web-bundle",
]);

export type ImportGraph = {
  root: string;
  files: string[];
  fileSet: Set<string>;
  imports: Map<string, Set<string>>;
  importers: Map<string, Set<string>>;
};

export function toPosix(value: string): string {
  return value.split(path.sep).join("/");
}

export function isSourceFile(rel: string): boolean {
  return (SOURCE_EXTENSIONS as readonly string[]).includes(
    path.posix.extname(rel),
  );
}

export function isLintableFile(rel: string): boolean {
  return LINTABLE_EXTENSIONS.has(path.posix.extname(rel));
}

export function isTestFile(rel: string): boolean {
  return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel);
}

export function walkFiles(root: string): string[] {
  const files: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) {
          stack.push(path.join(current, entry.name));
        }
      } else if (entry.isFile()) {
        files.push(
          toPosix(path.relative(root, path.join(current, entry.name))),
        );
      }
    }
  }
  return files.sort();
}

function scriptKindFor(file: string): ts.ScriptKind {
  const ext = path.posix.extname(file);
  if (ext === ".tsx") return ts.ScriptKind.TSX;
  if (ext === ".jsx") return ts.ScriptKind.JSX;
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return ts.ScriptKind.JS;
  }
  return ts.ScriptKind.TS;
}

export function extractImportSpecifiers(text: string, file: string): string[] {
  const specifiers = new Set(
    ts
      .preProcessFile(text, true, true)
      .importedFiles.map((entry) => entry.fileName),
  );
  if (text.includes("require.resolve")) {
    const sourceFile = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      scriptKindFor(file),
    );
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const callee = node.expression;
        if (
          ts.isPropertyAccessExpression(callee) &&
          ts.isIdentifier(callee.expression) &&
          callee.expression.text === "require" &&
          callee.name.text === "resolve" &&
          node.arguments.length > 0 &&
          ts.isStringLiteralLike(node.arguments[0])
        ) {
          specifiers.add(node.arguments[0].text);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return [...specifiers].sort();
}

function candidatePaths(base: string): string[] {
  const ext = path.posix.extname(base);
  if (ext) {
    const candidates = [base];
    if (ext === ".js") {
      for (const replacement of [".ts", ".tsx", ".mts", ".cts"]) {
        candidates.push(`${base.slice(0, -ext.length)}${replacement}`);
      }
    } else if (ext === ".mjs") {
      for (const replacement of [".mts", ".ts"]) {
        candidates.push(`${base.slice(0, -ext.length)}${replacement}`);
      }
    } else if (ext === ".cjs") {
      for (const replacement of [".cts", ".ts"]) {
        candidates.push(`${base.slice(0, -ext.length)}${replacement}`);
      }
    } else if (ext === ".jsx") {
      candidates.push(`${base.slice(0, -ext.length)}.tsx`);
    }
    return candidates;
  }
  const candidates: string[] = [];
  for (const extension of RESOLVE_EXTENSIONS) {
    candidates.push(`${base}${extension}`);
  }
  for (const extension of RESOLVE_EXTENSIONS) {
    candidates.push(path.posix.join(base, `index${extension}`));
  }
  return candidates;
}

export function resolveImport(
  specifier: string,
  fromFile: string,
  fileSet: ReadonlySet<string>,
): string | null {
  const clean = specifier.split(/[?#]/)[0] ?? "";
  if (!clean) return null;
  let base: string;
  if (clean.startsWith("@/")) {
    base = path.posix.join("app/src", clean.slice(2));
  } else if (clean.startsWith(".")) {
    base = path.posix.join(path.posix.dirname(fromFile), clean);
  } else if (clean.startsWith("/")) {
    base = clean.slice(1);
  } else {
    return null;
  }
  const normalized = path.posix.normalize(base);
  if (normalized.startsWith("../") || normalized === "..") return null;
  for (const candidate of candidatePaths(normalized)) {
    if (fileSet.has(candidate)) return candidate;
  }
  return null;
}

export function buildImportGraph(
  root: string,
  files?: readonly string[],
): ImportGraph {
  const allFiles = files ? [...files].sort() : walkFiles(root);
  const fileSet = new Set(allFiles);
  const imports = new Map<string, Set<string>>();
  const importers = new Map<string, Set<string>>();
  for (const file of allFiles) {
    if (!isSourceFile(file)) continue;
    let text: string;
    try {
      text = readFileSync(path.join(root, file), "utf8");
    } catch {
      continue;
    }
    const edges = new Set<string>();
    for (const specifier of extractImportSpecifiers(text, file)) {
      const resolved = resolveImport(specifier, file, fileSet);
      if (!resolved) continue;
      edges.add(resolved);
      let reverse = importers.get(resolved);
      if (!reverse) {
        reverse = new Set();
        importers.set(resolved, reverse);
      }
      reverse.add(file);
    }
    if (edges.size > 0) imports.set(file, edges);
  }
  return { root, files: allFiles, fileSet, imports, importers };
}

export function directImporters(
  graph: ImportGraph,
  files: readonly string[],
): Set<string> {
  const result = new Set<string>();
  for (const file of files) {
    for (const importer of graph.importers.get(file) ?? []) {
      result.add(importer);
    }
  }
  return result;
}

export function transitiveImporters(
  graph: ImportGraph,
  files: readonly string[],
): Set<string> {
  const visited = new Set<string>(files);
  const queue = [...files];
  const result = new Set<string>();
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const importer of graph.importers.get(current) ?? []) {
      if (visited.has(importer)) continue;
      visited.add(importer);
      result.add(importer);
      queue.push(importer);
    }
  }
  return result;
}
