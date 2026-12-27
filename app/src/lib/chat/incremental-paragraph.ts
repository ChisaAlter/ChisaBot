/**
 * 流式长段落的增量切分器。
 *
 * Streamdown 以「块」为单位缓存解析结果，但一个没有空行的长段落（或很长的单个列表项/表格之外的连续正文）
 * 始终是同一块：每帧都把整段 Markdown 重新交给 unified 解析，长度越长每帧越慢，整段流式下来是 O(N²)。
 * 这里在**不改变 Markdown 语义**的前提下，把长段落切成若干已封口的片段：只有最后一个片段还在变长，
 * 前面片段的内容永不变化，渲染层就能按片段缓存 React 子树，每帧只为尾部付解析/渲染成本。
 *
 * 切点必须保证「单独解析前缀 + 单独解析后缀」与「整段解析」逐节点等价：
 *  - 只处理普通段落（首行不是标题/列表/引用/围栏/表格/公式/HTML/指令块，且没有空行与 setext 下划线）；
 *  - 切点只落在空白之后或 CJK 句末标点之后，空白作为独立分隔文本留在两段之间（Markdown 会剥掉块首尾空白，
 *    若把空格塞进任一切片的边缘，空格会消失）；
 *  - 切点处所有行内构造都处于闭合状态：代码跨度、$ / $$ 数学、链接/图片目标、HTML 标签、实体、\\ 转义、
 *    * / _ / ~ 强调标记；遇到无法可靠判断的构造（***、~~~ 等）本段直接放弃增量，回退整段解析；
 *  - 不在换行处切分，后缀永远从行中间开始，不会把普通行变成标题/列表/围栏等块级语法；
 *  - 后缀首字符还必须不是「在新文档行首会被认成块级语法」的记号（否则单独解析会变成标题/列表/表格等）。
 *
 * 纯函数状态机，不依赖 React / DOM，便于对切点安全性做穷举式测试。
 */

export const INCREMENTAL_PARAGRAPH_MIN_CHUNK = 200;
const MAX_INLINE_TAG_LOOKAHEAD = 120;
const MAX_ENTITY_LOOKAHEAD = 16;

const BLOCK_START_RE =
  /^(?: {0,3}(?:#{1,6}(?:[ \t]|$)|>|[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$)|`{3,}|~{3,}|\||\$\$|\\\[|<|:::)|\s*\[[^\]]+\]:)/;
const SETEXT_UNDERLINE_RE = /^ {0,3}(?:=+|-+)[ \t]*$/;
const LIST_ITEM_LINE_RE = /^ {0,3}(?:[-*+](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/;

type ChunkScanState = {
  escape: boolean;
  codeTicks: number;
  dollarMode: 0 | 1 | 2;
  bracketDepth: number;
  linkParenDepth: number;
  linkQuote: string | null;
  emStar: boolean;
  strongStar: boolean;
  emUnder: boolean;
  strongUnder: boolean;
  strike: boolean;
  unsafe: boolean;
};

function freshScanState(): ChunkScanState {
  return {
    escape: false,
    codeTicks: 0,
    dollarMode: 0,
    bracketDepth: 0,
    linkParenDepth: 0,
    linkQuote: null,
    emStar: false,
    strongStar: false,
    emUnder: false,
    strongUnder: false,
    strike: false,
    unsafe: false,
  };
}

export type ParagraphChunkResult = {
  chunks: string[];
  /** separators[i] 是 chunk[i] 与下一段（chunks[i+1] 或 tail）之间的原始空白文本。 */
  separators: string[];
  tail: string;
  sealedLength: number;
};

export type ParagraphChunkState = {
  text: string;
  /** 当前未封口片段内容在 text 中的起始下标。 */
  chunkStart: number;
  /** 已扫描到 text 的下标。 */
  pos: number;
  chunks: string[];
  separators: string[];
  scan: ChunkScanState;
  result: ParagraphChunkResult | null;
};

export function createParagraphChunkState(): ParagraphChunkState {
  return {
    text: "",
    chunkStart: 0,
    pos: 0,
    chunks: [],
    separators: [],
    scan: freshScanState(),
    result: null,
  };
}

function resetChunkState(state: ParagraphChunkState, text: string): void {
  state.text = text;
  state.chunkStart = 0;
  state.pos = 0;
  state.chunks = [];
  state.separators = [];
  state.scan = freshScanState();
  state.result = null;
}

/**
 * 判断一段 Markdown 是否适合做行内增量切分：必须是单一普通段落。
 * 块级结构、空行、CRLF、引用定义、脚注、HTML 块、指令块一律回退到整块解析。
 */
export function isIncrementalParagraphShape(content: string): boolean {
  if (!content) return false;
  if (
    content.includes("\r") ||
    content.includes(":::") ||
    content.includes("<!--")
  ) {
    return false;
  }
  if (/\n[ \t]*\n/.test(content)) return false;
  const trimmedStart = content.replace(/^\s+/, "");
  if (!trimmedStart) return false;
  if (trimmedStart.startsWith("**") || trimmedStart.startsWith("__")) {
    return false;
  }
  if (content.includes("[^")) return false;
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (i === 0) {
      if (BLOCK_START_RE.test(line)) return false;
      continue;
    }
    if (SETEXT_UNDERLINE_RE.test(line)) return false;
    // 段落块内后续行通常只是软换行；若出现顶格块级记号（列表 / 标题 / 围栏 / 表格 / 引用）说明不是普通段落。
    if (BLOCK_START_RE.test(line) || LIST_ITEM_LINE_RE.test(line)) return false;
  }
  return true;
}

/**
 * 片段从行首开始单独解析时，首个字符不能触发块级语法（列表 / 标题 / 引用 / 围栏 / 表格 / 公式 / HTML /
 * 链接定义 / 分隔线 / 指令块）。否则同样一段文字在整段里是普通内联文本，切成独立片段后会变成另一块。
 */
function startsBlockSyntaxAt(text: string, index: number): boolean {
  const rest = text.slice(index);
  if (!rest) return false;
  const first = rest[0] ?? "";
  if (first === "#" || first === ">" || first === "|") return true;
  if (first === "`") return rest.startsWith("```");
  if (first === "~") return rest.startsWith("~~~");
  if (first === "$") return rest.startsWith("$$");
  if (first === ":") return rest.startsWith(":::");
  if (first === "<") return true;
  if (first === "\\") return rest.startsWith("\\[");
  if (first === "-" || first === "+" || first === "*") {
    if (/^[-*+][ \t]/.test(rest)) return true;
    if (/^(?:[-*_][ \t]*){3,}(?:\n|$)/.test(rest)) return true;
  }
  if (first === "_") return /^(?:_[ \t]*){3,}(?:\n|$)/.test(rest);
  if (first === "=") return /^=+[ \t]*(?:\n|$)/.test(rest);
  if (first === "[") {
    const close = rest.indexOf("]:");
    if (close > 0 && close < 80 && !rest.slice(0, close).includes("\n")) {
      return true;
    }
  }
  if (first >= "0" && first <= "9") return /^\d{1,9}[.)][ \t]/.test(rest);
  return false;
}

function isClosed(scan: ChunkScanState): boolean {
  return (
    !scan.escape &&
    scan.codeTicks === 0 &&
    scan.dollarMode === 0 &&
    scan.bracketDepth === 0 &&
    scan.linkParenDepth === 0 &&
    scan.linkQuote === null &&
    !scan.emStar &&
    !scan.strongStar &&
    !scan.emUnder &&
    !scan.strongUnder &&
    !scan.strike &&
    !scan.unsafe
  );
}

function runLength(text: string, index: number, char: string): number {
  let len = 0;
  while (text[index + len] === char) len += 1;
  return len;
}

function isSpaceTab(ch: string | undefined): boolean {
  return ch === " " || ch === "\t";
}

function isCjkSentenceEnd(ch: string | undefined): boolean {
  return ch === "。" || ch === "！" || ch === "？" || ch === "；";
}

function isAsciiSentenceEnd(ch: string | undefined): boolean {
  return ch === "." || ch === "!" || ch === "?" || ch === ";" || ch === ":";
}

function findTagEnd(text: string, from: number): number {
  let quote: string | null = null;
  const limit = Math.min(text.length, from + MAX_INLINE_TAG_LOOKAHEAD);
  for (let i = from; i < limit; i += 1) {
    const ch = text[i];
    if (ch === "\n") return -1;
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ">") return i + 1;
  }
  return -1;
}

function findEntityEnd(text: string, from: number): number {
  const limit = Math.min(text.length, from + MAX_ENTITY_LOOKAHEAD);
  for (let i = from; i < limit; i += 1) {
    const ch = text[i];
    if (ch === ";") return i + 1;
    if (ch === undefined || /[\s<>&]/.test(ch)) return -1;
  }
  return -1;
}

/**
 * 在已有状态上扫描新增文本；只有确定安全的切点才会封口一个片段。
 * 返回同一个 state（原地推进），`state.result` 是当前完整切分结果。
 */
export function splitIncrementalParagraph(
  text: string,
  state: ParagraphChunkState,
): ParagraphChunkResult {
  if (!state.text || !text.startsWith(state.text)) {
    resetChunkState(state, text);
  }
  if (state.result && state.text === text) {
    return state.result;
  }
  state.text = text;
  const length = text.length;
  let pos = state.pos;

  const sealAt = (contentEnd: number, nextStart: number) => {
    state.chunks.push(text.slice(state.chunkStart, contentEnd));
    state.separators.push(text.slice(contentEnd, nextStart));
    state.chunkStart = nextStart;
    state.scan = freshScanState();
    state.result = null;
  };

  while (pos < length) {
    const current = state.scan;
    if (current.escape) {
      current.escape = false;
      pos += 1;
      continue;
    }
    const ch = text[pos] ?? "";

    // 空白：一次性吃掉整段空格/制表符，切点放在空白之前，空白作为分隔文本单独保留。
    if (isSpaceTab(ch)) {
      const wsStart = pos;
      let end = pos;
      while (end < length && isSpaceTab(text[end])) end += 1;
      if (end === length) break;
      const next = text[end];
      if (next === "\n" || next === "\r") {
        pos = end;
        continue;
      }
      pos = end;
      const contentEnd = wsStart - state.chunkStart;
      if (
        contentEnd >= INCREMENTAL_PARAGRAPH_MIN_CHUNK &&
        isClosed(current) &&
        !startsBlockSyntaxAt(text, end)
      ) {
        sealAt(wsStart, end);
      }
      continue;
    }

    if (ch === "`") {
      const len = runLength(text, pos, "`");
      if (pos + len === length) break;
      if (current.codeTicks === 0) current.codeTicks = len;
      else if (current.codeTicks === len) current.codeTicks = 0;
      pos += len;
      continue;
    }

    if (current.codeTicks > 0) {
      pos += 1;
      continue;
    }

    if (current.dollarMode > 0) {
      if (ch === "\\") {
        if (pos + 1 >= length) break;
        pos += 2;
        continue;
      }
      if (ch === "$") {
        const len = runLength(text, pos, "$");
        if (pos + len === length) break;
        if (current.dollarMode === 1 && len === 1) current.dollarMode = 0;
        else if (current.dollarMode === 2 && len >= 2) current.dollarMode = 0;
        pos += len;
        continue;
      }
      pos += 1;
      continue;
    }

    if (current.linkParenDepth > 0) {
      if (ch === "\\") {
        if (pos + 1 >= length) break;
        pos += 2;
        continue;
      }
      if (current.linkQuote) {
        if (ch === current.linkQuote) current.linkQuote = null;
        pos += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        current.linkQuote = ch;
        pos += 1;
        continue;
      }
      if (ch === "(") current.linkParenDepth += 1;
      else if (ch === ")") current.linkParenDepth -= 1;
      else if (ch === "\n" || ch === "\r") current.unsafe = true;
      pos += 1;
      continue;
    }

    if (ch === "\\") {
      if (pos + 1 >= length) break;
      pos += 2;
      continue;
    }

    if (ch === "<") {
      const next = text[pos + 1];
      if (next === undefined) break;
      if (/[A-Za-z/!?]/.test(next)) {
        const tagEnd = findTagEnd(text, pos + 1);
        if (tagEnd === -1) {
          if (length - pos < MAX_INLINE_TAG_LOOKAHEAD) break;
          current.unsafe = true;
          pos += 1;
          continue;
        }
        pos = tagEnd;
        continue;
      }
      pos += 1;
      continue;
    }

    if (ch === "&") {
      const entityEnd = findEntityEnd(text, pos + 1);
      if (entityEnd === -1) {
        if (length - pos < MAX_ENTITY_LOOKAHEAD) break;
        pos += 1;
        continue;
      }
      pos = entityEnd;
      continue;
    }

    if (ch === "[") {
      current.bracketDepth += 1;
      pos += 1;
      continue;
    }

    if (ch === "]") {
      const next = text[pos + 1];
      if (next === undefined) break;
      if (current.bracketDepth > 0) current.bracketDepth -= 1;
      if (next === "(") {
        current.linkParenDepth = 1;
        current.linkQuote = null;
        pos += 2;
        continue;
      }
      pos += 1;
      continue;
    }

    if (ch === "$") {
      const len = runLength(text, pos, "$");
      if (pos + len === length) break;
      current.dollarMode = len >= 2 ? 2 : 1;
      pos += len;
      continue;
    }

    if (ch === "*" || ch === "_") {
      const len = runLength(text, pos, ch);
      if (pos + len === length) break;
      if (len >= 3) {
        current.unsafe = true;
        pos += len;
        continue;
      }
      if (ch === "*") {
        if (len === 2) current.strongStar = !current.strongStar;
        else current.emStar = !current.emStar;
      } else if (len === 2) current.strongUnder = !current.strongUnder;
      else current.emUnder = !current.emUnder;
      pos += len;
      continue;
    }

    if (ch === "~") {
      const len = runLength(text, pos, "~");
      if (pos + len === length) break;
      if (len >= 3) {
        current.unsafe = true;
        pos += len;
        continue;
      }
      if (len === 2) current.strike = !current.strike;
      pos += len;
      continue;
    }

    if (isCjkSentenceEnd(ch)) {
      pos += 1;
      const next = text[pos];
      if (next === undefined || isSpaceTab(next) || next === "\n" || next === "\r") {
        continue;
      }
      const contentEnd = pos - state.chunkStart;
      if (
        contentEnd >= INCREMENTAL_PARAGRAPH_MIN_CHUNK &&
        isClosed(current) &&
        !startsBlockSyntaxAt(text, pos)
      ) {
        sealAt(pos, pos);
      }
      continue;
    }

    if (isAsciiSentenceEnd(ch)) {
      pos += 1;
      // 交给后续空白分隔处理；若后面紧跟字母/数字（3.14、e.g）则根本不切。
      continue;
    }

    pos += 1;
  }

  state.pos = pos;
  state.result = {
    chunks: state.chunks,
    separators: state.separators,
    tail: text.slice(state.chunkStart),
    sealedLength: state.chunkStart,
  };
  return state.result;
}

/** 该行以后继续追加字符时，行首可能长成块级语法；此时需要重新评估段落形态。 */
export function lineMayBecomeBlockMarker(line: string): boolean {
  const trimmed = line.trimStart();
  if (!trimmed) return true;
  const first = trimmed[0] ?? "";
  if ("-+*#>|`~$:<>_=".includes(first)) return true;
  if (first >= "0" && first <= "9") return true;
  return first === "[";
}
