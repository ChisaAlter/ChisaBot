/**
 * Lossless normalization for tool result text before it reaches the model.
 *
 * - Strips ANSI escape sequences (terminal color/cursor control).
 * - Resolves carriage-return progress-bar overwrites (`\r` without `\n`) to the final
 *   visible line, while preserving CRLF as a normal newline.
 * - Compacts pretty-printed JSON when it saves at least 10%, skipping payloads that
 *   contain 16+ digit integers so 64-bit identifiers never lose precision.
 */

import { z } from "zod";

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");
const ANSI_OSC_RE = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, "g");
const LONG_INTEGER_RE = /\d{16,}/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "");
}

export function resolveCarriageReturns(text: string): string {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.includes("\r")) return normalized;
  return normalized
    .split("\n")
    .map((line) => {
      const last = line.lastIndexOf("\r");
      return last === -1 ? line : line.slice(last + 1);
    })
    .join("\n");
}

export function compactJsonText(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return text;
  if (LONG_INTEGER_RE.test(text)) return text;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const compacted = JSON.stringify(parsed);
    if (typeof compacted !== "string") return text;
    return compacted.length <= text.length * 0.9 ? compacted : text;
  } catch {
    return text;
  }
}

export function normalizeToolResultText(text: string): string {
  if (!text) return text;
  return compactJsonText(resolveCarriageReturns(stripAnsi(text)));
}


/**
 * Names each argument field the tool's schema would drop without a word.
 *
 * A plain `z.object` strips unknown keys, so a model that passes `endsAt` or
 * `status: "paused"` gets the same success answer as one that passed nothing:
 * it then tells the person the setting was saved. Strict schemas already refuse
 * the call loudly, so only silently-stripped top-level fields are returned.
 */
export function droppedToolArgumentFields(
  parameters: unknown,
  args: unknown,
): string[] {
  if (!(parameters instanceof z.ZodObject)) return [];
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const shape = parameters.shape as Record<string, unknown>;
  if (!parameters.safeParse(args).success) return [];
  return Object.keys(args as Record<string, unknown>).filter(
    (key) => !Object.hasOwn(shape, key),
  );
}

const DROPPED_ARGUMENT_NOTE = (fields: readonly string[]) =>
  `未支持的参数已忽略、没有生效（不要当作已保存）：${fields.join("、")}`;

/** Adds an explicit note to a tool result whenever input fields were silently ignored. */
export function withDroppedArgumentNote<T>(
  result: T,
  fields: readonly string[],
): T {
  if (fields.length === 0) return result;
  if (typeof result === "string") {
    const trimmed = result.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return JSON.stringify({
            ...(parsed as Record<string, unknown>),
            ignoredArguments: [...fields],
            ignoredArgumentsNote: DROPPED_ARGUMENT_NOTE(fields),
          }) as T;
        }
        return `${result}\n（${DROPPED_ARGUMENT_NOTE(fields)}）` as T;
      } catch {
        // not JSON; fall through to the plain-text note
      }
    }
    return `${result}\n（${DROPPED_ARGUMENT_NOTE(fields)}）` as T;
  }
  if (
    result &&
    typeof result === "object" &&
    !Array.isArray(result) &&
    !(result instanceof Uint8Array)
  ) {
    return {
      ...(result as Record<string, unknown>),
      ignoredArguments: [...fields],
      ignoredArgumentsNote: DROPPED_ARGUMENT_NOTE(fields),
    } as T;
  }
  return result;
}

/**
 * Wraps one tool so its declared schema and its result agree: any argument
 * field the schema would strip is named in the result instead of vanishing.
 */
export function withHonestArguments<
  T extends {
    parameters?: unknown;
    execute: (...args: never[]) => unknown;
  },
>(tool: T): T {
  const captured = tool.parameters;
  const run = tool.execute;
  return {
    ...tool,
    execute: (async (...args: unknown[]) => {
      const fields = droppedToolArgumentFields(captured, args[0]);
      const result = await (run as (...a: unknown[]) => unknown)(...args);
      return withDroppedArgumentNote(result, fields);
    }) as T["execute"],
  };
}
