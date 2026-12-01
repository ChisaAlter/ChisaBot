import { describe, expect, test } from "bun:test";
import { botConversationTargetFor } from "@/lib/channels/latest";
import type { ChannelSummary } from "@/lib/channels/queries";

/** CB-151 的纯决策边界；可观察导航行为由 sidebar-unread-navigation.test.tsx 锁住。 */

function channel(
  id: string,
  agentIds: string[],
  lastMessageAt: string,
  lastReadAt: string | null,
): ChannelSummary {
  return {
    id,
    name: id,
    agentIds,
    threadId: `${id}-thread`,
    active: true,
    lastMessageAt,
    summary: null,
    lastMessage: "reply",
    lastMessageAgentId: agentIds[0] ?? null,
    createdAt: "2026-11-29T00:00:00.000Z",
    pinned: false,
    lastReadAt,
  };
}

const groupUnread = channel(
  "group-unread",
  ["bot", "reviewer"],
  "2026-11-30T10:00:00.000Z",
  "2026-11-30T09:00:00.000Z",
);
const newerReadDirect = channel(
  "newer-read-direct",
  ["bot"],
  "2026-11-30T11:00:00.000Z",
  "2026-11-30T12:00:00.000Z",
);

describe("botConversationTargetFor", () => {
  test("服务器点名的未读会话即使在已加载分页之外也获胜", () => {
    const target = botConversationTargetFor("bot", [newerReadDirect], {
      unread: 1,
      unreadChannelId: "unread-on-an-unloaded-page",
    });

    expect(target?.channelId).toBe("unread-on-an-unloaded-page");
    expect(target?.channel).toBeUndefined();
  });

  test("旧服务器没有 unreadChannelId 时，群聊未读仍优先于较新的已读单聊", () => {
    const target = botConversationTargetFor(
      "bot",
      [groupUnread, newerReadDirect],
      { unread: 1, unreadChannelId: null },
    );

    expect(target?.channelId).toBe(groupUnread.id);
  });

  test("没有未读时群聊不算机器人的持续单聊；没有已有会话才交给 /channel/new", () => {
    expect(
      botConversationTargetFor("bot", [groupUnread, newerReadDirect], undefined)
        ?.channelId,
    ).toBe(newerReadDirect.id);
    expect(
      botConversationTargetFor("bot", [groupUnread], undefined),
    ).toBeUndefined();
  });
});
