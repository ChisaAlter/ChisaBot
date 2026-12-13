import { fileExtensionOf } from "./workspace-files";

export type HighlightKind = "markdown" | "code" | "plain";

export type HighlightTokenKind =
  | "plain"
  | "heading"
  | "fence"
  | "inline-code"
  | "quote"
  | "link"
  | "keyword"
  | "string"
  | "number"
  | "comment";

export type HighlightToken = {
  kind: HighlightTokenKind;
  text: string;
  offset: number;
};

/** 超过该长度直接渲染纯文本，避免超大文本在主线程分词卡顿。 */
export const HIGHLIGHT_MAX_CHARS = 256 * 1024;

const MARKDOWN_EXTENSIONS = new Set(["md", "mdx"]);

const CODE_HIGHLIGHT_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "sh",
  "bash",
  "zsh",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "css",
  "scss",
  "html",
  "xml",
  "json",
  "yaml",
  "yml",
  "toml",
  "sql",
]);

export function highlightKindOfFile(path: string): HighlightKind {
  const ext = fileExtensionOf(path);
  if (MARKDOWN_EXTENSIONS.has(ext)) return "markdown";
  if (CODE_HIGHLIGHT_EXTENSIONS.has(ext)) return "code";
  return "plain";
}

function pushToken(
  out: HighlightToken[],
  kind: HighlightTokenKind,
  text: string,
  offset: number,
): void {
  if (!text) return;
  const last = out[out.length - 1];
  if (last && last.kind === kind) {
    last.text += text;
    return;
  }
  out.push({ kind, text, offset });
}

const MD_INLINE_RE = /(`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\))/g;

function tokenizeMarkdownLine(
  line: string,
  lineOffset: number,
  out: HighlightToken[],
): void {
  if (/^\s{0,3}#{1,6}\s/.test(line)) {
    pushToken(out, "heading", line, lineOffset);
    return;
  }
  if (/^\s{0,3}>\s?/.test(line)) {
    pushToken(out, "quote", line, lineOffset);
    return;
  }
  MD_INLINE_RE.lastIndex = 0;
  let cursor = 0;
  for (const match of line.matchAll(MD_INLINE_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      pushToken(out, "plain", line.slice(cursor, idx), lineOffset + cursor);
    }
    const seg = match[0];
    if (seg.startsWith("`")) {
      pushToken(out, "inline-code", seg, lineOffset + idx);
    } else {
      pushToken(out, "link", seg, lineOffset + idx);
    }
    cursor = idx + seg.length;
  }
  if (cursor < line.length) {
    pushToken(out, "plain", line.slice(cursor), lineOffset + cursor);
  }
}

function tokenizeMarkdown(text: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  const lines = text.split("\n");
  let inFence = false;
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const isFence = /^\s{0,3}(```|~~~)/.test(line);
    if (isFence) {
      pushToken(out, "fence", line, offset);
      inFence = !inFence;
    } else if (inFence) {
      pushToken(out, "inline-code", line, offset);
    } else {
      tokenizeMarkdownLine(line, offset, out);
    }
    offset += line.length;
    if (i < lines.length - 1) {
      pushToken(out, "plain", "\n", offset);
      offset += 1;
    }
  }
  return out;
}

const CODE_TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*|--[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\b(?:const|let|var|function|return|if|else|for|while|switch|case|break|continue|import|export|from|default|type|interface|class|extends|implements|async|await|try|catch|finally|throw|new|typeof|instanceof|def|lambda|pass|raise|with|as|in|not|and|or|elif|None|True|False|true|false|null|undefined|fn|pub|struct|enum|impl|match|use|mod|mut|select|from|where|join|insert|into|update|delete|create|table|index|order|group|by|limit)\b|\b\d+(?:\.\d+)?\b)/g;

function tokenizeCode(text: string): HighlightToken[] {
  const out: HighlightToken[] = [];
  CODE_TOKEN_RE.lastIndex = 0;
  let cursor = 0;
  for (const match of text.matchAll(CODE_TOKEN_RE)) {
    const idx = match.index ?? 0;
    if (idx > cursor) {
      pushToken(out, "plain", text.slice(cursor, idx), cursor);
    }
    const seg = match[0];
    if (
      seg.startsWith("//") ||
      seg.startsWith("/*") ||
      seg.startsWith("#") ||
      seg.startsWith("--")
    ) {
      pushToken(out, "comment", seg, idx);
    } else if (
      seg.startsWith('"') ||
      seg.startsWith("'") ||
      seg.startsWith("`")
    ) {
      pushToken(out, "string", seg, idx);
    } else if (/^\d/.test(seg)) {
      pushToken(out, "number", seg, idx);
    } else {
      pushToken(out, "keyword", seg, idx);
    }
    cursor = idx + seg.length;
  }
  if (cursor < text.length) {
    pushToken(out, "plain", text.slice(cursor), cursor);
  }
  return out;
}

/**
 * 纯函数词法高亮器：返回安全纯文本 token 数组（由 React 文本节点渲染，零 HTML 注入风险）。
 */
export function tokenizePreviewText(
  text: string,
  kind: HighlightKind,
): readonly HighlightToken[] {
  if (!text || kind === "plain" || text.length > HIGHLIGHT_MAX_CHARS) {
    return [{ kind: "plain", text, offset: 0 }];
  }
  return kind === "markdown" ? tokenizeMarkdown(text) : tokenizeCode(text);
}
