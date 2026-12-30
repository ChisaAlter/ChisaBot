import { tryClient } from "@/lib/client";
import { FILE_PREVIEW_TEXT_MAX_BYTES } from "@/lib/file-preview-store";
import { controlByteRatio } from "./preview-kind";

export type BoundedPreviewTextResult = {
  text: string;
  truncated: boolean;
  totalBytes: number | null;
  binary: boolean;
};

/**
 * 若字节切片停在多字节 UTF-8 字符中间，退回至最后一个完整码点边界，避免截断末尾出现乱码字符。
 */
export function trimIncompleteUtf8Tail(bytes: Uint8Array): Uint8Array {
  const len = bytes.byteLength;
  if (len === 0) return bytes;
  let back = 0;
  while (back < 4 && back < len) {
    const byte = bytes[len - 1 - back] ?? 0;
    if ((byte & 0x80) === 0) {
      return bytes;
    }
    if ((byte & 0xc0) === 0xc0) {
      const expectedLen =
        (byte & 0xf8) === 0xf0
          ? 4
          : (byte & 0xf0) === 0xe0
            ? 3
            : (byte & 0xe0) === 0xc0
              ? 2
              : 1;
      const actualLen = back + 1;
      return actualLen < expectedLen
        ? bytes.subarray(0, len - actualLen)
        : bytes;
    }
    back += 1;
  }
  return bytes;
}

/**
 * 流式读取最多 `maxBytes`（默认 384 KiB）的文本内容：超出上限时立即中止后续响应流并返回
 * `truncated: true`；按 BOM 识别 UTF-16 LE/BE，其余用 DS-Bot `controlByteRatio` 判定二进制文件。
 */
export async function fetchBoundedPreviewText(
  url: string,
  maxBytes = FILE_PREVIEW_TEXT_MAX_BYTES,
  signal?: AbortSignal,
): Promise<BoundedPreviewTextResult> {
  const response = await tryClient(url, { signal, timeoutMs: 0 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(String(response.status));
  }

  const rawContentLength = response.headers.get("content-length");
  const parsedLen =
    rawContentLength !== null && rawContentLength.trim() !== ""
      ? Number(rawContentLength)
      : Number.NaN;
  const declaredBytes =
    Number.isFinite(parsedLen) && parsedLen >= 0 ? parsedLen : null;

  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const fullBytes = new Uint8Array(await response.arrayBuffer());
    const truncated =
      fullBytes.byteLength > maxBytes ||
      (declaredBytes !== null && declaredBytes > maxBytes);
    const slice =
      fullBytes.byteLength > maxBytes
        ? trimIncompleteUtf8Tail(fullBytes.subarray(0, maxBytes))
        : fullBytes;
    return decodePreviewBytes(slice, truncated, declaredBytes ?? fullBytes.byteLength);
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let totalRead = 0;
  let exceededStream = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalRead;
      if (value.byteLength > remaining) {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          totalRead += remaining;
        }
        exceededStream = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalRead += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalRead);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const truncated =
    exceededStream || (declaredBytes !== null && declaredBytes > maxBytes);
  const cleanBytes = truncated ? trimIncompleteUtf8Tail(merged) : merged;
  return decodePreviewBytes(
    cleanBytes,
    truncated,
    declaredBytes ?? (exceededStream ? null : totalRead),
  );
}

function decodePreviewBytes(
  bytes: Uint8Array,
  truncated: boolean,
  totalBytes: number | null,
): BoundedPreviewTextResult {
  if (
    bytes.byteLength >= 2 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff))
  ) {
    const encoding = bytes[0] === 0xff ? "utf-16le" : "utf-16be";
    const bodyBytes = bytes.subarray(2);
    const evenBytes = bodyBytes.subarray(
      0,
      bodyBytes.byteLength - (bodyBytes.byteLength % 2),
    );
    return {
      text: new TextDecoder(encoding).decode(evenBytes),
      truncated,
      totalBytes,
      binary: false,
    };
  }

  if (controlByteRatio(bytes) > 0.05) {
    return { text: "", truncated, totalBytes, binary: true };
  }
  const slice =
    bytes.byteLength >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  return {
    text: new TextDecoder("utf-8").decode(slice),
    truncated,
    totalBytes,
    binary: false,
  };
}
