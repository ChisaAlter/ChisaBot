#!/usr/bin/env node
"use strict";
/**
 * ChisaBot DSH 安装后补丁（幂等、fail-closed）。
 *
 * 背景：Electron 45 内置 Node 模式（ELECTRON_RUN_AS_NODE=1）下，`node-addon-require-builtin`
 * 的原生 addon 会以 `Unsupported/no-context` 拒绝当前 Electron 运行时指纹（仅支持 43/44/45.0.0-alpha），
 * 而 `@deepseek-ai/dsh-app-boot@0.2.2-rc.1` 的 `internalModules()` 直接调用
 * `addon.requireBuiltin("internal/modules/...")` 且无 try/catch，导致 DSH Host 启动即退出。
 *
 * 修复：与 `@deepseek-ai/cordis-plugin-loader` 的 `requireInternal()` 同一模式——当进程以
 * `--expose-internals` 启动（ChisaBot 的 DSH Host 及其 worker 线程均继承该参数）时，优先用
 * `require("internal/modules/...")` 加载 Node 内部模块；否则保留原 addon 回退，普通 Node 行为不变。
 *
 * 应用方式：
 *   - `runtime/dsh/package.json` 的 `postinstall` 在 `npm ci`（未带 `--ignore-scripts`）后自动执行；
 *   - CI 中带 `--ignore-scripts` 的安装步骤在其后显式执行 `node runtime/dsh/scripts/apply-dsh-patches.cjs`；
 *   - `pc/scripts/stage-local-server.js` 暂存 DSH 运行时后对暂存副本幂等执行并校验；
 *   - 打包校验（`--verify-dir` / `--verify-packaged`）校验补丁标记存在。
 *
 * 任何锚点缺失/重复/版本不符都直接抛错中止安装，绝不静默跳过。
 *
 * 用法：
 *   node scripts/apply-dsh-patches.cjs                 应用到 ../node_modules
 *   node scripts/apply-dsh-patches.cjs --check         只校验已应用（未应用则退出码 1）
 *   node scripts/apply-dsh-patches.cjs --node-modules <dir> [--check]
 */
const fs = require("node:fs");
const path = require("node:path");

const DSH_APP_BOOT_PACKAGE = "@deepseek-ai/dsh-app-boot";
const DSH_APP_BOOT_VERSION = "0.2.2-rc.1";
const DSH_APP_BOOT_PATCH_MARKER =
  "ChisaBot patch: dsh-app-boot internalModules prefer --expose-internals";
const DSH_APP_BOOT_PATCH_FILES = [
  "lib/index.js",
  "lib/worker/profile-resolution-bootstrap.js",
];

const DSH_APP_BOOT_ANCHOR = `function internalModules() {
\tconst addon = createRequire(import.meta.url)("node-addon-require-builtin");
\tconst esmModule = addon.requireBuiltin("internal/modules/esm/loader");
\tconst cjsModule = addon.requireBuiltin("internal/modules/cjs/loader");
\tconst cjsHelpers = addon.requireBuiltin("internal/modules/helpers");
\tconst esmUtils = addon.requireBuiltin("internal/modules/esm/utils");
\tconst esmResolve = addon.requireBuiltin("internal/modules/esm/resolve");`;

const DSH_APP_BOOT_REPLACEMENT = `function internalModules() {
\t// ${DSH_APP_BOOT_PATCH_MARKER}
\t// Electron's Node mode rejects node-addon-require-builtin's runtime fingerprint
\t// (Unsupported/no-context). When launched with --expose-internals (the DSH Host and its
\t// workers inherit it), load Node internals through require() first — same pattern as
\t// @deepseek-ai/cordis-plugin-loader's requireInternal() — and keep the addon fallback
\t// for plain Node without the flag.
\tconst requireFromHere = createRequire(import.meta.url);
\tconst loadBuiltin = (id) => {
\t\tif (process.execArgv.includes("--expose-internals")) {
\t\t\ttry {
\t\t\t\treturn requireFromHere(id);
\t\t\t} catch {
\t\t\t\t/* ignore: fall back to the native addon when require() cannot expose internals */
\t\t\t}
\t\t}
\t\treturn requireFromHere("node-addon-require-builtin").requireBuiltin(id);
\t};
\tconst esmModule = loadBuiltin("internal/modules/esm/loader");
\tconst cjsModule = loadBuiltin("internal/modules/cjs/loader");
\tconst cjsHelpers = loadBuiltin("internal/modules/helpers");
\tconst esmUtils = loadBuiltin("internal/modules/esm/utils");
\tconst esmResolve = loadBuiltin("internal/modules/esm/resolve");`;

const DSH_APP_BOOT_PATCHED_PROBE =
  'loadBuiltin("internal/modules/esm/resolve");';

const DEFAULT_NODE_MODULES_DIR = path.resolve(__dirname, "..", "node_modules");

function resolvePackageDir(nodeModulesDir) {
  return path.join(
    path.resolve(nodeModulesDir),
    ...DSH_APP_BOOT_PACKAGE.split("/"),
  );
}

function assertPackageVersion(packageDir) {
  const pkgJsonPath = path.join(packageDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(
      `[dsh-patches] 缺少 ${DSH_APP_BOOT_PACKAGE}（未找到 ${pkgJsonPath}），请先执行 npm ci。`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  } catch (error) {
    throw new Error(
      `[dsh-patches] 无法解析 ${pkgJsonPath}：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (parsed?.version !== DSH_APP_BOOT_VERSION) {
    throw new Error(
      `[dsh-patches] ${DSH_APP_BOOT_PACKAGE} 版本不匹配：期望 ${DSH_APP_BOOT_VERSION}，实际 ${String(parsed?.version)}；请同步更新 runtime/dsh/scripts/apply-dsh-patches.cjs 的锚点与版本。`,
    );
  }
}

function assertPatchedSource(source, label) {
  const markerCount = source.split(DSH_APP_BOOT_PATCH_MARKER).length - 1;
  if (
    markerCount !== 1 ||
    !source.includes(DSH_APP_BOOT_PATCHED_PROBE) ||
    source.includes("addon.requireBuiltin(")
  ) {
    throw new Error(
      `[dsh-patches] ${label} 未应用或损坏 ChisaBot Electron Node 模式补丁（marker=${markerCount}）；请运行 node runtime/dsh/scripts/apply-dsh-patches.cjs。`,
    );
  }
}

function assertPatchedContent(source, filePath) {
  assertPatchedSource(source, filePath);
}

function patchFileContent(source, filePath) {
  const markerCount = source.split(DSH_APP_BOOT_PATCH_MARKER).length - 1;
  if (markerCount > 0) {
    assertPatchedContent(source, filePath);
    return { content: source, alreadyPatched: true };
  }
  const anchorParts = source.split(DSH_APP_BOOT_ANCHOR);
  if (anchorParts.length !== 2) {
    throw new Error(
      `[dsh-patches] ${filePath} 锚点不唯一或缺失（预期恰好 1 处，实际 ${anchorParts.length - 1} 处）；${DSH_APP_BOOT_PACKAGE}@${DSH_APP_BOOT_VERSION} 的 internalModules() 可能已变化，请先核对上游实现再更新补丁。`,
    );
  }
  return {
    content: anchorParts.join(DSH_APP_BOOT_REPLACEMENT),
    alreadyPatched: false,
  };
}

/**
 * 对 `<nodeModulesDir>/@deepseek-ai/dsh-app-boot` 应用补丁；已应用则跳过（幂等）。
 * 锚点缺失/重复、版本不符、补丁状态损坏一律抛错（fail-closed）。
 */
function applyDshPatches({ nodeModulesDir = DEFAULT_NODE_MODULES_DIR } = {}) {
  const packageDir = resolvePackageDir(nodeModulesDir);
  assertPackageVersion(packageDir);
  const patchedFiles = [];
  const alreadyPatchedFiles = [];
  for (const rel of DSH_APP_BOOT_PATCH_FILES) {
    const filePath = path.join(packageDir, ...rel.split("/"));
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `[dsh-patches] 缺少 ${DSH_APP_BOOT_PACKAGE}/${rel}：${filePath}`,
      );
    }
    const source = fs.readFileSync(filePath, "utf8");
    const { content, alreadyPatched } = patchFileContent(source, filePath);
    if (!alreadyPatched) {
      fs.writeFileSync(filePath, content, "utf8");
      patchedFiles.push(rel);
    } else {
      alreadyPatchedFiles.push(rel);
    }
  }
  return { packageDir, patchedFiles, alreadyPatchedFiles };
}

/** 校验补丁已完整应用（只读）；未应用或版本不符一律抛错。 */
function verifyDshPatches({ nodeModulesDir = DEFAULT_NODE_MODULES_DIR } = {}) {
  const packageDir = resolvePackageDir(nodeModulesDir);
  assertPackageVersion(packageDir);
  for (const rel of DSH_APP_BOOT_PATCH_FILES) {
    const filePath = path.join(packageDir, ...rel.split("/"));
    if (!fs.existsSync(filePath)) {
      throw new Error(
        `[dsh-patches] 缺少 ${DSH_APP_BOOT_PACKAGE}/${rel}：${filePath}`,
      );
    }
    const source = fs.readFileSync(filePath, "utf8");
    assertPatchedSource(source, `${DSH_APP_BOOT_PACKAGE}/${rel}`);
  }
  return { packageDir, files: [...DSH_APP_BOOT_PATCH_FILES] };
}

function parseArgs(argv) {
  const options = { check: false, nodeModulesDir: "" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check") {
      options.check = true;
    } else if (arg === "--node-modules") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) {
        throw new Error("缺少 --node-modules 的目录值。");
      }
      options.nodeModulesDir = value;
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function main(argv) {
  const { check, nodeModulesDir } = parseArgs(argv);
  const input = nodeModulesDir ? { nodeModulesDir } : {};
  if (check) {
    const result = verifyDshPatches(input);
    console.log(
      `[dsh-patches] ${DSH_APP_BOOT_PACKAGE}@${DSH_APP_BOOT_VERSION} 补丁已应用（${result.files.join(", ")}）`,
    );
    return 0;
  }
  const result = applyDshPatches(input);
  if (result.patchedFiles.length === 0) {
    console.log(
      `[dsh-patches] ${DSH_APP_BOOT_PACKAGE}@${DSH_APP_BOOT_VERSION} 补丁已是最新（${result.alreadyPatchedFiles.join(", ")}）`,
    );
  } else {
    console.log(
      `[dsh-patches] 已应用 ${DSH_APP_BOOT_PACKAGE}@${DSH_APP_BOOT_VERSION} 补丁：${result.patchedFiles.join(", ")}`,
    );
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}

module.exports = {
  DSH_APP_BOOT_PACKAGE,
  DSH_APP_BOOT_VERSION,
  DSH_APP_BOOT_PATCH_MARKER,
  DSH_APP_BOOT_PATCH_FILES,
  DSH_APP_BOOT_ANCHOR,
  DSH_APP_BOOT_REPLACEMENT,
  DSH_APP_BOOT_PATCHED_PROBE,
  assertPatchedSource,
  applyDshPatches,
  verifyDshPatches,
};
