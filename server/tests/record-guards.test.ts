import { describe, expect, test } from "bun:test";
import {
  asRecord,
  asRecordOrNull,
  isPlainRecord,
  isRecordObject,
} from "../../shared/record-guards";
import { asJsonRecord, isJsonRecord } from "../src/im/text";

class CustomBox {
  readonly tag = "box";
}

describe("shared/record-guards", () => {
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
    a: 1,
  });
  const plainObj = { ok: true };
  const classInst = new CustomBox();
  const dateInst = new Date(0);
  const mapInst = new Map<string, number>([["x", 1]]);
  const primitives: unknown[] = [
    undefined,
    null,
    true,
    false,
    0,
    42,
    Number.NaN,
    "",
    "hello",
    Symbol("s"),
    10n,
    () => {},
  ];

  test("isRecordObject accepts non-null non-array objects (including class instances) and rejects primitives/null/arrays", () => {
    for (const value of primitives) {
      expect(isRecordObject(value)).toBe(false);
    }
    expect(isRecordObject([])).toBe(false);
    expect(isRecordObject([1, 2])).toBe(false);

    expect(isRecordObject(plainObj)).toBe(true);
    expect(isRecordObject({})).toBe(true);
    expect(isRecordObject(nullProto)).toBe(true);
    expect(isRecordObject(classInst)).toBe(true);
    expect(isRecordObject(dateInst)).toBe(true);
    expect(isRecordObject(mapInst)).toBe(true);
  });

  test("isPlainRecord accepts only Object.prototype and null-prototype objects", () => {
    for (const value of primitives) {
      expect(isPlainRecord(value)).toBe(false);
    }
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord(classInst)).toBe(false);
    expect(isPlainRecord(dateInst)).toBe(false);
    expect(isPlainRecord(mapInst)).toBe(false);

    expect(isPlainRecord(plainObj)).toBe(true);
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord(nullProto)).toBe(true);
  });

  test("asRecord returns the same reference for record objects and fresh {} otherwise", () => {
    expect(asRecord(plainObj)).toBe(plainObj);
    expect(asRecord(nullProto)).toBe(nullProto);
    expect(asRecord(classInst)).toBe(classInst as unknown as Record<string, unknown>);

    for (const value of [...primitives, [], [1]]) {
      const coerced = asRecord(value);
      expect(coerced).toEqual({});
    }
    // Each fallback returns a fresh empty object so callers mutating it never alias shared state
    expect(asRecord(null)).not.toBe(asRecord(undefined));
  });

  test("asRecordOrNull returns the same reference for record objects and null otherwise", () => {
    expect(asRecordOrNull(plainObj)).toBe(plainObj);
    expect(asRecordOrNull(nullProto)).toBe(nullProto);
    expect(asRecordOrNull(classInst)).toBe(
      classInst as unknown as Record<string, unknown>,
    );

    for (const value of [...primitives, [], [1]]) {
      expect(asRecordOrNull(value)).toBeNull();
    }
  });

  test("server/src/im/text.ts keeps JsonRecord exports delegating to shared/record-guards", () => {
    expect(isJsonRecord(plainObj)).toBe(true);
    expect(isJsonRecord(nullProto)).toBe(true);
    expect(isJsonRecord(classInst)).toBe(true);
    expect(isJsonRecord(null)).toBe(false);
    expect(isJsonRecord([])).toBe(false);

    expect(asJsonRecord(plainObj)).toBe(plainObj);
    expect(asJsonRecord(null)).toBeNull();
    expect(asJsonRecord(["a"])).toBeNull();
  });
});
