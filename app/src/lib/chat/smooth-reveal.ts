/**
 * 流式回复的平滑显示（2026-10-13，用户：「AI 输出的时候一段一段的往外蹦，显得非常卡顿，改成流式的流畅输出」）。
 *
 * 实测：服务器、网关、Cloudflare 都是逐事件直通的，卡顿来自模型平台本身——
 * 免费模型每 ~200ms 才吐一批字（一批 10–25 个汉字），界面原样一批一批画上去，看起来就是一段一段蹦。
 * 网络这一侧没法让上游更匀，所以在界面上把收到的字「匀速放出来」：
 *
 *  - 每帧按积压量放字：速度 = 积压 / TAU（指数追赶），积压大就快、积压小就慢，最少 MIN_CPS 字/秒；
 *  - 硬上限：任何一个字从收到到显示不超过 MAX_LAG_MS（落后太多就直接追上），所以不会越拖越慢；
 *  - 切口不落在 Markdown 记号中间（「**」「- 」「1. 」「```」等一起放出），避免一帧里先画成别的样子；
 *  - 流尾未闭合稳定化（stabilizeStreamingMarkdown）：缓冲半截代码围栏头部、半截未成行 GFM 表头分隔行与未闭合 `\[...`
 *    块级公式，待结构成型或闭合后平滑露出（纯文本缓冲，零高频模糊动效）；
 *  - 新内容不是旧内容的延续（重新生成、换了一条）就直接整段显示。
 *
 * 纯函数，不碰 DOM / React；节拍和「标签页隐藏 / 减少动态效果时立刻显示」在 use-smooth-text.ts。
 */

/** 目标揭示帧间隔（ms）：与 30Hz 流式合并窗口对齐。 */
export const REVEAL_FRAME_MS = 30;
/** 指数追赶的时间常数：突发阻塞批次下约落后这么多毫秒。 */
export const TAU_MS = 90;
/** 硬上限：收到的字最多晚这么久显示。 */
export const MAX_LAG_MS = 220;
/** 积压很少时的最低速度（字/秒），尾巴不会一个字一个字地爬。 */
export const MIN_CPS = 90;

export type RevealState = {
  /** 当前要显示到的全文。 */
  target: string;
  /** 已显示到的位置（带小数，跨帧累计）。 */
  pos: number;
  /** 实际切口（snapCut 之后），即显示 target.slice(0, cut)。 */
  cut: number;
  /** 每次收到新内容时的 [长度, 时间]，用来保证 MAX_LAG_MS。 */
  marks: Array<[number, number]>;
  /** 上一帧时间。 */
  last: number;
  /** 最近一次收到 delta 的时间（用于识别连续均匀小包直通模式）。 */
  lastReceiveAt?: number;
  /** 连续收到小增量、低间隔流式包的次数。 */
  smoothStreak?: number;
};

/** 挂载时已有的内容（历史消息、刷新后）直接整段显示，不重放打字效果。 */
export function initialReveal(text: string, now: number): RevealState {
  return {
    target: text,
    pos: text.length,
    cut: text.length,
    marks: [],
    last: now,
    lastReceiveAt: now,
    smoothStreak: 0,
  };
}

/** 收到新内容。返回新的状态（不改旧对象）。 */
export function receive(
  state: RevealState,
  text: string,
  now: number,
): RevealState {
  if (text === state.target) return state;
  if (!text.startsWith(state.target)) {
    // 不是延续（重新生成、内容被替换）：不做动画，直接整段。
    return initialReveal(text, now);
  }
  const deltaLen = text.length - state.target.length;
  const gap =
    state.lastReceiveAt !== undefined
      ? now - state.lastReceiveAt
      : Number.POSITIVE_INFINITY;
  const smoothStreak =
    deltaLen <= 8 && gap < 80 ? (state.smoothStreak ?? 0) + 1 : 0;
  // 保持 ~30Hz 匀速节拍与 90 cps 保底推进，不再因连续小包直接 0ms 透传破坏平滑度。
  const caughtUp = state.cut >= state.target.length;
  const lastMark = state.marks[state.marks.length - 1];
  const marks =
    lastMark && lastMark[1] === now
      ? [...state.marks.slice(0, -1), [text.length, now] as [number, number]]
      : [...state.marks, [text.length, now] as [number, number]];
  return {
    target: text,
    pos: Math.min(state.pos, text.length),
    cut: Math.min(state.cut, text.length),
    marks,
    // 之前已经追平：从现在开始计时，免得空闲那段时间被算成一大步。
    last: caughtUp ? now : state.last,
    lastReceiveAt: now,
    smoothStreak,
  };
}

/** 往前走一帧。 */
export function step(state: RevealState, now: number): RevealState {
  const len = state.target.length;
  if (state.cut >= len)
    return state.last === now
      ? state
      : { ...state, pos: len, last: now, marks: [] };
  const dt = Math.max(0, Math.min(now - state.last, 100));
  const backlog = len - state.pos;
  const perMs = Math.max(backlog / TAU_MS, MIN_CPS / 1000);
  let pos = Math.min(len, state.pos + perMs * dt);
  // 硬上限：MAX_LAG_MS 之前收到的内容此刻必须全部显示。
  let floor = 0;
  const marks = state.marks.filter(([l, at]) => {
    if (now - at >= MAX_LAG_MS) {
      floor = Math.max(floor, l);
      return false;
    }
    return true;
  });
  pos = Math.max(pos, floor);
  const cut = Math.max(state.cut, snapCut(state.target, Math.floor(pos)));
  return {
    target: state.target,
    pos: Math.max(pos, Math.min(cut, len)),
    cut,
    marks,
    last: now,
    lastReceiveAt: state.lastReceiveAt,
    smoothStreak: state.smoothStreak,
  };
}

/** 是否还有没放出来的字。 */
export function pending(state: RevealState): boolean {
  return state.cut < state.target.length;
}

/** Markdown 里单独出现会被画成别的样子的记号字符。 */
const SYNTAX = new Set([
  "*",
  "_",
  "~",
  "`",
  "#",
  ">",
  "-",
  "+",
  "|",
  "[",
  "]",
  "(",
  ")",
  "!",
  "\\",
  "=",
  "<",
  "&",
  ":",
  "$",
]);
/** 行首的块记号：列表、标题、引用、有序列表、代码围栏、表格行。 */
const LINE_MARKER =
  /^[ \t]*(?:[-*+>|]+|#{1,6}|\d{1,3}[.)]?|`{1,3}\w*|~{1,3})[ \t]?$/;

/**
 * 把切口挪到一个「画出来不会变样」的位置（只往后挪，最多 24 个字符）：
 *  - 不拆开代理对（emoji、生僻字）；
 *  - 行首记号（「- 」「1. 」「## 」「> 」「```ts」）连同后面第一个正文字一起放出；
 *  - 行内记号（「**」「`」「[」「](」「\[」「$$」等）连同后面紧跟的一个字一起放出。
 */
export function snapCut(text: string, cut: number): number {
  const len = text.length;
  if (cut <= 0) return 0;
  if (cut >= len) return len;
  const limit = Math.min(len, cut + 24);
  const lineStart = text.lastIndexOf("\n", cut - 1) + 1;
  let c = cut;
  // 行首记号：放到记号后面的第一个正文字。
  if (LINE_MARKER.test(text.slice(lineStart, c))) {
    while (c < limit && LINE_MARKER.test(text.slice(lineStart, c + 1))) c++;
    // 记号后再带上一个正文字（如果已经收到）。
    if (c < limit && text[c] !== "\n") c++;
  }
  // 行内记号：结尾是记号字符（或「记号+空格」）就再往后带。
  while (c < limit) {
    const prev = text.charAt(c - 1);
    if (
      SYNTAX.has(prev) ||
      (prev === " " &&
        c >= 2 &&
        SYNTAX.has(text.charAt(c - 2)) &&
        c - 1 > lineStart)
    )
      c++;
    else break;
  }
  // 不拆开代理对。
  if (c < len) {
    const code = text.charCodeAt(c - 1);
    if (code >= 0xd800 && code <= 0xdbff) c++;
  }
  return Math.min(c, len);
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const PARTIAL_FENCE_HEAD_RE = /^[ \t]{0,3}(?:`{1,2}|~{1,2})$/;
const PARTIAL_TABLE_DIVIDER_DRAFT_RE = /^[ \t]*\|?[ \t:|-]*$/;

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

function skipClosedInlineCode(text: string, start: number): number {
  let ticks = 0;
  while (start + ticks < text.length && text[start + ticks] === "`") ticks++;
  if (ticks === 0) return -1;
  let pos = start + ticks;
  while (pos < text.length) {
    if (text[pos] === "`") {
      let run = 0;
      while (pos + run < text.length && text[pos + run] === "`") run++;
      if (run === ticks) return pos + run;
      pos += run;
      continue;
    }
    pos++;
  }
  return -1;
}

function splitUnescapedTableCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return [];
  let body = trimmed;
  if (body.startsWith("|")) body = body.slice(1);
  if (body.endsWith("|") && !isEscapedAt(body, body.length - 1)) {
    body = body.slice(0, -1);
  }
  const cells: string[] = [];
  let cellStart = 0;
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "|" && !isEscapedAt(body, i)) {
      cells.push(body.slice(cellStart, i).trim());
      cellStart = i + 1;
    }
  }
  cells.push(body.slice(cellStart).trim());
  return cells;
}

function isTableHeaderRowCandidate(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|") && !trimmed.includes("|")) return false;
  const cells = splitUnescapedTableCells(trimmed);
  return cells.length >= 1 && cells.some((c) => c.length > 0);
}

function isCompleteGfmDelimiterLine(
  line: string,
  expectedCols?: number,
  requireClosingPipe = false,
): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  if (
    requireClosingPipe &&
    (!trimmed.endsWith("|") || isEscapedAt(trimmed, trimmed.length - 1))
  ) {
    return false;
  }
  const cells = splitUnescapedTableCells(trimmed);
  if (cells.length === 0) return false;
  if (expectedCols !== undefined && cells.length !== expectedCols) return false;
  return cells.every((cell) => /^:?-{1,}:?$/.test(cell));
}

function isEstablishedTableLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("|")) return false;
  return (
    (trimmed.endsWith("|") && !isEscapedAt(trimmed, trimmed.length - 1)) ||
    isCompleteGfmDelimiterLine(trimmed)
  );
}

/**
 * 在非围栏代码块、非行内反引号区域查找流尾尚未闭合的 `\[...` 块级公式起点索引。
 * 返回 `-1` 表示不存在未闭合的 `\[`。
 */
function findUnclosedBracketMathStart(source: string): number {
  let i = 0;
  let inFence: { char: "`" | "~"; len: number } | null = null;
  let openBracketMath = -1;

  while (i < source.length) {
    const atLineStart = i === 0 || source[i - 1] === "\n";
    if (atLineStart) {
      const lineEnd = source.indexOf("\n", i);
      const nextLineIdx = lineEnd === -1 ? source.length : lineEnd + 1;
      const line = source.slice(i, lineEnd === -1 ? source.length : lineEnd);
      if (!inFence) {
        const match = FENCE_OPEN_RE.exec(line);
        if (match && !(match[1]?.[0] === "`" && match[2]?.includes("`"))) {
          const fenceToken = match[1] ?? "```";
          inFence = {
            char: fenceToken[0] as "`" | "~",
            len: fenceToken.length,
          };
          i = nextLineIdx;
          continue;
        }
      } else {
        const closeRe = new RegExp(
          `^[ \\t]{0,3}${inFence.char}{${inFence.len},}[ \\t]*$`,
        );
        if (closeRe.test(line)) {
          inFence = null;
        }
        i = nextLineIdx;
        continue;
      }
    }

    if (source[i] === "`" && !isEscapedAt(source, i)) {
      const closedEnd = skipClosedInlineCode(source, i);
      if (closedEnd !== -1) {
        i = closedEnd;
        continue;
      }
      // 流尾未闭合的行内反引号：内部不按块级公式截断
      break;
    }

    if (source[i] === "\\" && !isEscapedAt(source, i)) {
      const nextChar = source[i + 1];
      if (nextChar === "[" && openBracketMath === -1) {
        openBracketMath = i;
        i += 2;
        continue;
      }
      if (nextChar === "]" && openBracketMath !== -1) {
        openBracketMath = -1;
        i += 2;
        continue;
      }
    }

    i++;
  }

  return openBracketMath;
}

function hasOddUnescapedToken(text: string, token: string): boolean {
  let odd = false;
  for (let pos = 0; pos < text.length; ) {
    const found = text.indexOf(token, pos);
    if (found < 0) break;
    if (!isEscapedAt(text, found)) odd = !odd;
    pos = found + token.length;
  }
  return odd;
}

function hideTrailingIncompleteMarker(text: string): string {
  if (/(^|[^\\])\\$/.test(text)) return text.slice(0, -1);
  if (/\\[([]$/.test(text) && !isEscapedAt(text, text.length - 2)) {
    return text.slice(0, -2);
  }
  if (text.endsWith("$$") && hasOddUnescapedToken(text, "$$")) {
    return text.slice(0, -2);
  }
  if (text.endsWith("~~") && hasOddUnescapedToken(text, "~~")) {
    return text.slice(0, -2);
  }
  const runMatch = /(`{1,3}|\*{1,3})$/.exec(text);
  if (runMatch?.[1]) {
    const before = text.slice(0, -runMatch[1].length);
    if (!before || /[\s([{\u2014\u2013-]$/.test(before)) return before;
  }
  return text;
}

/**
 * 流式渲染期未闭合语法稳定化：
 * 1. 缓冲/隐藏流尾尚未闭合的半截代码围栏头部（如 ` ``` `、` ```ts ` 或刚换行尚无代码字符的空围栏头）；
 * 2. 缓冲/隐藏流尾尚未闭合的 `\[...` 块级数学公式，待 `\]` 闭合后一次性渲染为 KaTeX Display Math；
 * 3. 缓冲/隐藏流尾半截未成行的 GFM 表头与尚未完成的分隔行，待表头分隔行成型后直接渲染完整 `<table>`；
 * 4. 清理流尾刚露头的孤立半截行内记号。
 */
export function stabilizeStreamingMarkdown(
  source: string,
  streaming = true,
): string {
  if (!streaming || !source) return source;

  const lines = source.split("\n");
  let openFence: { char: "`" | "~"; len: number; lineIndex: number } | null =
    null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (!openFence) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match && !(match[1]?.[0] === "`" && match[2]?.includes("`"))) {
        const fenceToken = match[1] ?? "```";
        openFence = {
          char: fenceToken[0] as "`" | "~",
          len: fenceToken.length,
          lineIndex: i,
        };
      }
    } else {
      const closeRe = new RegExp(
        `^[ \\t]{0,3}${openFence.char}{${openFence.len},}[ \\t]*$`,
      );
      if (closeRe.test(line)) {
        openFence = null;
      }
    }
  }

  if (openFence) {
    const body = lines.slice(openFence.lineIndex + 1).join("\n");
    if (lines.length < openFence.lineIndex + 2 || body.trim().length === 0) {
      return lines.slice(0, openFence.lineIndex).join("\n").trimEnd();
    }
    return source;
  }

  const lastIdx = lines.length - 1;
  const lastLine = lines[lastIdx] ?? "";

  if (PARTIAL_FENCE_HEAD_RE.test(lastLine)) {
    return lines.slice(0, lastIdx).join("\n").trimEnd();
  }

  const unclosedBracketMathIdx = findUnclosedBracketMathStart(source);
  if (unclosedBracketMathIdx !== -1) {
    return source.slice(0, unclosedBracketMathIdx).trimEnd();
  }

  const prevLine = lastIdx >= 1 ? (lines[lastIdx - 1] ?? "") : "";
  const prevPrevLine = lastIdx >= 2 ? (lines[lastIdx - 2] ?? "") : "";

  if (
    /^[ \t]*\|/.test(lastLine) &&
    !isEstablishedTableLine(prevLine) &&
    !isCompleteGfmDelimiterLine(prevLine)
  ) {
    return lines.slice(0, lastIdx).join("\n").trimEnd();
  }

  if (
    lastIdx >= 1 &&
    /^[ \t]*\|/.test(prevLine) &&
    isTableHeaderRowCandidate(prevLine) &&
    !isEstablishedTableLine(prevPrevLine) &&
    !isCompleteGfmDelimiterLine(prevPrevLine) &&
    PARTIAL_TABLE_DIVIDER_DRAFT_RE.test(lastLine)
  ) {
    const headerCols = splitUnescapedTableCells(prevLine).length;
    const headerClosesWithPipe = prevLine.trim().endsWith("|");
    if (
      !isCompleteGfmDelimiterLine(lastLine, headerCols, headerClosesWithPipe)
    ) {
      return lines
        .slice(0, lastIdx - 1)
        .join("\n")
        .trimEnd();
    }
  }

  return hideTrailingIncompleteMarker(source);
}

const STABILIZE_SEAL_MIN_CHUNK = 128;

function canSealStabilizeChunk(chunk: string): boolean {
  let i = 0;
  let inFence: { char: "`" | "~"; len: number } | null = null;
  let openBracketMath = false;

  while (i < chunk.length) {
    const atLineStart = i === 0 || chunk[i - 1] === "\n";
    if (atLineStart) {
      const lineEnd = chunk.indexOf("\n", i);
      const nextLineIdx = lineEnd === -1 ? chunk.length : lineEnd + 1;
      const line = chunk.slice(i, lineEnd === -1 ? chunk.length : lineEnd);
      if (!inFence) {
        const match = FENCE_OPEN_RE.exec(line);
        if (match && !(match[1]?.[0] === "`" && match[2]?.includes("`"))) {
          const fenceToken = match[1] ?? "```";
          inFence = {
            char: fenceToken[0] as "`" | "~",
            len: fenceToken.length,
          };
          i = nextLineIdx;
          continue;
        }
      } else {
        const closeRe = new RegExp(
          `^[ \\t]{0,3}${inFence.char}{${inFence.len},}[ \\t]*$`,
        );
        if (closeRe.test(line)) {
          inFence = null;
        }
        i = nextLineIdx;
        continue;
      }
    }

    if (chunk[i] === "`" && !isEscapedAt(chunk, i)) {
      const closedEnd = skipClosedInlineCode(chunk, i);
      if (closedEnd === -1) return false;
      i = closedEnd;
      continue;
    }

    if (chunk[i] === "\\" && !isEscapedAt(chunk, i)) {
      const nextChar = chunk[i + 1];
      if (nextChar === "[" && !openBracketMath) {
        openBracketMath = true;
        i += 2;
        continue;
      }
      if (nextChar === "]" && openBracketMath) {
        openBracketMath = false;
        i += 2;
        continue;
      }
    }

    i++;
  }

  if (inFence !== null || openBracketMath) return false;
  if (hasOddUnescapedToken(chunk, "$$")) return false;
  if (hasOddUnescapedToken(chunk, "~~")) return false;
  return true;
}

/**
 * 增量版 `stabilizeStreamingMarkdown`：在安全的 `\n\n` 段落边界封口已闭合前缀，
 * 后续流式帧仅扫描与稳定化未封口的尾部片段（跟踪围栏、行内反引号、`\[...\]`、`$$` 与 `~~` 状态）。
 */
export function createIncrementalStabilizer() {
  let sealedPrefix = "";
  let lastRaw = "";
  let lastOut = "";
  let hasLast = false;

  const reset = () => {
    sealedPrefix = "";
    lastRaw = "";
    lastOut = "";
    hasLast = false;
  };

  const stabilize = (source: string, streaming = true): string => {
    if (!streaming || !source) {
      reset();
      return source;
    }
    if (hasLast && source === lastRaw) {
      return lastOut;
    }
    if (sealedPrefix.length > 0 && !source.startsWith(sealedPrefix)) {
      sealedPrefix = "";
    }
    if (source.length - sealedPrefix.length >= STABILIZE_SEAL_MIN_CHUNK) {
      let searchFrom = source.length - 1;
      while (searchFrom > sealedPrefix.length + 1) {
        const boundary = source.lastIndexOf("\n\n", searchFrom);
        if (boundary <= sealedPrefix.length) break;
        const candidateEnd = boundary + 2;
        if (candidateEnd < source.length) {
          const added = source.slice(sealedPrefix.length, candidateEnd);
          if (canSealStabilizeChunk(added)) {
            sealedPrefix = source.slice(0, candidateEnd);
            break;
          }
        }
        searchFrom = boundary - 1;
      }
    }
    const tail =
      sealedPrefix.length > 0 ? source.slice(sealedPrefix.length) : source;
    const stabilizedTail = stabilizeStreamingMarkdown(tail, true);
    const out =
      sealedPrefix.length === 0
        ? stabilizedTail
        : stabilizedTail.length === 0
          ? sealedPrefix.trimEnd()
          : sealedPrefix + stabilizedTail;
    lastRaw = source;
    lastOut = out;
    hasLast = true;
    return out;
  };

  return Object.assign(stabilize, {
    reset,
    sealedLength: () => sealedPrefix.length,
  });
}
