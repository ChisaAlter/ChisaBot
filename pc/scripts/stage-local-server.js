#!/usr/bin/env node
"use strict";
/**
 * 将本地内置服务端（server/src/desktop-entry.ts）与 PGlite WASM 运行时、Drizzle 迁移、
 * 默认中文租户包及 VPS 引导脚本暂存到 pc/build-stage/local-server/ 的平铺非重叠目录中：
 *   - core/        → build 的 files FileSet 打进 app.asar 的 local-server/（不含任何 node_modules）
 *   - server-deps/ → 打进 app.asar 的 local-server/node_modules/
 *   - dsh-deps/    → 打进 app.asar 的 local-server/runtime/dsh/node_modules/
 *
 * 三个源目录物理零重叠、零嵌套 node_modules，彻底消除 electron-builder 根级 node_modules 过滤
 * 与 Windows 并发复制 EBUSY 根因；--verify-dir 校验平铺暂存目录，--verify-packaged 校验已打包的
 * resources 目录（app.asar + app.asar.unpacked + resources/node_modules 原生 LibreOffice 引擎）。
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildWinCmdInvocation } = require("../src/lib/process-utils");

const PC_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PC_ROOT, "..");
const DEFAULT_ENTRY = path.join(REPO_ROOT, "server", "src", "desktop-entry.ts");
const DEFAULT_TARGET = path.join(PC_ROOT, "build-stage", "local-server");
const META_NAME = "chisabot-local-server-meta.json";
const EXTENSION_ZIP = "chisabot-chrome-extension.zip";
const STAGE_CORE_DIR = "core";
const STAGE_SERVER_DEPS_DIR = "server-deps";
const STAGE_DSH_DEPS_DIR = "dsh-deps";
/**
 * Windows 默认关闭 LongPathsEnabled 时 Win32 API 路径上限为 259 字符（MAX_PATH=260 含 NUL）。
 * NSIS 在线更新与 7z 解压阶段会先落到 `%LOCALAPPDATA%\Temp\nsXXXX.tmp\7z-out` / `old-install`（约 55–72 字符），
 * 因此 Windows（及共享预暂存阶段）打包到 `$INSTDIR\resources\local-server\...` 下的相对路径（含前导分隔符）不得超过 185 字符。
 * macOS（APFS/HFS+ `PATH_MAX=1024`，无 NSIS）原生可选包（如 `@deepseek-ai/libreoffice-kit-darwin-*` 的 `.app` 目录树）
 * 合法相对路径可达 207+ 字符，单独按 POSIX 路径上限校验，避免将 Windows MAX_PATH 误套用到 darwin 构建。
 */
const MAX_PACKAGED_RELATIVE_PATH_LEN = 185;
const MAX_DARWIN_PACKAGED_RELATIVE_PATH_LEN = 512;

function resolvePackagedPathBudget(targetPlatform) {
  return targetPlatform === "darwin"
    ? MAX_DARWIN_PACKAGED_RELATIVE_PATH_LEN
    : MAX_PACKAGED_RELATIVE_PATH_LEN;
}

/** ChisaBot DSH 补丁模块（@deepseek-ai/dsh-app-boot Electron Node 模式补丁，单一实现）。 */
function loadDshPatchesModule() {
  return require(
    path.join(REPO_ROOT, "runtime", "dsh", "scripts", "apply-dsh-patches.cjs"),
  );
}

function stagedDshAppBootDir(stagedNodeModulesDir) {
  return path.join(stagedNodeModulesDir, "@deepseek-ai", "dsh-app-boot");
}

/** 暂存 DSH 运行时后对暂存副本幂等应用补丁（源 node_modules 未打补丁时也能产出正确产物）。 */
function applyStagedDshPatches(stagedNodeModulesDir) {
  if (!fs.existsSync(stagedDshAppBootDir(stagedNodeModulesDir))) return false;
  loadDshPatchesModule().applyDshPatches({
    nodeModulesDir: stagedNodeModulesDir,
  });
  return true;
}

/** 校验暂存的 DSH 运行时已应用补丁（@deepseek-ai/dsh-app-boot 存在时 fail-closed）。 */
function verifyStagedDshPatches(stagedNodeModulesDir) {
  if (!fs.existsSync(stagedDshAppBootDir(stagedNodeModulesDir))) return false;
  loadDshPatchesModule().verifyDshPatches({
    nodeModulesDir: stagedNodeModulesDir,
  });
  return true;
}
/**
 * ChisaBot 内置 DSH 采用无头 `hostProfile`（`bundles: []`），永不加载实验性 Web Inspector 的
 * Chrome DevTools 静态前端资源（其中 `issues_manager/descriptions/*.md` 相对路径长达 210 字符，
 * 直接导致 Windows NSIS 更新阶段触发 MAX_PATH 溢出并报错误码 2）。
 */
const PRUNED_DSH_SUBTREES = new Set([
  "@deepseek-ai/dsh-experimental-inspector/lib/devtools",
]);
const NATIVE_ENGINE_PREFIX = "@deepseek-ai/libreoffice-kit-";
const NATIVE_ENGINE_TARGET_RE =
  /^@deepseek-ai\/libreoffice-kit-(win32|darwin|linux)-(x64|arm64)$/;

/** 目标平台原生引擎包名（如 @deepseek-ai/libreoffice-kit-darwin-arm64）。 */
function nativeEnginePackageFor(targetPlatform, targetArch) {
  return `${NATIVE_ENGINE_PREFIX}${targetPlatform}-${targetArch}`;
}

/**
 * 判断 DSH 依赖中的原生引擎包是否应裁剪：
 * - 非目标平台/架构的 libreoffice-kit-<os>-<arch> 一律裁剪（macOS 双架构不再各带两份）；
 * - 目标平台原生包存在时裁剪 wasm 回退包（约 145MB），原生包缺失时保留 wasm 兜底。
 */
function shouldPruneNativeEnginePackage(
  pkgName,
  targetPlatform,
  targetArch,
  dshNodeModules,
) {
  if (!pkgName.startsWith(NATIVE_ENGINE_PREFIX)) return false;
  if (pkgName === `${NATIVE_ENGINE_PREFIX}wasm`) {
    const nativeDir = path.join(
      dshNodeModules,
      ...nativeEnginePackageFor(targetPlatform, targetArch).split("/"),
    );
    return fs.existsSync(path.join(nativeDir, "package.json"));
  }
  const match = NATIVE_ENGINE_TARGET_RE.exec(pkgName);
  if (!match) return false;
  return match[1] !== targetPlatform || match[2] !== targetArch;
}

function pruneForeignNativeEnginePackages(
  dshNodeModules,
  targetPlatform,
  targetArch,
) {
  const scopeDir = path.join(dshNodeModules, "@deepseek-ai");
  if (!fs.existsSync(scopeDir)) return [];
  const removed = [];
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkgName = `@deepseek-ai/${entry.name}`;
    if (
      !shouldPruneNativeEnginePackage(
        pkgName,
        targetPlatform,
        targetArch,
        dshNodeModules,
      )
    )
      continue;
    fs.rmSync(path.join(scopeDir, entry.name), {
      recursive: true,
      force: true,
    });
    removed.push(pkgName);
  }
  return removed;
}

/** 构造平铺暂存布局路径（core / server-deps / dsh-deps 三者物理零重叠）。 */
function getStagedLayout(stageRoot) {
  const coreDir = path.join(stageRoot, STAGE_CORE_DIR);
  const dshCoreDir = path.join(coreDir, "runtime", "dsh");
  return {
    layout: "staged-flat",
    coreDir,
    serverDepsDir: path.join(stageRoot, STAGE_SERVER_DEPS_DIR),
    dshCoreDir,
    dshDepsDir: path.join(stageRoot, STAGE_DSH_DEPS_DIR),
  };
}

/** 自动识别目标目录是平铺暂存布局（build-stage/local-server）还是打包后运行时布局（resources/local-server）。 */
function resolveInspectLayout(rootDir) {
  const coreEntry = path.join(rootDir, STAGE_CORE_DIR, "server.mjs");
  const coreMeta = path.join(rootDir, STAGE_CORE_DIR, META_NAME);
  if (fs.existsSync(coreEntry) || fs.existsSync(coreMeta)) {
    return getStagedLayout(rootDir);
  }
  return {
    layout: "packaged",
    coreDir: rootDir,
    serverDepsDir: path.join(rootDir, "node_modules"),
    dshCoreDir: path.join(rootDir, "runtime", "dsh"),
    dshDepsDir: path.join(rootDir, "runtime", "dsh", "node_modules"),
  };
}

const EXTERNAL_PACKAGES = [
  "@electric-sql/pglite",
  "@electric-sql/pglite-pgvector",
  "css-tree",
  "sharp",
  "bufferutil",
  "utf-8-validate",
  "*/runtime/dsh/src/client.mjs",
  "*/runtime/dsh/src/readiness.mjs",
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

/** 校验并读取 `runtime/dsh` 源目录结构；失败时抛出明确诊断而不改动目标暂存目录。 */
function inspectDshRuntimeSource(resolvedRepo) {
  const dshRoot = path.join(resolvedRepo, "runtime", "dsh");
  const dshSrc = path.join(dshRoot, "src");
  const dshStart = path.join(dshSrc, "start.mjs");
  const dshPkgPath = path.join(dshRoot, "package.json");
  const dshNodeModules = path.join(dshRoot, "node_modules");

  if (!fs.existsSync(dshStart) || !fs.statSync(dshStart).isFile()) {
    throw new Error(`找不到 DSH 运行时入口文件：${dshStart}`);
  }
  if (!fs.existsSync(dshPkgPath) || !fs.statSync(dshPkgPath).isFile()) {
    throw new Error(`找不到 DSH 运行时 package.json：${dshPkgPath}`);
  }
  if (
    !fs.existsSync(dshNodeModules) ||
    !fs.statSync(dshNodeModules).isDirectory()
  ) {
    throw new Error(
      `缺少 DSH 运行时依赖目录（请先在 runtime/dsh 执行 npm ci）：${dshNodeModules}`,
    );
  }

  const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, "utf8"));
  const prodDeps = Object.keys(dshPkg.dependencies || {});
  for (const depName of prodDeps) {
    const depPkg = path.join(
      dshNodeModules,
      ...depName.split("/"),
      "package.json",
    );
    if (!fs.existsSync(depPkg)) {
      throw new Error(
        `DSH 运行时缺少必需生产依赖 ${depName}（预期位置：${depPkg}），请先在 runtime/dsh 执行 npm ci。`,
      );
    }
  }

  const devOnlyTopPackages = new Set();
  const lockPath = path.join(dshRoot, "package-lock.json");
  if (fs.existsSync(lockPath)) {
    try {
      const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const prodSet = new Set(prodDeps);
      for (const [pkgKey, meta] of Object.entries(lock.packages || {})) {
        if (meta?.dev !== true) continue;
        const match = /^node_modules\/(@[^/]+\/[^/]+|[^/]+)$/.exec(pkgKey);
        if (match && !prodSet.has(match[1])) {
          devOnlyTopPackages.add(match[1]);
        }
      }
    } catch {
      // 锁文件解析异常时回退到 package.json devDependencies 差集。
    }
  }
  if (devOnlyTopPackages.size === 0) {
    const prodSet = new Set(prodDeps);
    for (const devDep of Object.keys(dshPkg.devDependencies || {})) {
      if (!prodSet.has(devDep)) devOnlyTopPackages.add(devDep);
    }
  }

  return {
    dshRoot,
    dshSrc,
    dshPkgPath,
    dshNodeModules,
    dshPkg,
    prodDeps,
    devOnlyTopPackages,
  };
}

function shouldPruneDshSubtree(entryName, currentDir, dshNodeModulesRoot) {
  const rel = path
    .relative(dshNodeModulesRoot, path.join(currentDir, entryName))
    .replace(/\\/g, "/");
  return PRUNED_DSH_SUBTREES.has(rel);
}

const NODE_PTY_PREBUILDS_RE = /^node-pty\/prebuilds\/([^/]+)(?:\/|$)/;
const NODE_PTY_CONPTY_RE =
  /^node-pty\/third_party\/conpty\/[^/]+\/([^/]+)(?:\/|$)/;

/**
 * 裁剪 node-pty 非目标平台/架构的预编译产物与全部 .pdb 调试符号：
 *   - `node-pty/prebuilds/<os>-<arch>` 只保留目标平台；
 *   - `node-pty/third_party/conpty/<ver>/win10-<arch>` 仅 Windows 目标保留对应架构；
 *   - `.pdb` 一律跳过。
 */
function shouldPruneNodePtyEntry(relPath, targetPlatform, targetArch) {
  const rel = String(relPath || "").replace(/\\/g, "/");
  if (rel.endsWith(".pdb")) return true;
  const prebuilds = NODE_PTY_PREBUILDS_RE.exec(rel);
  if (prebuilds) {
    return prebuilds[1] !== `${targetPlatform}-${targetArch}`;
  }
  const conpty = NODE_PTY_CONPTY_RE.exec(rel);
  if (conpty) {
    if (targetPlatform !== "win32") return true;
    return !conpty[1].endsWith(`-${targetArch}`);
  }
  return false;
}

function stageDshRuntimeTree(
  source,
  layout,
  targetPlatform = process.platform,
  targetArch = process.arch,
) {
  fs.mkdirSync(layout.dshCoreDir, { recursive: true });
  copyTree(source.dshSrc, path.join(layout.dshCoreDir, "src"), {
    skip: (name) => name === ".git" || shouldSkipDistFile(name),
  });
  fs.copyFileSync(
    source.dshPkgPath,
    path.join(layout.dshCoreDir, "package.json"),
  );
  copyTree(source.dshNodeModules, layout.dshDepsDir, {
    skip: (name, currentDir) => {
      if (
        name === ".bin" ||
        name === ".package-lock.json" ||
        name === ".cache" ||
        name === ".git" ||
        name === "test" ||
        name === "tests" ||
        name === "__tests__" ||
        shouldSkipDistFile(name) ||
        shouldPruneDshSubtree(name, currentDir, source.dshNodeModules) ||
        shouldPruneNodePtyEntry(
          path
            .relative(source.dshNodeModules, path.join(currentDir, name))
            .replace(/\\/g, "/"),
          targetPlatform,
          targetArch,
        ) ||
        shouldPruneNativeEnginePackage(
          path
            .relative(source.dshNodeModules, path.join(currentDir, name))
            .replace(/\\/g, "/"),
          targetPlatform,
          targetArch,
          source.dshNodeModules,
        )
      ) {
        return true;
      }
      if (
        currentDir === source.dshNodeModules &&
        source.devOnlyTopPackages.has(name)
      ) {
        return true;
      }
      if (
        path.dirname(currentDir) === source.dshNodeModules &&
        path.basename(currentDir).startsWith("@") &&
        source.devOnlyTopPackages.has(`${path.basename(currentDir)}/${name}`)
      ) {
        return true;
      }
      return false;
    },
  });
  applyStagedDshPatches(layout.dshDepsDir);

  return {
    entry: "runtime/dsh/src/start.mjs",
    version: String(source.dshPkg.version || "").trim(),
    dshVersion: String(
      source.dshPkg.dependencies?.["@deepseek-ai/dsh"] || "",
    ).trim(),
    minNodeVersion: "24.9.0",
  };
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

/**
 * 解析当前宿主的 Bun 可执行文件（兼容 Windows npm 全局安装仅暴露 bun.cmd 的场景）。
 * 返回 `{ file, useCmdShim }`：优先解析真实 `bun.exe`，仅在找不到 `.exe` 时回退 `comspec /d /c bun.cmd`。
 */
function resolveBunCommand({
  env = process.env,
  platform = process.platform,
  fsImpl = fs,
  execFileSyncImpl = execFileSync,
  homeDir = os.homedir(),
} = {}) {
  const isFile = (candidate) => {
    try {
      return Boolean(candidate) && fsImpl.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };
  const explicit = String(env.CHISABOT_BUN_BIN || "").trim();
  if (explicit) {
    return {
      file: explicit,
      useCmdShim: platform === "win32" && /\.(?:cmd|bat)$/i.test(explicit),
    };
  }
  if (platform !== "win32") {
    return { file: "bun", useCmdShim: false };
  }

  let firstCmdShim = "";
  const inspectDir = (dir) => {
    const cleanDir = String(dir || "")
      .trim()
      .replace(/^"+|"+$/g, "");
    if (!cleanDir) return "";
    const directExe = path.join(cleanDir, "bun.exe");
    if (isFile(directExe)) return directExe;
    const cmdShim = path.join(cleanDir, "bun.cmd");
    if (isFile(cmdShim)) {
      if (!firstCmdShim) firstCmdShim = cmdShim;
      const npmBundledExe = path.join(
        cleanDir,
        "node_modules",
        "bun",
        "bin",
        "bun.exe",
      );
      if (isFile(npmBundledExe)) return npmBundledExe;
    }
    return "";
  };

  const rawPath = String(env.PATH || env.Path || "");
  for (const dir of rawPath.split(path.delimiter)) {
    const found = inspectDir(dir);
    if (found) return { file: found, useCmdShim: false };
  }

  try {
    const whereOut = String(
      execFileSyncImpl("where.exe", ["bun"], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }) || "",
    );
    for (const rawLine of whereOut.split(/\r?\n/)) {
      const candidate = rawLine.trim();
      if (!candidate) continue;
      if (/\.exe$/i.test(candidate) && isFile(candidate)) {
        return { file: candidate, useCmdShim: false };
      }
      if (/\.(?:cmd|bat)$/i.test(candidate) && isFile(candidate)) {
        if (!firstCmdShim) firstCmdShim = candidate;
        const npmBundledExe = path.join(
          path.dirname(candidate),
          "node_modules",
          "bun",
          "bin",
          "bun.exe",
        );
        if (isFile(npmBundledExe)) {
          return { file: npmBundledExe, useCmdShim: false };
        }
      }
    }
  } catch {
    // `where.exe` 不可用或未命中时继续查固定安装路径。
  }

  const knownCandidates = [
    env.APPDATA
      ? path.join(env.APPDATA, "npm", "node_modules", "bun", "bin", "bun.exe")
      : "",
    homeDir ? path.join(homeDir, ".bun", "bin", "bun.exe") : "",
  ];
  for (const candidate of knownCandidates) {
    if (isFile(candidate)) {
      return { file: candidate, useCmdShim: false };
    }
  }

  if (firstCmdShim) {
    return { file: firstCmdShim, useCmdShim: true };
  }
  return { file: "bun.exe", useCmdShim: false };
}

function defaultBuildServerBundle({ entryPath, outfile, cwd }) {
  const bunCmd = resolveBunCommand();
  const args = [
    "build",
    entryPath,
    "--target=node",
    "--format=esm",
    "--outfile",
    outfile,
    ...EXTERNAL_PACKAGES.flatMap((pkg) => ["--external", pkg]),
  ];
  if (bunCmd.useCmdShim && process.platform === "win32") {
    const winCmd = buildWinCmdInvocation(bunCmd.file, args);
    execFileSync(winCmd.file, winCmd.args, {
      cwd,
      stdio: "inherit",
      windowsHide: true,
      windowsVerbatimArguments: winCmd.windowsVerbatimArguments,
    });
    return;
  }
  execFileSync(bunCmd.file, args, {
    cwd,
    stdio: "inherit",
    windowsHide: true,
  });
}

/** Accept only the paired manifest and ZIP from this build, not a developer's old dist. */
function verifyExtensionPair(dir, version) {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(dir, "manifest.json"), "utf8"),
  );
  if (manifest.manifest_version !== 3 || manifest.version !== version) {
    throw new Error("浏览器扩展清单版本与当前桌面版本不一致。");
  }
  const zip = fs.statSync(path.join(dir, EXTENSION_ZIP));
  if (!zip.isFile() || !zip.size) throw new Error("浏览器扩展安装包为空。");
}

/** 暂存本地内置服务端产物到 targetDir，并写入 chisabot-local-server-meta.json。 */
function stageLocalServer({
  repoRoot = REPO_ROOT,
  entryPath = DEFAULT_ENTRY,
  targetDir = DEFAULT_TARGET,
  version,
  extensionDir,
  includeDshRuntime,
  targetPlatform = process.platform,
  targetArch = process.arch,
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
  const shouldStageDsh =
    includeDshRuntime ??
    fs.existsSync(path.join(resolvedRepo, "runtime", "dsh"));
  const dshSource = shouldStageDsh
    ? inspectDshRuntimeSource(resolvedRepo)
    : null;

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
  if (extensionDir) verifyExtensionPair(extensionDir, effectiveVersion);

  fs.rmSync(destRoot, { recursive: true, force: true });
  const layout = getStagedLayout(destRoot);
  fs.mkdirSync(layout.coreDir, { recursive: true });
  fs.mkdirSync(layout.serverDepsDir, { recursive: true });

  const outfile = path.join(layout.coreDir, "server.mjs");
  buildImpl({
    entryPath: resolvedEntry,
    outfile,
    cwd: resolvedRepo,
  });

  if (!fs.existsSync(outfile) || fs.statSync(outfile).size === 0) {
    throw new Error(`服务端打包未产出有效的 server.mjs：${outfile}`);
  }

  const destNodeModules = layout.serverDepsDir;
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

  copyTree(drizzleSrc, path.join(layout.coreDir, "drizzle"));
  if (extensionDir) {
    const destination = path.join(layout.coreDir, "extension");
    fs.mkdirSync(destination, { recursive: true });
    for (const file of ["manifest.json", EXTENSION_ZIP]) {
      fs.copyFileSync(
        path.join(extensionDir, file),
        path.join(destination, file),
      );
    }
  }
  copyTree(tenantSrc, path.join(layout.coreDir, "examples", "zh-CN"));
  fs.mkdirSync(path.join(layout.coreDir, "deploy"), { recursive: true });
  fs.copyFileSync(
    bootstrapSrc,
    path.join(layout.coreDir, "deploy", "vps-bootstrap.sh"),
  );
  const dshRuntimeMeta = dshSource
    ? stageDshRuntimeTree(dshSource, layout, targetPlatform, targetArch)
    : null;

  const migrationCount = fs
    .readdirSync(path.join(layout.coreDir, "drizzle"))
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
    ...(extensionDir ? { hasBrowserExtension: true } : {}),
    ...(dshRuntimeMeta ? { dshRuntime: dshRuntimeMeta } : {}),
  };
  fs.writeFileSync(
    path.join(layout.coreDir, META_NAME),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );

  verifyLocalServerDir(destRoot, {
    requireDshRuntime: shouldStageDsh,
    targetPlatform,
    targetArch,
  });
  return {
    targetDir: destRoot,
    outfile,
    meta,
  };
}

/**
 * 校验目标平台（OS + Arch）对应的原生可选依赖（如 `koffi` 的 `@koromix/koffi-<os>-<arch>`）是否已实际打进 `runtime/dsh/node_modules`。
 */
function collectRequiredNativeOptionalDeps(
  dshNodeModules,
  targetPlatform,
  targetArch,
) {
  const suffix = `-${targetPlatform}-${targetArch}`;
  const required = new Set();
  const inspectPkgDir = (pkgDir) => {
    const pkgJson = path.join(pkgDir, "package.json");
    if (!fs.existsSync(pkgJson) || !fs.statSync(pkgJson).isFile()) return;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(pkgJson, "utf8"));
    } catch {
      return;
    }
    const optDeps = parsed?.optionalDependencies;
    if (!optDeps || typeof optDeps !== "object") return;
    for (const optName of Object.keys(optDeps)) {
      if (optName.endsWith(suffix)) {
        required.add(optName);
      }
    }
  };
  for (const entry of fs.readdirSync(dshNodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const entryDir = path.join(dshNodeModules, entry.name);
    if (entry.name.startsWith("@")) {
      for (const scoped of fs.readdirSync(entryDir, { withFileTypes: true })) {
        if (scoped.isDirectory()) {
          inspectPkgDir(path.join(entryDir, scoped.name));
        }
      }
    } else {
      inspectPkgDir(entryDir);
    }
  }
  return [...required].sort();
}

/**
 * 仅刷新/合并已暂存 `local-server` 目录中的 `runtime/dsh`（供 Windows / macOS 目标 OS runner 替换或叠加原生依赖）。
 */
function stageDshRuntimeOnly({
  repoRoot = REPO_ROOT,
  targetDir = DEFAULT_TARGET,
  targetPlatform = process.platform,
  targetArch = process.arch,
  mergeNativeOnly = false,
} = {}) {
  const resolvedRepo = path.resolve(repoRoot);
  const destRoot = path.resolve(targetDir);
  if (path.basename(destRoot) !== "local-server") {
    throw new Error(`拒绝修改非 local-server 目录：${destRoot}`);
  }
  const layout = getStagedLayout(destRoot);
  const serverEntry = path.join(layout.coreDir, "server.mjs");
  if (!fs.existsSync(serverEntry)) {
    throw new Error(`目标目录缺少 server.mjs，请先完成基础暂存：${destRoot}`);
  }
  const dshSource = inspectDshRuntimeSource(resolvedRepo);
  const destNodeModules = layout.dshDepsDir;

  if (mergeNativeOnly) {
    if (!fs.existsSync(destNodeModules)) {
      throw new Error(
        `合并目标原生依赖前缺少 DSH 依赖目录：${destNodeModules}`,
      );
    }
    const nativeDeps = collectRequiredNativeOptionalDeps(
      dshSource.dshNodeModules,
      targetPlatform,
      targetArch,
    );
    for (const depName of nativeDeps) {
      const srcDep = path.join(dshSource.dshNodeModules, ...depName.split("/"));
      if (!fs.existsSync(path.join(srcDep, "package.json"))) {
        throw new Error(
          `源 runtime/dsh/node_modules 缺少目标原生包 ${depName}（${targetPlatform}/${targetArch}）：${srcDep}`,
        );
      }
      const dstDep = path.join(destNodeModules, ...depName.split("/"));
      fs.rmSync(dstDep, { recursive: true, force: true });
      copyTree(srcDep, dstDep, {
        skip: (name) => name === ".git" || shouldSkipDistFile(name),
      });
    }
  } else {
    fs.rmSync(layout.dshCoreDir, { recursive: true, force: true });
    fs.rmSync(layout.dshDepsDir, { recursive: true, force: true });
    stageDshRuntimeTree(dshSource, layout, targetPlatform, targetArch);
  }
  pruneForeignNativeEnginePackages(destNodeModules, targetPlatform, targetArch);

  const verified = verifyLocalServerDir(destRoot, {
    requireDshRuntime: true,
    targetPlatform,
    targetArch,
  });

  const metaPath = path.join(layout.coreDir, META_NAME);
  if (fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    const prevTargets = Array.isArray(meta?.dshRuntime?.targets)
      ? meta.dshRuntime.targets
      : [];
    const targetTag = `${targetPlatform}-${targetArch}`;
    const targets = mergeNativeOnly
      ? [...new Set([...prevTargets, targetTag])]
      : [targetTag];
    meta.dshRuntime = {
      ...(meta.dshRuntime || {}),
      version: dshSource.dshPkg.version || "",
      dshVersion:
        dshSource.dshPkg.dependencies?.["@deepseek-ai/dsh"] ||
        verified.dshVersion ||
        "",
      targets,
    };
    fs.writeFileSync(metaPath, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  }
  return verified;
}

/**
 * 校验暂存或已打包 `local-server` 映射到 `$INSTDIR\resources\local-server\...` 后的最长相对路径，
 * 防止再次引入超长文件导致 Windows NSIS 安装/更新在 `LongPathsEnabled=0` 下触碰 MAX_PATH 失败。
 */
function assertPackagedPathBudget(
  resolvedLayout,
  { maxRelLen = MAX_PACKAGED_RELATIVE_PATH_LEN, targetPlatform = "win32" } = {},
) {
  let maxLen = 0;
  let longestRel = "";
  const scan = (dir, packagedPrefix, skipAbsSet = null) => {
    if (!fs.existsSync(dir)) return;
    const walk = (cur, relPrefix) => {
      for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
        const full = path.join(cur, entry.name);
        if (skipAbsSet?.has(full)) continue;
        const packagedRel = `${relPrefix}/${entry.name}`;
        if (packagedRel.length > maxLen) {
          maxLen = packagedRel.length;
          longestRel = packagedRel;
        }
        if (entry.isDirectory()) {
          walk(full, packagedRel);
        }
      }
    };
    walk(dir, packagedPrefix);
  };

  const skipInsideCore =
    resolvedLayout.layout === "packaged"
      ? new Set([resolvedLayout.serverDepsDir, resolvedLayout.dshDepsDir])
      : null;
  scan(resolvedLayout.coreDir, "/resources/local-server", skipInsideCore);
  scan(resolvedLayout.serverDepsDir, "/resources/local-server/node_modules");
  scan(
    resolvedLayout.dshDepsDir,
    "/resources/local-server/runtime/dsh/node_modules",
  );

  if (maxLen > maxRelLen) {
    if (
      targetPlatform === "darwin" &&
      maxRelLen > MAX_PACKAGED_RELATIVE_PATH_LEN
    ) {
      throw new Error(
        `打包相对路径超出目标平台（${targetPlatform}）路径安全预算（${maxLen} > ${maxRelLen} 字符）：${longestRel}`,
      );
    }
    throw new Error(
      `打包相对路径超出 Windows MAX_PATH 安全预算（${maxLen} > ${maxRelLen} 字符）：${longestRel}`,
    );
  }
  return { maxLen, longestRel };
}

/** 校验暂存目录（平铺布局）或已打包 resources/local-server 目录的完整性。 */
function verifyLocalServerDir(
  dirPath,
  {
    requireDshRuntime = false,
    targetPlatform = process.platform,
    targetArch = process.arch,
    maxPackagedRelativePathLen,
  } = {},
) {
  const root = path.resolve(dirPath);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    throw new Error(`local-server 目录不存在：${root}`);
  }
  const resolved = resolveInspectLayout(root);
  const { coreDir, serverDepsDir, dshCoreDir, dshDepsDir } = resolved;

  const serverEntry = path.join(coreDir, "server.mjs");
  if (!fs.existsSync(serverEntry) || fs.statSync(serverEntry).size === 0) {
    throw new Error(`缺少有效的 server.mjs：${serverEntry}`);
  }
  const metaPath = path.join(coreDir, META_NAME);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`缺少元数据文件 ${META_NAME}：${metaPath}`);
  }
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  if (typeof meta?.version !== "string" || !meta.version.trim()) {
    throw new Error(`${META_NAME} 缺少 version 字段。`);
  }
  if (meta.hasBrowserExtension)
    verifyExtensionPair(path.join(coreDir, "extension"), meta.version);

  // 平铺暂存布局下 core/ 绝不允许出现任何嵌套 node_modules（守住 Windows EBUSY 零复发）。
  if (resolved.layout === "staged-flat") {
    for (const forbidden of [
      path.join(coreDir, "node_modules"),
      path.join(dshCoreDir, "node_modules"),
    ]) {
      if (fs.existsSync(forbidden)) {
        throw new Error(
          `平铺暂存目录 core/ 中禁止嵌套 node_modules：${forbidden}`,
        );
      }
    }
  }

  const pgliteDist = path.join(
    serverDepsDir,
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
        serverDepsDir,
        "@electric-sql",
        "pglite-pgvector",
        "dist",
        "vector.tar.gz",
      ),
    ) || fs.existsSync(path.join(pgliteDist, "vector.tar.gz"));
  if (!hasVectorExt) {
    throw new Error(`缺少 pgvector 扩展包 vector.tar.gz：${root}`);
  }

  const cssTreeDir = path.join(serverDepsDir, "css-tree");
  if (
    !fs.existsSync(path.join(cssTreeDir, "package.json")) ||
    !fs.existsSync(path.join(cssTreeDir, "data", "patch.json"))
  ) {
    throw new Error(
      `缺少 css-tree 外部运行时及其 data/patch.json：${cssTreeDir}`,
    );
  }
  const mdnDataPkg = path.join(serverDepsDir, "mdn-data", "package.json");
  if (!fs.existsSync(mdnDataPkg)) {
    throw new Error(`缺少 css-tree 依赖 mdn-data：${mdnDataPkg}`);
  }

  const journalPath = path.join(coreDir, "drizzle", "meta", "_journal.json");
  if (!fs.existsSync(journalPath)) {
    throw new Error(`缺少 Drizzle 迁移清单：${journalPath}`);
  }
  const sqlFiles = fs
    .readdirSync(path.join(coreDir, "drizzle"))
    .filter((f) => f.endsWith(".sql"));
  if (sqlFiles.length === 0) {
    throw new Error(`drizzle 目录不含任何 .sql 迁移文件：${coreDir}`);
  }

  const tenantDir = path.join(coreDir, "examples", "zh-CN");
  if (
    !fs.existsSync(tenantDir) ||
    !fs.readdirSync(tenantDir).some((f) => f.endsWith(".yaml"))
  ) {
    throw new Error(`缺少默认中文租户包 examples/zh-CN：${tenantDir}`);
  }

  const bootstrapPath = path.join(coreDir, "deploy", "vps-bootstrap.sh");
  if (!fs.existsSync(bootstrapPath) || fs.statSync(bootstrapPath).size === 0) {
    throw new Error(`缺少 deploy/vps-bootstrap.sh：${bootstrapPath}`);
  }

  let hasDshRuntime = false;
  let dshVersion = "";
  if (requireDshRuntime || meta?.dshRuntime) {
    const dshStart = path.join(dshCoreDir, "src", "start.mjs");
    const dshPkgPath = path.join(dshCoreDir, "package.json");
    if (!fs.existsSync(dshStart) || fs.statSync(dshStart).size === 0) {
      throw new Error(
        `缺少 DSH 运行时入口 runtime/dsh/src/start.mjs：${dshStart}`,
      );
    }
    if (!fs.existsSync(dshPkgPath)) {
      throw new Error(`缺少 DSH 运行时 package.json：${dshPkgPath}`);
    }
    if (!fs.existsSync(dshDepsDir) || !fs.statSync(dshDepsDir).isDirectory()) {
      throw new Error(`缺少 DSH 运行时依赖目录：${dshDepsDir}`);
    }
    const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, "utf8"));
    for (const depName of Object.keys(dshPkg.dependencies || {})) {
      const depPkg = path.join(
        dshDepsDir,
        ...depName.split("/"),
        "package.json",
      );
      if (!fs.existsSync(depPkg)) {
        throw new Error(`暂存的 DSH 运行时缺少生产依赖 ${depName}：${depPkg}`);
      }
    }
    const requiredNativeDeps = collectRequiredNativeOptionalDeps(
      dshDepsDir,
      targetPlatform,
      targetArch,
    );
    for (const nativeDep of requiredNativeDeps) {
      const nativePkg = path.join(
        dshDepsDir,
        ...nativeDep.split("/"),
        "package.json",
      );
      if (!fs.existsSync(nativePkg)) {
        throw new Error(
          `暂存的 DSH 运行时缺少目标平台（${targetPlatform}/${targetArch}）原生可选依赖 ${nativeDep}：${nativePkg}`,
        );
      }
    }
    verifyStagedDshPatches(dshDepsDir);
    hasDshRuntime = true;
    dshVersion = String(
      dshPkg.dependencies?.["@deepseek-ai/dsh"] ||
        meta?.dshRuntime?.dshVersion ||
        "",
    ).trim();
  }

  const effectiveMaxRelLen =
    typeof maxPackagedRelativePathLen === "number"
      ? maxPackagedRelativePathLen
      : resolvePackagedPathBudget(targetPlatform);
  const pathBudget = assertPackagedPathBudget(resolved, {
    maxRelLen: effectiveMaxRelLen,
    targetPlatform,
  });

  if (hasDshRuntime) {
    for (const prunedRel of PRUNED_DSH_SUBTREES) {
      const prunedAbs = path.join(dshDepsDir, ...prunedRel.split("/"));
      if (fs.existsSync(prunedAbs)) {
        throw new Error(
          `暂存的 DSH 运行时包含应裁剪的无用目录 ${prunedRel}：${prunedAbs}`,
        );
      }
    }
  }
  if (fs.existsSync(dshDepsDir)) {
    const scopeDir = path.join(dshDepsDir, "@deepseek-ai");
    if (fs.existsSync(scopeDir)) {
      for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const pkgName = `@deepseek-ai/${entry.name}`;
        if (
          shouldPruneNativeEnginePackage(
            pkgName,
            targetPlatform,
            targetArch,
            dshDepsDir,
          )
        ) {
          throw new Error(
            `DSH 依赖包含应裁剪的非目标架构原生包：${pkgName}（目标 ${targetPlatform}/${targetArch}）`,
          );
        }
      }
    }
  }

  return {
    dir: root,
    layout: resolved.layout,
    version: meta.version,
    migrationCount: sqlFiles.length,
    pgliteLayout: hasNewPglite ? "pglite-0.6" : "pglite-legacy",
    hasDshRuntime,
    maxPackagedRelativePathLength: pathBudget.maxLen,
    ...(dshVersion ? { dshVersion } : {}),
  };
}

const PACKAGED_UNPACKED_MAX_FILES = 40;

/** 与 pc/package.json `build.asarUnpack` 单一规则对应：只有这些原生二进制允许出现在 app.asar.unpacked。 */
function isAsarUnpackedEntry(relPath) {
  const rel = String(relPath || "").replace(/\\/g, "/");
  return (
    rel.endsWith(".node") ||
    rel.endsWith(".dll") ||
    rel.endsWith(".exe") ||
    /(?:^|\/)node_modules\/@vscode\/ripgrep-[^/]+\/bin\/rg$/.test(rel) ||
    /(?:^|\/)spawn-helper$/.test(rel)
  );
}

function listFilesRecursive(dir, rootDir = dir) {
  const files = [];
  if (!fs.existsSync(dir)) return files;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listFilesRecursive(full, rootDir));
    } else if (entry.isFile()) {
      files.push(path.relative(rootDir, full).replace(/\\/g, "/"));
    }
  }
  return files;
}

/**
 * `@electron/asar` 的 `Filesystem.getNode` 用 `path.dirname(p)` + `path.sep` 拆分 header 查找节点：
 * 传入 `extractFile` 的相对路径必须使用当前平台分隔符，Windows 上传硬编码 `/` 的多层路径必报
 * `"... was not found in this archive"`。统一在这里做平台分隔符归一（入参始终接受 `/`）。
 */
function toAsarPath(relPath, sep = path.sep) {
  return String(relPath)
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .split("/")
    .filter(Boolean)
    .join(sep);
}

/** `listPackage` 在 Windows 返回 `\local-server\...`：统一归一成 `/` 开头的相对路径供集合查找。 */
function normalizeAsarEntry(entry) {
  return String(entry).replace(/\\/g, "/").replace(/^\/+/, "");
}

function extractAsarFile(asarApi, asarPath, relPath, sep = path.sep) {
  return asarApi.extractFile(asarPath, toAsarPath(relPath, sep));
}

/**
 * 校验已打包的 resources 目录（app.asar + app.asar.unpacked + resources/node_modules 原生引擎）。
 * 旧平铺 resources/local-server 目录不再被接受。
 */
function verifyPackagedLocalServer(
  resourcesDir,
  { targetPlatform = process.platform, targetArch = process.arch } = {},
) {
  const resources = path.resolve(resourcesDir);
  if (!fs.existsSync(resources) || !fs.statSync(resources).isDirectory()) {
    throw new Error(`resources 目录不存在：${resources}`);
  }
  const asarPath = path.join(resources, "app.asar");
  if (
    !fs.existsSync(asarPath) ||
    !fs.statSync(asarPath).isFile() ||
    fs.statSync(asarPath).size === 0
  ) {
    throw new Error(`缺少有效的 app.asar：${asarPath}`);
  }
  let asar;
  try {
    asar = require("@electron/asar");
  } catch (error) {
    throw new Error(
      `无法加载 @electron/asar（请先安装 pc 依赖）：${error?.message || error}`,
    );
  }
  const entries = asar
    .listPackage(asarPath)
    .map((entry) => normalizeAsarEntry(entry))
    .filter(Boolean);
  const entrySet = new Set(entries);
  const requireEntry = (rel) => {
    if (!entrySet.has(rel)) throw new Error(`app.asar 缺少 ${rel}`);
  };
  const readAsarFile = (rel) => extractAsarFile(asar, asarPath, rel);
  const readAsarJson = (rel) => {
    try {
      return JSON.parse(readAsarFile(rel).toString("utf8"));
    } catch (error) {
      throw new Error(
        `无法读取 app.asar 内 ${rel}：${error?.message || error}`,
      );
    }
  };

  requireEntry("local-server/server.mjs");
  requireEntry(`local-server/${META_NAME}`);
  requireEntry("local-server/runtime/dsh/src/start.mjs");
  requireEntry("local-server/runtime/dsh/src/client.mjs");
  requireEntry("local-server/runtime/dsh/src/readiness.mjs");
  requireEntry("local-server/runtime/dsh/package.json");

  const meta = readAsarJson(`local-server/${META_NAME}`);
  if (typeof meta?.version !== "string" || !meta.version.trim()) {
    throw new Error(`app.asar 内 ${META_NAME} 缺少 version 字段。`);
  }

  requireEntry("local-server/drizzle/meta/_journal.json");
  const sqlCount = entries.filter((entry) =>
    /^local-server\/drizzle\/.*\.sql$/.test(entry),
  ).length;
  if (sqlCount === 0) {
    throw new Error("app.asar 内 drizzle 目录不含任何 .sql 迁移文件。");
  }
  if (
    Number.isInteger(meta.migrationCount) &&
    sqlCount !== meta.migrationCount
  ) {
    throw new Error(
      `app.asar 内迁移数量不一致：meta=${meta.migrationCount}，实际=${sqlCount}`,
    );
  }

  if (
    !entries.some((entry) =>
      /^local-server\/examples\/zh-CN\/[^/]+\.yaml$/.test(entry),
    )
  ) {
    throw new Error(
      "app.asar 缺少默认中文租户包 local-server/examples/zh-CN/*.yaml",
    );
  }
  requireEntry("local-server/deploy/vps-bootstrap.sh");

  if (meta.hasBrowserExtension) {
    const manifest = readAsarJson("local-server/extension/manifest.json");
    if (
      manifest?.manifest_version !== 3 ||
      manifest?.version !== meta.version
    ) {
      throw new Error("app.asar 内浏览器扩展清单版本与桌面版本不一致。");
    }
    const zip = readAsarFile(
      "local-server/extension/chisabot-chrome-extension.zip",
    );
    if (!zip || zip.length === 0) {
      throw new Error("app.asar 内浏览器扩展安装包为空。");
    }
  }

  const pgliteDist = "local-server/node_modules/@electric-sql/pglite/dist";
  const hasNewPglite =
    entrySet.has(`${pgliteDist}/pglite.wasm`) &&
    entrySet.has(`${pgliteDist}/pglite.data`);
  const hasLegacyPglite =
    entrySet.has(`${pgliteDist}/postgres.wasm`) &&
    entrySet.has(`${pgliteDist}/postgres.data`);
  if (!hasNewPglite && !hasLegacyPglite) {
    throw new Error(`app.asar 缺少 PGlite WASM/Data 运行时：${pgliteDist}`);
  }
  const hasVectorExt =
    entrySet.has(
      "local-server/node_modules/@electric-sql/pglite-pgvector/dist/vector.tar.gz",
    ) || entrySet.has(`${pgliteDist}/vector.tar.gz`);
  if (!hasVectorExt) {
    throw new Error("app.asar 缺少 pgvector 扩展包 vector.tar.gz");
  }
  requireEntry("local-server/node_modules/css-tree/package.json");
  requireEntry("local-server/node_modules/css-tree/data/patch.json");
  requireEntry("local-server/node_modules/mdn-data/package.json");

  const dshPkg = readAsarJson("local-server/runtime/dsh/package.json");
  for (const depName of Object.keys(dshPkg.dependencies || {})) {
    requireEntry(
      `local-server/runtime/dsh/node_modules/${depName}/package.json`,
    );
  }

  const bootPrefix =
    "local-server/runtime/dsh/node_modules/@deepseek-ai/dsh-app-boot/";
  if (entrySet.has(`${bootPrefix}package.json`)) {
    const patches = loadDshPatchesModule();
    const bootPkg = readAsarJson(`${bootPrefix}package.json`);
    if (bootPkg?.version !== patches.DSH_APP_BOOT_VERSION) {
      throw new Error(
        `app.asar 内 @deepseek-ai/dsh-app-boot 版本不匹配：期望 ${patches.DSH_APP_BOOT_VERSION}，实际 ${String(bootPkg?.version)}`,
      );
    }
    for (const rel of patches.DSH_APP_BOOT_PATCH_FILES) {
      const fileRel = `${bootPrefix}${rel}`;
      requireEntry(fileRel);
      patches.assertPatchedSource(
        readAsarFile(fileRel).toString("utf8"),
        `app.asar 内 @deepseek-ai/dsh-app-boot/${rel}`,
      );
    }
  }

  const foreignNativeInAsar = entries.find((entry) =>
    /^local-server\/runtime\/dsh\/node_modules\/@deepseek-ai\/libreoffice-kit-(win32|darwin|linux)-(x64|arm64)\//.test(
      entry,
    ),
  );
  if (foreignNativeInAsar) {
    throw new Error(
      `app.asar 内不应包含 LibreOffice 原生引擎目录：${foreignNativeInAsar}`,
    );
  }

  const nativeEnginePkg = nativeEnginePackageFor(targetPlatform, targetArch);
  const nativeEngineDir = path.join(
    resources,
    "node_modules",
    ...nativeEnginePkg.split("/"),
  );
  const prebuildsPath = path.join(nativeEngineDir, "prebuilds.json");
  if (!fs.existsSync(prebuildsPath)) {
    throw new Error(
      `resources 缺少 LibreOffice 原生引擎包 ${nativeEnginePkg}：${nativeEngineDir}`,
    );
  }
  const prebuilds = JSON.parse(fs.readFileSync(prebuildsPath, "utf8"));
  if (prebuilds?.status !== "built") {
    throw new Error(
      `LibreOffice 原生引擎 ${nativeEnginePkg} 的 prebuilds.json 状态不是 built：${prebuilds?.status}`,
    );
  }
  if (prebuilds?.platform !== `${targetPlatform}-${targetArch}`) {
    throw new Error(
      `LibreOffice 原生引擎 ${nativeEnginePkg} 平台不匹配：${prebuilds?.platform}`,
    );
  }
  const nativePkgJson = JSON.parse(
    fs.readFileSync(path.join(nativeEngineDir, "package.json"), "utf8"),
  );
  if (
    String(prebuilds?.version || "") !== String(nativePkgJson.version || "")
  ) {
    throw new Error(
      `LibreOffice 原生引擎版本不一致：prebuilds=${prebuilds?.version} package=${nativePkgJson.version}`,
    );
  }
  const engineExeRel =
    String(prebuilds?.engine?.executable || "").trim() ||
    (targetPlatform === "win32"
      ? "bin/libreoffice-kit.exe"
      : "bin/libreoffice-kit");
  if (!fs.existsSync(path.join(nativeEngineDir, ...engineExeRel.split("/")))) {
    throw new Error(`LibreOffice 原生引擎缺少可执行文件：${engineExeRel}`);
  }
  const programRel = String(
    prebuilds?.engine?.programDirectory || "program",
  ).replace(/\\/g, "/");
  const programDir = path.join(nativeEngineDir, ...programRel.split("/"));
  if (!fs.existsSync(programDir) || !fs.statSync(programDir).isDirectory()) {
    throw new Error(`LibreOffice 原生引擎缺少 UNO 资源目录：${programRel}`);
  }

  if (fs.existsSync(path.join(resources, "local-server"))) {
    throw new Error(
      `resources/local-server 旧平铺目录不应存在：${path.join(resources, "local-server")}`,
    );
  }

  const unpackedDir = path.join(resources, "app.asar.unpacked");
  if (!fs.existsSync(unpackedDir) || !fs.statSync(unpackedDir).isDirectory()) {
    throw new Error(`缺少 app.asar.unpacked：${unpackedDir}`);
  }
  const unpackedFiles = listFilesRecursive(unpackedDir);
  if (unpackedFiles.length === 0) {
    throw new Error("app.asar.unpacked 为空：原生二进制未按 asarUnpack 解包。");
  }
  if (unpackedFiles.length > PACKAGED_UNPACKED_MAX_FILES) {
    throw new Error(
      `app.asar.unpacked 松散文件 ${unpackedFiles.length} 个，超出预算 ${PACKAGED_UNPACKED_MAX_FILES}。`,
    );
  }
  const expectedUnpacked = entries.filter((entry) =>
    isAsarUnpackedEntry(entry),
  );
  if (expectedUnpacked.length === 0) {
    throw new Error("app.asar 内没有任何应按 asarUnpack 解包的原生二进制。");
  }
  const unpackedSet = new Set(unpackedFiles);
  for (const rel of expectedUnpacked) {
    if (!unpackedSet.has(rel)) {
      throw new Error(
        `app.asar.unpacked 缺少应按 asarUnpack 解包的文件：${rel}`,
      );
    }
  }
  const strayUnpacked = unpackedFiles.filter(
    (rel) => !entrySet.has(rel) || !isAsarUnpackedEntry(rel),
  );
  if (strayUnpacked.length > 0) {
    throw new Error(
      `app.asar.unpacked 含非 asarUnpack 规则的松散文件：${strayUnpacked.slice(0, 3).join(", ")}`,
    );
  }

  return {
    dir: resources,
    version: meta.version,
    asarEntries: entries.length,
    unpackedFiles: unpackedFiles.length,
    migrationCount: sqlCount,
    nativeEngine: nativeEnginePkg,
    dshVersion: String(dshPkg.dependencies?.["@deepseek-ai/dsh"] || "").trim(),
  };
}

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return "";
}

function main(argv) {
  const targetPlatform =
    argValue(argv, "--target-platform") || process.platform;
  const targetArch = argValue(argv, "--target-arch") || process.arch;
  const verifyTarget = argValue(argv, "--verify-dir");
  if (verifyTarget) {
    const res = verifyLocalServerDir(verifyTarget, {
      targetPlatform,
      targetArch,
    });
    console.log(
      `local-server 校验通过：${res.dir}（v${res.version}，${res.pgliteLayout}，迁移 ${res.migrationCount} 份，目标 ${targetPlatform}/${targetArch}）`,
    );
    return 0;
  }
  const verifyPackaged = argValue(argv, "--verify-packaged");
  if (verifyPackaged) {
    const res = verifyPackagedLocalServer(verifyPackaged, {
      targetPlatform,
      targetArch,
    });
    console.log(
      `已打包 local-server 校验通过：${res.dir}（v${res.version}，asar ${res.asarEntries} 项，unpacked ${res.unpackedFiles} 个文件，迁移 ${res.migrationCount} 份，原生引擎 ${res.nativeEngine}，目标 ${targetPlatform}/${targetArch}）`,
    );
    return 0;
  }
  const stageDshOnly = argv.includes("--stage-dsh-only");
  const mergeDshNative = argv.includes("--merge-dsh-native");
  if (stageDshOnly || mergeDshNative) {
    const targetDir = argValue(argv, "--target") || DEFAULT_TARGET;
    const res = stageDshRuntimeOnly({
      targetDir,
      targetPlatform,
      targetArch,
      mergeNativeOnly: mergeDshNative,
    });
    console.log(
      `已${mergeDshNative ? "合并" : "刷新"} DSH 运行时（${targetPlatform}/${targetArch}，DSH ${res.dshVersion || "unknown"}）→ ${res.dir}`,
    );
    return 0;
  }
  const entryPath = argValue(argv, "--entry") || DEFAULT_ENTRY;
  const targetDir = argValue(argv, "--target") || DEFAULT_TARGET;
  const version = argValue(argv, "--version") || undefined;
  const extensionDir = argValue(argv, "--extension-dir");
  if (argv.includes("--extension-dir") && !extensionDir)
    throw new Error("缺少扩展产物目录。");
  const res = stageLocalServer({
    entryPath,
    targetDir,
    version,
    extensionDir,
    includeDshRuntime: true,
    targetPlatform,
    targetArch,
  });
  console.log(
    `已暂存本地内置服务端（${res.meta.buildId}，迁移 ${res.meta.migrationCount} 份${res.meta.dshRuntime ? `，DSH ${res.meta.dshRuntime.dshVersion || res.meta.dshRuntime.version}` : ""}）→ ${res.targetDir}`,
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
  STAGE_CORE_DIR,
  STAGE_SERVER_DEPS_DIR,
  STAGE_DSH_DEPS_DIR,
  MAX_PACKAGED_RELATIVE_PATH_LEN,
  MAX_DARWIN_PACKAGED_RELATIVE_PATH_LEN,
  PRUNED_DSH_SUBTREES,
  NATIVE_ENGINE_PREFIX,
  PACKAGED_UNPACKED_MAX_FILES,
  nativeEnginePackageFor,
  shouldPruneNativeEnginePackage,
  shouldPruneNodePtyEntry,
  pruneForeignNativeEnginePackages,
  EXTERNAL_PACKAGES,
  isAsarUnpackedEntry,
  toAsarPath,
  normalizeAsarEntry,
  extractAsarFile,
  applyStagedDshPatches,
  verifyStagedDshPatches,
  assertPackagedPathBudget,
  buildWinCmdInvocation,
  collectRequiredNativeOptionalDeps,
  getStagedLayout,
  resolveBunCommand,
  resolveInspectLayout,
  resolvePackagedPathBudget,
  shouldPruneDshSubtree,
  stageDshRuntimeOnly,
  stageLocalServer,
  verifyLocalServerDir,
  verifyPackagedLocalServer,
};
