/*
 * Adapted in part from DS-Bot (Apache-2.0), Copyright 2026 Fei2411 and the DS Bot contributors:
 * - ds-bot/src/host/workspace-panel.js (CODE_LANGUAGES, resolveCodeLanguage, MARKDOWN_EXTS,
 *   HTML_EXTS and the classifyExtractedBuffer format decision flow)
 * - ds-bot/src/host/preview-archive.js (controlByteRatio binary content heuristic, Uint8Array port)
 * Source: https://github.com/Fei-Craft/DS-Bot/tree/c6720a193d72dcb337ec4756d743bedc050b4081
 * License: https://www.apache.org/licenses/LICENSE-2.0
 */

import { parseWorkspaceDownloadUrl } from "@/lib/chat/workspace-links";
import { extensionOf } from "./extract";
import { isDocxFile } from "./files";

export type FilePreviewKind =
  | "pdf"
  | "docx"
  | "image"
  | "html"
  | "markdown"
  | "code"
  | "text";

export type ReaderBodyMode = "plain" | "markdown" | "code";

export type PreviewSurface = "reader-dialog" | "side-drawer";

export interface PreviewClassification {
  name: string;
  ext: string;
  kind: FilePreviewKind;
  surface: PreviewSurface;
  bodyMode: ReaderBodyMode | null;
}

export type ReaderFileKind = "text" | "markdown" | "code";

export const READER_FILE_KINDS: readonly ReaderFileKind[] = [
  "text",
  "markdown",
  "code",
];

const RELATIVE_BASE_ORIGIN = "https://chisabot.invalid";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);
const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const HTML_EXTS = new Set(["html", "htm"]);

/** 明确代码后缀 → 高亮/语言标识；纯配置与表格后缀（ini/env/csv 等）留在纯文本阅读器。 */
const CODE_LANGUAGES = new Map<string, string>([
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["jsx", "jsx"],
  ["ts", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["tsx", "tsx"],
  ["json", "json"],
  ["jsonc", "json"],
  ["jsonl", "json"],
  ["ndjson", "json"],
  ["css", "css"],
  ["scss", "scss"],
  ["sass", "css"],
  ["less", "css"],
  ["yml", "yaml"],
  ["yaml", "yaml"],
  ["toml", "toml"],
  ["xml", "xml"],
  ["vue", "xml"],
  ["svelte", "xml"],
  ["py", "python"],
  ["pyi", "python"],
  ["pyw", "python"],
  ["rb", "ruby"],
  ["go", "go"],
  ["rs", "rust"],
  ["java", "java"],
  ["kt", "kotlin"],
  ["kts", "kotlin"],
  ["swift", "swift"],
  ["dart", "dart"],
  ["c", "c"],
  ["h", "c"],
  ["cpp", "cpp"],
  ["cc", "cpp"],
  ["cxx", "cpp"],
  ["hpp", "cpp"],
  ["cs", "csharp"],
  ["php", "php"],
  ["sh", "bash"],
  ["zsh", "bash"],
  ["bash", "bash"],
  ["fish", "bash"],
  ["ksh", "bash"],
  ["ps1", "powershell"],
  ["sql", "sql"],
  ["graphql", "graphql"],
  ["lua", "lua"],
  ["r", "r"],
  ["pl", "perl"],
  ["scala", "scala"],
  ["ex", "elixir"],
  ["exs", "elixir"],
  ["erl", "erlang"],
  ["hs", "haskell"],
  ["clj", "clojure"],
  ["groovy", "groovy"],
  ["nix", "nix"],
  ["proto", "protobuf"],
]);

const PLAIN_TEXT_EXTS = new Set([
  "txt",
  "text",
  "log",
  "csv",
  "tsv",
  "ini",
  "conf",
  "env",
  "rst",
]);

const CODE_MIMES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/typescript",
]);

function decodeLastSegment(url: string): string {
  const clean = url.split("#")[0]?.split("?")[0] ?? "";
  const raw = clean.split("/").pop() ?? "";
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isSameOriginPreviewUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed, RELATIVE_BASE_ORIGIN);
      return parsed.origin === RELATIVE_BASE_ORIGIN;
    } catch {
      return false;
    }
  }
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const currentOrigin =
      typeof window !== "undefined" ? window.location?.origin : undefined;
    return Boolean(
      currentOrigin &&
        currentOrigin !== "null" &&
        parsed.origin === currentOrigin,
    );
  } catch {
    return false;
  }
}

export function toSameOriginRelativeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const currentOrigin =
        typeof window !== "undefined" ? window.location?.origin : undefined;
      if (
        currentOrigin &&
        currentOrigin !== "null" &&
        parsed.origin === currentOrigin
      ) {
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // 保留原值
    }
  }
  return trimmed;
}

function isCodePreviewFile(ext: string, mime: string): boolean {
  if (PLAIN_TEXT_EXTS.has(ext) || MARKDOWN_EXTS.has(ext) || HTML_EXTS.has(ext)) {
    return false;
  }
  if (CODE_LANGUAGES.has(ext)) return true;
  return !ext && (CODE_MIMES.has(mime) || mime === "text/javascript");
}

export function isTextReaderKind(
  kind: FilePreviewKind,
): kind is ReaderFileKind {
  return kind === "text" || kind === "markdown" || kind === "code";
}

export function classifyPreviewFormat(input: {
  name?: string | undefined;
  url?: string | undefined;
  mimeType?: string | undefined;
}): { kind: FilePreviewKind; ext: string } | null {
  const url = input.url?.trim() ?? "";
  const ws = url ? parseWorkspaceDownloadUrl(url) : null;
  const resolvedName =
    input.name?.trim() || ws?.fileName || decodeLastSegment(url) || "未命名文件";
  const ext = extensionOf(resolvedName);
  const mime = input.mimeType?.trim().toLowerCase().split(";")[0]?.trim() ?? "";

  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", ext: ext || "pdf" };
  }
  if (isDocxFile(ext, mime || undefined)) {
    return { kind: "docx", ext: ext || "docx" };
  }
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime) || IMAGE_EXTS.has(ext)) {
    return { kind: "image", ext };
  }
  if (MARKDOWN_EXTS.has(ext) || mime === "text/markdown") {
    return { kind: "markdown", ext: ext || "md" };
  }
  if (HTML_EXTS.has(ext) || mime === "text/html") {
    return { kind: "html", ext: ext || "html" };
  }
  if (isCodePreviewFile(ext, mime)) {
    return { kind: "code", ext };
  }
  if (PLAIN_TEXT_EXTS.has(ext) || mime.startsWith("text/")) {
    return { kind: "text", ext };
  }
  return null;
}

export function classifyFilePreview(input: {
  name?: string | undefined;
  url?: string | undefined;
  mimeType?: string | undefined;
}): PreviewClassification | null {
  const url = input.url?.trim() ?? "";
  const ws = url ? parseWorkspaceDownloadUrl(url) : null;
  const name =
    input.name?.trim() || ws?.fileName || decodeLastSegment(url) || "未命名文件";
  const detected = classifyPreviewFormat({ name, url, mimeType: input.mimeType });
  if (!detected) return null;

  if (isTextReaderKind(detected.kind)) {
    const bodyMode: ReaderBodyMode =
      detected.kind === "markdown"
        ? "markdown"
        : detected.kind === "code"
          ? "code"
          : "plain";
    return {
      name,
      ext: detected.ext,
      kind: detected.kind,
      surface: "reader-dialog",
      bodyMode,
    };
  }
  return {
    name,
    ext: detected.ext,
    kind: detected.kind,
    surface: "side-drawer",
    bodyMode: null,
  };
}

export function detectFilePreviewKind(input: {
  name?: string | undefined;
  url: string;
  mimeType?: string | undefined;
}): { kind: FilePreviewKind; ext: string; name: string } | null {
  if (!isSameOriginPreviewUrl(input.url)) return null;
  const classification = classifyFilePreview(input);
  if (!classification) return null;
  return {
    kind: classification.kind,
    ext: classification.ext,
    name: classification.name,
  };
}

export function controlByteRatio(bytes: Uint8Array): number {
  const len = Math.min(bytes.length, 8192);
  if (len === 0) return 0;
  let bad = 0;
  for (let i = 0; i < len; i += 1) {
    const b = bytes[i] ?? 0;
    if (b === 0) return 1;
    if (
      b < 0x20 &&
      b !== 0x09 &&
      b !== 0x0a &&
      b !== 0x0b &&
      b !== 0x0c &&
      b !== 0x0d &&
      b !== 0x1b
    ) {
      bad += 1;
    }
  }
  return bad / len;
}

export function isBinaryPreviewText(text: string): boolean {
  const sample = text.slice(0, 8192);
  if (sample.includes("\u0000")) return true;
  let bad = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const code = sample.charCodeAt(i);
    if (code < 32 && code !== 9 && code !== 10 && code !== 11 && code !== 12 && code !== 13 && code !== 27) {
      bad += 1;
    }
  }
  return sample.length > 0 && bad / sample.length > 0.05;
}
