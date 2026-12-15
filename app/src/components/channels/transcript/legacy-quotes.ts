import type { TranscriptItem } from "../browser-activity";
import { splitUserQuote } from "./memory-pills";
export type LegacyQuoteIndex = {
  readonly byMessageId: ReadonlyMap<string, string>;
  readonly normalizedTexts: readonly { id: string; normalized: string }[];
  readonly exactByText: ReadonlyMap<string, { id: string; pos: number }>;
};

/** 单遍空白归一化，避免渲染热路径中对同一文本反复跑正则。 */
export function normalizeQuoteWhitespace(text: string): string {
  let out = "";
  let inSpace = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isSpace =
      code === 32 ||
      code === 9 ||
      code === 10 ||
      code === 13 ||
      code === 12 ||
      code === 11 ||
      code === 160 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0x202f ||
      code === 0x205f ||
      code === 0x3000 ||
      code === 0xfeff;
    if (isSpace) {
      if (!inSpace) {
        out += " ";
        inSpace = true;
      }
    } else {
      out += text[i];
      inSpace = false;
    }
  }
  return out.endsWith(" ") ? out.slice(0, -1) : out;
}

export function normalizeQuoteNeedle(excerpt: string): string {
  const stripped = excerpt.replace(/^\[[^\]]+\]\s*/, "").trim();
  return normalizeQuoteWhitespace(stripped || excerpt);
}

export function resolveLegacyQuoteFromPrefix(
  normalizedTexts: readonly { id: string; normalized: string }[],
  exactByText: ReadonlyMap<string, { id: string; pos: number }>,
  needle: string,
): string | undefined {
  if (!needle) return undefined;
  const exact = exactByText.get(needle);
  const stopPos = exact ? exact.pos : -1;
  for (let i = normalizedTexts.length - 1; i > stopPos; i -= 1) {
    const candidate = normalizedTexts[i];
    if (
      candidate &&
      (candidate.normalized.includes(needle) ||
        needle.includes(candidate.normalized))
    ) {
      return candidate.id;
    }
  }
  return exact?.id;
}

/**
 * 每次 `items` 变更仅构建一次旧版引用索引（单遍空白归一化 + O(1) 精确命中），
 * 取代 `renderRow` 内逐行 O(N^2) 回扫。
 */
export function buildLegacyQuoteIndex(
  items: readonly TranscriptItem[],
): LegacyQuoteIndex {
  const byMessageId = new Map<string, string>();
  const normalizedTexts: { id: string; normalized: string }[] = [];
  const exactByText = new Map<string, { id: string; pos: number }>();

  for (const item of items) {
    if (item.kind !== "text") continue;
    if (item.role === "user") {
      const split = splitUserQuote(item.text);
      if (split.quote) {
        const needle = normalizeQuoteNeedle(split.quote);
        const targetId = resolveLegacyQuoteFromPrefix(
          normalizedTexts,
          exactByText,
          needle,
        );
        if (targetId) byMessageId.set(item.id, targetId);
      }
    }
    const normalized = normalizeQuoteWhitespace(item.text);
    if (normalized) {
      const pos = normalizedTexts.length;
      normalizedTexts.push({ id: item.id, normalized });
      exactByText.set(normalized, { id: item.id, pos });
    }
  }

  return { byMessageId, normalizedTexts, exactByText };
}

export function lookupLegacyQuotedMessageId(
  index: LegacyQuoteIndex,
  excerpt: string,
): string | undefined {
  const needle = normalizeQuoteNeedle(excerpt);
  return resolveLegacyQuoteFromPrefix(
    index.normalizedTexts,
    index.exactByText,
    needle,
  );
}

/** 应用内搜索（jank P3-3）搜的文字：只搜对话里的正文（人说的、机器人说的）。 */
export function findTextOf(item: TranscriptItem): string | null {
  return item.kind === "text" ? item.text : null;
}
