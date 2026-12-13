import { describe, expect, test } from "bun:test";
import { bytesText } from "@/lib/devices";
import { formatBytes as formatPreviewBytes } from "@/lib/rich-previews/extract";
import { formatBytes as formatComputerBytes } from "../../shared/computer-activity-labels";
import { formatByteSize } from "../../shared/format-bytes";
import { formatByteSize as formatRecordGuardBytes } from "../../shared/record-guards";

describe("shared/format-bytes", () => {
  test("default format preserves shared/record-guards, library-section, and chat-history-import behavior", () => {
    expect(formatByteSize(0)).toBe("0 B");
    expect(formatByteSize(1023)).toBe("1023 B");
    expect(formatByteSize(1024)).toBe("1.0 KB");
    expect(formatByteSize(10 * 1024)).toBe("10.0 KB");
    expect(formatByteSize(1024 * 1024)).toBe("1.0 MB");
    expect(formatByteSize(10 * 1024 * 1024)).toBe("10.0 MB");
    expect(formatByteSize(1024 ** 3)).toBe("1024.0 MB");

    expect(formatRecordGuardBytes(0)).toBe("0 B");
    expect(formatRecordGuardBytes(1536)).toBe("1.5 KB");
    expect(formatRecordGuardBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });

  test("computer-activity-labels Chinese byte unit and <10 KB decimal threshold", () => {
    expect(formatComputerBytes(0)).toBe("0 字节");
    expect(formatComputerBytes(1023)).toBe("1023 字节");
    expect(formatComputerBytes(1024)).toBe("1.0 KB");
    expect(formatComputerBytes(9.5 * 1024)).toBe("9.5 KB");
    expect(formatComputerBytes(10 * 1024)).toBe("10 KB");
    expect(formatComputerBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatComputerBytes(Number.NaN)).toBe("");
    expect(formatComputerBytes(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatComputerBytes(-1)).toBe("");
  });

  test("rich-previews/extract supports GB, rounded KB, <10 MB threshold, and null/undefined guard", () => {
    expect(formatPreviewBytes(0)).toBe("0 B");
    expect(formatPreviewBytes(1023)).toBe("1023 B");
    expect(formatPreviewBytes(1024)).toBe("1 KB");
    expect(formatPreviewBytes(1536)).toBe("2 KB");
    expect(formatPreviewBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatPreviewBytes(10 * 1024 * 1024)).toBe("10 MB");
    expect(formatPreviewBytes(1024 ** 3)).toBe("1.0 GB");
    expect(formatPreviewBytes(null)).toBe("");
    expect(formatPreviewBytes(undefined)).toBe("");
    expect(formatPreviewBytes(Number.NaN)).toBe("");
    expect(formatPreviewBytes(Number.POSITIVE_INFINITY)).toBe("");
    expect(formatPreviewBytes(-1)).toBe("");
  });

  test("devices bytesText and settings/pages sizeText round KB and format MB with 1 decimal", () => {
    expect(bytesText(0)).toBe("0 B");
    expect(bytesText(1023)).toBe("1023 B");
    expect(bytesText(1024)).toBe("1 KB");
    expect(bytesText(10 * 1024)).toBe("10 KB");
    expect(bytesText(1024 * 1024)).toBe("1.0 MB");
    expect(bytesText(1024 ** 3)).toBe("1024.0 MB");
  });

  test("composer attachment-strip compact spacing (no space) and picked-files megabytesOnly mode", () => {
    const compact = { space: "" as const, kbDecimals: "round" as const };
    expect(formatByteSize(0, compact)).toBe("0B");
    expect(formatByteSize(1023, compact)).toBe("1023B");
    expect(formatByteSize(1024, compact)).toBe("1KB");
    expect(formatByteSize(1024 * 1024, compact)).toBe("1.0MB");

    const mbOnly = { megabytesOnly: true, space: "" as const };
    expect(formatByteSize(8 * 1024 * 1024, mbOnly)).toBe("8MB");
    expect(formatByteSize(20 * 1024 * 1024, mbOnly)).toBe("20MB");
    expect(formatByteSize(0, mbOnly)).toBe("0MB");
  });

  test("antigravity-managed-card rounds sub-KB, formats 2-decimal GB, and falls back to '0 B'", () => {
    const managed = {
      roundBytes: true,
      gbDecimals: 2 as const,
      invalidFallback: "0 B" as const,
      treatZeroAsInvalid: true,
    };
    expect(formatByteSize(0, managed)).toBe("0 B");
    expect(formatByteSize(-1, managed)).toBe("0 B");
    expect(formatByteSize(Number.NaN, managed)).toBe("0 B");
    expect(formatByteSize(Number.POSITIVE_INFINITY, managed)).toBe("0 B");
    expect(formatByteSize(null, managed)).toBe("0 B");
    expect(formatByteSize(undefined, managed)).toBe("0 B");
    expect(formatByteSize(12.6, managed)).toBe("13 B");
    expect(formatByteSize(1023, managed)).toBe("1023 B");
    expect(formatByteSize(1024, managed)).toBe("1.0 KB");
    expect(formatByteSize(1024 * 1024, managed)).toBe("1.0 MB");
    expect(formatByteSize(1024 ** 3, managed)).toBe("1.00 GB");
    expect(formatByteSize(1.5 * 1024 ** 3, managed)).toBe("1.50 GB");
  });

  test("settings/connection disk status returns null for invalid input and formats 2-decimal GB", () => {
    const disk = { gbDecimals: 2 as const, invalidFallback: null };
    expect(formatByteSize(undefined, disk)).toBeNull();
    expect(formatByteSize(null, disk)).toBeNull();
    expect(formatByteSize(Number.NaN, disk)).toBeNull();
    expect(formatByteSize(Number.POSITIVE_INFINITY, disk)).toBeNull();
    expect(formatByteSize(-1, disk)).toBeNull();
    expect(formatByteSize(0, disk)).toBe("0 B");
    expect(formatByteSize(1023, disk)).toBe("1023 B");
    expect(formatByteSize(1024, disk)).toBe("1.0 KB");
    expect(formatByteSize(1024 * 1024, disk)).toBe("1.0 MB");
    expect(formatByteSize(1024 ** 3, disk)).toBe("1.00 GB");
  });
});
