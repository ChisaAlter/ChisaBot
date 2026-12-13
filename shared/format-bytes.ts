/**
 * Zero-dependency byte-size formatter shared across `shared/`, `server/`, and `app/`.
 *
 * Supports explicit per-surface options for units, spacing, rounding thresholds,
 * gigabyte scaling, megabyte-only limits, and invalid-input fallbacks so all UI
 * and server surfaces preserve exact historical display strings.
 */

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

export interface FormatByteSizeOptions {
  /** Sub-kilobyte unit label (default `"B"`). */
  byteUnit?: "B" | "字节";
  /** Separator between the numeric value and unit (default `" "`). */
  space?: " " | "";
  /** Round sub-kilobyte values with `Math.round` (default `false`). */
  roundBytes?: boolean;
  /**
   * Kilobyte decimal formatting (default `1`):
   * - `1`: always one decimal place (`1.0 KB`, `12.5 KB`)
   * - `"round"`: nearest integer (`1 KB`, `340 KB`)
   * - `"below-10"`: one decimal below `10 KB`, integer at `>= 10 KB`
   */
  kbDecimals?: 1 | "round" | "below-10";
  /**
   * Megabyte decimal formatting (default `1`):
   * - `1`: always one decimal place (`1.0 MB`, `12.5 MB`)
   * - `"below-10"`: one decimal below `10 MB`, integer at `>= 10 MB`
   */
  mbDecimals?: 1 | "below-10";
  /**
   * Gigabyte scaling precision (default `false`, capping display at `MB`).
   * Pass `1` or `2` to format values `>= 1 GiB` as `GB`.
   */
  gbDecimals?: false | 1 | 2;
  /** Always format as rounded megabytes (e.g. `"8MB"` for upload limits). */
  megabytesOnly?: boolean;
  /** Return value for `null`, `undefined`, non-finite, or negative inputs (default `""`). */
  invalidFallback?: "" | "0 B" | null;
  /** When `true`, `0` also returns `invalidFallback` (e.g. `"0 B"`). */
  treatZeroAsInvalid?: boolean;
}

export function formatByteSize(
  bytes: number | null | undefined,
  options: FormatByteSizeOptions & { invalidFallback: null },
): string | null;
export function formatByteSize(
  bytes: number | null | undefined,
  options?: FormatByteSizeOptions & { invalidFallback?: "" | "0 B" },
): string;
export function formatByteSize(
  bytes: number | null | undefined,
  options: FormatByteSizeOptions = {},
): string | null {
  const {
    byteUnit = "B",
    space = " ",
    roundBytes = false,
    kbDecimals = 1,
    mbDecimals = 1,
    gbDecimals = false,
    megabytesOnly = false,
    invalidFallback = "",
    treatZeroAsInvalid = false,
  } = options;

  if (
    bytes === null ||
    bytes === undefined ||
    typeof bytes !== "number" ||
    !Number.isFinite(bytes) ||
    bytes < 0 ||
    (treatZeroAsInvalid && bytes === 0)
  ) {
    return invalidFallback;
  }

  if (megabytesOnly) {
    return `${Math.round(bytes / MB)}${space}MB`;
  }

  if (bytes < KB) {
    const value = roundBytes ? Math.round(bytes) : bytes;
    return `${value}${space}${byteUnit}`;
  }

  if (bytes < MB) {
    const kb = bytes / KB;
    const formatted =
      kbDecimals === "round"
        ? String(Math.round(kb))
        : kbDecimals === "below-10"
          ? kb.toFixed(bytes < 10 * KB ? 1 : 0)
          : kb.toFixed(1);
    return `${formatted}${space}KB`;
  }

  if (gbDecimals !== false && bytes >= GB) {
    return `${(bytes / GB).toFixed(gbDecimals)}${space}GB`;
  }

  const mb = bytes / MB;
  const formattedMb =
    mbDecimals === "below-10"
      ? mb.toFixed(bytes < 10 * MB ? 1 : 0)
      : mb.toFixed(1);
  return `${formattedMb}${space}MB`;
}
