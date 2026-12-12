#!/usr/bin/env node
"use strict";
/**
 * 将已构建好的网页前端（app/dist）暂存到 pc/src/web-bundle/，供打包进 app.asar；
 * 并提供 --verify-asar <app.asar> 直接校验打包产出的 ASAR 头目录树内是否真实包含前端包。
 */
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PC_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PC_ROOT, "..");
const DEFAULT_FROM = path.resolve(REPO_ROOT, "app", "dist");
const TARGET_DIR = path.resolve(PC_ROOT, "src", "web-bundle");
const META_NAME = "chisabot-web-meta.json";
const MANIFEST_NAME = "chisabot-web-files.json";
const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

function normalizeCommitSha(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return COMMIT_RE.test(trimmed) ? trimmed.toLowerCase() : "";
}

/** 解析构建提交哈希：显式入参 → 环境变量（CHISABOT_COMMIT / GITHUB_SHA / GIT_COMMIT）→ git rev-parse HEAD。 */
function resolveCommit({
  commit,
  env = process.env,
  cwd = REPO_ROOT,
  execFileSyncImpl = execFileSync,
} = {}) {
  const candidates = [
    commit,
    env?.CHISABOT_COMMIT,
    env?.GITHUB_SHA,
    env?.GIT_COMMIT,
  ];
  for (const candidate of candidates) {
    const normalized = normalizeCommitSha(candidate);
    if (normalized) return normalized;
  }
  try {
    const output = execFileSyncImpl("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return normalizeCommitSha(output);
  } catch {
    return "";
  }
}

function copyTree(srcDir, destDir, posixPrefix = "", files = []) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "node-agent") continue;
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    const nextPosix = `${posixPrefix}/${entry.name}`;
    // These are HTTP negotiation variants, never requested by Electron's local file loader.
    if (/^\/assets\/.+\.(?:m?js|css)\.gz$/.test(nextPosix) && fs.existsSync(srcPath.slice(0, -3))) continue;
    if (entry.isDirectory()) {
      copyTree(srcPath, destPath, nextPosix, files);
    } else if (entry.isFile() && !entry.name.endsWith(".map")) {
      fs.copyFileSync(srcPath, destPath);
      files.push(nextPosix);
    }
  }
  return files;
}

/** 将 app/dist 暂存到 targetDir，跳过 node-agent/ 与 *.map，并写入版本元数据与文件清单索引。 */
function stageWebBundle({
  fromDir = DEFAULT_FROM,
  targetDir = TARGET_DIR,
  version,
  commit,
  env = process.env,
  cwd = REPO_ROOT,
  execFileSyncImpl = execFileSync,
} = {}) {
  const srcRoot = path.resolve(fromDir);
  const destRoot = path.resolve(targetDir);
  if (path.basename(destRoot) !== "web-bundle") {
    throw new Error(`拒绝清理非 web-bundle 目录：${destRoot}`);
  }
  const indexHtml = path.join(srcRoot, "index.html");
  const assetsDir = path.join(srcRoot, "assets");
  if (
    !fs.existsSync(indexHtml) ||
    !fs.existsSync(assetsDir) ||
    !fs.statSync(assetsDir).isDirectory()
  ) {
    throw new Error(
      `前端构建产物不完整（缺少 index.html 或 assets/）：${srcRoot}`,
    );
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
    throw new Error(
      "缺少有效的桌面端版本号，无法写入 chisabot-web-meta.json。",
    );
  }

  fs.rmSync(destRoot, { recursive: true, force: true });
  const files = copyTree(srcRoot, destRoot).sort();
  const effectiveCommit = resolveCommit({ commit, env, cwd, execFileSyncImpl });
  const meta = {
    version: effectiveVersion,
    buildId: `pc-${effectiveVersion}`,
    ...(effectiveCommit ? { commit: effectiveCommit } : {}),
  };
  fs.writeFileSync(
    path.join(destRoot, META_NAME),
    `${JSON.stringify(meta, null, 2)}\n`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(destRoot, MANIFEST_NAME),
    `${JSON.stringify(files)}\n`,
    "utf8",
  );
  return {
    fromDir: srcRoot,
    targetDir: destRoot,
    fileCount: files.length + 2,
    files,
    meta,
  };
}

/** 读取 ASAR 头部 JSON 目录树，验证 src/web-bundle 完整打包在内。 */
function readAsarHeader(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const headerBuf = Buffer.alloc(16);
    const readHead = fs.readSync(fd, headerBuf, 0, 16, 0);
    if (readHead < 16) {
      throw new Error(`ASAR 文件头不完整：${asarPath}`);
    }
    const headerSize = headerBuf.readUInt32LE(4);
    const stringLen = headerBuf.readUInt32LE(12);
    if (
      headerSize === 0 ||
      stringLen === 0 ||
      stringLen > 64 * 1024 * 1024 ||
      headerSize < stringLen + 8
    ) {
      throw new Error(`ASAR Pickle 头异常：${asarPath}`);
    }
    const jsonBuf = Buffer.alloc(stringLen);
    const readJson = fs.readSync(fd, jsonBuf, 0, stringLen, 16);
    if (readJson < stringLen) {
      throw new Error(`ASAR JSON 目录读取不完整：${asarPath}`);
    }
    return JSON.parse(jsonBuf.toString("utf8"));
  } finally {
    fs.closeSync(fd);
  }
}

function verifyAsarWebBundle(asarPath) {
  const resolved = path.resolve(asarPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到 ASAR 文件：${resolved}`);
  }
  const tree = readAsarHeader(resolved);
  const webBundle = tree?.files?.src?.files?.["web-bundle"]?.files;
  if (!webBundle || typeof webBundle !== "object") {
    throw new Error(`ASAR 内缺少 src/web-bundle 目录：${resolved}`);
  }
  if (!webBundle["index.html"] || !webBundle[META_NAME] || !webBundle[MANIFEST_NAME]) {
    throw new Error(
      `ASAR 内 src/web-bundle 缺少 index.html、${META_NAME} 或 ${MANIFEST_NAME}：${resolved}`,
    );
  }
  const assets = webBundle.assets?.files;
  const assetNames =
    assets && typeof assets === "object" ? Object.keys(assets) : [];
  if (assetNames.length === 0) {
    throw new Error(`ASAR 内 src/web-bundle/assets 为空：${resolved}`);
  }
  return { asarPath: resolved, assetCount: assetNames.length };
}

function argValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < argv.length) return argv[idx + 1];
  return "";
}

function main(argv) {
  const verifyTarget = argValue(argv, "--verify-asar");
  if (verifyTarget) {
    const res = verifyAsarWebBundle(verifyTarget);
    console.log(
      `ASAR 前端包校验通过：${res.asarPath}（assets 文件数：${res.assetCount}）`,
    );
    return 0;
  }
  const fromDir = argValue(argv, "--from") || DEFAULT_FROM;
  const version = argValue(argv, "--version") || undefined;
  const commit = argValue(argv, "--commit") || undefined;
  const res = stageWebBundle({ fromDir, version, commit });
  console.log(
    `已暂存内置前端（${res.meta.buildId}，共 ${res.fileCount} 个文件）→ ${res.targetDir}`,
  );
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`stage-web-bundle 失败：${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  MANIFEST_NAME,
  META_NAME,
  resolveCommit,
  stageWebBundle,
  verifyAsarWebBundle,
};
