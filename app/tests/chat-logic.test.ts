import { describe, expect, test } from "bun:test";
import {
  type PinnedSortableBot,
  sortSidebarRoster,
} from "../src/lib/agents/roster-order";
import {
  botConversationTargetFor,
  botConversationTargetsFor,
  hasUnseenActivity,
  isEmptyChannel,
  latestChannelFor,
  reusableEmptyChannelFor,
} from "../src/lib/channels/latest";
import type { ChannelSummary } from "../src/lib/channels/queries";
import {
  DRAFT_TTL_MS,
  type DraftFileSubmission,
} from "../src/lib/chat/draft-constants";

function makeChannel(
  overrides: Partial<ChannelSummary> & { id: string },
): ChannelSummary {
  return {
    name: overrides.id,
    agentIds: ["bot-1"],
    threadId: `th-${overrides.id}`,
    active: true,
    summary: null,
    lastMessage: null,
    lastMessageAgentId: null,
    lastMessageAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    pinned: false,
    lastReadAt: null,
    ...overrides,
  };
}

describe("chat draft constants", () => {
  test("DRAFT_TTL_MS equals 7 days and DraftFileSubmission accepts optional commandId", () => {
    expect(DRAFT_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    const sub: DraftFileSubmission = { threadId: "th-1", commandId: "cmd-1" };
    expect(sub.threadId).toBe("th-1");
  });
});

describe("channels/latest pure navigation selectors", () => {
  test("latestChannelFor selects most recent 1-to-1 channel and ignores groups", () => {
    const chOld = makeChannel({
      id: "ch-old",
      agentIds: ["bot-1"],
      lastMessageAt: "2026-01-02T10:00:00.000Z",
    });
    const chNew = makeChannel({
      id: "ch-new",
      agentIds: ["bot-1"],
      lastMessageAt: "2026-01-03T10:00:00.000Z",
    });
    const chGroup = makeChannel({
      id: "ch-group",
      agentIds: ["bot-1", "bot-2"],
      lastMessageAt: "2026-01-09T10:00:00.000Z",
    });

    expect(latestChannelFor("bot-1", [chOld, chGroup, chNew])?.id).toBe(
      "ch-new",
    );
    expect(latestChannelFor("bot-2", [chOld, chGroup, chNew])).toBeUndefined();
    expect(latestChannelFor("bot-1", undefined)).toBeUndefined();
  });

  test("hasUnseenActivity counts only unread Bot messages", () => {
    // User's own message (lastMessageAgentId === null) is never unread.
    expect(
      hasUnseenActivity(
        makeChannel({
          id: "c1",
          lastMessageAgentId: null,
          lastMessageAt: "2026-01-02T00:00:00.000Z",
          lastReadAt: null,
        }),
      ),
    ).toBe(false);

    // Bot message with null lastReadAt or newer timestamp is unseen.
    expect(
      hasUnseenActivity(
        makeChannel({
          id: "c2",
          lastMessageAgentId: "bot-1",
          lastMessageAt: "2026-01-02T00:00:00.000Z",
          lastReadAt: null,
        }),
      ),
    ).toBe(true);
    expect(
      hasUnseenActivity(
        makeChannel({
          id: "c3",
          lastMessageAgentId: "bot-1",
          lastMessageAt: "2026-01-02T00:00:01.000Z",
          lastReadAt: "2026-01-02T00:00:00.000Z",
        }),
      ),
    ).toBe(true);

    // Already read at or after lastMessageAt is seen.
    expect(
      hasUnseenActivity(
        makeChannel({
          id: "c4",
          lastMessageAgentId: "bot-1",
          lastMessageAt: "2026-01-02T00:00:00.000Z",
          lastReadAt: "2026-01-02T00:00:00.000Z",
        }),
      ),
    ).toBe(false);
  });

  test("botConversationTargetsFor prioritizes authoritative unreadChannelId, then loaded unread, then latest 1-to-1", () => {
    const directRead = makeChannel({
      id: "ch-direct",
      agentIds: ["bot-1"],
      lastMessage: "hi",
      lastMessageAgentId: "bot-1",
      lastMessageAt: "2026-01-05T00:00:00.000Z",
      lastReadAt: "2026-01-05T00:00:00.000Z",
    });
    const groupUnread = makeChannel({
      id: "ch-group-unread",
      agentIds: ["bot-1", "bot-2"],
      lastMessage: "ping",
      lastMessageAgentId: "bot-1",
      lastMessageAt: "2026-01-04T00:00:00.000Z",
      lastReadAt: "2026-01-01T00:00:00.000Z",
    });

    // Server authoritative unreadChannelId wins even if that channel is not in the loaded page.
    const serverTarget = botConversationTargetFor("bot-1", [directRead], {
      unread: 2,
      unreadChannelId: "ch-offpage-unread",
    });
    expect(serverTarget).toEqual({
      channelId: "ch-offpage-unread",
      channel: undefined,
    });

    // Older server without unreadChannelId falls back to loaded unread (including group unread).
    const fallbackTargets = botConversationTargetsFor(
      ["bot-1", "bot-2"],
      [directRead, groupUnread],
      new Map([
        ["bot-1", { unread: 1 }],
        ["bot-2", { unread: 0 }],
      ]),
    );
    expect(fallbackTargets.get("bot-1")?.channelId).toBe("ch-group-unread");
    expect(fallbackTargets.get("bot-2")).toBeUndefined();

    // No unread -> latest 1-to-1 channel.
    const readTarget = botConversationTargetFor(
      "bot-1",
      [directRead, groupUnread],
      { unread: 0 },
    );
    expect(readTarget?.channelId).toBe("ch-direct");
  });

  test("Bot 列表恢复已打开的单聊，忽略已删除、其他 Bot 和群聊的偏好", () => {
    const first = makeChannel({ id: "first", agentIds: ["a"], lastMessageAt: "2026-01-01" });
    const latest = makeChannel({ id: "latest", agentIds: ["a"], lastMessageAt: "2026-02-01" });
    const group = makeChannel({ id: "group", agentIds: ["a", "b"] });
    const other = makeChannel({ id: "other", agentIds: ["b"] });
    const rows = [first, latest, group, other];
    const target = (id: string) =>
      botConversationTargetsFor(["a"], rows, undefined, () => id).get("a")?.channelId;
    expect(target("first")).toBe("first");
    expect(target("deleted")).toBe("latest");
    expect(target("group")).toBe("latest");
    expect(target("other")).toBe("latest");
    const unread = new Map([["a", { unread: 1, unreadChannelId: "unread" }]]);
    expect(botConversationTargetsFor(["a"], rows, unread, () => "first").get("a")?.channelId).toBe("unread");
  });

  test("reusableEmptyChannelFor reuses only the newest 1-to-1 channel when empty", () => {
    const usedOlder = makeChannel({
      id: "ch-used",
      agentIds: ["bot-1"],
      lastMessage: "hello",
      lastMessageAt: "2026-01-02T00:00:00.000Z",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
    const emptyNewer = makeChannel({
      id: "ch-empty-new",
      agentIds: ["bot-1"],
      createdAt: "2026-01-03T00:00:00.000Z",
    });
    const emptyGroup = makeChannel({
      id: "ch-empty-group",
      agentIds: ["bot-1", "bot-2"],
      createdAt: "2026-01-09T00:00:00.000Z",
    });

    expect(isEmptyChannel(emptyNewer)).toBe(true);
    expect(isEmptyChannel(usedOlder)).toBe(false);
    expect(
      reusableEmptyChannelFor("bot-1", [usedOlder, emptyNewer, emptyGroup])?.id,
    ).toBe("ch-empty-new");

    // If a newer 1-to-1 channel already has messages, do not reuse an older empty one.
    const usedNewest = makeChannel({
      id: "ch-used-newest",
      agentIds: ["bot-1"],
      lastMessage: "latest",
      lastMessageAt: "2026-01-05T00:00:00.000Z",
      createdAt: "2026-01-04T00:00:00.000Z",
    });
    expect(
      reusableEmptyChannelFor("bot-1", [usedOlder, emptyNewer, usedNewest]),
    ).toBeUndefined();
  });
});

describe("agents/roster-order sortSidebarRoster", () => {
  test("places mainBot first, then pinned by pinnedAt desc, then unpinned in original order", () => {
    const roster: PinnedSortableBot[] = [
      { id: "u1" },
      { id: "p-old", pinned: true, pinnedAt: "2026-01-01T00:00:00.000Z" },
      { id: "main", pinned: false },
      { id: "p-no-time", pinned: true, pinnedAt: null },
      { id: "u2" },
      { id: "p-new", pinned: true, pinnedAt: "2026-01-05T00:00:00.000Z" },
      { id: "p-invalid-time", pinned: true, pinnedAt: "not-a-date" },
    ];

    const result = sortSidebarRoster(roster, "main");
    expect(result.mainBot?.id).toBe("main");
    expect(result.others.map((b) => b.id)).toEqual([
      "p-new",
      "p-old",
      "p-no-time",
      "p-invalid-time",
      "u1",
      "u2",
    ]);
    expect(result.ordered.map((b) => b.id)).toEqual([
      "main",
      "p-new",
      "p-old",
      "p-no-time",
      "p-invalid-time",
      "u1",
      "u2",
    ]);

    const withoutMain = sortSidebarRoster(roster, "nonexistent");
    expect(withoutMain.mainBot).toBeUndefined();
    expect(withoutMain.ordered).toHaveLength(roster.length);
  });
});
