"use strict";
/**
 * 桌面端安全回退（docs/online-update.md §2.3）。
 *
 * 更新成功前把当前已安装的旧版本归档为回退载荷；回退只替换应用二进制，绝不触碰
 * userData / 本地数据库。载荷清单记录 SHA-256、版本、Bundle ID 与旧版本声明的数据格式
 * 读取能力；回退时：
 *   1. 用常量时间比较校验归档 SHA-256（不一致直接拒绝）；
 *   2. 解压后校验唯一 .app、Info.plist 版本/Bundle ID、codesign --verify --deep --strict
 *      与签名身份（由 mac-update.verifyExtractedBundle 完成）；
 *   3. 读当前 PGlite data-format.json，与旧版本最高可读格式比较；不兼容时 fail-closed；
 *   4. 只有显式确认后才做原子交换，交换失败保留/恢复当前应用。
 *
 * 普通退出（before-quit / installOnQuit）只安装新版本，绝不读取或交换这里的回退载荷。
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const SCHEME = "chisabot-pc-rollback/v1";
const POINTER_FILE = "pending.json";
const RELEASES_DIR = "releases";
const ARCHIVE_FILE = "payload.zip";
const ARCHIVE_NAME = "payload.zip";
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
const HEX64_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const SIGNATURE_RE = /^([0-9a-f]{8}):([A-Za-z0-9+/]{86}==)$/;

class RollbackError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "RollbackError";
    this.code = code;
    this.details = details;
  }
}

function fail(code, message, details) {
  throw new RollbackError(code, message, details);
}

function safeText(value, name, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) fail("ERR_ROLLBACK_MANIFEST", `回退清单缺少 ${name}`);
    return "";
  }
  const text = String(value).trim();
  if (/[\r\n]/.test(text) || text.length > 300) {
    fail("ERR_ROLLBACK_MANIFEST", `回退清单字段 ${name} 无效`);
  }
  if (required && !text) fail("ERR_ROLLBACK_MANIFEST", `回退清单缺少 ${name}`);
  return text;
}

function normalizeDataFormat(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 dataFormat 格式无效");
  }
  const reads = Number(value.reads);
  const writes =
    value.writes === undefined || value.writes === null
      ? null
      : Number(value.writes);
  if (!Number.isSafeInteger(reads) || reads < 1) {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 dataFormat.reads 必须是正整数");
  }
  if (writes !== null && (!Number.isSafeInteger(writes) || writes < 1)) {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 dataFormat.writes 必须是正整数");
  }
  return { reads, ...(writes !== null ? { writes } : {}) };
}

function validateManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单为空或格式无效");
  }
  if (manifest.scheme !== SCHEME) {
    fail("ERR_ROLLBACK_MANIFEST", `回退清单 scheme 不是 ${SCHEME}`);
  }
  const id = safeText(manifest.id, "id", { required: true });
  if (!SAFE_ID_RE.test(id) || id === "." || id === "..") {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 id 无效");
  }
  const version = safeText(manifest.version, "version", { required: true });
  const bundleId = safeText(manifest.bundleId, "bundleId");
  const sha256 = safeText(manifest.sha256, "sha256", {
    required: true,
  }).toLowerCase();
  if (!HEX64_RE.test(sha256))
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 sha256 不是 64 位十六进制");
  const archiveName =
    safeText(manifest.archiveName, "archiveName") || ARCHIVE_NAME;
  if (archiveName !== ARCHIVE_NAME)
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 archiveName 无效");
  const size = Number(manifest.size);
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAX_ARCHIVE_BYTES) {
    fail("ERR_ROLLBACK_MANIFEST", "回退清单 size 无效");
  }
  const createdAt =
    safeText(manifest.createdAt, "createdAt") || new Date(0).toISOString();
  const dataFormat = normalizeDataFormat(manifest.dataFormat);
  const signature = safeText(manifest.signature, "signature");
  if (signature && !SIGNATURE_RE.test(signature)) {
    fail("ERR_ROLLBACK_SIGNATURE", "回退清单签名格式无效");
  }
  return {
    scheme: SCHEME,
    id,
    version,
    bundleId,
    sha256,
    archiveName,
    size,
    createdAt,
    ...(dataFormat ? { dataFormat } : {}),
    ...(signature ? { signature } : {}),
  };
}

/** 回退清单被签名时的规范化消息；平台签名（macOS codesign）另行由 verifyExtractedBundle 校验。 */
function canonicalManifestMessage(manifest) {
  const m = validateManifest(manifest);
  const lines = [
    SCHEME,
    `id=${m.id}`,
    `version=${m.version}`,
    `bundleId=${m.bundleId}`,
    `sha256=${m.sha256}`,
    `size=${m.size}`,
    `createdAt=${m.createdAt}`,
    `dataFormatReads=${m.dataFormat?.reads ?? ""}`,
    `dataFormatWrites=${m.dataFormat?.writes ?? ""}`,
  ];
  return `${lines.join("\n")}\n`;
}

function verifyManifestSignature(
  manifest,
  keys,
  { requireSigned = false } = {},
) {
  const m = validateManifest(manifest);
  if (!m.signature) {
    if (requireSigned) fail("ERR_ROLLBACK_SIGNATURE", "回退清单缺少签名");
    return { keyId: "" };
  }
  if (!keys || typeof keys.get !== "function" || keys.size === 0) {
    fail("ERR_ROLLBACK_SIGNATURE", "没有可用的更新公钥，无法校验回退清单签名");
  }
  const match = SIGNATURE_RE.exec(m.signature);
  if (!match) fail("ERR_ROLLBACK_SIGNATURE", "回退清单签名格式无效");
  const [, keyId, signatureBase64] = match;
  const entry = keys.get(keyId);
  if (!entry?.key)
    fail(
      "ERR_ROLLBACK_SIGNATURE",
      `回退清单签名密钥 ${keyId} 不在本机公钥表里`,
    );
  const signature = Buffer.from(signatureBase64, "base64");
  if (signature.length !== 64)
    fail("ERR_ROLLBACK_SIGNATURE", "回退清单签名长度不是 64 字节");
  const message = Buffer.from(canonicalManifestMessage(m), "utf8");
  if (!crypto.verify(null, message, entry.key, signature)) {
    fail("ERR_ROLLBACK_SIGNATURE", "回退清单签名不符");
  }
  return { keyId };
}

function timingSafeHexEqual(actualHex, expectedHex) {
  const actual = String(actualHex || "")
    .trim()
    .toLowerCase();
  const expected = String(expectedHex || "")
    .trim()
    .toLowerCase();
  if (!HEX64_RE.test(actual) || !HEX64_RE.test(expected)) return false;
  const a = Buffer.from(actual, "hex");
  const b = Buffer.from(expected, "hex");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sha256FileSync(file, { fsImpl = fs, chunkSize = 1024 * 1024 } = {}) {
  if (typeof fsImpl.openSync !== "function") {
    return crypto
      .createHash("sha256")
      .update(fsImpl.readFileSync(file))
      .digest("hex");
  }
  const fd = fsImpl.openSync(file, "r");
  const hash = crypto.createHash("sha256");
  const buffer = Buffer.allocUnsafe(Math.max(1, chunkSize));
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buffer, 0, buffer.length, null);
      if (!read) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest("hex");
}

function verifyArchiveSha256({
  archivePath,
  expectedSha256,
  fsImpl = fs,
  actualSha256,
}) {
  const actual = actualSha256 || sha256FileSync(archivePath, { fsImpl });
  if (!timingSafeHexEqual(actual, expectedSha256)) {
    fail(
      "ERR_ROLLBACK_HASH",
      "回退载荷 SHA-256 与记录不一致，已拒绝替换应用。",
      { archivePath, actualSha256: actual, expectedSha256 },
    );
  }
  return actual;
}

function defaultRollbackId(now = () => new Date()) {
  const stamp = now()
    .toISOString()
    .replace(/[^0-9A-Za-z]/g, "")
    .slice(0, 14);
  return `${stamp || Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
}

function rollbackRoot(rollbackDir) {
  if (typeof rollbackDir !== "string" || !rollbackDir.trim()) {
    fail("ERR_ROLLBACK_UNSUPPORTED", "未配置回退载荷目录");
  }
  return path.resolve(rollbackDir);
}

function pointerPath(rollbackDir) {
  return path.join(rollbackRoot(rollbackDir), POINTER_FILE);
}

function releaseDirFor(rollbackDir, id) {
  return path.join(rollbackRoot(rollbackDir), RELEASES_DIR, id);
}

function archivePathFor(rollbackDir, id) {
  return path.join(releaseDirFor(rollbackDir, id), ARCHIVE_FILE);
}

function writeJsonAtomic(file, value, { fsImpl = fs } = {}) {
  const dir = path.dirname(file);
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
  const text = `${JSON.stringify(value, null, 2)}\n`;
  let fd = null;
  try {
    if (typeof fsImpl.openSync === "function") {
      fd = fsImpl.openSync(tmp, "w", 0o600);
      fsImpl.writeFileSync(fd, text, "utf8");
      if (typeof fsImpl.fsyncSync === "function") fsImpl.fsyncSync(fd);
      fsImpl.closeSync(fd);
      fd = null;
    } else {
      fsImpl.writeFileSync(tmp, text, { mode: 0o600 });
    }
    fsImpl.renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch {}
    }
    try {
      fsImpl.rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
}

function readPendingRollback({ rollbackDir, fsImpl = fs } = {}) {
  const file = pointerPath(rollbackDir);
  let raw;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    fail(
      "ERR_ROLLBACK_MANIFEST",
      `读不出待回退记录：${error?.message || error}`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    fail("ERR_ROLLBACK_MANIFEST", "待回退记录不是合法 JSON，已拒绝回退");
  }
  const manifest = validateManifest(parsed);
  const archivePath = archivePathFor(rollbackDir, manifest.id);
  let stat;
  try {
    stat = fsImpl.statSync(archivePath);
  } catch {
    fail("ERR_ROLLBACK_MISSING", "回退载荷文件已丢失，无法回退");
  }
  if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_ARCHIVE_BYTES) {
    fail("ERR_ROLLBACK_MANIFEST", "回退载荷文件大小无效");
  }
  if (stat.size !== manifest.size) {
    fail("ERR_ROLLBACK_HASH", "回退载荷大小与记录不一致，已拒绝替换应用。", {
      archivePath,
      actualSize: stat.size,
      expectedSize: manifest.size,
    });
  }
  return {
    manifest,
    releaseDir: releaseDirFor(rollbackDir, manifest.id),
    archivePath,
  };
}

/**
 * 归档旧版本但不发布指针：调用方在原子交换新版本成功后再 publish，交换失败只清理暂存目录，
 * 不会覆盖上一份仍然有效的回退载荷。
 */
function stageRollbackPayload({
  rollbackDir,
  appPath,
  version,
  bundleId = "",
  dataFormat = null,
  archiveApp,
  fsImpl = fs,
  runCommand,
  now = () => new Date(),
  id,
} = {}) {
  if (typeof appPath !== "string" || !appPath) {
    fail("ERR_ROLLBACK_ARCHIVE", "缺少当前应用路径，无法归档回退载荷");
  }
  const resolvedVersion = safeText(version, "version", { required: true });
  if (typeof archiveApp !== "function") {
    fail("ERR_ROLLBACK_ARCHIVE", "缺少归档实现");
  }
  const root = rollbackRoot(rollbackDir);
  const releaseId = safeText(id || defaultRollbackId(now), "id", {
    required: true,
  });
  if (!SAFE_ID_RE.test(releaseId))
    fail("ERR_ROLLBACK_ARCHIVE", "回退载荷 id 无效");
  const releaseDir = releaseDirFor(root, releaseId);
  const archivePath = path.join(releaseDir, ARCHIVE_FILE);
  try {
    fsImpl.mkdirSync(releaseDir, { recursive: true, mode: 0o700 });
    if (typeof fsImpl.chmodSync === "function") {
      try {
        fsImpl.chmodSync(releaseDir, 0o700);
      } catch {}
    }
    archiveApp({ appPath, archivePath, runCommand });
    const stat = fsImpl.statSync(archivePath);
    if (!stat.isFile() || stat.size <= 0) {
      fail("ERR_ROLLBACK_ARCHIVE", "归档回退载荷失败：产物为空");
    }
    if (stat.size > MAX_ARCHIVE_BYTES) {
      fail("ERR_ROLLBACK_ARCHIVE", "回退载荷超过安全上限");
    }
    const sha256 = sha256FileSync(archivePath, { fsImpl });
    const manifest = validateManifest({
      scheme: SCHEME,
      id: releaseId,
      version: resolvedVersion,
      bundleId: safeText(bundleId, "bundleId"),
      archiveName: ARCHIVE_NAME,
      sha256,
      size: stat.size,
      createdAt: now().toISOString(),
      ...(dataFormat ? { dataFormat: normalizeDataFormat(dataFormat) } : {}),
    });
    writeJsonAtomic(path.join(releaseDir, "manifest.json"), manifest, {
      fsImpl,
    });
    return { manifest, releaseDir, archivePath };
  } catch (error) {
    try {
      fsImpl.rmSync(releaseDir, { recursive: true, force: true });
    } catch {}
    if (error instanceof RollbackError) throw error;
    fail(
      "ERR_ROLLBACK_ARCHIVE",
      `归档回退载荷失败：${error?.message || error}`,
    );
  }
}

function cleanupUnreferencedReleases(
  rollbackDir,
  keepId,
  { fsImpl = fs } = {},
) {
  const root = rollbackRoot(rollbackDir);
  const releases = path.join(root, RELEASES_DIR);
  let entries;
  try {
    entries = fsImpl.readdirSync(releases, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === keepId) continue;
    if (!SAFE_ID_RE.test(entry.name)) continue;
    try {
      fsImpl.rmSync(path.join(releases, entry.name), {
        recursive: true,
        force: true,
      });
    } catch {}
  }
}

function publishRollbackPayload({ rollbackDir, manifest, fsImpl = fs } = {}) {
  const normalized = validateManifest(manifest);
  const root = rollbackRoot(rollbackDir);
  const archivePath = archivePathFor(root, normalized.id);
  let stat;
  try {
    stat = fsImpl.statSync(archivePath);
  } catch {
    fail("ERR_ROLLBACK_ARCHIVE", "回退载荷暂存文件不存在，无法发布");
  }
  if (!stat.isFile() || stat.size !== normalized.size) {
    fail("ERR_ROLLBACK_ARCHIVE", "回退载荷暂存大小与清单不一致");
  }
  verifyArchiveSha256({
    archivePath,
    expectedSha256: normalized.sha256,
    fsImpl,
  });
  writeJsonAtomic(pointerPath(root), normalized, { fsImpl });
  cleanupUnreferencedReleases(root, normalized.id, { fsImpl });
  return { manifest: normalized, archivePath };
}

function saveRollbackPayload(options = {}) {
  const staged = stageRollbackPayload(options);
  try {
    publishRollbackPayload({
      rollbackDir: options.rollbackDir,
      manifest: staged.manifest,
      fsImpl: options.fsImpl,
    });
  } catch (error) {
    discardStagedRollback({
      rollbackDir: options.rollbackDir,
      releaseDir: staged.releaseDir,
      fsImpl: options.fsImpl,
    });
    throw error;
  }
  return staged;
}

function discardStagedRollback({ rollbackDir, releaseDir, fsImpl = fs } = {}) {
  if (!rollbackDir || !releaseDir) return;
  const root = rollbackRoot(rollbackDir);
  const resolved = path.resolve(releaseDir);
  const releasesRoot = path.join(root, RELEASES_DIR) + path.sep;
  if (!resolved.startsWith(releasesRoot)) return;
  try {
    fsImpl.rmSync(resolved, { recursive: true, force: true });
  } catch {}
}

function clearPendingRollback({ rollbackDir, fsImpl = fs } = {}) {
  const root = rollbackRoot(rollbackDir);
  let keepId = "";
  try {
    keepId = validateManifest(
      JSON.parse(fsImpl.readFileSync(pointerPath(root), "utf8")),
    ).id;
  } catch {}
  try {
    fsImpl.rmSync(pointerPath(root), { force: true });
  } catch {}
  if (keepId) cleanupUnreferencedReleases(root, "", { fsImpl });
}

function readDataFormatMarker(markerPath, { fsImpl = fs } = {}) {
  if (!markerPath) return null;
  let text;
  try {
    text = fsImpl.readFileSync(markerPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    fail(
      "ERR_DATA_FORMAT",
      `无法读取当前数据格式标记，已阻止回退。请升级回当前版本或从升级前备份恢复；不要用旧版本打开数据目录：${markerPath}`,
      { markerPath },
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    fail(
      "ERR_DATA_FORMAT",
      `当前数据格式标记损坏，已阻止回退。请先备份数据目录 ${path.dirname(markerPath)}，再升级回当前版本或从升级前备份恢复。`,
      { markerPath },
    );
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    !Number.isSafeInteger(parsed.format) ||
    parsed.format < 1
  ) {
    fail(
      "ERR_DATA_FORMAT",
      `当前数据格式标记无效，已阻止回退。请先备份数据目录 ${path.dirname(markerPath)}，再升级回当前版本或从升级前备份恢复。`,
      { markerPath },
    );
  }
  return {
    format: parsed.format,
    writtenBy:
      typeof parsed.writtenBy === "string" ? parsed.writtenBy : "unknown",
    writtenAt: typeof parsed.writtenAt === "string" ? parsed.writtenAt : "",
  };
}

function parseBundledDataFormatReads(text) {
  if (typeof text !== "string" || !text) return null;
  const match = /DATA_FORMAT\s*=\s*\{[^}]{0,240}\}/.exec(text);
  if (!match) return null;
  const block = match[0];
  const readsMatch = /\breads\s*:\s*(\d+)/.exec(block);
  const writesMatch = /\bwrites\s*:\s*(\d+)/.exec(block);
  if (!readsMatch) return null;
  const reads = Number(readsMatch[1]);
  const writes = writesMatch ? Number(writesMatch[1]) : null;
  if (!Number.isSafeInteger(reads) || reads < 1) return null;
  if (writes !== null && (!Number.isSafeInteger(writes) || writes < 1))
    return null;
  return { reads, ...(writes !== null ? { writes } : {}) };
}

function readAppBundleDataFormat(appPath, { fsImpl = fs } = {}) {
  if (typeof appPath !== "string" || !appPath) return null;
  const candidates = [
    path.join(appPath, "Contents", "Resources", "local-server", "server.mjs"),
    path.join(appPath, "Resources", "local-server", "server.mjs"),
    path.join(appPath, "local-server", "server.mjs"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = parseBundledDataFormatReads(
        fsImpl.readFileSync(candidate, "utf8"),
      );
      if (parsed) return parsed;
    } catch {}
  }
  return null;
}

function checkDataFormatCompatibility({
  markerPath,
  targetReads,
  targetVersion = "",
  fsImpl = fs,
} = {}) {
  const marker = readDataFormatMarker(markerPath, { fsImpl });
  const dataDir = markerPath ? path.dirname(markerPath) : "";
  if (!marker) {
    return {
      compatible: true,
      currentFormat: null,
      targetReads: Number.isSafeInteger(targetReads) ? targetReads : null,
      reason: "",
      dataDir,
    };
  }
  const backupHint = dataDir
    ? `请先备份数据目录 ${dataDir}，再升级回能读取该格式的版本，或从升级前的备份恢复；不要用旧版本打开或写入数据。`
    : "请升级回能读取该格式的版本，或从升级前的备份恢复；不要用旧版本打开或写入数据。";
  if (!Number.isSafeInteger(targetReads) || targetReads < 1) {
    fail(
      "ERR_DATA_FORMAT_UNKNOWN",
      `无法确认旧版本 ${targetVersion || ""} 的数据格式兼容性（当前数据格式 ${marker.format}），已阻止回退。${backupHint}`.replace(
        /\s+/g,
        " ",
      ),
      { currentFormat: marker.format, targetReads: null, dataDir },
    );
  }
  if (marker.format > targetReads) {
    fail(
      "ERR_DATA_FORMAT",
      `当前数据格式为 ${marker.format}，旧版本 ${targetVersion || ""} 最多只能读取 ${targetReads}，回退会读坏数据，已阻止。${backupHint}`.replace(
        /\s+/g,
        " ",
      ),
      { currentFormat: marker.format, targetReads, dataDir },
    );
  }
  return {
    compatible: true,
    currentFormat: marker.format,
    targetReads,
    reason: "",
    dataDir,
  };
}

function inspectDataFormatCompatibility({
  markerPath,
  manifestDataFormat,
  targetVersion = "",
  fsImpl = fs,
} = {}) {
  const marker = readDataFormatMarker(markerPath, { fsImpl });
  if (!marker) {
    return {
      compatible: true,
      currentFormat: null,
      targetReads: manifestDataFormat?.reads ?? null,
      reason: "",
      dataDir: markerPath ? path.dirname(markerPath) : "",
    };
  }
  const targetReads = manifestDataFormat?.reads;
  const dataDir = markerPath ? path.dirname(markerPath) : "";
  const backupHint = dataDir
    ? `请先备份数据目录 ${dataDir}，再升级回能读取该格式的版本，或从升级前的备份恢复；不要用旧版本打开或写入数据。`
    : "请升级回能读取该格式的版本，或从升级前的备份恢复；不要用旧版本打开或写入数据。";
  if (!Number.isSafeInteger(targetReads) || targetReads < 1) {
    return {
      compatible: false,
      code: "ERR_DATA_FORMAT_UNKNOWN",
      currentFormat: marker.format,
      targetReads: null,
      reason: `无法确认旧版本 ${targetVersion || ""} 的数据格式兼容性（当前数据格式 ${marker.format}），不会执行回退。${backupHint}`,
      dataDir,
    };
  }
  if (marker.format > targetReads) {
    return {
      compatible: false,
      code: "ERR_DATA_FORMAT",
      currentFormat: marker.format,
      targetReads,
      reason: `当前数据格式为 ${marker.format}，旧版本 ${targetVersion || ""} 最多只能读取 ${targetReads}，回退会读坏数据，已阻止。${backupHint}`,
      dataDir,
    };
  }
  return {
    compatible: true,
    currentFormat: marker.format,
    targetReads,
    reason: "",
    dataDir,
  };
}

module.exports = {
  SCHEME,
  POINTER_FILE,
  RELEASES_DIR,
  ARCHIVE_FILE,
  ARCHIVE_NAME,
  MAX_ARCHIVE_BYTES,
  RollbackError,
  validateManifest,
  canonicalManifestMessage,
  verifyManifestSignature,
  timingSafeHexEqual,
  sha256FileSync,
  verifyArchiveSha256,
  defaultRollbackId,
  pointerPath,
  releaseDirFor,
  archivePathFor,
  readPendingRollback,
  stageRollbackPayload,
  publishRollbackPayload,
  saveRollbackPayload,
  discardStagedRollback,
  clearPendingRollback,
  readDataFormatMarker,
  parseBundledDataFormatReads,
  readAppBundleDataFormat,
  checkDataFormatCompatibility,
  inspectDataFormatCompatibility,
};
