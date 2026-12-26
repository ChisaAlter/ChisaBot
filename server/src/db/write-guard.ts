/**
 * 结构性写守卫（借鉴 OpenBot #40424 的思路，不复制其代码）：共享表上一句不带 WHERE 的
 * UPDATE/DELETE 能一次清空整张表——agent 一次手滑、一段拼接错的 SQL、或调用方漏传条件的 bug
 * 都会变成不可逆的数据丢失。这类语句在 ChisaBot 的业务代码里没有任何合法用途（全表重写只有
 * TRUNCATE 一种合理形态，而它不会被误判）。
 *
 * 守卫放在所有 SQL 进入 PostgreSQL/PGlite 前的最后一层（Bun SQL 的 `unsafe` 与模板标签、
 * PGlite 的 `query`/`exec`），因此对 drizzle 查询构建器、手写 `sql.unsafe`、事务内联 SQL 同时生效：
 * 带真实条件的写照常通过，恒真 WHERE（`WHERE 1=1`、`WHERE true` 等）与缺席的 WHERE 一样被拒绝。
 */

function stripCommentsAndLiterals(sqlText: string): string {
  let out = "";
  let i = 0;
  const n = sqlText.length;
  while (i < n) {
    const ch = sqlText[i];
    const next = sqlText[i + 1];
    if (ch === "-" && next === "-") {
      const end = sqlText.indexOf("\n", i);
      i = end === -1 ? n : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sqlText[i] === "/" && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === "*" && sqlText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (sqlText[i] === '"') {
          if (sqlText[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "$") {
      const tagMatch = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sqlText.slice(i));
      if (tagMatch) {
        const tag = tagMatch[0];
        const close = sqlText.indexOf(tag, i + tag.length);
        i = close === -1 ? n : close + tag.length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

const TRIVIAL_WHERE_RE =
  /^\(?\s*(?:true|1\s*=\s*1|1\s+is\s+not\s+null|null\s+is\s+null|0\s*=\s*0|'[^']*'\s*=\s*'[^']*')\s*\)?$/i;

function isTriviallyTrueWhere(condition: string): boolean {
  let expr = condition.trim();
  // Peel redundant outer parentheses: ((true)) → true
  while (expr.startsWith("(") && expr.endsWith(")")) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < expr.length; i++) {
      if (expr[i] === "(") depth += 1;
      else if (expr[i] === ")") {
        depth -= 1;
        if (depth === 0 && i < expr.length - 1) {
          wraps = false;
          break;
        }
      }
    }
    if (!wraps) break;
    expr = expr.slice(1, -1).trim();
  }
  return TRIVIAL_WHERE_RE.test(expr);
}

/**
 * Splits a cleaned (comment- and literal-free) SQL string into top-level statements.
 * CTE bodies, subqueries and parenthesised expressions stay inside their statement:
 * splitting happens at depth zero only.
 */
function splitStatements(cleaned: string): string[] {
  const statements: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ";" && depth === 0) {
      statements.push(cleaned.slice(start, i));
      start = i + 1;
    }
  }
  statements.push(cleaned.slice(start));
  return statements.map((s) => s.trim()).filter((s) => s.length > 0);
}

const WORD_RE = /[a-z]+/g;

/**
 * Yields `[word, depth]` pairs for every lowercase word in `text` (which must already be
 * lowercase), tracking parenthesis depth across the whole scan.
 */
function* wordsWithDepth(
  text: string,
): Generator<{ word: string; index: number; depth: number }> {
  let depth = 0;
  let pos = 0;
  for (const match of text.matchAll(WORD_RE)) {
    const index = match.index ?? 0;
    while (pos < index) {
      const c = text[pos];
      if (c === "(") depth += 1;
      else if (c === ")") depth = Math.max(0, depth - 1);
      pos += 1;
    }
    yield { word: match[0], index, depth };
  }
}

/**
 * The write verb one statement executes, or null when the statement is not a guarded write.
 * Handles a leading `with` clause: the CTE list is all names, `as` and parenthesised bodies,
 * so the verb is the first depth-zero word that is one of the statement-leading keywords.
 */
function writeVerbOf(statement: string): "update" | "delete" | null {
  const lower = statement.toLowerCase();
  let first = true;
  let isWith = false;
  for (const { word, depth } of wordsWithDepth(lower)) {
    if (depth !== 0) continue;
    if (first) {
      first = false;
      if (word === "update" || word === "delete") return word;
      if (word !== "with") return null;
      isWith = true;
      continue;
    }
    if (!isWith) return null;
    if (word === "update" || word === "delete") return word;
    if (
      word === "select" ||
      word === "insert" ||
      word === "values" ||
      word === "table"
    ) {
      return null;
    }
    // Any other depth-zero word is part of the CTE list (a name, `as`, `materialized`,
    // `not`, `recursive`): keep scanning.
  }
  return null;
}

function isWordAt(lower: string, keyword: string, index: number): boolean {
  if (!lower.startsWith(keyword, index)) return false;
  const before = index === 0 ? " " : lower[index - 1];
  const afterIndex = index + keyword.length;
  const after = afterIndex >= lower.length ? " " : lower[afterIndex];
  return /[^a-z0-9_$]/.test(before) && /[^a-z0-9_$]/.test(after);
}

const CONDITION_BOUNDING_KEYWORDS = [
  "returning",
  "group",
  "order",
  "limit",
  "offset",
  "for",
  "union",
  "intersect",
  "except",
  "fetch",
  "window",
];

/**
 * Finds the first top-level `where` keyword in the statement and the condition text after it.
 * Parenthesised subqueries (`WHERE x IN (SELECT ...)`, `EXISTS (...)`, CTE bodies) are skipped
 * by depth: their keywords neither satisfy nor bound the outer condition.
 */
function extractTopLevelWhere(statement: string): {
  found: boolean;
  condition: string | null;
} {
  const lower = statement.toLowerCase();
  let depth = 0;
  let whereStart = -1;
  for (let i = 0; i < lower.length; i++) {
    const ch = lower[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && isWordAt(lower, "where", i)) {
      whereStart = i + 5;
      break;
    }
  }
  if (whereStart === -1) return { found: false, condition: null };
  depth = 0;
  let end = statement.length;
  let done = false;
  for (let j = whereStart; j < lower.length && !done; j++) {
    const ch = lower[j];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && /[a-z]/.test(ch)) {
      for (const keyword of CONDITION_BOUNDING_KEYWORDS) {
        if (isWordAt(lower, keyword, j)) {
          end = j;
          done = true;
          break;
        }
      }
    }
  }
  return { found: true, condition: statement.slice(whereStart, end) };
}

/**
 * Opt-out marker for the rare intentional full-table write (a single-active-flag flip in a
 * tiny config table, or a test fixture wiping rows between cases). Written as a SQL comment
 * anywhere in the statement: `WHERE-less write intended: <reason>`. The reason text is
 * required so the marker is never pasted in silently; tests and the one production caller
 * name why this statement is safe. Every other statement stays guarded.
 */
const INTENDED_MARKER_RE =
  /\/\*\s*whereless\s+write\s+intended\s*:\s*\S[^*]*\*\/|--\s*whereless\s+write\s+intended\s*:\s*\S[^\n]*/i;

function hasIntendedMarker(sqlText: string): boolean {
  return INTENDED_MARKER_RE.test(sqlText);
}

/** Why one statement was refused, or null when it is allowed through. */
export function whereLessWriteViolation(sqlText: string): string | null {
  if (typeof sqlText !== "string" || sqlText.length === 0) return null;
  if (hasIntendedMarker(sqlText)) return null;
  const cleaned = stripCommentsAndLiterals(sqlText);
  for (const statement of splitStatements(cleaned)) {
    const verb = writeVerbOf(statement);
    if (!verb) continue;
    const where = extractTopLevelWhere(statement);
    if (!where.found) {
      return `${verb.toUpperCase()} without a WHERE clause`;
    }
    if (!where.condition || where.condition.trim().length === 0) {
      return `${verb.toUpperCase()} with an empty WHERE clause`;
    }
    if (isTriviallyTrueWhere(where.condition)) {
      return `${verb.toUpperCase()} with a trivially-true WHERE clause (${where.condition.trim().slice(0, 40)})`;
    }
  }
  return null;
}

/**
 * Error thrown when a statement is refused. `code` is stable for tests and log filtering;
 * the statement text itself never appears in the message (it may carry secrets in literals).
 */
export class WhereLessWriteError extends Error {
  readonly code = "SQL_WRITE_REQUIRES_WHERE";
  constructor(violation: string) {
    super(
      `Refused ${violation}. Shared-table UPDATE/DELETE statements must carry a real, non-trivial WHERE condition; an agent slip or a caller bug must never be able to rewrite or erase a whole table in one statement.`,
    );
    this.name = "WhereLessWriteError";
  }
}

/** Throws when the statement text is a guarded write missing a real WHERE. No-op otherwise. */
export function assertWriteHasWhere(sqlText: string): void {
  const violation = whereLessWriteViolation(sqlText);
  if (violation !== null) throw new WhereLessWriteError(violation);
}
