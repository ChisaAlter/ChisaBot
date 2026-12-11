function maskSpanWithSpaces(chars: string[], start: number, end: number): void {
  for (let index = start; index < end; index++) {
    if (chars[index] !== "\n" && chars[index] !== "\r") {
      chars[index] = " ";
    }
  }
}

const FENCE_CLOSE_RE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
const FENCE_OPEN_TICK_RE = /^[ \t]*(`{3,})([^`]*)$/;
const FENCE_OPEN_TILDE_RE = /^[ \t]*(~{3,})(.*)$/;
const BLOCKQUOTE_LINE_RE = /^[ \t]*>/;
const BLANK_LINE_RE = /^[ \t]*\r?\n/;
const URL_SPAN_RE = /https?:\/\/[^\s<>"'`()[\]{}]+/gi;
const PATH_SPAN_PATTERNS = [
  /(?:[^\s"'`<>()[\]{}]*[\\/])+[@＠][^\s"'`<>()[\]{}]*/gu,
  /(?<![\p{L}\p{N}_./\\-])[@＠][\p{L}\p{N}._-]+(?:[\\/][^\s"'`<>()[\]{}]+)+/gu,
] as const;
const MENTION_ESCAPE_RE = /[.*+?^${}()|[\]\\]/g;

export const MENTION_REGEX_CACHE_MAX = 500;
const mentionRegexCache = new Map<string, RegExp>();

export interface MentionableBot {
  name: string;
}

export interface GroupMentionHit<T extends MentionableBot = MentionableBot> {
  bot: T;
  start: number;
  end: number;
  length: number;
  rosterIndex: number;
}

/**
 * Return a cached global Unicode case-insensitive boundary-aware `RegExp` for a
 * normalized bot name (`@Name` / `＠Name`), clearing the cache once it reaches
 * `MENTION_REGEX_CACHE_MAX` entries.
 */
export function getMentionRegex(normalizedName: string): RegExp {
  let pattern = mentionRegexCache.get(normalizedName);
  if (!pattern) {
    const escaped = normalizedName.replace(MENTION_ESCAPE_RE, "\\$&");
    pattern = new RegExp(
      `(?<![\\p{L}\\p{N}_])[@＠]${escaped}(?![\\p{L}\\p{N}_])`,
      "giu",
    );
    if (mentionRegexCache.size >= MENTION_REGEX_CACHE_MAX) {
      mentionRegexCache.clear();
    }
    mentionRegexCache.set(normalizedName, pattern);
  }
  pattern.lastIndex = 0;
  return pattern;
}

/**
 * Mask non-prose spans (fenced code blocks including unclosed fences, blockquotes,
 * inline code spans, Markdown link targets, absolute URLs, and path fragments
 * containing `@`/`＠`) with equal-length spaces before `@mention` extraction.
 */
export function maskNonProseMentions(text: string): string {
  let chars: string[] | null = null;
  let dirty = false;
  const maskSpan = (start: number, end: number): void => {
    if (start >= end) return;
    chars ??= text.split("");
    maskSpanWithSpaces(chars, start, end);
    dirty = true;
  };
  const syncCurrent = (prev: string): string => {
    if (!dirty || !chars) return prev;
    dirty = false;
    return chars.join("");
  };

  if (text.includes("```") || text.includes("~~~") || text.includes(">")) {
    let offset = 0;
    let fence: { char: "`" | "~"; length: number } | null = null;
    const textLen = text.length;
    while (offset <= textLen) {
      const nl = text.indexOf("\n", offset);
      const lineEnd = nl === -1 ? textLen : nl;
      const line = text.slice(offset, lineEnd);
      const stripped = line.endsWith("\r") ? line.slice(0, -1) : line;
      if (fence) {
        maskSpan(offset, lineEnd);
        const closeMatch = stripped.match(FENCE_CLOSE_RE);
        const closeRun = closeMatch?.[1];
        if (
          closeRun &&
          closeRun[0] === fence.char &&
          closeRun.length >= fence.length
        ) {
          fence = null;
        }
      } else {
        const openTick = stripped.match(FENCE_OPEN_TICK_RE);
        const openTilde = stripped.match(FENCE_OPEN_TILDE_RE);
        const tickRun = openTick?.[1];
        const tildeRun = openTilde?.[1];
        if (tickRun) {
          fence = { char: "`", length: tickRun.length };
          maskSpan(offset, lineEnd);
        } else if (tildeRun) {
          fence = { char: "~", length: tildeRun.length };
          maskSpan(offset, lineEnd);
        } else if (BLOCKQUOTE_LINE_RE.test(stripped)) {
          maskSpan(offset, lineEnd);
        }
      }
      if (nl === -1) break;
      offset = nl + 1;
    }
  }

  let current = syncCurrent(text);
  if (current.includes("`")) {
    let pos = 0;
    while (pos < current.length) {
      if (current[pos] !== "`") {
        pos += 1;
        continue;
      }
      let runEnd = pos + 1;
      while (runEnd < current.length && current[runEnd] === "`") runEnd += 1;
      const tickCount = runEnd - pos;
      let scan = runEnd;
      let closeEnd = -1;
      while (scan < current.length) {
        if (current[scan] !== "`") {
          scan += 1;
          continue;
        }
        let scanEnd = scan + 1;
        while (scanEnd < current.length && current[scanEnd] === "`")
          scanEnd += 1;
        if (scanEnd - scan === tickCount) {
          closeEnd = scanEnd;
          break;
        }
        scan = scanEnd;
      }
      if (closeEnd !== -1) {
        maskSpan(pos, closeEnd);
        pos = closeEnd;
      } else {
        pos = runEnd;
      }
    }
    current = syncCurrent(current);
  }

  if (current.includes("](")) {
    let pos = 0;
    while (pos < current.length - 1) {
      const start = current.indexOf("](", pos);
      if (start === -1) break;
      let scan = start + 2;
      let depth = 1;
      let closed = false;
      while (scan < current.length) {
        const ch = current[scan];
        if (ch === "\\" && scan + 1 < current.length) {
          scan += 2;
          continue;
        }
        if (ch === "\n") {
          const rest = current.slice(scan + 1);
          if (BLANK_LINE_RE.test(rest)) break;
        }
        if (ch === "(") depth += 1;
        else if (ch === ")") {
          depth -= 1;
          if (depth === 0) {
            scan += 1;
            closed = true;
            break;
          }
        }
        scan += 1;
      }
      if (closed) {
        maskSpan(start, scan);
        pos = scan;
      } else {
        pos = start + 2;
      }
    }
    current = syncCurrent(current);
  }

  if (current.includes("://")) {
    URL_SPAN_RE.lastIndex = 0;
    let urlMatch = URL_SPAN_RE.exec(current);
    while (urlMatch !== null) {
      maskSpan(urlMatch.index, urlMatch.index + urlMatch[0].length);
      urlMatch = URL_SPAN_RE.exec(current);
    }
    URL_SPAN_RE.lastIndex = 0;
    current = syncCurrent(current);
  }

  if (current.includes("/") || current.includes("\\")) {
    for (let i = 0; i < PATH_SPAN_PATTERNS.length; i++) {
      const pattern = PATH_SPAN_PATTERNS[i];
      if (!pattern) continue;
      pattern.lastIndex = 0;
      let pathMatch = pattern.exec(current);
      while (pathMatch !== null) {
        maskSpan(pathMatch.index, pathMatch.index + pathMatch[0].length);
        pathMatch = pattern.exec(current);
      }
      pattern.lastIndex = 0;
    }
    current = syncCurrent(current);
  }

  return current;
}

/**
 * Find all boundary-matched prose `@Name` / `＠Name` mention hits for a generic
 * bot roster after NFC normalization, early `@`/`＠` guards, and non-prose masking.
 */
export function findGroupMentionHits<T extends MentionableBot>(
  text: string,
  roster: readonly T[],
): GroupMentionHit<T>[] {
  if (roster.length === 0) return [];
  if (!text.includes("@") && !text.includes("＠")) return [];
  const prose = maskNonProseMentions(text.normalize("NFC"));
  if (!prose.includes("@") && !prose.includes("＠")) return [];

  const hits: GroupMentionHit<T>[] = [];
  for (let rosterIndex = 0; rosterIndex < roster.length; rosterIndex++) {
    const bot = roster[rosterIndex];
    if (!bot) continue;
    const normalizedName = bot.name.normalize("NFC").trim();
    if (!normalizedName) continue;
    const pattern = getMentionRegex(normalizedName);
    pattern.lastIndex = 0;
    let match = pattern.exec(prose);
    while (match !== null) {
      const start = match.index;
      const length = match[0].length;
      hits.push({
        bot,
        start,
        end: start + length,
        length,
        rosterIndex,
      });
      match = pattern.exec(prose);
    }
    pattern.lastIndex = 0;
  }
  return hits;
}
