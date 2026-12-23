import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/client";
import { trimMessagesForUpload } from "../src/lib/chat/session-client";

const msg = (id: string, role: Message["role"], content: string): Message =>
  ({ id, role, content }) as Message;

describe("PERF-02 client incremental upload", () => {
  test("sends only messages after the last assistant for a normal new turn", () => {
    const messages = [
      msg("u1", "user", "old"),
      msg("a1", "assistant", "old reply"),
      msg("u2", "user", "new"),
    ];
    expect(trimMessagesForUpload(messages).map((m) => m.id)).toEqual(["u2"]);
  });

  test("keeps the last user turn for regenerate/edit resend", () => {
    const messages = [
      msg("u1", "user", "old"),
      msg("a1", "assistant", "old reply"),
      msg("u2", "user", "regenerate me"),
      msg("a2", "assistant", "reply"),
    ];
    expect(trimMessagesForUpload(messages).map((m) => m.id)).toEqual([
      "u2",
      "a2",
    ]);
  });

  test("keeps tool results after the last assistant", () => {
    const messages = [
      msg("u1", "user", "old"),
      msg("a1", "assistant", "old reply"),
      msg("u2", "user", "run tool"),
      msg("a2", "assistant", "calling"),
      msg("t1", "tool", "result"),
    ];
    expect(trimMessagesForUpload(messages).map((m) => m.id)).toEqual([
      "u2",
      "a2",
      "t1",
    ]);
  });

  test("does not drop the only message", () => {
    const messages = [msg("u1", "user", "hello")];
    expect(trimMessagesForUpload(messages).map((m) => m.id)).toEqual(["u1"]);
  });
});
