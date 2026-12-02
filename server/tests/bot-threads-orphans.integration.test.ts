import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { createBotReset } from "../src/agents/lifecycle-reset";
import { createAgentPurge } from "../src/agents/purge";
import { createBotThreads } from "../src/bot-threads";
import { createDatabase } from "../src/db/client";
import {
  agentProfiles,
  agents,
  botThreads as botThreadsTable,
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  localThreads,
  users,
} from "../src/db/schema";
import { TEST_POOL, testDatabaseUrl } from "./support/database";

/**
 * CB-026 真实 PostgreSQL 集成测试：
 * - 删除 users 行时 chisabot_bot_threads 通过 ON DELETE CASCADE 自动级联清除；
 * - 未首发空对话写入不被硬外键拦住，且受 1 小时宽限期与活跃频道映射双重保护；
 * - inspectOrphans() 只读四类统计与 sweepOrphans() 幂等清理（墓碑/缺失 Bot、错配 thread、超期悬空 thread）；
 * - agents/purge.ts 即使存在共享对话留成墓碑也立即清掉指针；
 * - agents/lifecycle-reset.ts 软删私有频道后清除对应 (owner, bot) 指针且不动他人指针。
 */
const database = createDatabase(testDatabaseUrl(), TEST_POOL);
const prefix = `bto-${randomUUID().slice(0, 8)}`;

const uCascade = `${prefix}-u-cascade`;
const uOwner = `${prefix}-u-owner`;
const uOther = `${prefix}-u-other`;
const createdUsers = [uCascade, uOwner, uOther];
const createdAgents: string[] = [];
const createdChannels: string[] = [];
const createdThreads: string[] = [];

async function makeBot(suffix: string, deletedAt: Date | null = null) {
  const id = `${prefix}-bot-${suffix}`;
  createdAgents.push(id);
  await database
    .insert(agents)
    .values({ id, name: id, type: "built_in", configuration: {} });
  await database.insert(agentProfiles).values({
    agentId: id,
    ownerUserId: uOwner,
    title: id,
    roleDescription: "CB-026 test bot",
    avatarSeed: id,
    visibility: "public",
    deletedAt,
  });
  return id;
}

async function makeChannel(suffix: string, deletedAt: Date | null = null) {
  const id = `${prefix}-ch-${suffix}`;
  createdChannels.push(id);
  await database.insert(channels).values({
    id,
    name: id,
    description: "",
    deletedAt,
  });
  return id;
}

async function makeLocalThread(
  suffix: string,
  ownerUserId: string,
  agentId: string,
) {
  const id = `${prefix}-th-${suffix}`;
  createdThreads.push(id);
  await database.insert(localThreads).values({
    id,
    ownerUserId,
    agentId,
    messages: [],
    state: {},
  });
  return id;
}

async function hasPointer(ownerUserId: string, agentId: string) {
  const rows = await database
    .select({ threadId: botThreadsTable.threadId })
    .from(botThreadsTable)
    .where(
      and(
        eq(botThreadsTable.ownerUserId, ownerUserId),
        eq(botThreadsTable.agentId, agentId),
      ),
    );
  return rows.length > 0;
}

describe("chisabot_bot_threads orphan prevention & sweep (CB-026 PG)", () => {
  let service: Awaited<ReturnType<typeof createBotThreads>>;

  beforeAll(async () => {
    service = await createBotThreads(database);
    await database.insert(users).values(
      createdUsers.map((id) => ({
        id,
        email: `${id}@example.test`,
        name: id,
      })),
    );
  });

  afterAll(async () => {
    if (createdThreads.length) {
      await database
        .delete(localThreads)
        .where(inArray(localThreads.id, createdThreads));
    }
    if (createdChannels.length) {
      await database
        .delete(channels)
        .where(inArray(channels.id, createdChannels));
    }
    if (createdAgents.length) {
      await database.delete(agents).where(inArray(agents.id, createdAgents));
    }
    await database.delete(users).where(inArray(users.id, createdUsers));
    await database.$client.close();
  });

  test("deleting a user cascades its chisabot_bot_threads rows without touching other users", async () => {
    const bot = await makeBot("cascade");
    await service.setCurrent(uCascade, bot, `${prefix}-fresh-cascade`, false);
    await service.setCurrent(uOther, bot, `${prefix}-fresh-other`, false);

    expect(await hasPointer(uCascade, bot)).toBe(true);
    expect(await hasPointer(uOther, bot)).toBe(true);

    await database.delete(users).where(eq(users.id, uCascade));

    expect(await hasPointer(uCascade, bot)).toBe(false);
    expect(await hasPointer(uOther, bot)).toBe(true);

    // 外键约束本身必须阻止写入不存在用户的孤儿指针（而允许未首发空 thread_id）
    await expect(
      service.setCurrent(
        `${prefix}-nonexistent-user`,
        bot,
        `${prefix}-fresh-reject`,
        false,
      ),
    ).rejects.toThrow();

    await database
      .delete(botThreadsTable)
      .where(
        and(
          eq(botThreadsTable.ownerUserId, uOther),
          eq(botThreadsTable.agentId, bot),
        ),
      );
  });

  test("inspectOrphans & sweepOrphans clean all orphan categories while protecting fresh empty threads and active channel mappings", async () => {
    const botValid = await makeBot("valid");
    const botFresh = await makeBot("fresh");
    const botActiveMap = await makeBot("active-map");
    const botDeletedMap = await makeBot("deleted-map");
    const botTombstone = await makeBot("tombstone", new Date());
    const botMismatchUser = await makeBot("mismatch-u");
    const botMismatchBot = await makeBot("mismatch-b");
    const botMismatchMap = await makeBot("mismatch-m");
    const botStaleDangling = await makeBot("stale-dangling");
    const botMissingId = `${prefix}-bot-never-existed`;

    // 合法行 1：存在匹配 local_threads
    const validThread = await makeLocalThread("valid", uOwner, botValid);
    await service.setCurrent(uOwner, botValid, validThread, false);

    // 合法行 2：刚新建未首发的空对话（1 小时宽限期内，无 local_threads / channel_mappings）
    const freshEmptyThread = `${prefix}-th-fresh-empty`;
    await service.setCurrent(uOwner, botFresh, freshEmptyThread, false);

    // 合法行 3：超过 2 小时未发消息但有活跃频道映射（channels.deleted_at IS NULL）
    const activeCh = await makeChannel("active-empty", null);
    const activeEmptyThread = `${prefix}-th-active-empty`;
    await database.insert(chisabotChannelMappings).values({
      userId: uOwner,
      channelId: activeCh,
      threadId: activeEmptyThread,
    });
    await database.insert(botThreadsTable).values({
      ownerUserId: uOwner,
      agentId: botActiveMap,
      threadId: activeEmptyThread,
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    const baseline = await service.inspectOrphans();

    // 孤儿 1：缺失 agents 行
    await service.setCurrent(
      uOwner,
      botMissingId,
      `${prefix}-th-missing-agent`,
      false,
    );
    // 孤儿 2：墓碑机器人（agent_profiles.deleted_at 非空）
    await service.setCurrent(
      uOwner,
      botTombstone,
      `${prefix}-th-tombstone`,
      false,
    );
    // 孤儿 3：chisabot_local_threads 存在但 owner_user_id 不匹配
    const otherUsersThread = await makeLocalThread(
      "other-user",
      uOther,
      botMismatchUser,
    );
    await service.setCurrent(uOwner, botMismatchUser, otherUsersThread, false);
    // 孤儿 4：chisabot_local_threads 存在但 agent_id 不匹配
    const otherBotsThread = await makeLocalThread(
      "other-bot",
      uOwner,
      botValid,
    );
    await service.setCurrent(uOwner, botMismatchBot, otherBotsThread, false);
    // 孤儿 5：chisabot_channel_mappings 存在但 user_id 不匹配
    const otherUserCh = await makeChannel("other-user-ch", null);
    const otherUserMapThread = `${prefix}-th-other-map`;
    await database.insert(chisabotChannelMappings).values({
      userId: uOther,
      channelId: otherUserCh,
      threadId: otherUserMapThread,
    });
    await database.insert(botThreadsTable).values({
      ownerUserId: uOwner,
      agentId: botMismatchMap,
      threadId: otherUserMapThread,
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    // 孤儿 6：既无 local_threads 也无 channel_mappings 且超过 1 小时宽限期
    await database.insert(botThreadsTable).values({
      ownerUserId: uOwner,
      agentId: botStaleDangling,
      threadId: `${prefix}-th-stale-dangling`,
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });
    // 孤儿 7：仅指向已软删频道（deleted_at IS NOT NULL）且超过 1 小时宽限期
    const deletedCh = await makeChannel(
      "deleted-empty",
      new Date(Date.now() - 3 * 60 * 60 * 1000),
    );
    const deletedEmptyThread = `${prefix}-th-deleted-empty`;
    await database.insert(chisabotChannelMappings).values({
      userId: uOwner,
      channelId: deletedCh,
      threadId: deletedEmptyThread,
    });
    await database.insert(botThreadsTable).values({
      ownerUserId: uOwner,
      agentId: botDeletedMap,
      threadId: deletedEmptyThread,
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    });

    const inspected = await service.inspectOrphans();
    expect(
      inspected.missingOrDeletedAgents - baseline.missingOrDeletedAgents,
    ).toBe(2);
    expect(inspected.mismatchedThreads - baseline.mismatchedThreads).toBe(3);
    expect(inspected.staleMissingThreads - baseline.staleMissingThreads).toBe(
      2,
    );
    expect(inspected.total - baseline.total).toBe(7);

    // inspectOrphans 为只读，孤儿行尚未被删除
    expect(await hasPointer(uOwner, botMissingId)).toBe(true);
    expect(await hasPointer(uOwner, botTombstone)).toBe(true);

    // sweepOrphans 原子清除所有孤儿，保护全部 3 条合法行
    const swept = await service.sweepOrphans();
    expect(swept.missingOrDeletedAgents).toBeGreaterThanOrEqual(2);
    expect(swept.mismatchedThreads).toBeGreaterThanOrEqual(3);
    expect(swept.staleMissingThreads).toBeGreaterThanOrEqual(2);
    expect(swept.total).toBeGreaterThanOrEqual(7);

    // 7 条孤儿全部清除
    expect(await hasPointer(uOwner, botMissingId)).toBe(false);
    expect(await hasPointer(uOwner, botTombstone)).toBe(false);
    expect(await hasPointer(uOwner, botMismatchUser)).toBe(false);
    expect(await hasPointer(uOwner, botMismatchBot)).toBe(false);
    expect(await hasPointer(uOwner, botMismatchMap)).toBe(false);
    expect(await hasPointer(uOwner, botStaleDangling)).toBe(false);
    expect(await hasPointer(uOwner, botDeletedMap)).toBe(false);

    // 3 条合法行完好保留
    expect((await service.current(uOwner, botValid))?.threadId).toBe(
      validThread,
    );
    expect((await service.current(uOwner, botFresh))?.threadId).toBe(
      freshEmptyThread,
    );
    expect((await service.current(uOwner, botActiveMap))?.threadId).toBe(
      activeEmptyThread,
    );

    // 再次 sweep 幂等
    const secondSweep = await service.sweepOrphans();
    expect(secondSweep.total).toBe(0);
    expect(await hasPointer(uOwner, botValid)).toBe(true);
    expect(await hasPointer(uOwner, botFresh)).toBe(true);
    expect(await hasPointer(uOwner, botActiveMap)).toBe(true);
  });

  test("agents/purge clears chisabot_bot_threads for all users even when shared conversations keep the bot as tombstone", async () => {
    const bot = await makeBot("shared-tombstone");
    const sharedCh = await makeChannel("shared-keep", null);
    await database.insert(channelMemberships).values([
      { channelId: sharedCh, userId: uOwner },
      { channelId: sharedCh, userId: uOther },
    ]);
    await database
      .insert(channelAgents)
      .values({ channelId: sharedCh, agentId: bot });

    await service.setCurrent(uOwner, bot, `${prefix}-th-st-owner`, false);
    await service.setCurrent(uOther, bot, `${prefix}-th-st-other`, false);

    await database
      .update(agentProfiles)
      .set({ deletedAt: new Date() })
      .where(eq(agentProfiles.agentId, bot));

    const reset = createBotReset({
      database,
      softDeleteChannel: async (_actor, channelId) => {
        await database
          .update(channels)
          .set({ deletedAt: new Date() })
          .where(eq(channels.id, channelId));
      },
    });
    const purge = createAgentPurge({
      database,
      reset,
      profilesDir: "/tmp/does-not-exist-cb026",
    });

    const report = await purge.purge({ id: uOwner, role: "admin" }, bot);
    expect(report.removed).toBe(false);
    expect(report.sharedConversationsKept).toBe(1);
    expect(await hasPointer(uOwner, bot)).toBe(false);
    expect(await hasPointer(uOther, bot)).toBe(false);
  });

  test("agents/lifecycle-reset removes only the resetting user's chisabot_bot_threads pointer after soft-deleting private channels", async () => {
    const bot = await makeBot("reset-only");
    const privateCh = await makeChannel("private-reset", null);
    await database
      .insert(channelMemberships)
      .values({ channelId: privateCh, userId: uOwner });
    await database
      .insert(channelAgents)
      .values({ channelId: privateCh, agentId: bot });
    const privateThread = `${prefix}-th-private-reset`;
    await database.insert(chisabotChannelMappings).values({
      userId: uOwner,
      channelId: privateCh,
      threadId: privateThread,
    });

    await service.setCurrent(uOwner, bot, privateThread, false);
    await service.setCurrent(uOther, bot, `${prefix}-th-other-keep`, false);

    const reset = createBotReset({
      database,
      softDeleteChannel: async (_actor, channelId) => {
        await database
          .update(channels)
          .set({ deletedAt: new Date() })
          .where(eq(channels.id, channelId));
      },
    });

    const plan = await reset.execute({ id: uOwner, role: "user" }, bot);
    expect(plan.conversations).toBe(1);

    const [chRow] = await database
      .select({ deletedAt: channels.deletedAt })
      .from(channels)
      .where(eq(channels.id, privateCh));
    expect(chRow?.deletedAt).not.toBeNull();

    // 重置者的指针已清除，避免 IM/扩展通过 openThread() 复活已软删频道
    expect(await service.current(uOwner, bot)).toBeNull();
    // 他人的指针不受影响
    expect((await service.current(uOther, bot))?.threadId).toBe(
      `${prefix}-th-other-keep`,
    );
  });
});
