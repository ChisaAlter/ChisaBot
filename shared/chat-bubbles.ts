/**
 * 一条助手回复 → 自适应对话流分段（短聊轻气泡 + 粘连 + 全列宽文档气泡）。
 *
 * 规则：
 * - 短聊（1–3 拍且不含标题、常规代码块、表格、多条列表、正文引用或超长段落）拆分为贴字宽轻气泡（`wide: false`），
 *   同发件人连续文本气泡通过 `joinTop` / `joinBottom` 标识收紧内侧圆角，逐拍错峰入场。
 * - 一旦命中文档触发条件（标题 / 常规代码块 / 表格 / 多条列表 / 正文引用 / 超过 3 拍或超过字数阈值）或调用方已锁定 `lockedDocFlow`，
 *   普通正文段统一合并为连续全列宽文档气泡（`wide: true`），单向不可逆升级，消除流式宽度抖动。
 * - 显式结构化卡片与操作胶囊始终独立成段、不与其他气泡粘连或双层套娃：
 *   - ```draft 代码块 = 草稿卡（kind "draft"）；第一行「标题：…」或紧邻上方的标题行作为卡片标题。
 *   - ```doc / ```summary 代码块 = 文档卡（kind "doc"）。
 *   - ```brief / ```morning-brief 代码块 = 晨报卡（kind "brief"）。
 *   - ```cards（由 :::card / :::group 归一化）、```mermaid / ```svg / ```html = 独立渲染卡（kind "code"）。
 *   - 独立一行的站内操作胶囊 `[文字](/path)` = 独立操作胶囊段（kind "text"，不粘连）。
 * - 仅含图片（含流式半截图片）的段丢弃（图片由下方图片卡统一渲染）。
 * - 回复开头的 `> ` 引用行在后接正文时提取为 reply quote；正文中间的 `> ` 保留为标准 Markdown 引用并触发文档流。
 */

export type ReplyPresentationMode = "pending" | "bubble" | "doc";

export interface ReplyLayoutState {
  mode: ReplyPresentationMode;
  /** 同一测量周期内单调不减宽度（px）：max(prev, measured)。 */
  lockedWidthPx: number | null;
  /** 视口宽度变化时递增，清空 lockedWidthPx 但永不降级 mode。 */
  viewportEpoch: number;
}

export interface ReplyLayoutFacts {
  hasVisibleText: boolean;
  hasDocTriggers: boolean;
  viewportChanged?: boolean;
  measuredWidthPx?: number | null;
}

export type BubbleSegment = {
  kind: "text" | "draft" | "doc" | "brief" | "code";
  /** 这一段的 Markdown 原文（kind "draft" / "doc" / "brief" 时是正文，不含围栏和标题行）。 */
  text: string;
  /** kind "text"：回复开头引用的原话（去掉 `> `）。 */
  quote?: string;
  /** kind "draft" / "doc" / "brief"：卡片标题。 */
  title?: string;
  /** false = 短聊贴字宽轻气泡；true = 全列宽文档流气泡或独立全宽结构卡片。 */
  wide: boolean;
  /** 紧邻上一个短聊文本气泡，收紧顶部左侧圆角。 */
  joinTop?: boolean;
  /** 紧邻下一个短聊文本气泡，收紧底部左侧圆角。 */
  joinBottom?: boolean;
};

export interface AdaptiveBubblePlan {
  mode: ReplyPresentationMode;
  segments: BubbleSegment[];
  guideEligible: boolean;
}

export type SplitBubblesOptions = {
  streaming?: boolean;
  lockedDocFlow?: boolean;
};

export const SHORT_CHAT_MAX_BEATS = 3;
export const SHORT_CHAT_MAX_CHARS = 240;
export const SHORT_CHAT_MAX_SINGLE_BEAT_CHARS = 160;
export const SHORT_CHAT_MAX_LINES = 6;

const DOC_INFOS = new Set(["doc", "summary"]);
const BRIEF_INFOS = new Set(["brief", "morning-brief"]);
const ARTIFACT_INFOS = new Set(["mermaid", "svg", "html"]);

const FENCE = /^\s{0,3}(```+|~~~+)\s*([^\s`]*)?(.*)$/;
const QUOTE = /^\s{0,3}>\s?/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const SETEXT_UNDERLINE = /^\s{0,3}(?:={2,}|-{2,})\s*$/;
const LIST_ITEM = /^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s+/;
const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const STANDALONE_ACTION_PILL = /^\[([^\]]{2,32})\]\((\/[a-zA-Z0-9/_?=&#-]*)\)$/;

type Block = {
  lines: string[];
  fence?: string;
  info?: string;
  open?: boolean;
  heading?: string;
};

export function isActionPillText(text: string): boolean {
  return STANDALONE_ACTION_PILL.test(text.trim());
}

export function createInitialReplyLayoutState(
  initialHasDocTriggers = false,
): ReplyLayoutState {
  return {
    mode: initialHasDocTriggers ? "doc" : "pending",
    lockedWidthPx: null,
    viewportEpoch: 0,
  };
}

export function reduceReplyLayout(
  state: ReplyLayoutState,
  facts: ReplyLayoutFacts,
): ReplyLayoutState {
  const viewportChanged = Boolean(facts.viewportChanged);
  const nextEpoch = viewportChanged
    ? state.viewportEpoch + 1
    : state.viewportEpoch;

  let nextMode: ReplyPresentationMode;
  if (state.mode === "doc" || facts.hasDocTriggers) {
    nextMode = "doc";
  } else if (state.mode === "bubble" || facts.hasVisibleText) {
    nextMode = "bubble";
  } else {
    nextMode = "pending";
  }

  let nextLockedWidthPx: number | null = null;
  if (nextMode === "bubble") {
    const validMeasured =
      typeof facts.measuredWidthPx === "number" &&
      Number.isFinite(facts.measuredWidthPx) &&
      facts.measuredWidthPx > 0
        ? Math.ceil(facts.measuredWidthPx)
        : null;

    if (viewportChanged) {
      nextLockedWidthPx = validMeasured;
    } else if (validMeasured !== null) {
      nextLockedWidthPx =
        state.lockedWidthPx === null
          ? validMeasured
          : Math.max(state.lockedWidthPx, validMeasured);
    } else {
      nextLockedWidthPx = state.lockedWidthPx;
    }
  }

  if (
    nextMode === state.mode &&
    nextLockedWidthPx === state.lockedWidthPx &&
    nextEpoch === state.viewportEpoch
  ) {
    return state;
  }

  return {
    mode: nextMode,
    lockedWidthPx: nextLockedWidthPx,
    viewportEpoch: nextEpoch,
  };
}

function toBlocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let cur: string[] = [];
  const flush = () => {
    if (cur.some((l) => l.trim())) blocks.push({ lines: cur });
    cur = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const m = FENCE.exec(line);
    if (m) {
      flush();
      const marker = m[1] ?? "```";
      const info = (m[2] ?? "").toLowerCase();
      const body: string[] = [line];
      let closed = false;
      for (i = i + 1; i < lines.length; i++) {
        const l = lines[i] ?? "";
        body.push(l);
        // 收尾的围栏至少和开头一样长（CommonMark）：````doc 里面可以放 ``` 代码块。
        const close = l.trim();
        if (
          close.length >= marker.length &&
          close.startsWith(marker[0]?.repeat(3) ?? "```") &&
          close.replace(/[`~]/g, "") === ""
        ) {
          closed = true;
          break;
        }
      }
      blocks.push({ lines: body, fence: marker, info, open: !closed });
      continue;
    }
    if (!line.trim()) flush();
    else cur.push(line);
  }
  flush();
  return blocks;
}

const isHeadingOnly = (b: Block) =>
  !b.fence && b.lines.length === 1 && HEADING.test(b.lines[0] ?? "");

const isDirectiveCardFence = (b: Block) =>
  b.fence !== undefined &&
  (b.info === "draft" ||
    DOC_INFOS.has(b.info ?? "") ||
    BRIEF_INFOS.has(b.info ?? ""));

const isStructuredCodeFence = (b: Block) => {
  if (b.fence === undefined) return false;
  if (b.info === "cards") return true;
  if (!ARTIFACT_INFOS.has(b.info ?? "")) return false;
  if (b.info === "html") {
    const body = b.lines.slice(1, b.open ? undefined : -1).join("\n");
    return /<[a-z][\s\S]*>/i.test(body);
  }
  return true;
};

const isActionPillBlock = (b: Block) =>
  !b.fence &&
  b.lines.length === 1 &&
  STANDALONE_ACTION_PILL.test((b.lines[0] ?? "").trim());

const isQuoteOnlyBlock = (b: Block) =>
  !b.fence && b.lines.length > 0 && b.lines.every((line) => QUOTE.test(line));

function hasMarkdownTable(lines: string[]): boolean {
  for (let i = 1; i < lines.length; i++) {
    const prev = lines[i - 1] ?? "";
    const cur = lines[i] ?? "";
    if (prev.includes("|") && TABLE_SEPARATOR.test(cur)) {
      return true;
    }
  }
  return false;
}

function draftOf(
  b: Block,
  kind: "draft" | "doc" | "brief" = "draft",
): BubbleSegment {
  const body = b.lines.slice(1, b.open ? undefined : -1);
  while (body.length && !body[0]?.trim()) body.shift();
  let title: string | undefined;
  const t = /^\s*(?:标题|title)\s*[：:]\s*(.+)$/i.exec(body[0] ?? "");
  if (t) {
    title = t[1]?.trim().slice(0, 48);
    body.shift();
    while (body.length && !body[0]?.trim()) body.shift();
  }
  while (body.length && !body[body.length - 1]?.trim()) body.pop();
  title ??= b.heading?.slice(0, 48) || undefined;
  return {
    kind,
    text: body.join("\n"),
    ...(title ? { title } : {}),
    wide: true,
  };
}

function extractLeadingQuote(lines: string[]): {
  quote?: string;
  rest: string[];
} {
  let q = 0;
  while (q < lines.length && QUOTE.test(lines[q] ?? "")) q++;
  if (q === 0) return { rest: lines };
  let restStart = q;
  while (restStart < lines.length && !(lines[restStart] ?? "").trim()) {
    restStart++;
  }
  if (restStart >= lines.length) return { rest: lines };
  const quote = lines
    .slice(0, q)
    .map((l) => l.replace(QUOTE, ""))
    .join(" ")
    .trim();
  const rest = lines.slice(restStart);
  if (quote && rest.length > 0) {
    return { quote: quote.slice(0, 120), rest };
  }
  return { rest: lines };
}

function proseOf(lines: string[], wide: boolean): BubbleSegment {
  const { quote, rest } = extractLeadingQuote(lines);
  if (quote) {
    return {
      kind: "text",
      text: rest.join("\n"),
      quote,
      wide,
    };
  }
  return { kind: "text", text: lines.join("\n"), wide };
}

/**
 * 这一段去掉 Markdown 图片（以及流式时写到一半、还没闭合的图片）和 `<img>` 之后什么都不剩（§93.2）。
 * 这种段在正文里画出来是空的——图片本来就画在下面的图片卡里。
 */
export function isMediaOnly(text: string): boolean {
  const rest = text
    .replace(/!\[[^\]\n]*\]\([^)\n]*\)/g, "")
    .replace(/<img\b[^>]*>/gi, "")
    .replace(/!\[[^\]\n]*(\](\([^)\n]*)?)?$/, "")
    .trim();
  return rest === "";
}

function prepareBlocks(text: string): Block[] {
  const rawBlocks = toBlocks(text).filter(
    (b) => b.fence !== undefined || !isMediaOnly(b.lines.join("\n")),
  );
  if (rawBlocks.length === 0) return [];

  // 先处理「紧邻卡片/图表围栏前的独立标题行」归属到对应卡片。
  const prepared: Block[] = [];
  for (const b of rawBlocks) {
    const prev = prepared[prepared.length - 1];
    if (prev && isHeadingOnly(prev) && isDirectiveCardFence(b)) {
      prepared.pop();
      prepared.push({
        ...b,
        lines: [...b.lines],
        heading: (prev.lines[0] ?? "").replace(HEADING, "").trim(),
      });
      continue;
    }
    if (
      prev &&
      isHeadingOnly(prev) &&
      b.fence !== undefined &&
      ARTIFACT_INFOS.has(b.info ?? "") &&
      isStructuredCodeFence(b)
    ) {
      prepared.pop();
      prepared.push({ ...b, lines: [...prev.lines, "", ...b.lines] });
      continue;
    }
    prepared.push({ ...b, lines: [...b.lines] });
  }
  return prepared;
}

function computeDocTriggers(prepared: Block[]): boolean {
  const proseBlocks: Block[] = [];
  let seenProseContent = false;
  let totalListItems = 0;
  let totalProseChars = 0;
  let totalProseLines = 0;
  let proseBeatCount = 0;

  for (let idx = 0; idx < prepared.length; idx++) {
    const b = prepared[idx];
    if (!b) continue;
    if (
      isDirectiveCardFence(b) ||
      isStructuredCodeFence(b) ||
      isActionPillBlock(b)
    ) {
      continue;
    }

    // 常规 fenced code block 立即进入文档流。
    if (b.fence !== undefined) {
      return true;
    }

    proseBlocks.push(b);

    // 回复最开头的引用块若后接普通正文，归属为 reply-quote-pill，不算正文内部引用块。
    const isLeadingReplyQuote =
      !seenProseContent &&
      isQuoteOnlyBlock(b) &&
      prepared
        .slice(idx + 1)
        .some(
          (later) =>
            !isDirectiveCardFence(later) &&
            !isStructuredCodeFence(later) &&
            !isActionPillBlock(later),
        );

    if (isLeadingReplyQuote) {
      continue;
    }

    const { rest } = seenProseContent
      ? { rest: b.lines }
      : extractLeadingQuote(b.lines);
    seenProseContent = true;

    const nonEmptyLines = rest.filter((l) => l.trim().length > 0);
    proseBeatCount++;
    totalProseLines += nonEmptyLines.length;

    const beatText = rest.join("\n").trim();
    totalProseChars += beatText.length;

    if (beatText.length > SHORT_CHAT_MAX_SINGLE_BEAT_CHARS) {
      return true;
    }
    if (hasMarkdownTable(rest)) {
      return true;
    }

    for (let li = 0; li < rest.length; li++) {
      const line = rest[li] ?? "";
      if (HEADING.test(line)) return true;
      if (
        li > 0 &&
        SETEXT_UNDERLINE.test(line) &&
        (rest[li - 1] ?? "").trim()
      ) {
        return true;
      }
      if (QUOTE.test(line)) return true;
      if (LIST_ITEM.test(line)) {
        totalListItems++;
        if (totalListItems >= 2) return true;
      }
    }
  }

  if (proseBlocks.length === 0) return false;
  if (proseBeatCount > SHORT_CHAT_MAX_BEATS) return true;
  if (totalProseChars > SHORT_CHAT_MAX_CHARS) return true;
  if (totalProseLines > SHORT_CHAT_MAX_LINES) return true;

  return false;
}

export function hasDocLayoutTriggers(text: string): boolean {
  if (!text.trim()) return false;
  return computeDocTriggers(prepareBlocks(text));
}

function isJoinableShortBubble(seg: BubbleSegment | undefined): boolean {
  return (
    seg !== undefined &&
    seg.kind === "text" &&
    !seg.wide &&
    !isActionPillText(seg.text)
  );
}

function applyJoinFlags(segs: BubbleSegment[]): BubbleSegment[] {
  return segs.map((seg, idx) => {
    if (!isJoinableShortBubble(seg)) return seg;
    const joinTop = idx > 0 && isJoinableShortBubble(segs[idx - 1]);
    const joinBottom =
      idx < segs.length - 1 && isJoinableShortBubble(segs[idx + 1]);
    if (!joinTop && !joinBottom) return seg;
    return {
      ...seg,
      ...(joinTop ? { joinTop: true } : {}),
      ...(joinBottom ? { joinBottom: true } : {}),
    };
  });
}

export function splitBubbles(
  text: string,
  options?: SplitBubblesOptions,
): BubbleSegment[] {
  if (!text.trim()) return [];
  const prepared = prepareBlocks(text);
  if (prepared.length === 0) return [];

  const isDocMode =
    Boolean(options?.lockedDocFlow) || computeDocTriggers(prepared);

  const segs: BubbleSegment[] = [];

  if (isDocMode) {
    // 文档态：普通正文段落、标题、列表、表格、常规代码块合并为单一连续全列宽文档气泡；仅显式卡片与操作胶囊独立分段。
    let proseLines: string[] = [];
    const flushProse = () => {
      if (proseLines.length === 0) return;
      const seg = proseOf(proseLines, true);
      proseLines = [];
      if (seg.text.trim() && !isMediaOnly(seg.text)) {
        segs.push(seg);
      }
    };

    for (const b of prepared) {
      if (isDirectiveCardFence(b)) {
        flushProse();
        const kind =
          b.info === "draft"
            ? "draft"
            : DOC_INFOS.has(b.info ?? "")
              ? "doc"
              : "brief";
        segs.push(draftOf(b, kind));
        continue;
      }
      if (isStructuredCodeFence(b)) {
        flushProse();
        segs.push({ kind: "code", text: b.lines.join("\n"), wide: true });
        continue;
      }
      if (isActionPillBlock(b)) {
        flushProse();
        segs.push({
          kind: "text",
          text: (b.lines[0] ?? "").trim(),
          wide: false,
        });
        continue;
      }
      if (proseLines.length > 0) proseLines.push("");
      proseLines.push(...b.lines);
    }
    flushProse();
    return segs;
  }

  // 短聊态：1–3 拍按自然段拆分为贴字宽轻气泡（`wide: false`），并支持句首引用提取与连发圆角粘连。
  let pendingLeadingQuote: string | undefined;
  let seenFirstProseBubble = false;

  for (let i = 0; i < prepared.length; i++) {
    const b = prepared[i];
    if (!b) continue;
    if (isDirectiveCardFence(b)) {
      pendingLeadingQuote = undefined;
      seenFirstProseBubble = true;
      const kind =
        b.info === "draft"
          ? "draft"
          : DOC_INFOS.has(b.info ?? "")
            ? "doc"
            : "brief";
      segs.push(draftOf(b, kind));
      continue;
    }
    if (isStructuredCodeFence(b)) {
      pendingLeadingQuote = undefined;
      seenFirstProseBubble = true;
      segs.push({ kind: "code", text: b.lines.join("\n"), wide: true });
      continue;
    }
    if (isActionPillBlock(b)) {
      pendingLeadingQuote = undefined;
      seenFirstProseBubble = true;
      segs.push({
        kind: "text",
        text: (b.lines[0] ?? "").trim(),
        wide: false,
      });
      continue;
    }

    if (!seenFirstProseBubble && isQuoteOnlyBlock(b)) {
      const hasLaterProse = prepared
        .slice(i + 1)
        .some(
          (later) =>
            !isDirectiveCardFence(later) &&
            !isStructuredCodeFence(later) &&
            !isActionPillBlock(later),
        );
      if (hasLaterProse) {
        pendingLeadingQuote = b.lines
          .map((l) => l.replace(QUOTE, ""))
          .join(" ")
          .trim()
          .slice(0, 120);
        continue;
      }
    }

    seenFirstProseBubble = true;
    const rawSeg = proseOf(b.lines, false);
    const quote = rawSeg.quote ?? pendingLeadingQuote;
    pendingLeadingQuote = undefined;
    const seg: BubbleSegment = quote ? { ...rawSeg, quote } : rawSeg;
    if (seg.text.trim() && !isMediaOnly(seg.text)) {
      segs.push(seg);
    }
  }

  return applyJoinFlags(segs);
}

export function planReplyBubbles(
  text: string,
  options?: SplitBubblesOptions,
): AdaptiveBubblePlan {
  if (!text.trim()) {
    return { mode: "pending", segments: [], guideEligible: false };
  }
  const segments = splitBubbles(text, options);
  if (segments.length === 0) {
    return { mode: "pending", segments: [], guideEligible: false };
  }
  const hasDocFlow =
    Boolean(options?.lockedDocFlow) ||
    hasDocLayoutTriggers(text) ||
    segments.some((s) => s.kind === "text" && s.wide);
  const mode: ReplyPresentationMode = hasDocFlow ? "doc" : "bubble";
  const guideEligible =
    mode === "doc" &&
    !options?.streaming &&
    segments.some(
      (s) =>
        s.kind === "text" ||
        s.kind === "doc" ||
        s.kind === "brief" ||
        s.kind === "draft",
    );
  return { mode, segments, guideEligible };
}
