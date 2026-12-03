import { tryClient } from "@/lib/client";

/**
 * 同站文件的「还在不在 / 多大」探测：一次 HEAD 拿状态码和 content-length。
 * `missing` 只对 404 成立；其它答案（含网络失败前的拒答）都不算「没了」。
 */
export async function probeRemoteFile(
  url: string,
): Promise<{ missing: boolean; size: number | null }> {
  const response = await tryClient(url, { method: "HEAD" });
  const length = Number(response.headers.get("content-length"));
  return {
    missing: response.status === 404,
    size: response.ok && Number.isFinite(length) && length > 0 ? length : null,
  };
}

/** 同站文件的大小（拿不到为 null）；用于「文件卡显示大小」的 queryFn。 */
export async function remoteFileSize(url: string): Promise<number | null> {
  const { size } = await probeRemoteFile(url);
  return size;
}

/** 文本文件的正文（预览用，大文件可能慢，不设请求超时）。失败抛带状态码的 Error。 */
export async function readFileText(url: string): Promise<string> {
  const response = await tryClient(url, { timeoutMs: 0 });
  if (!response.ok) throw new Error(String(response.status));
  return response.text();
}

/** 文件二进制（docx 预览用，可能几 MB，不设请求超时）。失败抛带状态码的 Error。 */
export async function downloadFileBlob(
  url: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const response = await tryClient(url, { signal, timeoutMs: 0 });
  if (!response.ok) throw new Error(String(response.status));
  return response.blob();
}

export class FileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`file_too_large:${maxBytes}`);
    this.name = "FileTooLargeError";
  }
}

/** 流式下载受体积上限保护的二进制文件（如 PDF 预览，超过 `maxBytes` 立即取消读取并抛 `FileTooLargeError`）。 */
export async function downloadFileBytes(
  url: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  const response = await tryClient(url, { signal, timeoutMs: 0 });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(String(response.status));
  }
  const contentType = response.headers.get("content-type") ?? "";
  const declaredLen = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FileTooLargeError(maxBytes);
  }
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > maxBytes) throw new FileTooLargeError(maxBytes);
    return { bytes, contentType };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FileTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, contentType };
}
