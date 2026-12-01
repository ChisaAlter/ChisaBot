import { describe, expect, test } from "bun:test";
import {
  readMessageCreatedAt,
  stampMessageCreatedAt,
  withMessageCreatedAt,
} from "./message-timestamp";

describe("shared/message-timestamp", () => {
  test("readMessageCreatedAt accepts valid ISO timestamps and rejects invalid shapes", () => {
    expect(
      readMessageCreatedAt({
        id: "m1",
        role: "user",
        content: "hi",
        metadata: { createdAt: "2026-12-01T15:30:00.000Z" },
      }),
    ).toBe("2026-12-01T15:30:00.000Z");

    expect(
      readMessageCreatedAt({
        id: "m2",
        role: "assistant",
        content: "ok",
        metadata: { createdAt: "2026-12-01T23:30:00+08:00" },
      }),
    ).toBe("2026-12-01T23:30:00+08:00");

    for (const invalid of [
      null,
      undefined,
      "2026-12-01T15:30:00.000Z",
      {},
      { metadata: null },
      { metadata: [] },
      { metadata: { createdAt: "" } },
      { metadata: { createdAt: "not-a-date" } },
      { metadata: { createdAt: "12345" } },
      { metadata: { createdAt: "2026-13-45T99:99:99Z" } },
      { metadata: { createdAt: 1733067000000 } },
    ]) {
      expect(readMessageCreatedAt(invalid)).toBeUndefined();
    }
  });

  test("withMessageCreatedAt writes immutably, preserves sibling metadata and returns same ref when unchanged", () => {
    const iso = "2026-12-01T15:30:00.000Z";
    const original = {
      id: "u1",
      role: "user" as const,
      content: "hello",
      metadata: { chisabotInbox: { skillIds: ["s1"] } },
    };

    const stamped = withMessageCreatedAt(original, iso);
    expect(stamped).not.toBe(original);
    expect(readMessageCreatedAt(stamped)).toBe(iso);
    expect(
      (stamped as { metadata?: Record<string, unknown> }).metadata,
    ).toEqual({
      chisabotInbox: { skillIds: ["s1"] },
      createdAt: iso,
    });
    expect(readMessageCreatedAt(original)).toBeUndefined();

    // 值已一致时必须返回原引用，保护 React memo 与结构共享。
    expect(withMessageCreatedAt(stamped, iso)).toBe(stamped);
    // 非法时间戳原引用返回。
    expect(withMessageCreatedAt(original, "invalid")).toBe(original);
  });

  test("stampMessageCreatedAt is idempotent and only stamps missing or invalid createdAt", () => {
    const fixed = "2026-12-01T16:00:00.000Z";
    let calls = 0;
    const clock = () => {
      calls += 1;
      return fixed;
    };

    const raw = { id: "u1", role: "user" as const, content: "first" };
    const first = stampMessageCreatedAt(raw, clock);
    expect(readMessageCreatedAt(first)).toBe(fixed);
    expect(calls).toBe(1);

    const second = stampMessageCreatedAt(first, clock);
    expect(second).toBe(first);
    expect(calls).toBe(1);

    const malformed = {
      id: "u2",
      role: "user" as const,
      content: "bad meta",
      metadata: { createdAt: "garbage", keep: true },
    };
    const repaired = stampMessageCreatedAt(malformed, clock);
    expect(readMessageCreatedAt(repaired)).toBe(fixed);
    expect(
      (repaired as { metadata?: Record<string, unknown> }).metadata,
    ).toEqual({
      createdAt: fixed,
      keep: true,
    });
  });
});
