import { describe, expect, test } from "bun:test";
import type { Message } from "@ag-ui/core";
import {
  readMessageCreatedAt,
  withMessageCreatedAt,
} from "../../shared/message-timestamp";
import { mergeStoredMessages } from "../src/components/channels/channel-chat";
import {
  mergeServerMessages,
  messagesChanged,
  syncQuery,
  type ThreadSync,
} from "../src/lib/conversations/thread-sync";
import {
  mergeSnapshot,
  messagesStructurallyEqual,
} from "../src/lib/conversations/use-conversation-sync";

const user = (id: string, content: string): Message => ({
  id,
  role: "user",
  content,
});
const bot = (id: string, content: string): Message => ({
  id,
  role: "assistant",
  content,
});

function synced(current: Message[]): ThreadSync {
  return { version: "v1", cursor: "c1", applied: current.slice() };
}

describe("syncQuery", () => {
  test("asks for the whole transcript until there is an untouched base", () => {
    const current = [user("u1", "hi")];
    expect(syncQuery(current, null)).toBe("since=");
    expect(syncQuery(current, synced(current))).toBe("since=v1&cursor=c1");
    // 本地被别处换成了新对象（流式 / 发送）：不带基准。
    expect(syncQuery([{ ...current[0]! }], synced(current))).toBe("since=");
  });
});

describe("mergeServerMessages", () => {
  test("unchanged answer keeps the same array and does not request an update", () => {
    const current = [user("u1", "hi"), bot("a1", "hello")];
    const result = mergeServerMessages(current, synced(current), {
      unchanged: true,
      version: "v1",
      cursor: "c1",
    });
    expect(result).toEqual({ next: null, version: "v1", cursor: "c1" });
  });

  test("a full answer with equal content does not request an update", () => {
    const current = [user("u1", "hi"), bot("a1", "hello")];
    const result = mergeServerMessages(current, null, {
      version: "v2",
      cursor: "c2",
      start: 0,
      messages: structuredClone(current),
    });
    expect(result).toEqual({ next: null, version: "v2", cursor: "c2" });
  });

  test("a tail is merged after the untouched prefix, keeping prefix references", () => {
    const current = [user("u1", "hi"), bot("a1", "hel")];
    const result = mergeServerMessages(current, synced(current), {
      version: "v2",
      cursor: "c2",
      start: 1,
      messages: [bot("a1", "hello"), user("u2", "next")],
    });
    expect(result?.next?.map((message) => message.content)).toEqual([
      "hi",
      "hello",
      "next",
    ]);
    expect(result?.next?.[0]).toBe(current[0]);
    expect(result?.version).toBe("v2");
  });

  test("edits and deletes in a full answer replace the transcript", () => {
    const current = [user("u1", "hi"), bot("a1", "hello"), user("u2", "x")];
    const edited = mergeServerMessages(current, null, {
      version: "v3",
      cursor: "c3",
      start: 0,
      messages: [user("u1", "hi!"), bot("a1", "hello"), user("u2", "x")],
    });
    expect(edited?.next?.[0]?.content).toBe("hi!");
    const deleted = mergeServerMessages(current, null, {
      version: "v4",
      cursor: "c4",
      start: 0,
      messages: [user("u1", "hi"), bot("a1", "hello")],
    });
    expect(deleted?.next?.map((message) => message.id)).toEqual(["u1", "a1"]);
  });

  test("a delta built on a base that changed meanwhile is rejected", () => {
    const current = [user("u1", "hi"), bot("a1", "hello")];
    const sync = synced(current);
    const local = [...current, user("u2", "typed meanwhile")];
    expect(
      mergeServerMessages(local, sync, {
        unchanged: true,
        version: "v1",
        cursor: "c1",
      }),
    ).toBeNull();
    expect(
      mergeServerMessages(local, sync, {
        version: "v2",
        cursor: "c2",
        start: 1,
        messages: [bot("a1", "x")],
      }),
    ).toBeNull();
    expect(
      mergeServerMessages(current, sync, {
        version: "v2",
        cursor: "c2",
        start: 9,
        messages: [],
      }),
    ).toBeNull();
  });

  test("malformed answers are rejected and legacy answers still work", () => {
    const current = [user("u1", "hi")];
    expect(mergeServerMessages(current, null, null)).toBeNull();
    expect(
      mergeServerMessages(current, null, { messages: [{ id: 1 }] }),
    ).toBeNull();
    const legacy = mergeServerMessages(current, null, {
      messages: [user("u1", "hi"), bot("a1", "yo")],
    });
    expect(legacy).toMatchObject({ version: null, cursor: null });
    expect(legacy?.next?.length).toBe(2);
  });

  test("structured content is compared by value", () => {
    const parts = [{ type: "text", text: "a" }];
    const current = [
      { id: "u1", role: "user", content: parts } as unknown as Message,
    ];
    const same = [
      {
        id: "u1",
        role: "user",
        content: structuredClone(parts),
      } as unknown as Message,
    ];
    expect(messagesChanged(current, same)).toBe(false);
    const other = [
      {
        id: "u1",
        role: "user",
        content: [{ type: "text", text: "b" }],
      } as unknown as Message,
    ];
    expect(messagesChanged(current, other)).toBe(true);
  });

  test("CB-160: sameContent and messagesStructurallyEqual detect metadata.createdAt backfill and updates", () => {
    const iso1 = "2026-12-01T15:00:00.000Z";
    const iso2 = "2026-12-01T15:00:05.000Z";
    const bare = [user("u1", "hi"), bot("a1", "hello")];
    const stamped = [
      withMessageCreatedAt(user("u1", "hi"), iso1),
      withMessageCreatedAt(bot("a1", "hello"), iso2),
    ];

    // 仅补齐 metadata.createdAt 时，sameContent 与 messagesStructurallyEqual 均须感知变化
    expect(messagesChanged(bare, stamped)).toBe(true);
    expect(messagesStructurallyEqual(bare, stamped)).toBe(false);
    const merged = mergeServerMessages(bare, null, {
      version: "v-ts",
      cursor: "c-ts",
      start: 0,
      messages: stamped,
    });
    expect(merged?.next).toEqual(stamped);

    // 时间戳一致时保持判等短路
    expect(messagesChanged(stamped, structuredClone(stamped))).toBe(false);
    expect(messagesStructurallyEqual(stamped, structuredClone(stamped))).toBe(
      true,
    );
  });

  test("CB-160: mergeStoredMessages and mergeSnapshot align authoritative createdAt while preserving unchanged references", () => {
    const optimisticIso = "2026-12-01T15:00:00.000Z";
    const serverIso = "2026-12-01T15:00:02.000Z";
    const botIso = "2026-12-01T15:00:04.000Z";

    const u1Local = withMessageCreatedAt(user("u1", "hi"), optimisticIso);
    const a1Local = bot("a1", "reply");
    const local = [u1Local, a1Local];

    const stored = [
      withMessageCreatedAt(user("u1", "hi"), serverIso),
      withMessageCreatedAt(bot("a1", "reply"), botIso),
    ];

    const aligned = mergeStoredMessages(local, stored);
    expect(aligned).not.toBe(local);
    expect(readMessageCreatedAt(aligned[0])).toBe(serverIso);
    expect(readMessageCreatedAt(aligned[1])).toBe(botIso);

    // 已经对齐后再次合并必须返回原数组引用，零多余 setMessages
    expect(mergeStoredMessages(aligned, stored)).toBe(aligned);

    // 同 ID 未变化消息保持原引用，仅缺失/差异项浅拷替换
    const stableUser = withMessageCreatedAt(user("u1", "hi"), serverIso);
    const missingBot = bot("a1", "reply");
    const partialLocal = [stableUser, missingBot];
    const partialAligned = mergeStoredMessages(partialLocal, stored);
    expect(partialAligned[0]).toBe(stableUser);
    expect(readMessageCreatedAt(partialAligned[1])).toBe(botIso);

    // mergeSnapshot(replaceExisting=false) 补齐缺失 createdAt 且绝不覆盖本地正文
    const snapshotWithDiffText = [
      withMessageCreatedAt(user("u1", "different text"), serverIso),
      withMessageCreatedAt(bot("a1", "different reply"), botIso),
    ];
    const snapMerged = mergeSnapshot(
      [user("u1", "local text"), bot("a1", "local reply")],
      snapshotWithDiffText,
      false,
    );
    expect(snapMerged[0]?.content).toBe("local text");
    expect(snapMerged[1]?.content).toBe("local reply");
    expect(readMessageCreatedAt(snapMerged[0])).toBe(serverIso);
    expect(readMessageCreatedAt(snapMerged[1])).toBe(botIso);
    // 已带时间戳且 replaceExisting=false 时返回原引用
    expect(mergeSnapshot(snapMerged, snapshotWithDiffText, false)).toBe(
      snapMerged,
    );
  });
});
