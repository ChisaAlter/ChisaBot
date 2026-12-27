"use strict";
/**
 * macOS 原地自动更新（docs/online-update.md §2.2）。
 *
 * 流程：下载更新源里的 SHA256SUMS → 校验 zip 的 SHA-256 → `ditto -x -k` 解压 →
 * 校验 Info.plist（Bundle ID / 版本 / 可执行文件）与 `codesign --verify --deep --strict`
 * （签名身份与当前 .app 一致）→ 原子交换 .app（失败自动回滚备份）→ 重新启动。
 *
 * 未签名（ad-hoc / 无证书）或未配置更新源时安全禁用原地更新，只提示手动下载；
 * 已签名但更新源缺少 SHA256SUMS 时同样禁用原地更新并提示，不冒险安装未校验的包。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const childProcess = require("node:child_process");

const SHA256SUMS_NAMES = ["SHA256SUMS", "SHA256SUMS.txt"];
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const MAX_SHA256SUMS_BYTES = 256 * 1024;
const SAFE_SINGLE_NAME_RE = /^[A-Za-z0-9._-]+$/;

class MacUpdateError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "MacUpdateError";
    this.code = code;
  }
}

function isSafeSingleName(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0") &&
    SAFE_SINGLE_NAME_RE.test(name)
  );
}

/** 解析 SHA256SUMS：每行 `<64位十六进制>  <文件名>`（兼容 `*文件名` 二进制标记）。 */
function parseSha256Sums(text) {
  const result = new Map();
  if (typeof text !== "string") return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const name = match[2].trim();
    if (!isSafeSingleName(name)) continue;
    result.set(name, match[1].toLowerCase());
  }
  return result;
}

/** 从 SHA256SUMS 文本里取指定文件名的哈希（只接受 basename，拒绝路径穿越）。 */
function findSha256ForFile(text, fileName) {
  if (!isSafeSingleName(fileName)) return "";
  const sums = parseSha256Sums(text);
  return sums.get(fileName) || "";
}

function resolveMacAppBundle(
  execPath,
  { access = fs.accessSync, constants = fs.constants } = {},
) {
  if (typeof execPath !== "string" || !execPath.startsWith("/")) {
    return { eligible: false, reason: "not-bundle" };
  }
  const normalized = path.posix.resolve(execPath);
  const macosDir = path.posix.dirname(normalized);
  const contentsDir = path.posix.dirname(macosDir);
  const appPath = path.posix.dirname(contentsDir);
  const appName = path.posix.basename(appPath);
  if (
    path.posix.basename(macosDir) !== "MacOS" ||
    path.posix.basename(contentsDir) !== "Contents" ||
    !appName.endsWith(".app") ||
    appName.length <= 4
  ) {
    return { eligible: false, reason: "not-bundle" };
  }
  if (appPath.includes("/AppTranslocation/")) {
    return { eligible: false, appPath, reason: "translocated" };
  }
  try {
    access(appPath, constants.W_OK);
    access(path.posix.dirname(appPath), constants.W_OK);
  } catch {
    return { eligible: false, appPath, reason: "not-writable" };
  }
  return { eligible: true, appPath };
}

function defaultRunCommand(cmd, args, options = {}) {
  try {
    const result = childProcess.spawnSync(cmd, args, {
      encoding: "utf8",
      timeout: options.timeoutMs ?? 120_000,
      ...options,
    });
    return {
      status: typeof result.status === "number" ? result.status : 1,
      stdout: String(result.stdout || ""),
      stderr: String(result.stderr || ""),
      error: result.error || null,
    };
  } catch (error) {
    return { status: 1, stdout: "", stderr: "", error };
  }
}

function defaultReadPlist(plistPath, { runCommand = defaultRunCommand } = {}) {
  const res = runCommand("/usr/bin/plutil", [
    "-convert",
    "json",
    "-o",
    "-",
    plistPath,
  ]);
  if (res?.status !== 0) {
    throw new MacUpdateError(
      "ERR_PLIST",
      `无法读取 Info.plist：${String(res?.stderr || res?.error || "plutil 失败").trim()}`,
    );
  }
  try {
    const parsed = JSON.parse(res.stdout);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    throw new MacUpdateError("ERR_PLIST", "Info.plist 不是有效的 JSON 属性列表");
  }
}

function parseCodesignIdentity(output) {
  const text = String(output || "");
  const lines = text.split(/\r?\n/);
  const authorities = [];
  let teamIdentifier = "";
  let signatureLine = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("Authority=")) {
      authorities.push(trimmed.slice("Authority=".length).trim());
    } else if (trimmed.startsWith("TeamIdentifier=")) {
      teamIdentifier = trimmed.slice("TeamIdentifier=".length).trim();
    } else if (/^Signature(?:=| size=)/.test(trimmed)) {
      signatureLine = trimmed;
    }
  }
  const adhoc = /^Signature=adhoc\b/i.test(signatureLine);
  return {
    authorities,
    teamIdentifier,
    signatureLine,
    stable: Boolean(signatureLine) && !adhoc,
  };
}

function defaultVerifyCodesign({
  stagedApp,
  currentApp,
  runCommand = defaultRunCommand,
}) {
  const verify = runCommand("/usr/bin/codesign", [
    "--verify",
    "--deep",
    "--strict",
    stagedApp,
  ]);
  if (verify?.status !== 0) {
    throw new MacUpdateError(
      "ERR_CODESIGN",
      `新版本代码签名校验失败：${String(verify?.stderr || verify?.error || "").trim().slice(0, 200)}`,
    );
  }
  const stagedInfo = runCommand("/usr/bin/codesign", [
    "-dv",
    "--verbose=2",
    stagedApp,
  ]);
  if (stagedInfo?.status !== 0) {
    throw new MacUpdateError("ERR_CODESIGN", "无法读取新版本代码签名信息");
  }
  const stagedIdentity = parseCodesignIdentity(
    `${stagedInfo.stdout}\n${stagedInfo.stderr}`,
  );
  if (!stagedIdentity.stable) {
    throw new MacUpdateError("ERR_CODESIGN", "新版本不是有效的证书签名（ad-hoc 或未签名）");
  }
  if (currentApp) {
    const currentInfo = runCommand("/usr/bin/codesign", [
      "-dv",
      "--verbose=2",
      currentApp,
    ]);
    if (currentInfo && currentInfo.status === 0) {
      const currentIdentity = parseCodesignIdentity(
        `${currentInfo.stdout}\n${currentInfo.stderr}`,
      );
      if (
        currentIdentity.teamIdentifier &&
        stagedIdentity.teamIdentifier !== currentIdentity.teamIdentifier
      ) {
        throw new MacUpdateError("ERR_CODESIGN", "新版本签名 Team ID 与当前应用不一致");
      }
      if (
        currentIdentity.authorities[0] &&
        stagedIdentity.authorities[0] !== currentIdentity.authorities[0]
      ) {
        throw new MacUpdateError("ERR_CODESIGN", "新版本签名证书与当前应用不一致");
      }
    }
  }
  return stagedIdentity;
}

/**
 * 校验解压后的 .app：唯一 bundle、Info.plist 字段、可执行文件权限、codesign 签名身份。
 */
function verifyExtractedBundle({
  extractDir,
  expectedVersion,
  expectedBundleId = "",
  readPlist = defaultReadPlist,
  verifyCodesign = defaultVerifyCodesign,
  runCommand = defaultRunCommand,
  fsImpl = fs,
  currentApp = "",
}) {
  let entries;
  try {
    entries = fsImpl.readdirSync(extractDir, { withFileTypes: true });
  } catch (error) {
    throw new MacUpdateError(
      "ERR_EXTRACT",
      `无法读取解压目录：${error?.message || error}`,
    );
  }
  const apps = entries.filter((entry) => entry.name.endsWith(".app"));
  if (apps.length !== 1 || !apps[0].isDirectory() || apps[0].isSymbolicLink?.()) {
    throw new MacUpdateError(
      "ERR_EXTRACT",
      `压缩包内应恰好包含一个 .app，实际找到 ${apps.length} 个`,
    );
  }
  const stagedApp = path.join(extractDir, apps[0].name);
  const plistPath = path.join(stagedApp, "Contents", "Info.plist");
  let plist;
  try {
    plist = readPlist(plistPath);
  } catch (error) {
    if (error instanceof MacUpdateError) throw error;
    throw new MacUpdateError(
      "ERR_PLIST",
      `无法读取新版本 Info.plist：${error?.message || error}`,
    );
  }
  if (!plist || typeof plist !== "object") {
    throw new MacUpdateError("ERR_PLIST", "新版本 Info.plist 内容无效");
  }
  if (
    expectedBundleId &&
    String(plist.CFBundleIdentifier || "") !== expectedBundleId
  ) {
    throw new MacUpdateError(
      "ERR_PLIST",
      `新版本 Bundle ID 不匹配：${String(plist.CFBundleIdentifier || "<missing>")}`,
    );
  }
  const bundleVersion = String(plist.CFBundleShortVersionString || "")
    .trim()
    .replace(/^v/i, "");
  if (!expectedVersion || bundleVersion !== String(expectedVersion).trim()) {
    throw new MacUpdateError(
      "ERR_PLIST",
      `新版本版本号不匹配：${bundleVersion || "<missing>"} ≠ ${expectedVersion}`,
    );
  }
  const executable = plist.CFBundleExecutable;
  if (!isSafeSingleName(executable)) {
    throw new MacUpdateError("ERR_PLIST", "新版本 Info.plist 缺少合法的 CFBundleExecutable");
  }
  const execTarget = path.join(stagedApp, "Contents", "MacOS", executable);
  try {
    if (!fsImpl.statSync(execTarget).isFile()) throw new Error("not a file");
    fsImpl.accessSync(execTarget, fs.constants.X_OK);
  } catch {
    throw new MacUpdateError(
      "ERR_PLIST",
      `新版本可执行文件缺失或不可执行：${executable}`,
    );
  }
  verifyCodesign({ stagedApp, currentApp, runCommand });
  return { appPath: stagedApp, plist };
}

function archiveAppBundle({
  appPath,
  archivePath,
  runCommand = defaultRunCommand,
}) {
  if (!appPath || !archivePath) {
    throw new MacUpdateError("ERR_ARCHIVE", "缺少要归档的应用或归档路径");
  }
  const res = runCommand("/usr/bin/ditto", [
    "-c",
    "-k",
    "--sequesterRsrc",
    "--keepParent",
    appPath,
    archivePath,
  ]);
  if (res?.status !== 0) {
    throw new MacUpdateError(
      "ERR_ARCHIVE",
      `归档旧版本失败：${String(res?.stderr || res?.error || "").trim().slice(0, 200)}`,
    );
  }
}

function extractAppArchive({
  archivePath,
  extractDir,
  runCommand = defaultRunCommand,
}) {
  if (!archivePath || !extractDir) {
    throw new MacUpdateError("ERR_EXTRACT", "缺少回退归档或解压目录");
  }
  const res = runCommand("/usr/bin/ditto", [
    "-x",
    "-k",
    "--noqtn",
    archivePath,
    extractDir,
  ]);
  if (res?.status !== 0) {
    throw new MacUpdateError(
      "ERR_EXTRACT",
      `回退载荷解压失败：${String(res?.stderr || res?.error || "").trim().slice(0, 200)}`,
    );
  }
}

function defaultAtomicReplace({
  appPath,
  stagedApp,
  backupName,
  runCommand = defaultRunCommand,
}) {
  const script =
    'ObjC.import("Foundation"); function run(argv) { var fm = $.NSFileManager.defaultManager; var err = Ref(); var ok = fm.replaceItemAtURLWithItemAtURLBackupItemNameOptionsResultingItemURLError($.NSURL.fileURLWithPath(argv[0]), $.NSURL.fileURLWithPath(argv[1]), argv[2], 2, null, err); if (!ok) throw new Error(err[0] ? ObjC.unwrap(err[0].localizedDescription) : "replaceItemAtURL failed"); return "OK"; }';
  const res = runCommand("/usr/bin/osascript", [
    "-l",
    "JavaScript",
    "-e",
    script,
    appPath,
    stagedApp,
    backupName,
  ]);
  if (res?.status !== 0) {
    throw new MacUpdateError(
      "ERR_SWAP",
      `原子交换失败：${String(res?.stderr || res?.error || "").trim().slice(0, 200)}`,
    );
  }
}

/**
 * 原子交换 .app：优先使用 macOS NSFileManager replaceItemAtURL（RENAME_SWAP），
 * 其他环境/测试用「当前 .app → 备份，新 .app → 目标」两次 rename；任何一步失败都回滚备份。
 */
function swapAppBundle({
  appPath,
  stagedApp,
  backupPath,
  fsImpl = fs,
  runCommand = defaultRunCommand,
  atomicReplace,
  platform = process.platform,
  verifySwapped,
}) {
  if (!appPath || !stagedApp) {
    throw new MacUpdateError("ERR_SWAP", "缺少目标应用或暂存应用路径");
  }
  const resolvedBackup =
    backupPath || `${appPath}.backup-${Date.now().toString(36)}`;
  const backupName = path.basename(resolvedBackup);
  if (!isSafeSingleName(backupName)) {
    throw new MacUpdateError("ERR_SWAP", "备份文件名无效");
  }
  if (fsImpl.existsSync(resolvedBackup)) {
    throw new MacUpdateError("ERR_SWAP", `备份路径已存在：${resolvedBackup}`);
  }
  const useAtomic =
    typeof atomicReplace === "function" ||
    (platform === "darwin" && typeof runCommand === "function");
  let backupCreated = false;
  let swapped = false;
  try {
    if (useAtomic) {
      const replace =
        typeof atomicReplace === "function"
          ? atomicReplace
          : (args) => defaultAtomicReplace({ ...args, runCommand });
      replace({
        appPath,
        stagedApp,
        backupPath: resolvedBackup,
        backupName,
      });
      backupCreated = fsImpl.existsSync(resolvedBackup);
      swapped = true;
    } else {
      fsImpl.renameSync(appPath, resolvedBackup);
      backupCreated = true;
      try {
        fsImpl.renameSync(stagedApp, appPath);
      } catch (error) {
        if (error?.code !== "EXDEV") throw error;
        const tempPath = `${appPath}.new-${process.pid}-${Date.now().toString(36)}`;
        try {
          fsImpl.cpSync(stagedApp, tempPath, {
            recursive: true,
            verbatimSymlinks: true,
          });
          fsImpl.renameSync(tempPath, appPath);
          fsImpl.rmSync(stagedApp, { recursive: true, force: true });
        } catch (copyError) {
          try {
            fsImpl.rmSync(tempPath, { recursive: true, force: true });
          } catch {}
          throw copyError;
        }
      }
      swapped = true;
    }
    if (!fsImpl.existsSync(appPath)) {
      throw new MacUpdateError("ERR_SWAP", "交换后目标应用不存在");
    }
    if (typeof verifySwapped === "function") {
      verifySwapped({ appPath, backupPath: resolvedBackup });
    }
    let removedBackup = false;
    if (backupCreated) {
      try {
        fsImpl.rmSync(resolvedBackup, { recursive: true, force: true });
        removedBackup = true;
      } catch {
        removedBackup = false;
      }
    }
    return { backupPath: resolvedBackup, removedBackup };
  } catch (error) {
    if (swapped || backupCreated) {
      try {
        if (fsImpl.existsSync(appPath)) {
          fsImpl.rmSync(appPath, { recursive: true, force: true });
        }
        if (backupCreated && fsImpl.existsSync(resolvedBackup)) {
          fsImpl.renameSync(resolvedBackup, appPath);
        }
      } catch (rollbackError) {
        throw new MacUpdateError(
          "ERR_ROLLBACK",
          `更新失败且回滚未完成（备份保留在 ${resolvedBackup}）：${rollbackError?.message || rollbackError}`,
        );
      }
    }
    if (error instanceof MacUpdateError) throw error;
    throw new MacUpdateError(
      "ERR_SWAP",
      `更新交换失败，已回滚：${error?.message || error}`,
    );
  }
}

/** 启动时恢复上次中断的交换：目标缺失而备份存在时把备份换回。 */
function recoverInterruptedSwap({ appPath, backupPath, fsImpl = fs }) {
  if (!appPath || !backupPath) return false;
  try {
    if (!fsImpl.existsSync(appPath) && fsImpl.existsSync(backupPath)) {
      fsImpl.renameSync(backupPath, appPath);
      return true;
    }
  } catch {}
  return false;
}

async function streamToFileWithSha256(
  response,
  destPath,
  { signal, onProgress, fsImpl = fs, maxBytes = MAX_ARCHIVE_BYTES } = {},
) {
  const total = Number(response?.headers?.get?.("content-length")) || 0;
  const hash = crypto.createHash("sha256");
  const out = fsImpl.createWriteStream(destPath);
  let transferred = 0;
  let failed = false;
  let streamError = null;
  out.on("error", (error) => {
    streamError = error;
  });
  const closeStream = () =>
    new Promise((resolve, reject) => {
      if (streamError) {
        reject(streamError);
        return;
      }
      const onError = (error) => reject(error);
      out.once("error", onError);
      out.end(() => {
        out.off("error", onError);
        if (streamError) reject(streamError);
        else resolve();
      });
    });
  try {
    if (response?.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      try {
        for (;;) {
          if (signal?.aborted) throw new Error("更新下载已取消");
          const { done, value } = await reader.read();
          if (done) break;
          if (signal?.aborted) throw new Error("更新下载已取消");
          const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          transferred += chunk.length;
          if (transferred > maxBytes) {
            throw new MacUpdateError("ERR_TOO_LARGE", "更新包体积超过安全上限");
          }
          hash.update(chunk);
          if (!out.write(chunk)) {
            await new Promise((resolve, reject) => {
              if (streamError) {
                reject(streamError);
                return;
              }
              const onDrain = () => {
                out.off("error", onErr);
                resolve();
              };
              const onErr = (error) => {
                out.off("drain", onDrain);
                reject(error);
              };
              out.once("drain", onDrain);
              out.once("error", onErr);
            });
          }
          const percent =
            total > 0 ? Math.min(100, (transferred / total) * 100) : 0;
          onProgress?.({ percent, transferred, total });
        }
      } finally {
        try {
          await reader.cancel();
        } catch {}
      }
    } else {
      if (signal?.aborted) throw new Error("更新下载已取消");
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > maxBytes) {
        throw new MacUpdateError("ERR_TOO_LARGE", "更新包体积超过安全上限");
      }
      hash.update(data);
      transferred = data.length;
      out.write(data);
      onProgress?.({ percent: 100, transferred, total: total || transferred });
    }
    await closeStream();
    return hash.digest("hex");
  } catch (error) {
    failed = true;
    out.destroy();
    throw error;
  } finally {
    if (failed) {
      try {
        fsImpl.rmSync(destPath, { force: true });
      } catch {}
    }
  }
}

function verifyFileSha256(filePath, expectedHex, { fsImpl = fs } = {}) {
  const expected = String(expectedHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  try {
    const actual = crypto
      .createHash("sha256")
      .update(fsImpl.readFileSync(filePath))
      .digest("hex");
    const a = Buffer.from(actual, "hex");
    const b = Buffer.from(expected, "hex");
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

module.exports = {
  MacUpdateError,
  SHA256SUMS_NAMES,
  MAX_ARCHIVE_BYTES,
  MAX_SHA256SUMS_BYTES,
  isSafeSingleName,
  parseSha256Sums,
  findSha256ForFile,
  resolveMacAppBundle,
  parseCodesignIdentity,
  defaultRunCommand,
  defaultReadPlist,
  defaultVerifyCodesign,
  archiveAppBundle,
  extractAppArchive,
  defaultAtomicReplace,
  verifyExtractedBundle,
  swapAppBundle,
  recoverInterruptedSwap,
  streamToFileWithSha256,
  verifyFileSha256,
};
