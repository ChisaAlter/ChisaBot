import { describe, expect, test } from "bun:test";
import {
  sha256Hex,
  toIsoString,
  toIsoStringPassthrough,
  toSafeIsoString,
} from "../src/lib/runtime-helpers";
import { iso as pluginStoreIso } from "../src/plugins/store/types";
import { isoTimestamp } from "../src/workers/types";

describe("sha256Hex", () => {
  test("computes known SHA-256 hex digests for empty, ASCII, and multibyte UTF-8 strings", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
    expect(sha256Hex("你好，ChisaBot")).toBe(
      "6e2b3c4a44282421b11c681a5488746a55db264bf3fc883335e3cc2b48e1b372",
    );
  });

  test("hashes Uint8Array and Buffer raw bytes identically to UTF-8 strings and supports binary bytes", () => {
    const text = "你好，ChisaBot";
    const encoded = new TextEncoder().encode(text);
    const buf = Buffer.from(text, "utf8");
    expect(sha256Hex(encoded)).toBe(sha256Hex(text));
    expect(sha256Hex(buf)).toBe(sha256Hex(text));

    const binary = new Uint8Array([0x00, 0xff, 0x10, 0xab]);
    expect(sha256Hex(binary)).toBe(sha256Hex(Buffer.from(binary)));
    expect(sha256Hex(binary)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("ISO-8601 timestamp helpers", () => {
  const sampleDate = new Date("2026-12-13T08:15:30.250Z");
  const sampleIso = "2026-12-13T08:15:30.250Z";
  const offsetString = "2026-12-13T16:15:30.250+08:00";
  const invalidDate = new Date(Number.NaN);

  test("toIsoString converts valid Date and timestamp strings, returns null for nullish/empty, and throws on invalid dates", () => {
    expect(toIsoString(sampleDate)).toBe(sampleIso);
    expect(toIsoString(sampleIso)).toBe(sampleIso);
    expect(toIsoString(offsetString)).toBe(sampleIso);
    expect(toIsoString(null)).toBeNull();
    expect(toIsoString(undefined)).toBeNull();
    expect(toIsoString("")).toBeNull();

    expect(() => toIsoString(invalidDate)).toThrow(RangeError);
    expect(() => toIsoString("not-a-date")).toThrow(RangeError);

    // Public re-export in workers/types.ts keeps exact identity
    expect(isoTimestamp).toBe(toIsoString);
  });

  test("toSafeIsoString returns ISO UTC for valid inputs and null for falsy or invalid dates", () => {
    expect(toSafeIsoString(sampleDate)).toBe(sampleIso);
    expect(toSafeIsoString(sampleIso)).toBe(sampleIso);
    expect(toSafeIsoString(offsetString)).toBe(sampleIso);
    expect(toSafeIsoString(null)).toBeNull();
    expect(toSafeIsoString(undefined)).toBeNull();
    expect(toSafeIsoString("")).toBeNull();
    expect(toSafeIsoString(invalidDate)).toBeNull();
    expect(toSafeIsoString("not-a-date")).toBeNull();
    expect(toSafeIsoString("2026-99-99")).toBeNull();
  });

  test("toIsoStringPassthrough converts Date, passes strings (including empty and non-ISO) through unchanged, and returns null only for null", () => {
    expect(toIsoStringPassthrough(sampleDate)).toBe(sampleIso);
    expect(toIsoStringPassthrough(sampleIso)).toBe(sampleIso);
    expect(toIsoStringPassthrough(offsetString)).toBe(offsetString);
    expect(toIsoStringPassthrough("")).toBe("");
    expect(toIsoStringPassthrough("raw-custom-timestamp")).toBe(
      "raw-custom-timestamp",
    );
    expect(toIsoStringPassthrough(null)).toBeNull();
    expect(() => toIsoStringPassthrough(invalidDate)).toThrow(RangeError);

    // Public re-export in plugins/store/types.ts keeps exact identity
    expect(pluginStoreIso).toBe(toIsoStringPassthrough);
  });
});
