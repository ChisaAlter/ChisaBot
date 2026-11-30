/**
 * 一条助手回复 → 统一文档流分段（1A 方案）。
 *
 * 规则：
 * - 普通 Markdown 正文（段落、标题、列表、表格、引用、常规代码块）保持为一个连续全列宽文档块，
 *   不再按空行锯成宽窄参差的多个碎片气泡，彻底消除流式输出过程中的宽度跳变。
 * - 仅分离显式结构化卡片与操作胶囊：
 *   - ```draft 代码块 = 草稿卡（kind "draft"）；第一行「标题：…」或紧邻上方的标题行作为卡片标题。
 *   - ```doc / ```summary 代码块 = 文档卡（kind "doc"）。
 *   - ```brief / ```morning-brief 代码块 = 晨报卡（kind "brief"）。
 *   - ```cards（由 :::card / :::group 归一化）、```mermaid / ```svg / ```html = 独立渲染卡（kind "code"）。
 *   - 独立一行的站内操作胶囊 `[文字](/path)` = 独立操作胶囊段（kind "text"）。
 * - 仅含图片（含流式半截图片）的段丢弃（图片由下方图片卡统一渲染）。
 * - 回复开头的 `> ` 引用行在后接正文时提取为 reply quote；正文中间的 `> ` 保留为标准 Markdown 引用。
 */
export type BubbleSegment = {
  kind: "text" | "draft" | "doc" | "brief" | "code";
  /** 这一段的 Markdown 原文（kind "draft" / "doc" / "brief" 时是正文，不含围栏和标题行）。 */
  text: string;
  /** kind "text"：回复开头引用的原话（去掉 `> `）。 */
  quote?: string;
  /** kind "draft" / "doc" / "brief"：卡片标题。 */
  title?: string;
  /** 1A 统一全列宽文档流：所有分段始终占满统一列宽基线。 */
  wide: boolean;
};

const DOC_INFOS = new Set(["doc", "summary"]);
const BRIEF_INFOS = new Set(["brief", "morning-brief"]);
const ARTIFACT_INFOS = new Set(["mermaid", "svg", "html"]);

const FENCE = /^\s{0,3}(```+|~~~+)\s*([^\s`]*)?(.*)$/;
const QUOTE = /^\s{0,3}>\s?/;
const HEADING = /^\s{0,3}#{1,6}\s/;
const STANDALONE_ACTION_PILL = /^\[([^\]]{2,32})\]\((\/[a-zA-Z0-9/_?=&#-]*)\)$/;

type Block = {
  lines: string[];
  fence?: string;
  info?: string;
  open?: boolean;
  heading?: string;
};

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

function proseOf(lines: string[]): BubbleSegment {
  let q = 0;
  while (q < lines.length && QUOTE.test(lines[q] ?? "")) q++;
  if (q > 0) {
    let restStart = q;
    while (restStart < lines.length && !(lines[restStart] ?? "").trim()) {
      restStart++;
    }
    if (restStart < lines.length) {
      const quote = lines
        .slice(0, q)
        .map((l) => l.replace(QUOTE, ""))
        .join(" ")
        .trim();
      const rest = lines.slice(restStart);
      if (quote && rest.length > 0) {
        return {
          kind: "text",
          text: rest.join("\n"),
          quote: quote.slice(0, 120),
          wide: true,
        };
      }
    }
  }
  return { kind: "text", text: lines.join("\n"), wide: true };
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

export function splitBubbles(text: string): BubbleSegment[] {
  if (!text.trim()) return [];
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

  // 普通正文段落、列表、表格、标题、常规代码块合并为单一连续文档块；仅显式卡片与独立操作胶囊独立分段。
  const segs: BubbleSegment[] = [];
  let proseLines: string[] = [];
  const flushProse = () => {
    if (proseLines.length === 0) return;
    const seg = proseOf(proseLines);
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
        wide: true,
      });
      continue;
    }
    if (proseLines.length > 0) proseLines.push("");
    proseLines.push(...b.lines);
  }
  flushProse();

  return segs;
}
