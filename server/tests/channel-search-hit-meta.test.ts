import { describe, expect, test } from "bun:test";
import {
  isSearchableMessageRole,
  searchChannelMessages,
} from "../src/channels/search";

// CB-106 / CB-157：命中带上参与机器人、会话更新时间，过滤非用户可见角色，纳入群聊消息与元数据匹配。
function fakeDatabase(rows: unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const database = {
    $client: {
      unsafe: async (sql: string, params: unknown[] = []) => {
        calls.push({ sql, params });
        return rows;
      },
    },
  } as unknown as Parameters<typeof searchChannelMessages>[0];
  return { database, calls };
}

const actor = { id: "user-1" } as Parameters<typeof searchChannelMessages>[1];

describe("searchChannelMessages hit meta (CB-106 / CB-157)", () => {
  test("returns agentId, agentIds, matchKind and ISO updatedAt from the thread row", async () => {
    const { database, calls } = fakeDatabase([
      {
        channel_id: "c1",
        name: "番茄",
        summary: null,
        thread_id: "t1",
        agent_id: "agent_a",
        updated_at: new Date("2026-10-27T02:00:00Z"),
        messages: [{ id: "m1", role: "user", content: "番茄工作法" }],
      },
      {
        channel_id: "c2",
        name: "x",
        summary: null,
        thread_id: "t2",
        agent_id: null,
        updated_at: null,
        messages: JSON.stringify([
          { id: "m2", role: "assistant", content: "番茄" },
        ]),
      },
    ]);
    const hits = await searchChannelMessages(database, actor, "番茄");
    const sql = calls[0]?.sql ?? "";
    expect(sql).toContain("t.agent_id");
    expect(sql).toContain("t.updated_at");
    expect(sql).toContain("FROM channel_memberships cm");
    expect(sql).toContain("LEFT JOIN LATERAL");
    expect(sql).toContain("arr.elem->>'role' IN ('user', 'assistant')");
    expect(sql).toContain("FROM group_messages gm");
    expect(sql).toContain("FROM channel_agents ca");
    expect(sql).toContain(
      "to_jsonb(COALESCE(ca_agg.agent_ids, ARRAY[]::text[])) AS agent_ids",
    );
    expect(sql).toContain(
      "to_jsonb(COALESCE(ca_agg.agent_names, ARRAY[]::text[])) AS agent_names",
    );
    expect(sql).toContain(
      "c.description IS DISTINCT FROM $4 OR c.last_message_at IS NOT NULL",
    );
    expect(sql).not.toContain("NOT (c.description = $4");
    expect(sql).toContain("c.name ILIKE $2");
    expect(sql).toContain("c.summary ILIKE $2");
    expect(
      hits.map((h) => [
        h.channelId,
        h.messageId,
        h.agentId,
        h.agentIds,
        h.matchKind,
        h.updatedAt,
      ]),
    ).toEqual([
      [
        "c1",
        "m1",
        "agent_a",
        ["agent_a"],
        "message",
        "2026-10-27T02:00:00.000Z",
      ],
      ["c2", "m2", null, [], "message", null],
    ]);
  });

  test("filters out tool / system / activity / reasoning roles so raw tool outputs never leak", async () => {
    expect(isSearchableMessageRole("user")).toBe(true);
    expect(isSearchableMessageRole("assistant")).toBe(true);
    expect(isSearchableMessageRole("tool")).toBe(false);
    expect(isSearchableMessageRole("system")).toBe(false);
    expect(isSearchableMessageRole("activity")).toBe(false);
    expect(isSearchableMessageRole("reasoning")).toBe(false);
    expect(isSearchableMessageRole("developer")).toBe(false);
    expect(isSearchableMessageRole(undefined)).toBe(false);

    const { database } = fakeDatabase([
      {
        channel_id: "c-tool-only",
        name: "助手",
        summary: "日常对话",
        thread_id: "t-tool-only",
        agent_id: "agent_a",
        agent_ids: ["agent_a"],
        updated_at: "2026-12-01T08:00:00Z",
        messages: [
          {
            id: "m-sys",
            role: "system",
            content: "internal_secret_marker system prompt",
          },
          {
            id: "m-tool",
            role: "tool",
            content: '{"output":"internal_secret_marker raw json"}',
          },
          {
            id: "m-act",
            role: "activity",
            content: "internal_secret_marker step",
          },
          {
            id: "m-reason",
            role: "reasoning",
            content: "internal_secret_marker thought",
          },
        ],
      },
      {
        channel_id: "c-mixed",
        name: "助手",
        summary: "排查日志",
        thread_id: "t-mixed",
        agent_id: "agent_a",
        agent_ids: ["agent_a"],
        updated_at: "2026-12-01T09:00:00Z",
        messages: [
          {
            id: "m-visible",
            role: "assistant",
            content: "我们核对过 internal_secret_marker 已经处理完成。",
          },
          {
            id: "m-tool-newer",
            role: "tool",
            content: '{"raw":"internal_secret_marker tool dump"}',
          },
        ],
      },
    ]);

    const hits = await searchChannelMessages(
      database,
      actor,
      "internal_secret_marker",
    );
    expect(hits).toHaveLength(1);
    expect(hits[0]?.channelId).toBe("c-mixed");
    expect(hits[0]?.messageId).toBe("m-visible");
    expect(hits[0]?.role).toBe("assistant");
    expect(hits[0]?.snippet).not.toContain("tool dump");
    expect(hits[0]?.snippet).toContain("internal_secret_marker");
  });

  test("searches group_messages for accessible group channels and preserves group agentIds", async () => {
    const { database } = fakeDatabase([
      {
        channel_id: "g-bot-reply",
        name: "架构评审群",
        summary: "多端同步讨论",
        thread_id: "",
        agent_id: null,
        agent_ids: ["bot_arch", "bot_qa"],
        agent_names: ["架构师", "测试助手"],
        updated_at: "2026-12-01T10:00:00Z",
        messages: [],
        group_messages: [
          {
            id: "gm-1",
            text: "这里需要核对一下 灰度发布 窗口",
            agent_id: null,
            thread_id: null,
            created_at: "2026-12-01T09:50:00Z",
          },
          {
            id: "gm-2",
            text: "已确认灰度发布回滚方案与指标阈值。",
            agent_id: "bot_qa",
            thread_id: "gt-qa-1",
            created_at: "2026-12-01T10:00:00Z",
          },
        ],
      },
      {
        channel_id: "g-user-msg",
        name: "产品群",
        summary: null,
        thread_id: "",
        agent_id: null,
        agent_ids: ["bot_pm", "bot_dev"],
        agent_names: ["产品经理", "开发助手"],
        updated_at: "2026-12-01T10:05:00Z",
        messages: [],
        group_messages: [
          {
            id: "gm-user-1",
            text: "请两位一起评估灰度发布排期",
            agent_id: null,
            thread_id: null,
            created_at: "2026-12-01T10:05:00Z",
          },
        ],
      },
    ]);

    const hits = await searchChannelMessages(database, actor, "灰度发布");
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      channelId: "g-bot-reply",
      threadId: "gt-qa-1",
      messageId: "gm-2",
      role: "assistant",
      agentId: "bot_qa",
      agentIds: ["bot_arch", "bot_qa"],
      matchKind: "message",
      updatedAt: "2026-12-01T10:00:00.000Z",
    });
    expect(hits[1]).toMatchObject({
      channelId: "g-user-msg",
      messageId: "gm-user-1",
      role: "user",
      agentId: null,
      agentIds: ["bot_pm", "bot_dev"],
      matchKind: "message",
      updatedAt: "2026-12-01T10:05:00.000Z",
    });
  });

  test("matches page-2+ channels by summary, channel name, last_message, or participating bot name", async () => {
    const { database } = fakeDatabase([
      {
        channel_id: "c-summary",
        name: "星灵",
        summary: "季度预算复盘方案",
        last_message: "好的，已记录",
        thread_id: "t-summary",
        agent_id: "bot_star",
        agent_ids: ["bot_star"],
        agent_names: ["星灵"],
        updated_at: "2026-11-20T06:00:00Z",
        messages: [],
        group_messages: [],
      },
      {
        channel_id: "c-bot-name",
        name: "专项讨论",
        summary: "无关键词摘要",
        last_message: "稍后同步",
        thread_id: "t-bot",
        agent_id: null,
        agent_ids: ["bot_budget", "bot_star"],
        agent_names: ["预算顾问", "星灵"],
        updated_at: "2026-11-19T06:00:00Z",
        messages: [],
        group_messages: [],
      },
    ]);

    const hits = await searchChannelMessages(database, actor, "预算");
    expect(hits).toHaveLength(2);
    expect(hits[0]).toMatchObject({
      channelId: "c-summary",
      messageId: null,
      role: null,
      agentId: "bot_star",
      agentIds: ["bot_star"],
      matchKind: "metadata",
      snippet: "季度预算复盘方案",
    });
    expect(
      hits[0]?.snippet.slice(hits[0].highlight.start, hits[0].highlight.end),
    ).toBe("预算");
    expect(hits[1]).toMatchObject({
      channelId: "c-bot-name",
      messageId: null,
      role: null,
      agentId: null,
      agentIds: ["bot_budget", "bot_star"],
      matchKind: "metadata",
      snippet: "机器人：预算顾问",
    });
    expect(
      hits[1]?.snippet.slice(hits[1].highlight.start, hits[1].highlight.end),
    ).toBe("预算");
  });

  test("parses JSON-stringified agent_ids and agent_names cleanly without dropping avatars or bot-name matches", async () => {
    const { database } = fakeDatabase([
      {
        channel_id: "c-json-arrays",
        name: "专项协同群",
        summary: "无关键词摘要",
        last_message: "稍后同步",
        thread_id: "",
        agent_id: null,
        agent_ids: JSON.stringify(["bot_budget", "bot_star"]),
        agent_names: JSON.stringify(["预算顾问", "星灵"]),
        updated_at: "2026-11-21T06:00:00Z",
        messages: "[]",
        group_messages: "[]",
      },
    ]);

    const hits = await searchChannelMessages(database, actor, "预算");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      channelId: "c-json-arrays",
      messageId: null,
      role: null,
      agentId: null,
      agentIds: ["bot_budget", "bot_star"],
      matchKind: "metadata",
      snippet: "机器人：预算顾问",
    });
    expect(
      hits[0]?.snippet.slice(hits[0].highlight.start, hits[0].highlight.end),
    ).toBe("预算");
  });
});
