import { inflateRawSync } from "node:zlib";
import { CHAT_HISTORY_IMPORT_LIMITS } from "../../../shared/chat-history-import";
import { crc32 } from "../sharing/zip";

/**
 * 面向聊天记录导出（如 ChatGPT `.zip`）的纯内存安全 ZIP 提取器。
 *
 * 与 `sharing/zip.ts` 不同，ChatGPT 导出压缩包往往包含目录条目与大量图片/音频附件。
 * 本提取器：
 * - 强制限制压缩包 ≤ 25 MB，拒绝 ZIP64、分卷、加密条目、符号链接、路径穿越与重叠条目；
 * - 仅扫描中央目录并跳过目录项和非 JSON 媒体附件；
 * - 定位 `conversations.json`（根目录或单层子目录下）或压缩包中唯一的 `.json` 文件；
 * - 仅对命中的目标 JSON 条目执行有界解压（含解压字节上限、高压缩比 zip-bomb 拦截与 CRC-32 强校验）。
 */

const LOCAL_FILE_HEADER_SIG = 0x04034b50;
const CENTRAL_DIR_HEADER_SIG = 0x02014b50;
const EOCD_SIG = 0x06054b50;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const UNIX_SYMLINK_MODE = 0xa000;
const UNIX_MODE_MASK = 0xf000;

export class ChatHistoryZipError extends Error {
  constructor(
    message: string,
    readonly code:
      | "ZIP_INVALID"
      | "ZIP_TOO_LARGE"
      | "ZIP_BOMB"
      | "ZIP_SLIP"
      | "ZIP_UNSUPPORTED"
      | "ZIP_NO_JSON",
    readonly status: 400 | 413 = 400,
  ) {
    super(message);
    this.name = "ChatHistoryZipError";
  }
}

type CentralDirEntry = {
  normalizedPath: string;
  method: number;
  flags: number;
  expectedCrc: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
};

function sanitizeZipPath(rawPath: string): { path: string; isDir: boolean } {
  if (!rawPath || rawPath.length > 512) {
    throw new ChatHistoryZipError(
      "ZIP 压缩包包含非法或过长的文件路径。",
      "ZIP_SLIP",
      400,
    );
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new ChatHistoryZipError(
        "ZIP 压缩包路径包含非法控制字符。",
        "ZIP_SLIP",
        400,
      );
    }
  }
  const normalized = rawPath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.includes(":")) {
    throw new ChatHistoryZipError(
      "ZIP 压缩包包含不安全的绝对路径或盘符。",
      "ZIP_SLIP",
      400,
    );
  }
  const isDir = normalized.endsWith("/");
  const trimmed = isDir ? normalized.slice(0, -1) : normalized;
  if (!trimmed) {
    return { path: "", isDir: true };
  }
  const segments = trimmed.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new ChatHistoryZipError(
        "ZIP 压缩包存在路径穿越（..），已拒绝解析。",
        "ZIP_SLIP",
        400,
      );
    }
  }
  return { path: trimmed, isDir };
}

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 0xffff);
  for (let offset = buf.length - 22; offset >= minOffset; offset -= 1) {
    if (buf.readUInt32LE(offset) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + 22 + commentLen === buf.length) {
        return offset;
      }
    }
  }
  return -1;
}

export function isZipBuffer(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  );
}

/**
 * 从聊天记录导出 `.zip` 中安全提取核心 JSON 文件字节与路径。
 */
export function extractHistoryJsonFromZip(archiveBytes: Uint8Array | Buffer): {
  entryName: string;
  jsonBytes: Buffer;
} {
  const buf = Buffer.isBuffer(archiveBytes)
    ? archiveBytes
    : Buffer.from(archiveBytes);

  if (buf.length > CHAT_HISTORY_IMPORT_LIMITS.maxUploadBytes) {
    throw new ChatHistoryZipError(
      "上传的 ZIP 文件超出 25 MB 上限。",
      "ZIP_TOO_LARGE",
      413,
    );
  }
  if (buf.length < 22) {
    throw new ChatHistoryZipError("ZIP 文件已损坏或格式无效。", "ZIP_INVALID", 400);
  }

  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) {
    throw new ChatHistoryZipError(
      "无法识别 ZIP 文件尾（EOCD），文件可能已损坏。",
      "ZIP_INVALID",
      400,
    );
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdDiskNumber = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber !== 0 ||
    cdDiskNumber !== 0 ||
    diskEntries !== totalEntries ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new ChatHistoryZipError(
      "暂不支持分卷压缩或 ZIP64 归档，请直接上传 conversations.json。",
      "ZIP_UNSUPPORTED",
      400,
    );
  }

  if (totalEntries > CHAT_HISTORY_IMPORT_LIMITS.maxZipEntries) {
    throw new ChatHistoryZipError(
      "ZIP 压缩包包含的文件条目过多，请直接上传其中的 JSON 文件。",
      "ZIP_BOMB",
      413,
    );
  }

  if (cdOffset + cdSize > eocdOffset) {
    throw new ChatHistoryZipError(
      "ZIP 中央目录边界无效，文件可能已损坏。",
      "ZIP_INVALID",
      400,
    );
  }

  const jsonCandidates: CentralDirEntry[] = [];
  const dataRanges: Array<{ start: number; end: number }> = [];
  let cursor = cdOffset;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > cdOffset + cdSize) {
      throw new ChatHistoryZipError(
        "ZIP 中央目录头截断，文件已损坏。",
        "ZIP_INVALID",
        400,
      );
    }
    if (buf.readUInt32LE(cursor) !== CENTRAL_DIR_HEADER_SIG) {
      throw new ChatHistoryZipError(
        "ZIP 中央目录签名无效，文件已损坏。",
        "ZIP_INVALID",
        400,
      );
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const expectedCrc = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nextCursor = cursor + 46 + nameLen + extraLen + commentLen;
    if (nextCursor > cdOffset + cdSize) {
      throw new ChatHistoryZipError(
        "ZIP 条目元数据超出中央目录边界。",
        "ZIP_INVALID",
        400,
      );
    }

    if ((flags & FLAG_ENCRYPTED) !== 0) {
      throw new ChatHistoryZipError(
        "不支持加密的 ZIP 压缩包，请先在本地解压后再上传。",
        "ZIP_UNSUPPORTED",
        400,
      );
    }

    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttrs >>> 16) & UNIX_MODE_MASK;
    if (hostOs === 3 && unixMode === UNIX_SYMLINK_MODE) {
      throw new ChatHistoryZipError(
        "ZIP 压缩包包含不安全的符号链接条目，已拒绝解析。",
        "ZIP_SLIP",
        400,
      );
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new ChatHistoryZipError(
        "暂不支持 ZIP64 扩展条目，请直接上传 conversations.json。",
        "ZIP_UNSUPPORTED",
        400,
      );
    }

    const rawName = buf
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    const sanitized = sanitizeZipPath(rawName);
    cursor = nextCursor;

    if (sanitized.isDir) continue;
    // 跳过 macOS 自动生成的元数据目录
    if (
      sanitized.path.startsWith("__MACOSX/") ||
      sanitized.path.endsWith("/.DS_Store") ||
      sanitized.path === ".DS_Store"
    ) {
      continue;
    }

    // 检查本地文件头位置与压缩区间是否重叠（防 zip-bomb 重叠条目攻击）
    if (localHeaderOffset + 30 > cdOffset) {
      throw new ChatHistoryZipError(
        "ZIP 本地文件头偏移越界，文件已损坏。",
        "ZIP_INVALID",
        400,
      );
    }
    if (buf.readUInt32LE(localHeaderOffset) !== LOCAL_FILE_HEADER_SIG) {
      throw new ChatHistoryZipError(
        "ZIP 本地文件头签名无效，文件已损坏。",
        "ZIP_INVALID",
        400,
      );
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new ChatHistoryZipError(
        "ZIP 条目数据区间越界，文件已损坏。",
        "ZIP_INVALID",
        400,
      );
    }
    dataRanges.push({ start: localHeaderOffset, end: dataEnd });

    if (sanitized.path.toLowerCase().endsWith(".json")) {
      jsonCandidates.push({
        normalizedPath: sanitized.path,
        method,
        flags,
        expectedCrc,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
      });
    }
  }

  // 检测重叠条目区间
  dataRanges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < dataRanges.length; i += 1) {
    const prev = dataRanges[i - 1];
    const curr = dataRanges[i];
    if (prev && curr && curr.start < prev.end) {
      throw new ChatHistoryZipError(
        "检测到重叠的 ZIP 数据区间（疑似恶意压缩包），已拒绝解析。",
        "ZIP_BOMB",
        400,
      );
    }
  }

  // 优先匹配 conversations.json（根目录或单层文件夹下）
  const target =
    jsonCandidates.find((entry) => {
      const lower = entry.normalizedPath.toLowerCase();
      return (
        lower === "conversations.json" ||
        (lower.endsWith("/conversations.json") &&
          lower.split("/").length === 2)
      );
    }) ??
    (jsonCandidates.length === 1 ? jsonCandidates[0] : undefined);

  if (!target) {
    throw new ChatHistoryZipError(
      "ZIP 压缩包中未找到 conversations.json（或唯一可识别的 JSON 对话文件）。",
      "ZIP_NO_JSON",
      400,
    );
  }

  if (
    target.uncompressedSize > CHAT_HISTORY_IMPORT_LIMITS.maxZipUncompressedBytes
  ) {
    throw new ChatHistoryZipError(
      `解压后的 ${target.normalizedPath} 超出 ${Math.round(CHAT_HISTORY_IMPORT_LIMITS.maxZipUncompressedBytes / (1024 * 1024))} MB 安全上限。`,
      "ZIP_BOMB",
      413,
    );
  }

  if (
    target.uncompressedSize >=
      CHAT_HISTORY_IMPORT_LIMITS.zipRatioCheckMinBytes &&
    target.compressedSize > 0 &&
    target.uncompressedSize / target.compressedSize >
      CHAT_HISTORY_IMPORT_LIMITS.maxZipCompressionRatio
  ) {
    throw new ChatHistoryZipError(
      "检测到异常压缩比（疑似 zip-bomb），已拒绝解压。",
      "ZIP_BOMB",
      413,
    );
  }

  if (target.method !== METHOD_STORE && target.method !== METHOD_DEFLATE) {
    throw new ChatHistoryZipError(
      "ZIP 使用了不支持的压缩算法，请解压后直接上传 JSON 文件。",
      "ZIP_UNSUPPORTED",
      400,
    );
  }

  const localFlags = buf.readUInt16LE(target.localHeaderOffset + 6);
  const localMethod = buf.readUInt16LE(target.localHeaderOffset + 8);
  const localNameLen = buf.readUInt16LE(target.localHeaderOffset + 26);
  const localExtraLen = buf.readUInt16LE(target.localHeaderOffset + 28);
  const hasDataDescriptor =
    (target.flags & FLAG_DATA_DESCRIPTOR) !== 0 ||
    (localFlags & FLAG_DATA_DESCRIPTOR) !== 0;

  if (localMethod !== target.method) {
    throw new ChatHistoryZipError(
      "ZIP 本地头与中央目录头不一致，文件已损坏。",
      "ZIP_INVALID",
      400,
    );
  }
  if (!hasDataDescriptor) {
    const localCompressed = buf.readUInt32LE(target.localHeaderOffset + 18);
    const localUncompressed = buf.readUInt32LE(target.localHeaderOffset + 22);
    if (
      localCompressed !== target.compressedSize ||
      localUncompressed !== target.uncompressedSize
    ) {
      throw new ChatHistoryZipError(
        "ZIP 文件头长度校验失败，文件可能已损坏。",
        "ZIP_INVALID",
        400,
      );
    }
  }

  const payloadStart =
    target.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const payload = buf.subarray(
    payloadStart,
    payloadStart + target.compressedSize,
  );

  let inflated: Buffer;
  if (target.method === METHOD_STORE) {
    inflated = Buffer.from(payload);
  } else {
    try {
      inflated = inflateRawSync(payload, {
        maxOutputLength: CHAT_HISTORY_IMPORT_LIMITS.maxZipUncompressedBytes,
      });
    } catch {
      throw new ChatHistoryZipError(
        "ZIP 内容解压失败或超出安全体积上限，文件可能已损坏。",
        "ZIP_BOMB",
        400,
      );
    }
  }

  if (inflated.length !== target.uncompressedSize) {
    throw new ChatHistoryZipError(
      "ZIP 解压长度与文件头声明不符，文件可能已损坏。",
      "ZIP_INVALID",
      400,
    );
  }
  if (crc32(inflated) !== target.expectedCrc) {
    throw new ChatHistoryZipError(
      "ZIP 文件 CRC-32 校验失败，文件已损坏。",
      "ZIP_INVALID",
      400,
    );
  }

  return {
    entryName: target.normalizedPath,
    jsonBytes: inflated,
  };
}
