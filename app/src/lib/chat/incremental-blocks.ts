/**
 * 流式回复的分块只重切还没定型的那一段（审查 01 第 5 条）。
 *
 * Streamdown 每次渲染都把整段文字交给 `parseMarkdownIntoBlocks`（marked 词法整段重跑），一条 2500 字的
 * 回复每帧都把前面早已定型的段落重新切一遍。这里记住已经「封口」的前缀块，新文字仍以它开头时只把后面的
 * 部分交给 `parseMarkdownIntoBlocks`，前面的块原样复用。结果必须和整段重切一模一样。
 *
 * 什么时候前缀算封口——之前用的「除最后两块外都不会变」不成立：后面来的行可以把前面的块并掉
 * （段落后面跟一个不从 1 开始的有序列表、setext 下划线），重复的 `[r]: …` 定义也会多留一块。
 * 现在只在下面这些条件全满足时才缓存，拿不准一律整段重切：
 *  - 切点前面是空行（段落、列表、引用、表格都被空行结束，后面的行并不回来）；
 *  - 切点后面已经有一整行（以换行结束），而且顶格、不是列表项 / 引用 / 缩进 / HTML / `[` / 未成行表格头开头——
 *    这些都可能是前面块的延续或尚未配齐分隔行；
 *  - 前缀里代码围栏成对、`$$` 成对、`\[...\]` 块级公式闭合、没有顶格的 HTML
 *    （Streamdown 按未闭合标签合并块，HTML 块也能跨空行）；
 *  - 跨空行的 `$$...$$` 或 `\[...\]` 块级公式若被底层词法器切成碎片，先按公式区间合并回完整单块；
 *  - 全文没有脚注（`[^`，Streamdown 整段当一块）和链接定义（`[x]: …`，重复定义会改变分块）。
 * 流式结束后 SmoothStreamdown 会换回整段解析再切一次兜底（smooth-markdown.tsx）。
 *
 * 这个文件不静态 import streamdown（#414 把 Streamdown 改成用到才下载，静态 import 会把它拉回主包）：
 * 整段分块函数由调用方传进来，SmoothStreamdown 经 loadFullBlockParser() 动态 import 拿到，和 Streamdown
 * 是同一个懒加载模块。
 */
import { classifyIncrementalBlock } from "./incremental-hast";
import { isIncrementalParagraphShape } from "./incremental-paragraph";

const DEFINITION = /^ {0,3}\[[^\]\n]*\]:/m;
const HTML_LINE = /^ {0,3}</m;
const FENCE_LINE = /^ {0,3}(?:```|~~~)/gm;
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const BLANK_END = /\n[ \t]*\n[ \t\n]*$/;
const MAY_CONTINUE = /^(?:[ \t>[<]|[*+-](?:[ \t]|$)|\d{1,9}[.)](?:[ \t]|$))/;

export type BlockParser = (markdown: string) => string[];

type MathRange = { start: number; end: number; closed: boolean };

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0;
  for (let i = index - 1; i >= 0 && text[i] === "\\"; i--) {
    slashes++;
  }
  return slashes % 2 === 1;
}

function skipInlineCode(text: string, start: number): number {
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

/**
 * 扫描非围栏代码、非行内反引号区域的块级数学公式区间（`$$...$$` 与 `\[...\]`，含未闭合流尾）。
 * 用于防止跨空行公式被底层 `parseMarkdownIntoBlocks` 拆断，并在增量封口时确保公式全部闭合。
 */
export function scanDisplayMathRanges(text: string): {
  ranges: MathRange[];
  hasUnclosed: boolean;
} {
  if (!text.includes("$$") && !text.includes("\\[")) {
    return { ranges: [], hasUnclosed: false };
  }
  const ranges: MathRange[] = [];
  let i = 0;
  let inFence: { char: "`" | "~"; len: number } | null = null;
  let activeMath: { kind: "dollar" | "bracket"; start: number } | null = null;

  while (i < text.length) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    if (atLineStart && !activeMath) {
      const lineEnd = text.indexOf("\n", i);
      const nextIdx = lineEnd === -1 ? text.length : lineEnd + 1;
      const line = text.slice(i, lineEnd === -1 ? text.length : lineEnd);
      if (!inFence) {
        const match = FENCE_OPEN_RE.exec(line);
        if (match && !(match[1]?.[0] === "`" && match[2]?.includes("`"))) {
          const tok = match[1] ?? "```";
          inFence = { char: tok[0] as "`" | "~", len: tok.length };
          i = nextIdx;
          continue;
        }
      } else {
        const closeRe = new RegExp(
          `^ {0,3}${inFence.char}{${inFence.len},}[ \\t]*$`,
        );
        if (closeRe.test(line)) {
          inFence = null;
        }
        i = nextIdx;
        continue;
      }
    }

    if (inFence) {
      const lineEnd = text.indexOf("\n", i);
      const nextIdx = lineEnd === -1 ? text.length : lineEnd + 1;
      const line = text.slice(i, lineEnd === -1 ? text.length : lineEnd);
      const closeRe = new RegExp(
        `^ {0,3}${inFence.char}{${inFence.len},}[ \\t]*$`,
      );
      if (closeRe.test(line)) {
        inFence = null;
      }
      i = nextIdx;
      continue;
    }

    if (!activeMath && text[i] === "`" && !isEscapedAt(text, i)) {
      const codeEnd = skipInlineCode(text, i);
      if (codeEnd !== -1) {
        i = codeEnd;
        continue;
      }
    }

    if (text[i] === "$" && text[i + 1] === "$" && !isEscapedAt(text, i)) {
      if (!activeMath) {
        activeMath = { kind: "dollar", start: i };
        i += 2;
        continue;
      }
      if (activeMath.kind === "dollar") {
        ranges.push({ start: activeMath.start, end: i + 2, closed: true });
        activeMath = null;
        i += 2;
        continue;
      }
    }

    if (text[i] === "\\" && !isEscapedAt(text, i)) {
      if (!activeMath && text[i + 1] === "[") {
        activeMath = { kind: "bracket", start: i };
        i += 2;
        continue;
      }
      if (activeMath?.kind === "bracket" && text[i + 1] === "]") {
        ranges.push({ start: activeMath.start, end: i + 2, closed: true });
        activeMath = null;
        i += 2;
        continue;
      }
    }

    i++;
  }

  if (activeMath) {
    ranges.push({
      start: activeMath.start,
      end: text.length,
      closed: false,
    });
  }

  return { ranges, hasUnclosed: activeMath !== null };
}

/** 将被底层分块器拆断的跨空行块级数学公式（`$$...$$` / `\[...\]`）重新合并为完整块。 */
export function mergeDisplayMathBlocks(
  blocks: string[],
  source: string,
): string[] {
  if (
    blocks.length < 2 ||
    (!source.includes("$$") && !source.includes("\\["))
  ) {
    return blocks;
  }
  if (blocks.join("") !== source) return blocks;
  const { ranges } = scanDisplayMathRanges(source);
  if (ranges.length === 0) return blocks;

  const merged: string[] = [];
  let pendingBlock = "";
  let offset = 0;
  let rangeIdx = 0;

  for (const block of blocks) {
    pendingBlock += block;
    offset += block.length;
    while (rangeIdx < ranges.length && offset >= (ranges[rangeIdx]?.end ?? 0)) {
      rangeIdx++;
    }
    const activeRange = ranges[rangeIdx];
    if (activeRange && activeRange.start < offset && offset < activeRange.end) {
      continue;
    }
    merged.push(pendingBlock);
    pendingBlock = "";
  }
  if (pendingBlock) merged.push(pendingBlock);
  return merged;
}

function countDollarPairs(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length - 1; i++) {
    if (text[i] === "$" && text[i + 1] === "$" && !isEscapedAt(text, i)) {
      count++;
      i++;
    }
  }
  return count;
}

function unsafeText(text: string): boolean {
  return text.includes("[^") || DEFINITION.test(text);
}

export function createIncrementalBlockParser(full: BlockParser): BlockParser {
  let stable: string[] = [];
  let stableText = "";
  let fences = 0;
  let dollars = 0;
  const reset = () => {
    stable = [];
    stableText = "";
    fences = 0;
    dollars = 0;
  };
  return (markdown) => {
    if (
      markdown.length >= 64 &&
      (isIncrementalParagraphShape(markdown) ||
        classifyIncrementalBlock(markdown) !== null)
    ) {
      // 单段普通段落 / 单块表格、代码围栏、扁平列表没有块级切分候选：整段就是一个块，跳过 marked 词法重跑。
      return [markdown];
    }
    let reuse = stableText.length > 0 && markdown.startsWith(stableText);
    if (reuse && unsafeText(markdown.slice(stableText.length))) reuse = false;
    if (!reuse) reset();
    const tailText = reuse ? markdown.slice(stableText.length) : markdown;
    const tailBlocks = mergeDisplayMathBlocks(full(tailText), tailText);
    const blocks = reuse ? stable.concat(tailBlocks) : tailBlocks;
    if (!reuse && unsafeText(markdown)) return blocks;

    // 从后往前找最靠后的封口切点（只看 stable 之后新出现的块）。
    let end = markdown.length;
    for (let cut = blocks.length - 1; cut > stable.length; cut--) {
      end -= (blocks[cut] ?? "").length;
      const rest = markdown.slice(end);
      const prefix = markdown.slice(0, end);
      if (!BLANK_END.test(prefix)) continue;
      const lineEnd = rest.indexOf("\n");
      if (lineEnd <= 0 || MAY_CONTINUE.test(rest)) continue;
      const firstRestLine = rest.slice(0, lineEnd).trim();
      if (firstRestLine === "") continue;
      // 若后续首行是尚未配齐第二行分隔行的 GFM 表头候选行，暂不在此封口。
      if (
        firstRestLine.startsWith("|") &&
        rest.indexOf("\n", lineEnd + 1) === -1
      ) {
        continue;
      }
      const added = prefix.slice(stableText.length);
      if (HTML_LINE.test(added)) continue;
      const addedFences = added.match(FENCE_LINE)?.length ?? 0;
      if ((fences + addedFences) % 2 !== 0) continue;
      const addedDollars = countDollarPairs(added);
      if ((dollars + addedDollars) % 2 !== 0) continue;
      if (scanDisplayMathRanges(prefix).hasUnclosed) continue;
      if (blocks.slice(0, cut).join("") !== prefix) break;
      stable = blocks.slice(0, cut);
      stableText = prefix;
      fences += addedFences;
      dollars += addedDollars;
      break;
    }
    return blocks;
  };
}
let loadedFull: BlockParser | null = null;
let loadingFull: Promise<BlockParser> | null = null;

/** Streamdown 自己的整段分块函数，动态 import（和 Streamdown 组件同一个分包）。 */
export function loadFullBlockParser(): Promise<BlockParser> {
  loadingFull ??= import("streamdown")
    .then((module) => {
      loadedFull = module.parseMarkdownIntoBlocks;
      return loadedFull;
    })
    .catch((error) => {
      loadingFull = null;
      throw error;
    });
  return loadingFull;
}
