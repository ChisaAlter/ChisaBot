import { queryOptions } from "@tanstack/react-query";
import { tryClient } from "@/lib/client";

export const richPreviewFileKeys = {
  size: (url: string) => ["file-size", url] as const,
  textPreview: (url: string) => ["file-text-preview", url] as const,
};

export const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** 只认 .docx（老的 .doc 是二进制格式，docx-preview 读不了）。 */
export function isDocxFile(ext: string, mimeType: string | undefined): boolean {
  return ext === "docx" || mimeType === DOCX_MIME;
}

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

export function remoteFileSizeQueryOptions(url: string) {
  return queryOptions({
    queryKey: richPreviewFileKeys.size(url),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: () => remoteFileSize(url),
  });
}

export function fileTextPreviewQueryOptions(url: string) {
  return queryOptions({
    queryKey: richPreviewFileKeys.textPreview(url),
    staleTime: 5 * 60_000,
    retry: false,
    queryFn: () => readFileText(url),
  });
}

/** 二进制预览统一流式下载：支持体积上限并在超限时主动取消响应体。 */
export async function downloadFileBlob(
  url: string,
  signal?: AbortSignal,
  maxBytes = Number.POSITIVE_INFINITY,
): Promise<Blob> {
  const { bytes, contentType } = await downloadFileBytes(url, maxBytes, signal);
  return new Blob([bytes as BlobPart], { type: contentType });
}

export class FileTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`file_too_large:${maxBytes}`);
    this.name = "FileTooLargeError";
  }
}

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

const RELATIVE_BASE_ORIGIN = "https://chisabot.invalid";

/** 提取同源 `/api/chat-files/<id>` 规范根路径（忽略查询参数），拒绝外站、协议相对及非斜杠开头路径。 */
export function canonicalChatFilePath(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return "";
  }
  if (trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed, RELATIVE_BASE_ORIGIN);
      if (parsed.origin !== RELATIVE_BASE_ORIGIN) return "";
      return parsed.pathname.startsWith("/api/chat-files/")
        ? parsed.pathname
        : "";
    } catch {
      return "";
    }
  }
  if (!/^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed)) return "";
  try {
    const parsed = new URL(trimmed);
    const currentOrigin =
      typeof window !== "undefined" ? window.location?.origin : undefined;
    if (!currentOrigin || currentOrigin === "null") return "";
    if (parsed.origin !== currentOrigin) return "";
    return parsed.pathname.startsWith("/api/chat-files/")
      ? parsed.pathname
      : "";
  } catch {
    return "";
  }
}
