/**
 * Stable ops / observability event codes (PRD-P1-02).
 *
 * Grep production logs for `"code":"OPS_…"` or `"code":"SEND_…"`. Keep codes SHORT, STABLE, and
 * free of secrets or SQL. Prefer these over free-form English when a failure should enter an
 * error budget. Adding a code is cheap; renaming one is a breaking change for monitors.
 */
export const OPS_CODES = {
  /** Aggregated admin health reported overall failure. */
  HEALTH_DEGRADED: "OPS_HEALTH_DEGRADED",
  /** Database ping failed inside /api/admin/health. */
  HEALTH_DB: "OPS_HEALTH_DB",
  /** Magpie was configured but unreachable. */
  HEALTH_MAGPIE: "OPS_HEALTH_MAGPIE",
  /** Computer node was configured but /health failed. */
  HEALTH_COMPUTER: "OPS_HEALTH_COMPUTER",
  /** Selected DSH runtime identity, protocol, or persisted session is unavailable. */
  HEALTH_DSH: "OPS_HEALTH_DSH",
  /** Post-deploy smoke suite failed a hard check (version / capabilities / aggregate). */
  SMOKE_HARD_FAIL: "OPS_SMOKE_HARD_FAIL",
  /** Admin model round-trip smoke failed (advisory unless STRICT_MODEL_SMOKE=1). */
  SMOKE_MODEL_FAIL: "OPS_SMOKE_MODEL_FAIL",
  /** Chat send never reached the server (tunnel / offline). */
  SEND_UNREACHABLE: "SEND_UNREACHABLE",
  /** Send hung: run neither persisted nor finished within send watchdog. */
  SEND_HANG: "SEND_HANG",
  /** Message persisted but reply never finished within reply watchdog. */
  SEND_REPLY_HANG: "SEND_REPLY_HANG",
  /** Live computer stream dropped without a clean close. */
  STREAM_DISCONNECT: "STREAM_DISCONNECT",
  /** Outbound fetch refused by SSRF / egress floor. */
  SSRF_DENIED: "SSRF_DENIED",
} as const;

export type OpsCode = (typeof OPS_CODES)[keyof typeof OPS_CODES];

const SENSITIVE_KEY_PARTS = [
  "token",
  "secret",
  "password",
  "apikey",
  "api_key",
  "authorization",
  "cookie",
] as const;
const MAX_FIELD_LENGTH = 512;
const TRUNCATION_SUFFIX = "…[truncated]";

function isSensitiveKey(key: string): boolean {
  const lower = key.toLowerCase();
  return SENSITIVE_KEY_PARTS.some((part) => lower.includes(part));
}

function sanitizeStringField(key: string, value: string): string {
  if (isSensitiveKey(key) && value.length > 0) return "[REDACTED]";
  if (value.length > MAX_FIELD_LENGTH) {
    return `${value.slice(0, MAX_FIELD_LENGTH)}${TRUNCATION_SUFFIX}`;
  }
  return value;
}

/** One greppable JSON line for ops dashboards. Never put secrets or SQL in `fields`. */
export function opsLogLine(
  code: OpsCode,
  fields: Record<string, string | number | boolean | null | undefined> = {},
): string {
  const body: Record<string, unknown> = { type: "ops", code };
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    body[key] = typeof value === "string" ? sanitizeStringField(key, value) : value;
  }
  return JSON.stringify(body);
}
