#!/usr/bin/env node
"use strict";
/**
 * PC 安装包体积预算门禁（PLAT-07）。
 * 默认预算（MB）：setup.exe 320 / portable.zip 320 / dmg 400 / mac.zip 380；
 * 可用环境变量 CHISABOT_PC_SIZE_BUDGET_MB 覆盖（单一数值应用到所有安装包）。
 * 同时检查解包目录（win-unpacked / mac .app）的安装后布局：
 *   - 松散文件总数预算（Windows ≤880、macOS ≤1250；完整保留 LibreOffice 原生引擎的预期值约 780 / 1033）；
 *   - resources/app.asar 存在、resources/app.asar.unpacked 松散文件 ≤40；
 *   - 旧的 resources/local-server 平铺目录不存在；
 *   - resources/node_modules/@deepseek-ai 下无残留非目标架构 LibreOffice 原生包，且目标原生包存在。
 */
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_BUDGETS_MB = {
  setup: 320,
  portableZip: 320,
  dmg: 400,
  macZip: 380,
};

const MAX_UNPACKED_LOOSE_FILES = 40;
const INSTALLED_FILE_BUDGETS = {
  win32: 880,
  darwin: 1250,
};

const ARTIFACT_RULES = [
  { kind: "setup", test: (name) => /-setup\.exe$/i.test(name) },
  { kind: "portableZip", test: (name) => /-portable\.zip$/i.test(name) },
  { kind: "dmg", test: (name) => /-mac\.dmg$/i.test(name) },
  { kind: "macZip", test: (name) => /-mac\.zip$/i.test(name) },
];

function resolveBudgets(env = process.env) {
  const override = Number(env.CHISABOT_PC_SIZE_BUDGET_MB || "");
  if (Number.isFinite(override) && override > 0) {
    return {
      setup: override,
      portableZip: override,
      dmg: override,
      macZip: override,
    };
  }
  return { ...DEFAULT_BUDGETS_MB };
}

function checkDistDir(
  distDir,
  { budgets = resolveBudgets(), maxBytesOverride } = {},
) {
  const resolved = path.resolve(distDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new Error(`dist 目录不存在：${resolved}`);
  }
  const results = [];
  const violations = [];
  for (const name of fs.readdirSync(resolved)) {
    const full = path.join(resolved, name);
    if (!fs.statSync(full).isFile()) continue;
    const rule = ARTIFACT_RULES.find((item) => item.test(name));
    if (!rule) continue;
    const bytes = fs.statSync(full).size;
    const budgetMb = budgets[rule.kind];
    const budgetBytes = maxBytesOverride || Math.round(budgetMb * 1024 * 1024);
    const ok = bytes <= budgetBytes;
    results.push({ name, kind: rule.kind, bytes, budgetBytes, ok });
    if (!ok) {
      violations.push(
        `${name} 体积 ${(bytes / 1024 / 1024).toFixed(1)}MB 超出预算 ${(budgetBytes / 1024 / 1024).toFixed(1)}MB`,
      );
    }
  }
  if (results.length === 0) {
    throw new Error(`dist 目录中没有找到安装包：${resolved}`);
  }
  return { results, violations };
}

function resolveResourcesDir(rootDir) {
  const contentsResources = path.join(rootDir, "Contents", "Resources");
  return fs.existsSync(contentsResources)
    ? contentsResources
    : path.join(rootDir, "resources");
}

function countFilesRecursive(dir) {
  if (!fs.existsSync(dir)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += countFilesRecursive(full);
    } else if (entry.isFile()) {
      total += 1;
    }
  }
  return total;
}

function findForeignNativeEngines(rootDir, targetPlatform, targetArch) {
  const resourcesDir = resolveResourcesDir(rootDir);
  const scopeDir = path.join(resourcesDir, "node_modules", "@deepseek-ai");
  if (!fs.existsSync(scopeDir)) return [];
  const nativeName = `libreoffice-kit-${targetPlatform}-${targetArch}`;
  const foreign = [];
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (!entry.name.startsWith("libreoffice-kit-")) continue;
    if (entry.name === nativeName) continue;
    if (entry.name === "libreoffice-kit-wasm") {
      if (fs.existsSync(path.join(scopeDir, nativeName, "package.json"))) {
        foreign.push(entry.name);
      }
      continue;
    }
    foreign.push(entry.name);
  }
  return foreign;
}

function checkInstalledLayout(rootDir, targetPlatform, targetArch) {
  const violations = [];
  const resourcesDir = resolveResourcesDir(rootDir);
  const label = path.basename(rootDir);
  const asarPath = path.join(resourcesDir, "app.asar");
  if (!fs.existsSync(asarPath) || !fs.statSync(asarPath).isFile()) {
    violations.push(`${label} 缺少 resources/app.asar`);
  }
  const legacyLocalServer = path.join(resourcesDir, "local-server");
  if (fs.existsSync(legacyLocalServer)) {
    violations.push(
      `${label} 残留旧平铺目录 resources/local-server（应已全部进入 app.asar）`,
    );
  }
  const unpackedDir = path.join(resourcesDir, "app.asar.unpacked");
  if (!fs.existsSync(unpackedDir) || !fs.statSync(unpackedDir).isDirectory()) {
    violations.push(`${label} 缺少 resources/app.asar.unpacked`);
  } else {
    const unpackedFiles = countFilesRecursive(unpackedDir);
    if (unpackedFiles > MAX_UNPACKED_LOOSE_FILES) {
      violations.push(
        `${label} app.asar.unpacked 松散文件 ${unpackedFiles} 个，超出预算 ${MAX_UNPACKED_LOOSE_FILES}`,
      );
    }
  }
  const nativeName = `libreoffice-kit-${targetPlatform}-${targetArch}`;
  const nativeDir = path.join(
    resourcesDir,
    "node_modules",
    "@deepseek-ai",
    nativeName,
  );
  if (!fs.existsSync(path.join(nativeDir, "prebuilds.json"))) {
    violations.push(
      `${label} 缺少外置 LibreOffice 原生引擎 resources/node_modules/@deepseek-ai/${nativeName}`,
    );
  }
  const totalFiles = countFilesRecursive(rootDir);
  const budget = INSTALLED_FILE_BUDGETS[targetPlatform];
  if (Number.isFinite(budget) && totalFiles > budget) {
    violations.push(
      `${label} 安装后松散文件总数 ${totalFiles} 个，超出预算 ${budget}（预期 Windows ~780 / macOS ~1033）`,
    );
  }
  return { totalFiles, violations };
}

function checkUnpackedDirs(distDir) {
  const resolved = path.resolve(distDir);
  const violations = [];
  const candidates = [
    {
      dir: path.join(resolved, "win-unpacked"),
      platform: "win32",
      arch: "x64",
    },
    {
      dir: path.join(resolved, "mac-arm64", "ChisaBot.app"),
      platform: "darwin",
      arch: "arm64",
    },
    {
      dir: path.join(resolved, "mac", "ChisaBot.app"),
      platform: "darwin",
      arch: "x64",
    },
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.dir)) continue;
    const foreign = findForeignNativeEngines(
      candidate.dir,
      candidate.platform,
      candidate.arch,
    );
    for (const pkg of foreign) {
      violations.push(
        `${path.relative(resolved, candidate.dir)} 残留非目标架构原生包 ${pkg}（目标 ${candidate.platform}/${candidate.arch}）`,
      );
    }
    violations.push(
      ...checkInstalledLayout(candidate.dir, candidate.platform, candidate.arch)
        .violations,
    );
  }
  return violations;
}

function main(argv = process.argv.slice(2)) {
  const distDir = argv[0] || path.join(__dirname, "..", "dist");
  const { results, violations } = checkDistDir(distDir);
  for (const item of results) {
    console.log(
      `${item.ok ? "ok" : "FAIL"} ${item.name}: ${(item.bytes / 1024 / 1024).toFixed(1)}MB / ${(item.budgetBytes / 1024 / 1024).toFixed(1)}MB`,
    );
  }
  const unpackedViolations = checkUnpackedDirs(distDir);
  const all = [...violations, ...unpackedViolations];
  if (all.length > 0) {
    for (const message of all) console.error(`::error::${message}`);
    return 1;
  }
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`check-package-budget 失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  DEFAULT_BUDGETS_MB,
  MAX_UNPACKED_LOOSE_FILES,
  INSTALLED_FILE_BUDGETS,
  checkDistDir,
  checkUnpackedDirs,
  checkInstalledLayout,
  countFilesRecursive,
  findForeignNativeEngines,
  resolveBudgets,
  resolveResourcesDir,
};
