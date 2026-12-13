import { type ReactNode, useEffect, useRef, useState } from "react";

/**
 * 零 dangerouslySetInnerHTML 的安全轻量 Markdown 渲染器（用于 Side Panel 流式气泡）。
 */

function renderInline(text: string, prefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null = tokenRe.exec(text);

  while (match !== null) {
    const start = match.index;
    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start));
    }
    const token = match[0];
    const key = `${prefix}-${start}`;

    if (token.startsWith("`") && token.endsWith("`")) {
      nodes.push(<code key={key}>{token.slice(1, -1)}</code>);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (match[2] && match[3]) {
      nodes.push(
        <a key={key} href={match[3]} target="_blank" rel="noopener noreferrer">
          {match[2]}
        </a>,
      );
    } else {
      nodes.push(token);
    }

    lastIndex = start + token.length;
    match = tokenRe.exec(text);
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return nodes;
}

interface ListEntry {
  key: string;
  text: string;
}

type TableAlignment = "left" | "center" | "right" | undefined;

interface TableCell {
  key: string;
  text: string;
  align?: TableAlignment;
}

interface TableRow {
  key: string;
  cells: TableCell[];
}

interface TableData {
  headers: TableCell[];
  rows: TableRow[];
}

interface Block {
  key: string;
  kind:
    | "code"
    | "paragraph"
    | "list"
    | "ordered-list"
    | "quote"
    | "heading"
    | "table";
  lines: string[];
  items?: ListEntry[];
  lang?: string;
  level?: 1 | 2 | 3 | 4 | 5 | 6;
  start?: number;
  table?: TableData;
}

const HEADING_RE = /^(#{1,6})\s+(.+?)(?:\s+#+\s*)?$/;
const UNORDERED_LIST_RE = /^[-*+]\s+/;
const ORDERED_LIST_RE = /^(\d+)[.)]\s+/;
const TABLE_DELIMITER_CELL_RE = /^:?-{3,}:?$/;

/**
 * 拆分单行 GFM 表格单元格，尊重反斜杠转义（`\|`）与行内代码跨度（`` `a|b` ``）。
 */
function splitTableRow(rawLine: string): string[] | null {
  const trimmed = rawLine.trim();
  if (!trimmed.includes("|")) return null;

  const cells: string[] = [];
  let current = "";
  let inCode = false;
  let escaped = false;
  let pipeCount = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? "";
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inCode) {
      const next = trimmed[i + 1];
      if (next === "|") {
        escaped = true;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      current += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      pipeCount += 1;
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (escaped) {
    current += "\\";
  }
  cells.push(current.trim());

  if (pipeCount === 0) return null;

  if (trimmed.startsWith("|") && cells.length > 1 && cells[0] === "") {
    cells.shift();
  }
  if (
    trimmed.endsWith("|") &&
    !trimmed.endsWith("\\|") &&
    cells.length > 1 &&
    cells[cells.length - 1] === ""
  ) {
    cells.pop();
  }

  return cells.length > 0 ? cells : null;
}

function parseTableAlignments(rawLine: string): TableAlignment[] | null {
  const cells = splitTableRow(rawLine);
  if (!cells || cells.length === 0) return null;
  const alignments: TableAlignment[] = [];
  for (const cell of cells) {
    const compact = cell.replace(/\s+/g, "");
    if (!TABLE_DELIMITER_CELL_RE.test(compact)) {
      return null;
    }
    const left = compact.startsWith(":");
    const right = compact.endsWith(":");
    if (left && right) {
      alignments.push("center");
    } else if (right) {
      alignments.push("right");
    } else if (left) {
      alignments.push("left");
    } else {
      alignments.push(undefined);
    }
  }
  return alignments;
}

function isTableStart(lines: string[], index: number): boolean {
  if (index + 1 >= lines.length) return false;
  const headerCells = splitTableRow(lines[index] ?? "");
  if (!headerCells) return false;
  const alignments = parseTableAlignments(lines[index + 1] ?? "");
  return Boolean(alignments && alignments.length === headerCells.length);
}

function normalizeRow(cells: string[], columnCount: number): string[] {
  if (cells.length === columnCount) return cells;
  if (cells.length > columnCount) return cells.slice(0, columnCount);
  return [...cells, ...Array<string>(columnCount - cells.length).fill("")];
}

function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const start = i;
      const lang = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({
        key: `code-${start}`,
        kind: "code",
        lines: codeLines,
        lang,
      });
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1]?.length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({
        key: `h-${i}`,
        kind: "heading",
        level,
        lines: [headingMatch[2] ?? ""],
      });
      i += 1;
      continue;
    }

    if (isTableStart(lines, i)) {
      const start = i;
      const rawHeaders = splitTableRow(lines[i] ?? "") ?? [];
      const alignments = parseTableAlignments(lines[i + 1] ?? "") ?? [];
      const headers: TableCell[] = rawHeaders.map((text, col) => ({
        key: `th-${start}-${col}`,
        text,
        align: alignments[col],
      }));
      i += 2;
      const rows: TableRow[] = [];
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (
          !rowLine ||
          rowLine.startsWith("```") ||
          HEADING_RE.test(rowLine) ||
          /^>\s?/.test(rowLine) ||
          UNORDERED_LIST_RE.test(rowLine) ||
          ORDERED_LIST_RE.test(rowLine)
        ) {
          break;
        }
        const parsedRow = splitTableRow(lines[i] ?? "");
        if (!parsedRow) break;
        const rowLineNumber = i;
        const normalized = normalizeRow(parsedRow, headers.length);
        rows.push({
          key: `tr-${rowLineNumber}`,
          cells: normalized.map((text, col) => ({
            key: `td-${rowLineNumber}-${col}`,
            text,
            align: alignments[col],
          })),
        });
        i += 1;
      }
      blocks.push({
        key: `table-${start}`,
        kind: "table",
        lines: [],
        table: { headers, rows },
      });
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const start = i;
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test((lines[i] ?? "").trim())) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({
        key: `quote-${start}`,
        kind: "quote",
        lines: quoteLines,
      });
      continue;
    }

    if (UNORDERED_LIST_RE.test(trimmed)) {
      const start = i;
      const items: ListEntry[] = [];
      while (i < lines.length && UNORDERED_LIST_RE.test((lines[i] ?? "").trim())) {
        const text = (lines[i] ?? "").trim().replace(UNORDERED_LIST_RE, "");
        items.push({ key: `li-${i}`, text });
        i += 1;
      }
      blocks.push({
        key: `list-${start}`,
        kind: "list",
        lines: [],
        items,
      });
      continue;
    }

    const orderedFirstMatch = ORDERED_LIST_RE.exec(trimmed);
    if (orderedFirstMatch) {
      const start = i;
      const startNumber = Number.parseInt(orderedFirstMatch[1] ?? "1", 10);
      const items: ListEntry[] = [];
      while (i < lines.length && ORDERED_LIST_RE.test((lines[i] ?? "").trim())) {
        const text = (lines[i] ?? "").trim().replace(ORDERED_LIST_RE, "");
        items.push({ key: `oli-${i}`, text });
        i += 1;
      }
      blocks.push({
        key: `olist-${start}`,
        kind: "ordered-list",
        lines: [],
        items,
        start: Number.isFinite(startNumber) && startNumber > 1 ? startNumber : undefined,
      });
      continue;
    }

    const start = i;
    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = (lines[i] ?? "").trim();
      if (
        !cur ||
        cur.startsWith("```") ||
        HEADING_RE.test(cur) ||
        /^>\s?/.test(cur) ||
        UNORDERED_LIST_RE.test(cur) ||
        ORDERED_LIST_RE.test(cur) ||
        isTableStart(lines, i)
      ) {
        break;
      }
      paraLines.push(lines[i] ?? "");
      i += 1;
    }
    blocks.push({
      key: `p-${start}`,
      kind: "paragraph",
      lines: paraLines,
    });
  }

  return blocks;
}

function CodeBlock({ code, lang }: { code: string; lang?: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
      }
      timerRef.current = setTimeout(() => {
        setCopied(false);
        timerRef.current = null;
      }, 1500);
    } catch {
      // Clipboard API may be unavailable or denied in restricted contexts; degrade silently.
    }
  };

  return (
    <div className="sp-md-code-block" data-lang={lang || undefined}>
      <div className="sp-md-code-head">
        <span className="sp-md-code-lang">{lang || "code"}</span>
        <button
          aria-label={copied ? "已复制代码" : "复制代码"}
          className="sp-md-code-copy"
          onClick={() => void handleCopy()}
          type="button"
        >
          {copied ? "已复制" : "复制"}
        </button>
      </div>
      <pre data-lang={lang || undefined}>
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderHeading(block: Block): ReactNode {
  const content = renderInline(block.lines[0] ?? "", block.key);
  switch (block.level) {
    case 1:
      return <h1 key={block.key}>{content}</h1>;
    case 2:
      return <h2 key={block.key}>{content}</h2>;
    case 3:
      return <h3 key={block.key}>{content}</h3>;
    case 4:
      return <h4 key={block.key}>{content}</h4>;
    case 5:
      return <h5 key={block.key}>{content}</h5>;
    default:
      return <h6 key={block.key}>{content}</h6>;
  }
}

export function SimpleMarkdown({ content }: { content: string }) {
  const blocks = parseBlocks(content);
  return (
    <div className="sp-md">
      {blocks.map((block) => {
        if (block.kind === "code") {
          return (
            <CodeBlock
              code={block.lines.join("\n")}
              key={block.key}
              lang={block.lang}
            />
          );
        }
        if (block.kind === "heading") {
          return renderHeading(block);
        }
        if (block.kind === "table" && block.table) {
          const { headers, rows } = block.table;
          return (
            <div className="sp-md-table-wrap" key={block.key}>
              <table>
                <thead>
                  <tr>
                    {headers.map((header) => (
                      <th
                        key={header.key}
                        style={
                          header.align ? { textAlign: header.align } : undefined
                        }
                      >
                        {renderInline(header.text, header.key)}
                      </th>
                    ))}
                  </tr>
                </thead>
                {rows.length > 0 ? (
                  <tbody>
                    {rows.map((row) => (
                      <tr key={row.key}>
                        {row.cells.map((cell) => (
                          <td
                            key={cell.key}
                            style={
                              cell.align ? { textAlign: cell.align } : undefined
                            }
                          >
                            {renderInline(cell.text, cell.key)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                ) : null}
              </table>
            </div>
          );
        }
        if (block.kind === "quote") {
          return (
            <blockquote key={block.key}>
              {renderInline(block.lines.join(" "), block.key)}
            </blockquote>
          );
        }
        if (block.kind === "list") {
          return (
            <ul key={block.key}>
              {(block.items ?? []).map((entry) => (
                <li key={entry.key}>{renderInline(entry.text, entry.key)}</li>
              ))}
            </ul>
          );
        }
        if (block.kind === "ordered-list") {
          return (
            <ol key={block.key} start={block.start}>
              {(block.items ?? []).map((entry) => (
                <li key={entry.key}>{renderInline(entry.text, entry.key)}</li>
              ))}
            </ol>
          );
        }
        return (
          <p key={block.key}>
            {renderInline(block.lines.join("\n"), block.key)}
          </p>
        );
      })}
    </div>
  );
}
