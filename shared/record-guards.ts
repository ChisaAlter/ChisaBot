/** Shared zero-dependency runtime guards and byte/number utilities across shared and server modules. */
import { formatByteSize as formatSharedByteSize } from "./format-bytes";

/** Narrow an unknown value to a non-null, non-array object record. */
export function isRecordObject(
  value: unknown,
): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Narrow an unknown value to a plain object (`Object.prototype` or `null` prototype). */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Coerce an unknown value to a non-null, non-array record, falling back to `{}`. */
export function asRecord(value: unknown): Record<string, unknown> {
  return isRecordObject(value) ? value : {};
}

/** Coerce an unknown value to a non-null, non-array record, or `null` otherwise. */
export function asRecordOrNull(value: unknown): Record<string, unknown> | null {
  return isRecordObject(value) ? value : null;
}

/** Clamp an unknown input to a safe non-negative integer (`>= 0`, `<= Number.MAX_SAFE_INTEGER`). */
export function clampNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

/** Format byte counts as B / KB / MB with one decimal for KB and MB. */
export function formatByteSize(bytes: number): string {
  return formatSharedByteSize(bytes);
}

/** Read an unsigned 32-bit little-endian integer from `bytes` at `offset`. */
export function readUint32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}
