#!/usr/bin/env node
"use strict";
/**
 * PC 安装包体积预算门禁（PLAT-07）。
 * 默认预算（MB）：setup.exe 320 / portable.zip 320 / dmg 400 / mac.zip 380；
 * 可用环境变量 CHISABOT_PC_SIZE_BUDGET_MB 覆盖（单一数值应用到所有安装包）。
 * 同时检查解包目录中是否残留非目标架构的 LibreOffice 原生包。
 */
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_BUDGETS_MB = {
  setup: 320,
  portableZip: 320,
  dmg: 400,
  macZip: 380,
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

function checkDistDir(distDir, { budgets = resolveBudgets(), maxBytesOverride } = {}) {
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

function findForeignNativeEngines(rootDir, targetPlatform, targetArch) {
  const resourcesDir = fs.existsSync(path.join(rootDir, "Contents", "Resources"))
    ? path.join(rootDir, "Contents", "Resources")
    : path.join(rootDir, "resources");
  const scopeDir = path.join(
    resourcesDir,
    "local-server",
    "runtime",
    "dsh",
    "node_modules",
    "@deepseek-ai",
  );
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

function checkUnpackedDirs(distDir) {
  const resolved = path.resolve(distDir);
  const violations = [];
  const candidates = [
    { dir: path.join(resolved, "win-unpacked"), platform: "win32", arch: "x64" },
    { dir: path.join(resolved, "mac-arm64", "ChisaBot.app"), platform: "darwin", arch: "arm64" },
    { dir: path.join(resolved, "mac", "ChisaBot.app"), platform: "darwin", arch: "x64" },
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate.dir)) continue;
    const foreign = findForeignNativeEngines(candidate.dir, candidate.platform, candidate.arch);
    for (const pkg of foreign) {
      violations.push(
        `${path.relative(resolved, candidate.dir)} 残留非目标架构原生包 ${pkg}（目标 ${candidate.platform}/${candidate.arch}）`,
      );
    }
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
  checkDistDir,
  checkUnpackedDirs,
  findForeignNativeEngines,
  resolveBudgets,
};
