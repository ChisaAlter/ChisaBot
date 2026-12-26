import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { join } from "node:path";
import { eq, sql } from "drizzle-orm";
import {
  CHANNEL_SUMMARY_KIND,
  type ChannelSummaryOptions,
  offerChannelsAwaitingSummary,
  summariseClaimedChannels,
} from "../src/channels/summary";
import { createPgliteDatabase, type Database } from "../src/db/client";
import {
  agents,
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  groupMessages,
  localThreads,
  users,
  workItems,
} from "../src/db/schema";
import {
  ConversationStore,
  LocalConversationClient,
  LocalConversationError,
} from "../src/local-conversations";
import { isMarkedUntrusted } from "../src/untrusted-content";
import { createWorkQueue, DEFAULT_MAX_ATTEMPTS } from "../src/work/queue";

describe("channel summary sweep", () => {
  let db: Database;
  let close: () => Promise<void>;
  let options: ChannelSummaryOptions;
  let excerpts: string[];

  beforeAll(async () => {
    const handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: join(import.meta.dir, "..", "drizzle"),
    });
    db = handle.db;
    close = handle.close;
    await db.insert(users).values([
      { id: "alice", email: "alice@example.com" },
      { id: "bob", email: "bob@example.com" },
    ]);
    await db.insert(agents).values(
      ["a", "b"].map((id) => ({
        id,
        name: id,
        type: "built_in" as const,
        configuration: {},
      })),
    );
  }, 30_000);

  afterAll(async () => close());

  beforeEach(async () => {
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM channels",
    );
    await db.$client.unsafe(
      "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_local_threads",
    );
    excerpts = [];
    options = {
      database: db,
      queue: createWorkQueue(db),
      owner: "summariser",
      transcript: new LocalConversationClient(new ConversationStore(db)),
      title: async (excerpt) => {
        excerpts.push(excerpt);
        return "“季度计划”";
      },
    };
  });

  async function channel(id: string, group = false) {
    await db.insert(channels).values({
      id,
      name: id,
      description: "chat",
      lastMessage: "unverified preview",
      lastMessageAt: new Date(),
    });
    await db.insert(channelAgents).values(
      (group ? ["a", "b"] : ["a"]).map((agentId) => ({
        channelId: id,
        agentId,
      })),
    );
    await db.insert(channelMemberships).values({
      channelId: id,
      userId: "alice",
      createdAt: new Date(0),
    });
    await db.insert(chisabotChannelMappings).values({
      channelId: id,
      userId: "alice",
      threadId: id,
    });
  }

  async function thread(id: string, ownerUserId = "alice") {
    await db.insert(localThreads).values({
      id,
      ownerUserId,
      agentId: "a",
      messages: [{ id: "first", role: "user", content: `plan for ${id}` }],
    });
  }

  test("activity before persistence costs no attempts and cannot starve a readable channel", async () => {
    for (const id of ["missing", "empty", "ready"]) await channel(id);
    await db
      .insert(localThreads)
      .values({ id: "empty", ownerUserId: "alice", agentId: "a" });
    await thread("ready");
    const sweep = { ...options, limit: 1 };
    expect((await offerChannelsAwaitingSummary(sweep)).offered).toEqual([
      "ready",
    ]);
    expect((await summariseClaimedChannels(sweep)).written).toEqual(["ready"]);
    expect((await offerChannelsAwaitingSummary(sweep)).offered).toEqual([]);
    expect(await db.select({ key: workItems.key }).from(workItems)).toEqual([
      { key: "ready" },
    ]);
    await thread("missing");
    expect((await offerChannelsAwaitingSummary(sweep)).offered).toEqual([
      "missing",
    ]);
    expect((await summariseClaimedChannels(sweep)).written).toEqual([
      "missing",
    ]);
    expect(excerpts[1]).toContain("Asked: plan for missing");
    expect(isMarkedUntrusted(excerpts[1])).toBe(true);
  });

  test("a later text part makes an attachment-only opening readable", async () => {
    await channel("parts");
    const attachment = {
      id: "image",
      role: "user",
      content: [{ type: "image" }],
    };
    await db.insert(localThreads).values({
      id: "parts",
      ownerUserId: "alice",
      agentId: "a",
      messages: [attachment],
    });
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await db
      .update(localThreads)
      .set({
        messages: [
          attachment,
          { role: "assistant", content: "unrelated answer" },
          { role: "user", content: [{ type: "text", text: "分析这张图" }] },
        ],
      })
      .where(eq(localThreads.id, "parts"));
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([
      "parts",
    ]);
    expect((await summariseClaimedChannels(options)).written).toEqual([
      "parts",
    ]);
    expect(excerpts[0]).toContain("Asked: 分析这张图");
    expect(excerpts[0]).not.toContain("unrelated answer");
  });

  test("a stale opener mapping never selects another member's private history", async () => {
    await channel("private");
    await thread("private", "bob");
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await thread("bob-thread", "bob");
    await db
      .insert(channelMemberships)
      .values({ channelId: "private", userId: "bob" });
    await db.insert(chisabotChannelMappings).values({
      channelId: "private",
      userId: "bob",
      threadId: "bob-thread",
    });
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await db
      .delete(chisabotChannelMappings)
      .where(eq(chisabotChannelMappings.userId, "alice"));
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await options.queue.offer({ kind: CHANNEL_SUMMARY_KIND, key: "private" });
    expect((await summariseClaimedChannels(options)).written).toEqual([]);
    expect(excerpts).toEqual([]);
  });

  test("a group uses only its shared visible human opening, even when a member has a private thread", async () => {
    await channel("group", true);
    await thread("group");
    const common = { channelId: "group", ownerUserId: "alice" };
    await db.insert(groupMessages).values([
      { ...common, id: "1", text: "hidden", details: { silent: true } },
      {
        ...common,
        id: "2",
        text: "in progress",
        agentId: "a",
        status: "running",
      },
    ]);
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await db
      .insert(groupMessages)
      .values({ ...common, id: "3", text: "public question" });
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([
      "group",
    ]);
    expect((await summariseClaimedChannels(options)).written).toEqual([
      "group",
    ]);
    expect(excerpts[0]).toContain("Asked: public question");
    expect(excerpts[0]).not.toContain("hidden");
    expect(excerpts[0]).not.toContain("in progress");
    expect(excerpts[0]).not.toContain("plan for group");
  });

  test("an exhausted missing-thread task recovers without reviving failures or taking an active lease", async () => {
    for (const id of ["restored", "provider", "leased", "settled"]) {
      await channel(id);
      if (id !== "restored") await thread(id);
      await db.insert(workItems).values({
        kind: CHANNEL_SUMMARY_KIND,
        key: id,
        payload: { channelId: id },
        attempts: DEFAULT_MAX_ATTEMPTS,
        lastError: id === "provider" ? "model refused" : "Thread not found",
        claimedBy: id === "leased" ? "other-replica" : null,
        leaseUntil: id === "leased" ? sql`now() + interval '1 minute'` : null,
        finishedAt: id === "settled" ? new Date() : null,
      });
    }
    expect((await offerChannelsAwaitingSummary(options)).offered).toEqual([]);
    await thread("restored");
    const sweep = { ...options, limit: 1 };
    expect((await offerChannelsAwaitingSummary(sweep)).offered).toEqual([
      "restored",
    ]);
    expect((await offerChannelsAwaitingSummary(sweep)).offered).toEqual([]);
    expect((await summariseClaimedChannels(options)).written).toEqual([
      "restored",
    ]);
    expect(excerpts).toHaveLength(1);
    const rows = await db.select().from(workItems);
    expect(rows.find((row) => row.key === "provider")?.attempts).toBe(
      DEFAULT_MAX_ATTEMPTS,
    );
    expect(rows.find((row) => row.key === "leased")?.claimedBy).toBe(
      "other-replica",
    );
  });

  test("only a missing thread during the read takes the short retry path", async () => {
    await channel("race");
    await thread("race");
    await offerChannelsAwaitingSummary(options);
    const fail = (error: Error) =>
      summariseClaimedChannels({
        ...options,
        transcript: {
          getThreadMessages: async () => {
            throw error;
          },
        },
      });
    const missing = await fail(
      new LocalConversationError("Thread not found", 404),
    );
    expect(missing.skipped[0]?.reason).toBe("not readable yet");
    await db.$client.unsafe(
      "/* whereless write intended: test fixture resetting every work item's run_at between cases */ UPDATE work_items SET run_at = now()",
    );
    const outage = await fail(
      new LocalConversationError("database unavailable", 500),
    );
    expect(outage.skipped[0]?.reason).toBe("database unavailable");
    await db.$client.unsafe(
      "/* whereless write intended: test fixture resetting every work item's run_at between cases */ UPDATE work_items SET run_at = now()",
    );
    expect((await summariseClaimedChannels(options)).written).toEqual(["race"]);
    expect((await db.select().from(channels))[0]?.summary).toBe("季度计划");
  });

  test("a changed mapping cannot publish the previous private title", async () => {
    await channel("remapped");
    await thread("remapped");
    await thread("new-thread");
    await offerChannelsAwaitingSummary(options);
    const report = await summariseClaimedChannels({
      ...options,
      title: async () => {
        await db.$client.unsafe(
          "/* whereless write intended: test fixture remapping every channel mapping mid-run */ UPDATE chisabot_channel_mappings SET thread_id = 'new-thread'",
        );
        return "private title";
      },
    });
    expect(report.written).toEqual([]);
    expect((await db.select().from(channels))[0]?.summary).toBeNull();
    await db.$client.unsafe(
      "/* whereless write intended: test fixture resetting every work item's run_at between cases */ UPDATE work_items SET run_at = now()",
    );
    expect((await summariseClaimedChannels(options)).written).toEqual([
      "remapped",
    ]);
    expect(excerpts[0]).toContain("plan for new-thread");
  });

  test("a channel deleted while the model runs gets no title", async () => {
    await channel("deleted");
    await thread("deleted");
    await offerChannelsAwaitingSummary(options);
    const report = await summariseClaimedChannels({
      ...options,
      title: async () => {
        await db.update(channels).set({ deletedAt: new Date() });
        return "late title";
      },
    });
    expect(report.written).toEqual([]);
    expect((await db.select().from(channels))[0]?.summary).toBeNull();
  });
});
