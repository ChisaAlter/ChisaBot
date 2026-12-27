/**
 * 流式单块 Markdown（表格 / 代码围栏 / 扁平列表）的前缀解析 + HAST 合并纯函数。
 * 这些块没有空行边界，Streamdown 的分块器无法把已定型前缀拆成单独块；这里在块内按完整行封口，
 * 每帧只解析尾段，再把两份 HAST 合并回一整块。拿不准的形状返回 null 回退整块解析。
 */

export type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
};

export type HastRoot = HastNode & { children: HastNode[] };

export type IncrementalBlockKind = "table" | "code" | "list";

export type IncrementalBlockInfo = {
  kind: IncrementalBlockKind;
  key: string;
  body: string;
  stateBody?: string;
  wrap: (bodyPart: string) => string;
};

const TABLE_DELIMITER_CELL_RE = /^:?-{1,}:?$/;
const CODE_FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/;
const ITEM_LINE_RE = /^( {0,3})(?:([-*+])|(\d{1,9})([.)]))([ \t]+)(.*)$/;
const HIDDEN_LIST_END_RE = /\n? {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]*\u200b$/;

function classifyTable(doc: string): IncrementalBlockInfo | null {
  const firstEnd = doc.indexOf("\n");
  const secondEnd =
    firstEnd > 0 ? doc.indexOf("\n", firstEnd + 1) : -1;
  if (secondEnd <= firstEnd + 1) return null;
  const headerLine = doc.slice(0, firstEnd);
  const delimiterLine = doc.slice(firstEnd + 1, secondEnd);
  if (
    !headerLine.trimStart().startsWith("|") ||
    !delimiterLine.trimStart().startsWith("|")
  )
    return null;
  const cells = (line: string) =>
    line
      .trim()
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((cell) => cell.trim());
  const headerCells = cells(headerLine);
  const delimiterCells = cells(delimiterLine);
  if (
    headerCells.length === 0 ||
    delimiterCells.length !== headerCells.length ||
    !delimiterCells.every((cell) => TABLE_DELIMITER_CELL_RE.test(cell))
  ) {
    return null;
  }
  const body = doc.slice(secondEnd + 1);
  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if ((line !== "" || i < lines.length - 1) && !line.trimStart().startsWith("|"))
      return null;
  }
  const head = doc.slice(0, secondEnd + 1);
  return { kind: "table", key: `${headerLine}\n${delimiterLine}`, body, wrap: (part) => `${head}${part}` };
}

function classifyCode(doc: string): IncrementalBlockInfo | null {
  const openEnd = doc.indexOf("\n");
  if (openEnd <= 0) return null;
  const openLine = doc.slice(0, openEnd);
  const openMatch = CODE_FENCE_OPEN_RE.exec(openLine);
  if (!openMatch) return null;
  const marker = openMatch[2] ?? "```";
  const char = marker[0] ?? "`";
  if (char === "`" && (openMatch[3] ?? "").includes("`")) return null;
  const closeRe = new RegExp(`^ {0,3}${char}{${marker.length},}[ \\t]*$`);
  const closeAtEnd = new RegExp(
    `\\n( {0,3})${char}{${marker.length},}[ \\t]*\\s*$`,
  ).exec(doc);
  const header = doc.slice(0, openEnd + 1);
  const closeStart = closeAtEnd ? closeAtEnd.index + 1 : doc.length;
  const body = doc.slice(openEnd + 1, closeStart);
  for (const line of body.split("\n")) {
    if (closeRe.test(line)) return null;
  }
  const closeFence = closeAtEnd
    ? `${closeAtEnd[1] ?? ""}${char.repeat(marker.length)}`
    : `${openMatch[1] ?? ""}${char.repeat(marker.length)}`;
  return {
    kind: "code",
    key: openLine.trim(),
    body,
    wrap: (part) =>
      `${header}${part && !part.endsWith("\n") ? `${part}\n` : part}${closeFence}${
        closeAtEnd ? doc.slice(closeStart + closeFence.length) : ""
      }`,
  };
}

function classifyList(doc: string): IncrementalBlockInfo | null {
  if (!doc || doc.includes("\n\n")) return null;
  const hidden = HIDDEN_LIST_END_RE.exec(doc);
  const stateBody = hidden ? doc.slice(0, hidden.index) : doc;
  const lines = doc.split("\n");
  let shapeKey: string | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line === "" && i === lines.length - 1) continue;
    if (hidden && i === lines.length - 1) continue;
    const match = ITEM_LINE_RE.exec(line);
    if (!match) return null;
    const marker = match[2] ?? match[4] ?? "";
    const shape = `${match[2] ? "u" : "o"}:${match[1] ?? ""}:${marker}`;
    if (shapeKey === null) shapeKey = shape;
    else if (shapeKey !== shape) return null;
  }
  if (shapeKey === null) return null;
  return {
    kind: "list",
    key: shapeKey,
    body: doc,
    ...(hidden ? { stateBody } : {}),
    wrap: (part) => part,
  };
}

export function classifyIncrementalBlock(
  doc: string,
): IncrementalBlockInfo | null {
  if (doc.startsWith("```") || doc.startsWith("~~~")) return classifyCode(doc);
  if (doc.startsWith("|") || doc.startsWith(" |")) return classifyTable(doc);
  return ITEM_LINE_RE.test(doc.split("\n")[0] ?? "")
    ? classifyList(doc)
    : null;
}

function findOnly(root: HastRoot, tagName: string): HastNode | null {
  const elements = root.children.filter(
    (child) => child.type === "element" && child.tagName === tagName,
  );
  return elements.length === 1 ? (elements[0] as HastNode) : null;
}

function findChild(node: HastNode | null, tagName: string): HastNode | null {
  return (
    node?.children?.find(
      (child) => child.type === "element" && child.tagName === tagName,
    ) ?? null
  );
}

function replaceOnly(root: HastRoot, old: HastNode, next: HastNode): HastRoot {
  return {
    ...root,
    children: root.children.map((child) => (child === old ? next : child)),
  };
}

function mergeTable(prefix: HastRoot, tail: HastRoot): HastRoot | null {
  const p = findOnly(prefix, "table");
  const t = findOnly(tail, "table");
  const pb = findChild(p, "tbody");
  const tb = findChild(t, "tbody");
  if (!p || !t || !pb || !tb) return null;
  const mergedBody = {
    ...pb,
    children: [...(pb.children ?? []), ...(tb.children ?? [])],
  };
  const mergedTable = {
    ...p,
    children: (p.children ?? []).map((child) => (child === pb ? mergedBody : child)),
  };
  return replaceOnly(prefix, p, mergedTable);
}

function mergeList(prefix: HastRoot, tail: HastRoot): HastRoot | null {
  const p = findOnly(prefix, "ul") ?? findOnly(prefix, "ol");
  const tag = p?.tagName;
  const t = tag ? findOnly(tail, tag) : null;
  if (!p || !t) return null;
  return replaceOnly(prefix, p, {
    ...p,
    children: [...(p.children ?? []), ...(t.children ?? [])],
  });
}

function codeText(code: HastNode): string | null {
  const children = code.children ?? [];
  if (children.length === 0) return "";
  let text = "";
  for (const child of children) {
    if (child.type !== "text") return null;
    text += child.value ?? "";
  }
  return text;
}

function mergeCode(prefix: HastRoot, tail: HastRoot): HastRoot | null {
  const p = findOnly(prefix, "pre");
  const t = findOnly(tail, "pre");
  const pc = findChild(p, "code");
  const tc = findChild(t, "code");
  if (!p || !t || !pc || !tc) return null;
  const a = codeText(pc);
  const b = codeText(tc);
  if (a === null || b === null) return null;
  const merged = {
    ...p,
    children: (p.children ?? []).map((child) =>
      child === pc
        ? { ...pc, children: [{ type: "text", value: `${a}${b}` }] }
        : child,
    ),
  };
  return replaceOnly(prefix, p, merged);
}

export function mergeIncrementalHast(
  kind: IncrementalBlockKind,
  prefix: HastRoot,
  tail: HastRoot,
): HastRoot | null {
  if (kind === "table") return mergeTable(prefix, tail);
  if (kind === "code") return mergeCode(prefix, tail);
  return mergeList(prefix, tail);
}
