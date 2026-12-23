import * as jmespath from "jmespath";
import { cutAtCodeUnits } from "../channels/text";

/**
 * MCP 大结果整形（借鉴 DoroBot HOME-362-02 思路）。
 *
 * 超过预算的 JSON 结果不再盲截断：完整 payload 留在服务端（有界 LRU + TTL），
 * 模型先看到结构摘要与句柄，再用只读 JMESPath 工具 `query_result` 精确取数。
 * 句柄按 (botId, actorId) 隔离，避免跨 Bot/跨用户读取彼此的结果。
 */
export const DEFAULT_RESULT_BUDGET = 8_000;
export const MAX_HELD_RESULTS = 64;
export const MAX_HELD_BYTES = 64 * 1024 * 1024;
export const HELD_RESULT_TTL_MS = 30 * 60_000;

export const QUERY_RESULT_TOOL_NAME = "query_result";
export const QUERY_RESULT_DESCRIPTION =
  "Query a large MCP tool result that was stored in full instead of truncated. Pass the result handle (for example \"r3\") and a JMESPath expression (for example \"items[0:5].name\" or \"items[?status=='open'].id\"). Read-only; only reads results already returned to this Bot.";

export type HeldResultScope = {
  botId: string;
  actorId: string;
};

type HeldResult = {
  handle: string;
  scopeKey: string;
  text: string;
  bytes: number;
  createdAt: number;
  lastAccessedAt: number;
};

const held = new Map<string, HeldResult>();
let nextHandle = 1;
let heldBytes = 0;

function scopeKey(scope: HeldResultScope): string {
  return `${scope.botId}\0${scope.actorId}`;
}

function pruneHeld(now = Date.now()): void {
  for (const [handle, entry] of held) {
    if (now - entry.lastAccessedAt > HELD_RESULT_TTL_MS) {
      held.delete(handle);
      heldBytes -= entry.bytes;
    }
  }
  while (held.size > MAX_HELD_RESULTS || heldBytes > MAX_HELD_BYTES) {
    const oldest = held.keys().next().value;
    if (oldest === undefined) break;
    const entry = held.get(oldest);
    held.delete(oldest);
    if (entry) heldBytes -= entry.bytes;
  }
}

/** 测试用：清空进程内保存的大结果。 */
export function resetHeldResultsForTests(): void {
  held.clear();
  heldBytes = 0;
  nextHandle = 1;
}

function holdResult(scope: HeldResultScope, text: string): string | null {
  pruneHeld();
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MAX_HELD_BYTES) return null;
  const handle = `r${nextHandle++}`;
  const now = Date.now();
  held.set(handle, {
    handle,
    scopeKey: scopeKey(scope),
    text,
    bytes,
    createdAt: now,
    lastAccessedAt: now,
  });
  heldBytes += bytes;
  pruneHeld();
  return held.has(handle) ? handle : null;
}

function boundedJson(value: unknown, maxChars: number, depth = 0): string {
  if (maxChars <= 0) return "";
  if (typeof value === "string") {
    const clipped =
      value.length > maxChars ? value.slice(0, maxChars) : value;
    return JSON.stringify(clipped);
  }
  if (value === null || typeof value === "number" || typeof value === "boolean")
    return String(value);
  if (value === undefined) return "null";
  if (
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  )
    return JSON.stringify(String(value));
  if (depth > 4) return "…";
  if (Array.isArray(value)) {
    let out = "[";
    for (let i = 0; i < value.length && out.length < maxChars; i += 1) {
      if (i > 0) out += ",";
      out += boundedJson(value[i], maxChars - out.length - 1, depth + 1);
    }
    if (value.length > 0 && out.length >= maxChars) out += "…";
    return `${out}]`;
  }
  if (typeof value === "object") {
    let out = "{";
    const entries = Object.entries(value as Record<string, unknown>);
    for (let i = 0; i < entries.length && out.length < maxChars; i += 1) {
      const [key, entry] = entries[i] ?? ["", undefined];
      if (i > 0) out += ",";
      out += `${JSON.stringify(key)}:${boundedJson(
        entry,
        maxChars - out.length - 2,
        depth + 1,
      )}`;
    }
    if (entries.length > 0 && out.length >= maxChars) out += "…";
    return `${out}}`;
  }
  return "";
}

function previewValue(value: unknown, maxChars: number): string {
  try {
    const json = boundedJson(value, maxChars);
    return json.length > maxChars ? `${json.slice(0, maxChars)}…` : json;
  } catch {
    return String(value).slice(0, maxChars);
  }
}

function describeShape(value: unknown, budget: number): string {
  const lines: string[] = [];
  let used = 0;
  const push = (line: string) => {
    const next = used + line.length + 1;
    if (next > budget) return false;
    lines.push(line);
    used = next;
    return true;
  };

  if (Array.isArray(value)) {
    push(`root: array of ${value.length} item(s)`);
    if (value.length > 0) {
      push(`item[0]: ${previewValue(value[0], 600)}`);
    }
    if (value.length > 1) {
      push(`item[1]: ${previewValue(value[1], 400)}`);
    }
  } else if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    push(
      `root: object with ${keys.length} key(s): ${keys.slice(0, 40).join(", ")}${keys.length > 40 ? ", …" : ""}`,
    );
    for (const key of keys.slice(0, 20)) {
      const entry = obj[key];
      if (Array.isArray(entry)) {
        const first = entry[0];
        const itemKeys =
          first !== null &&
          typeof first === "object" &&
          !Array.isArray(first)
            ? Object.keys(first as Record<string, unknown>)
                .slice(0, 20)
                .join(", ")
            : "";
        if (
          !push(
            `- ${key}: array[${entry.length}]${itemKeys ? ` of objects with keys: ${itemKeys}` : ""}`,
          )
        ) {
          break;
        }
        if (entry.length > 0) {
          if (!push(`  first: ${previewValue(entry[0], 300)}`)) break;
        }
      } else if (entry !== null && typeof entry === "object") {
        if (
          !push(
            `- ${key}: object with keys: ${Object.keys(entry as Record<string, unknown>)
              .slice(0, 20)
              .join(", ")}`,
          )
        ) {
          break;
        }
      } else if (!push(`- ${key}: ${previewValue(entry, 200)}`)) {
        break;
      }
    }
  } else {
    push(`root: ${previewValue(value, 600)}`);
  }
  return lines.join("\n");
}

export type ShapedMcpResult = {
  text: string;
  truncated: boolean;
  /** True when the full payload was held and a handle was returned. */
  held: boolean;
};

/**
 * 结果超过预算且是 JSON 时，保存完整 payload 并返回结构摘要 + 句柄。
 * 非 JSON 或未超预算时原样返回（`held: false`），由调用方决定是否退回可见截断。
 */
export function shapeMcpResult(
  text: string,
  scope: HeldResultScope,
  budget = DEFAULT_RESULT_BUDGET,
): ShapedMcpResult {
  if (text.length <= budget) {
    return { text, truncated: false, held: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { text, truncated: false, held: false };
  }
  const handle = holdResult(scope, text);
  if (!handle) return { text, truncated: false, held: false };
  const header = `[result ${handle}: ${text.length} chars, stored in full. Use ${QUERY_RESULT_TOOL_NAME}({ result: "${handle}", query: "<JMESPath>" }) to read parts.]`;
  const shape = describeShape(
    parsed,
    Math.max(400, budget - header.length - 20),
  );
  return {
    text: `${header}\nShape:\n${shape}`,
    truncated: true,
    held: true,
  };
}

export type QueryHeldResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; error: string };

/** 在已保存的完整结果上执行只读 JMESPath 查询，返回仍受预算约束。 */
export function queryHeldResult(
  scope: HeldResultScope,
  handle: string,
  query: string,
  budget = DEFAULT_RESULT_BUDGET,
): QueryHeldResult {
  pruneHeld();
  const trimmedHandle = handle.trim();
  const entry = held.get(trimmedHandle);
  if (!entry || entry.scopeKey !== scopeKey(scope)) {
    return {
      ok: false,
      error: `结果 ${trimmedHandle || "(空)"} 不存在或已过期，请重新调用原工具获取。`,
    };
  }
  entry.lastAccessedAt = Date.now();
  held.delete(trimmedHandle);
  held.set(trimmedHandle, entry);
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return { ok: false, error: "query 不能为空。" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry.text);
  } catch {
    return { ok: false, error: "保存的结果不是 JSON，无法查询。" };
  }
  let result: unknown;
  try {
    result = jmespath.search(parsed, trimmedQuery);
  } catch (error) {
    return {
      ok: false,
      error: `JMESPath 查询无效：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (result === undefined) {
    return {
      ok: true,
      text: "查询没有匹配到任何结果（undefined）。",
      truncated: false,
    };
  }
  if (
    typeof result === "function" ||
    typeof result === "symbol" ||
    typeof result === "bigint"
  ) {
    return {
      ok: false,
      error: "查询结果不是可序列化的 JSON 值，请换一个表达式。",
    };
  }
  let serialized: string | undefined;
  try {
    serialized =
      typeof result === "string" ? result : JSON.stringify(result, null, 2);
  } catch {
    return {
      ok: false,
      error: "查询结果无法序列化为 JSON，请换一个表达式。",
    };
  }
  if (serialized === undefined) {
    return {
      ok: false,
      error: "查询结果无法序列化为 JSON，请换一个表达式。",
    };
  }
  if (serialized.length <= budget) {
    return { ok: true, text: serialized, truncated: false };
  }
  return {
    ok: true,
    text: `${cutAtCodeUnits(serialized, budget)}\n\n[truncated: query returned ${serialized.length} characters; narrow the query or use a projection]`,
    truncated: true,
  };
}
