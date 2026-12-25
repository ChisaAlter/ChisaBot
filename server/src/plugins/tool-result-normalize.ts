/**
 * Lossless normalization for tool result text before it reaches the model.
 *
 * - Strips ANSI escape sequences (terminal color/cursor control).
 * - Resolves carriage-return progress-bar overwrites (`\r` without `\n`) to the final
 *   visible line, while preserving CRLF as a normal newline.
 * - Compacts pretty-printed JSON when it saves at least 10%, skipping payloads that
 *   contain 16+ digit integers so 64-bit identifiers never lose precision.
 */

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_OSC_RE = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, "g");
const LONG_INTEGER_RE = /\d{16,}/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "");
}

export function resolveCarriageReturns(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      const last = line.lastIndexOf("\r");
      return last === -1 ? line : line.slice(last + 1);
    })
    .join("\n");
}

export function compactJsonText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  if (LONG_INTEGER_RE.test(text)) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const compacted = JSON.stringify(parsed);
    if (typeof compacted !== "string") return text;
    return compacted.length <= text.length * 0.9 ? compacted : text;
  } catch {
    return text;
  }
}

export function normalizeToolResultText(text: string): string {
  if (!text) return text;
  return compactJsonText(resolveCarriageReturns(stripAnsi(text)));
}
