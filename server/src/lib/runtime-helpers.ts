import { createHash, timingSafeEqual } from "node:crypto";

/** Normalize a Date or timestamp string to an ISO-8601 UTC string, preserving nullish inputs. */
export function toIsoString(value: Date | string): string;
export function toIsoString(value: Date | string | null | undefined): string | null;
export function toIsoString(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

/** Normalize a Date or timestamp string to ISO-8601 UTC, returning `null` for falsy or invalid dates. */
export function toSafeIsoString(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Convert a `Date` to ISO-8601 UTC, pass strings through unchanged, and return `null` only for `null`. */
export function toIsoStringPassthrough(
  value: Date | string | null,
): string | null {
  return value === null
    ? null
    : value instanceof Date
      ? value.toISOString()
      : value;
}

/** Detach a Node/Bun timer from blocking clean process shutdown when `.unref` is available. */
export function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

/** Constant-time string comparison via UTF-8 byte length check + `timingSafeEqual`. */
export function sameTimingSafeString(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  return leftBuf.length === rightBuf.length && timingSafeEqual(leftBuf, rightBuf);
}

/** Compute a lowercase 64-character SHA-256 hex digest from a UTF-8 string or raw bytes. */
export function sha256Hex(value: string | Uint8Array): string {
  return typeof value === "string"
    ? createHash("sha256").update(value, "utf8").digest("hex")
    : createHash("sha256").update(value).digest("hex");
}

/** Constant-time secret equality via SHA-256 digests to avoid length leaks. */
export function sameSecretDigest(presented: string, expected: string): boolean {
  if (!presented || !expected) return false;
  const digestA = createHash("sha256").update(presented, "utf8").digest();
  const digestB = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

/** Return the non-sensitive trailing 4-char hint of an API key (only if length >= 8). */
export function secretLast4Hint(secret: string | undefined): string {
  const trimmed = secret?.trim() ?? "";
  return trimmed.length >= 8 ? trimmed.slice(-4) : "";
}
