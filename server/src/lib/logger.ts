import { currentRequestContext } from "../observability/request-context";
import { redactPublicText } from "../public-error";

/**
 * The one server logger (HOME-422-07).
 *
 * Every line is a single JSON object on stdout/stderr with `ts`, `level`, optional `msg`, the
 * caller's structured fields, and `requestId` when a request is in scope. Strings are passed
 * through `redactPublicText` so credentials, internal addresses and SQL never reach the log.
 *
 * Existing call sites pass either a message plus values (`logger.warn("failed", error)`) or a
 * pre-serialized JSON object (`logger.info(JSON.stringify({ type: "sweep", ... }))`); both keep
 * their fields instead of being flattened into one opaque string.
 */
export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Record<string, unknown>;

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function configuredLevel(): LogLevel {
  const raw = process.env.CHISABOT_LOG_LEVEL?.trim().toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error")
    return raw;
  return "info";
}

function redactString(text: string): string {
  return redactPublicText(text);
}

function normalizeValue(value: unknown, depth: number): unknown {
  if (typeof value === "string") return redactString(value);
  if (value instanceof Error) {
    const extra = value as Error & { code?: unknown; status?: unknown };
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? { stack: redactString(value.stack) } : {}),
      ...(typeof extra.code === "string" ? { code: extra.code } : {}),
      ...(typeof extra.status === "number" ? { status: extra.status } : {}),
    };
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= 4) return "[truncated]";
  if (Array.isArray(value))
    return value.map((item) => normalizeValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value))
    out[key] = normalizeValue(item, depth + 1);
  return out;
}

function parseJsonObject(text: string): LogFields | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      return parsed as LogFields;
  } catch {
    /* not JSON: keep the original text as the message */
  }
  return null;
}

function collectFields(
  messageOrFields: unknown,
  args: unknown[],
): { msg?: string; fields: LogFields } {
  if (typeof messageOrFields === "string") {
    const parsed = parseJsonObject(messageOrFields);
    if (parsed) {
      const msg =
        typeof parsed.msg === "string"
          ? parsed.msg
          : typeof parsed.message === "string"
            ? parsed.message
            : undefined;
      return { ...(msg !== undefined ? { msg } : {}), fields: parsed };
    }
    const fields: LogFields = {};
    const extra: unknown[] = [];
    let errorIndex = 0;
    for (const arg of args) {
      if (arg instanceof Error) {
        const key = errorIndex === 0 ? "error" : `error${errorIndex + 1}`;
        fields[key] = arg;
        errorIndex += 1;
      } else if (arg && typeof arg === "object" && !Array.isArray(arg)) {
        Object.assign(fields, arg as LogFields);
      } else if (arg !== undefined) {
        extra.push(arg);
      }
    }
    if (extra.length === 1) fields.detail = extra[0];
    else if (extra.length > 1) fields.args = extra;
    return { msg: redactString(messageOrFields), fields };
  }
  if (messageOrFields && typeof messageOrFields === "object") {
    const fields = messageOrFields as LogFields;
    const msg =
      typeof fields.msg === "string"
        ? fields.msg
        : typeof fields.message === "string"
          ? fields.message
          : undefined;
    return { ...(msg !== undefined ? { msg } : {}), fields };
  }
  if (messageOrFields === undefined) return { fields: {} };
  return { msg: String(messageOrFields), fields: {} };
}

export function log(
  level: LogLevel,
  messageOrFields: unknown,
  ...args: unknown[]
): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[configuredLevel()]) return;
  const { msg, fields } = collectFields(messageOrFields, args);
  const normalized = normalizeValue(fields, 0) as LogFields;
  const requestId = currentRequestContext()?.requestId;
  if (requestId && normalized.requestId === undefined)
    normalized.requestId = requestId;
  const payload: LogFields = {
    ...normalized,
    ts: new Date().toISOString(),
    level,
    ...(msg !== undefined ? { msg: redactString(msg) } : {}),
  };
  const line = JSON.stringify(payload);
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else if (level === "debug") console.debug(line);
  else console.info(line);
}

export const logger = {
  debug: (messageOrFields: unknown, ...args: unknown[]) =>
    log("debug", messageOrFields, ...args),
  info: (messageOrFields: unknown, ...args: unknown[]) =>
    log("info", messageOrFields, ...args),
  warn: (messageOrFields: unknown, ...args: unknown[]) =>
    log("warn", messageOrFields, ...args),
  error: (messageOrFields: unknown, ...args: unknown[]) =>
    log("error", messageOrFields, ...args),
};
