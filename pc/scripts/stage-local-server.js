#!/usr/bin/env node
"use strict";
/**
 * 将本地内置服务端（server/src/desktop-entry.ts）与 PGlite WASM 运行时、Drizzle 迁移、
 * 默认中文租户包及 VPS 引导脚本暂存到 pc/build-stage/local-server/，供 electron-builder
 * 通过 extraResources 打进安装包 resources/local-server/；
 * 并提供 --verify-dir <dir> 校验暂存或打包资源目录的完整性。
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PC_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PC_ROOT, "..");
const DEFAULT_ENTRY = path.join(REPO_ROOT, "server", "src", "desktop-entry.ts");
const DEFAULT_TARGET = path.join(PC_ROOT, "build-stage", "local-server");
const META_NAME = "chisabot-local-server-meta.json";

const EXTERNAL_PACKAGES = [
  "@electric-sql/pglite",
  "@electric-sql/pglite-pgvector",
  "css-tree",
  "sharp",
  "bufferutil",
  "utf-8-validate",
];

function copyTree(srcDir, destDir, { skip } = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (skip?.(entry.name, srcDir)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      count += copyTree(srcPath, destPath, { skip });
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
      count += 1;
    }
  }
  return count;
}

function shouldSkipDistFile(name) {
  return (
    name.endsWith(".map") ||
    name.endsWith(".d.ts") ||
    name.endsWith(".d.mts") ||
    name.endsWith(".d.cts") ||
    name.endsWith(".tsbuildinfo")
  );
}

function isInsideRoot(targetPath, rootReal) {
  const rel = path.relative(rootReal, targetPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function findNodePackageDir(pkgName, repoRoot, fromDir = "") {
  const segments = pkgName.split("/");
  const candidates = [];
  if (fromDir) {
    candidates.push(path.join(fromDir, "node_modules", ...segments));
    // Bun isolated `.bun/<pkg>/node_modules/<pkg>` sibling dependency layout
    candidates.push(path.resolve(fromDir, "..", ...segments));
    if (fromDir.includes(`${path.sep}@`)) {
      candidates.push(path.resolve(fromDir, "..", "..", ...segments));
    }
  }
  candidates.push(path.join(repoRoot, "server", "node_modules", ...segments));
  candidates.push(path.join(repoRoot, "node_modules", ...segments));
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, "package.json"))) {
        return fs.realpathSync(dir);
      }
    } catch {}
  }

  // 回退 Node 标准解析（兼容 Bun `.bun` 隔离布局与 `--linker hoisted`），并限定在 repoRoot 内。
  const resolvePaths = [
    fromDir,
    path.join(repoRoot, "server"),
    repoRoot,
  ].filter(Boolean);
  try {
    const resolvedPkgJson = fs.realpathSync(
      require.resolve(`${pkgName}/package.json`, { paths: resolvePaths }),
    );
    const repoReal = fs.realpathSync(repoRoot);
    if (isInsideRoot(resolvedPkgJson, repoReal)) {
      return path.dirname(resolvedPkgJson);
    }
  } catch {}
  return "";
}

function copyNodePackageTree(
  pkgName,
  repoRoot,
  destNodeModules,
  visited,
  fromDir = "",
) {
  if (visited.has(pkgName)) return null;
  const srcDir = findNodePackageDir(pkgName, repoRoot, fromDir);
  if (!srcDir) return null;
  visited.add(pkgName);

  const pkgJsonPath = path.join(srcDir, "package.json");
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const destDir = path.join(destNodeModules, ...pkgName.split("/"));
  fs.mkdirSync(destDir, { recursive: true });
  copyTree(srcDir, destDir, {
    skip: (name) =>
      name === "node_modules" ||
      name === ".git" ||
      name === "test" ||
      name === "tests" ||
      name === "__tests__" ||
      shouldSkipDistFile(name),
  });

  for (const depName of Object.keys(pkgJson.dependencies || {})) {
    copyNodePackageTree(depName, repoRoot, destNodeModules, visited, srcDir);
  }
  return String(pkgJson.version || "").trim();
}

function defaultBuildServerBundle({ entryPath, outfile, cwd }) {
  const bunBin = process.platform === "win32" ? "bun.exe" : "bun";
  const args = [
    "build",
    entryPath,
    "--target=node",
    "--format=esm",
    "--outfile",
    outfile,
    ...EXTERNAL_PACKAGES.flatMap((pkg) => ["--external", pkg]),
  ];
  execFileSync(bunBin, args, {
    cwd,
    stdio: "inherit",
  });
}

/** 暂存本地内置服务端产物到 targetDir，并写入 chisabot-local-server-meta.json。 */
function stageLocalServer({
  repoRoot = REPO_ROOT,
  entryPath = DEFAULT_ENTRY,
  targetDir = DEFAULT_TARGET,
  version,
  buildImpl = defaultBuildServerBundle,
} = {}) {
  const resolvedRepo = path.resolve(repoRoot);
  const resolvedEntry = path.resolve(entryPath);
  const destRoot = path.resolve(targetDir);
  if (path.basename(destRoot) !== "local-server") {
    throw new Error(`拒绝清理非 local-server 目录：${destRoot}`);
  }
  if (!fs.existsSync(resolvedEntry)) {
    throw new Error(`找不到本地服务端入口文件：${resolvedEntry}`);
  }
  const drizzleSrc = path.join(resolvedRepo, "server", "drizzle");
  if (!fs.existsSync(path.join(drizzleSrc, "meta", "_journal.json"))) {
    throw new Error(`Drizzle 迁移目录不完整：${drizzleSrc}`);
  }
  const tenantSrc = path.join(resolvedRepo, "examples", "zh-CN");
  if (!fs.existsSync(tenantSrc) || !fs.statSync(tenantSrc).isDirectory()) {
    throw new Error(`默认中文租户包目录不存在：${tenantSrc}`);
  }
  const bootstrapSrc = path.join(resolvedRepo, "deploy", "vps-bootstrap.sh");
  if (!fs.existsSync(bootstrapSrc)) {
    throw new Error(`VPS 引导脚本不存在：${bootstrapSrc}`);
  }

  const effectiveVersion =
    typeof version === "string" && version.trim()
      ? version.trim()
      : String(
          JSON.parse(
            fs.readFileSync(path.join(PC_ROOT, "package.json"), "utf8"),
          ).version || "",
        ).trim();
  if (!effectiveVersion) {
    throw new Error("缺少有效的桌面端版本号，无法写入元数据。");
  }

  fs.rmSync(destRoot, { recursive: true, force: true });
  fs.mkdirSync(destRoot, { recursive: true });

  const outfile = path.join(destRoot, "server.mjs");
  buildImpl({
    entryPath: resolvedEntry,
    outfile,
    cwd: resolvedRepo,
  });

  if (!fs.existsSync(outfile) || fs.statSync(outfile).size === 0) {
    throw new Error(`服务端打包未产出有效的 server.mjs：${outfile}`);
  }

  const destNodeModules = path.join(destRoot, "node_modules");
  const visited = new Set();
  const pgliteVersion = copyNodePackageTree(
    "@electric-sql/pglite",
    resolvedRepo,
    destNodeModules,
    visited,
  );
  if (!pgliteVersion) {
    throw new Error("未在 node_modules 中找到 @electric-sql/pglite。");
  }
  const pgvectorVersion =
    copyNodePackageTree(
      "@electric-sql/pglite-pgvector",
      resolvedRepo,
      destNodeModules,
      visited,
    ) || "";
  const cssTreeVersion = copyNodePackageTree(
    "css-tree",
    resolvedRepo,
    destNodeModules,
    visited,
  );
  if (!cssTreeVersion) {
    throw new Error("未在 node_modules 中找到 css-tree。");
  }

  copyTree(drizzleSrc, path.join(destRoot, "drizzle"));
  copyTree(tenantSrc, path.join(destRoot, "examples", "zh-CN"));
  fs.mkdirSync(path.join(destRoot, "deploy"), { recursive: true });
  fs.copyFileSync(
    bootstrapSrc,
    path.join(destRoot, "deploy", "vps-bootstrap.sh"),
  );

  const migrationCount = fs
    .readdirSync(path.join(destRoot, "drizzle"))
    .filter((f) => f.endsWith(".sql")).length;

  const meta = {
    version: effectiveVersion,
    buildId: `pc-local-server-${effectiveVersion}`,
    entry: "server.mjs",
    pgliteVersion,
    ...(pgvectorVersion ? { pgvectorVersion } : {}),
    cssTreeVersion,
    migrationCount,
    hasBootstrapScript: true,
  };
  fs.writeFileSync(
    path.join(destRoot, META_NAME),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );

  verifyLocalServerDir(destRoot);
  return {
    targetDir: destRoot,
    outfile,
    meta,
  };
}

/** 校验暂存目录或已打包 resources/local-server 目录的完整性。 */
function verifyLocalServerDir(dirPath) {
  const root = path.resolve(dirPath);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`local-server 目录不存在：${root}`);
  }
  const serverEntry = path.join(root, "server.mjs");
  if (!fs.existsSync(serverEntry) || fs.statSync(serverEntry).size === 0) {
    throw new Error(`缺少有效的 server.mjs：${serverEntry}`);
  }
  const metaPath = path.join(root, META_NAME);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`缺少元数据文件 ${META_NAME}：${metaPath}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (typeof meta?.version !== "string" || !meta.version.trim()) {
    throw new Error(`${META_NAME} 缺少 version 字段。`);
  }

  const pgliteDist = path.join(
    root,
    "node_modules",
    "@electric-sql",
    "pglite",
    "dist",
  );
  const hasNewPglite =
    fs.existsSync(path.join(pgliteDist, "pglite.wasm")) &&
    fs.existsSync(path.join(pgliteDist, "pglite.data"));
  const hasLegacyPglite =
    fs.existsSync(path.join(pgliteDist, "postgres.wasm")) &&
    fs.existsSync(path.join(pgliteDist, "postgres.data"));
  if (!hasNewPglite && !hasLegacyPglite) {
    throw new Error(
      `缺少 PGlite WASM/Data 运行时文件（需 pglite.wasm/pglite.data 或 postgres.wasm/postgres.data）：${pgliteDist}`,
    );
  }

  const hasVectorExt =
    fs.existsSync(
      path.join(
        root,
        "node_modules",
        "@electric-sql",
        "pglite-pgvector",
        "dist",
        "vector.tar.gz",
      ),
    ) || fs.existsSync(path.join(pgliteDist, "vector.tar.gz"));
  if (!hasVectorExt) {
    throw new Error(`缺少 pgvector 扩展包 vector.tar.gz：${root}`);
  }

  const cssTreeDir = path.join(root, "node_modules", "css-tree");
  if (
    !fs.existsSync(path.join(cssTreeDir, "package.json")) ||
    !fs.existsSync(path.join(cssTreeDir, "data", "patch.json"))
  ) {
    throw new Error(
      `缺少 css-tree 外部运行时及其 data/patch.json：${cssTreeDir}`,
    );
  }
  const mdnDataPkg = path.join(
    root,
    "node_modules",
    "mdn-data",
    "package.json",
  );
  if (!fs.existsSync(mdnDataPkg)) {
    throw new Error(`缺少 css-tree 依赖 mdn-data：${mdnDataPkg}`);
  }

  const journalPath = path.join(root, "drizzle", "meta", "_journal.json");
  if (!fs.existsSync(journalPath)) {
    throw new Error(`缺少 Drizzle 迁移清单：${journalPath}`);
  }
  const sqlFiles = fs
    .readdirSync(path.join(root, "drizzle"))
    .filter((f) => f.endsWith(".sql"));
  if (sqlFiles.length === 0) {
    throw new Error(`drizzle 目录不含任何 .sql 迁移文件：${root}`);
  }

  const tenantDir = path.join(root, "examples", "zh-CN");
  if (
    !fs.existsSync(tenantDir) ||
    !fs.readdirSync(tenantDir).some((f) => f.endsWith(".yaml"))
  ) {
    throw new Error(`缺少默认中文租户包 examples/zh-CN：${tenantDir}`);
  }

  const bootstrapPath = path.join(root, "deploy", "vps-bootstrap.sh");
  if (!fs.existsSync(bootstrapPath) || fs.statSync(bootstrapPath).size === 0) {
    throw new Error(`缺少 deploy/vps-bootstrap.sh：${bootstrapPath}`);
  }

  return {
    dir: root,
    version: meta.version,
    migrationCount: sqlFiles.length,
    pgliteLayout: hasNewPglite ? "pglite-0.6" : "pglite-legacy",
  };
}

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return "";
}

function main(argv) {
  const verifyTarget = argValue(argv, "--verify-dir");
  if (verifyTarget) {
    const res = verifyLocalServerDir(verifyTarget);
    console.log(
      `local-server 校验通过：${res.dir}（v${res.version}，${res.pgliteLayout}，迁移 ${res.migrationCount} 份）`,
    );
    return 0;
  }
  const entryPath = argValue(argv, "--entry") || DEFAULT_ENTRY;
  const targetDir = argValue(argv, "--target") || DEFAULT_TARGET;
  const version = argValue(argv, "--version") || undefined;
  const res = stageLocalServer({ entryPath, targetDir, version });
  console.log(
    `已暂存本地内置服务端（${res.meta.buildId}，迁移 ${res.meta.migrationCount} 份）→ ${res.targetDir}`,
  );
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`stage-local-server 失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  META_NAME,
  EXTERNAL_PACKAGES,
  stageLocalServer,
  verifyLocalServerDir,
};
