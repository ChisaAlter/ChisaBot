/**
 * Deleting a Bot completely.
 *
 * WHY THIS EXISTS. Deleting a Bot used to stamp `agent_profiles.deleted_at` and stop there. The Bot
 * left the roster, but everything it had — the person's private conversations with it, the memories
 * it formed, its routines and responsibilities, queued follow-ups, background research, panels, the
 * "main Bot" preference pointing at it, its browser profile — stayed behind. Its conversations kept
 * it registered as a tombstone, and the row itself lingered forever. People read that as "the Bot
 * cannot be deleted" (机器人无法彻底删除).
 *
 * WHAT IT DOES, IN ORDER.
 *   1. The same per-person reset the profile screen offers: private conversations (soft-deleted
 *      through the channel store so every open tab is told), memory sources and imported memories,
 *      routines, responsibilities, follow-ups, formed memories, background research, standing grants.
 *   2. Any person whose main Bot it was gets that preference cleared.
 *   3. If no live conversation still has the Bot in it — the usual case, since a conversation shared
 *      with somebody else is the only kind the reset keeps — the Bot is removed for good: its panels,
 *      local threads, group/learning bindings and approval rules, then the `agents` row itself, whose
 *      foreign keys cascade the rest (profile, preferences, lifecycle, grants, delivery, team-bot rows).
 *      Otherwise it stays a tombstone so the shared conversation remains readable, and is finished
 *      off by a later purge once that conversation is gone.
 *   4. Its browser profile directory, best effort.
 *   Live panels (live_panels, DESIGN.md §43) are soft-removed with their refresh stopped right after
 *   step 2, whatever happens next, and deleted in step 3.
 *   Background tasks (chisabot_workers, DESIGN.md §38) are stopped first and their rows, hidden
 *   worker-* threads and thread inbox rows go with the local threads in step 3.
 *
 * The audit trail (`audit_events`, `action_records`, `model_usage`) is deliberately kept: it is a
 * record of what happened, not data belonging to the Bot.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { readProfilesDir } from "../config";
import type { Database } from "../db/client";
import { reasonWithoutStatement } from "../db/query-failure";
import {
  agentProfiles,
  agents,
  approvalRules,
  botPanelInstances,
  botPanelInstanceVersions,
  channelAgents,
  channels,
  computerActivitySteps,
  groupBotThreads,
  livePanels,
  panelAuthoringSessions,
  panelCapabilityGrants,
  panelDrafts,
  panelOperations,
  panelStates,
  panelTaskRequests,
  users,
} from "../db/schema";
import { logger } from "../lib/logger";
import type { BotReset, ResetPlan } from "./lifecycle-reset";
import type { AgentActor } from "./profile-types";
export type PurgeReport = {
  agentId: string;
  /** What the per-person reset removed. */
  reset: ResetPlan | null;
  /** Whether the Bot's row is gone for good (false: kept as a tombstone for a shared conversation). */
  removed: boolean;
  /** Live conversations shared with others that keep the Bot as a tombstone. */
  sharedConversationsKept: number;
  panelsRemoved: number;
  mainBotCleared: number;
};

export type AgentPurge = {
  /** Run after the profile is soft-deleted. Never throws for a missing Bot. */
  purge(actor: AgentActor, agentId: string): Promise<PurgeReport>;
  /** Finish off Bots already soft-deleted that this person may manage (admins: all). */
  purgeDeleted(actor: AgentActor): Promise<PurgeReport[]>;
};

const SAFE_ID = /^[A-Za-z0-9_-]{1,200}$/;

export function createAgentPurge(options: {
  database: Database;
  reset: BotReset;
  /** Where the computer keeps one browser profile per Bot. */
  profilesDir?: string;
  /** 停掉这个机器人还在跑 / 排队的后台任务（DESIGN.md §38），在删它的数据之前。 */
  stopWorkers?: (agentId: string) => Promise<unknown>;
  /**
   * 右栏的实时面板（live_panels，DESIGN.md §43）：软删除并停掉刷新（含正在跑的那次）。
   * 不管机器人是否留成墓碑都先做；真正删掉机器人时再连行删除（removeForGood）。
   */
  retirePanels?: (agentId: string) => Promise<unknown>;
  /**
   * 删掉这个机器人的云端浏览器：经由浏览器进程自己关掉正在运行的浏览器、删配置目录（cookies、会话）
   * 和接管记录，并清掉快照 / 页面截图（DESIGN.md §99）。以前这里只在 API 进程里 rm 目录：浏览器进程
   * 还开着它、目录属于浏览器进程的用户，删不掉也不报错，「云端浏览器」列表里就一直留着已删除机器人的 id。
   * 没配或失败时退回直接删目录。
   */
  forgetComputer?: (agentId: string, actor: AgentActor) => Promise<unknown>;
}): AgentPurge {
  const { database, reset } = options;
  const profilesDir = options.profilesDir ?? readProfilesDir();

  async function liveConversations(agentId: string): Promise<number> {
    const [row] = await database
      .select({ total: sql<number>`count(*)::int` })
      .from(channelAgents)
      .innerJoin(
        channels,
        and(
          eq(channels.id, channelAgents.channelId),
          isNull(channels.deletedAt),
        ),
      )
      .where(eq(channelAgents.agentId, agentId));
    return row?.total ?? 0;
  }

  async function clearMainBot(agentId: string): Promise<number> {
    const cleared = await database
      .update(users)
      .set({
        preferences: sql`${users.preferences} || '{"mainBotId": null}'::jsonb`,
        updatedAt: new Date(),
      })
      .where(sql`${users.preferences}->>'mainBotId' = ${agentId}`)
      .returning({ id: users.id });
    return cleared.length;
  }

  /** 全端同步的「当前对话」指针（bot-threads.ts，DESIGN.md §42）：机器人一旦软删即清掉所有人的指针。 */
  async function clearBotThreads(
    executor: Pick<Database, "execute">,
    agentId: string,
  ): Promise<void> {
    const [pointers] = await executor.execute<{ present: boolean }>(
      sql`select to_regclass('public.chisabot_bot_threads') is not null as present`,
    );
    if ((pointers as { present?: boolean } | undefined)?.present)
      await executor.execute(
        sql`delete from chisabot_bot_threads where agent_id = ${agentId}`,
      );
  }

  /**
   * 清理已删 Bot 的已完成 / 已取消定时任务（含运行记录），避免测试或一次性提醒在删除 Bot 后
   * 作为孤儿任务残留在「最近结束 / 清理已删除机器人的任务」列表中；传入 ownerUserId 时只清该操作者
   * 已经终态（done/cancelled）的任务，彻底移除 Bot（removeForGood）时再清全部残留定时任务。
   */
  async function clearBotSchedules(
    executor: Pick<Database, "execute">,
    agentId: string,
    ownerUserId?: string,
  ): Promise<void> {
    const [schedulesTable] = await executor.execute<{ present: boolean }>(
      sql`select to_regclass('public.chisabot_schedules') is not null as present`,
    );
    if (!(schedulesTable as { present?: boolean } | undefined)?.present) return;

    const [runsTable] = await executor.execute<{ present: boolean }>(
      sql`select to_regclass('public.chisabot_schedule_runs') is not null as present`,
    );
    const hasRuns = Boolean(
      (runsTable as { present?: boolean } | undefined)?.present,
    );

    if (ownerUserId) {
      if (hasRuns) {
        await executor.execute(
          sql`delete from chisabot_schedule_runs where schedule_id in (select id from chisabot_schedules where owner_user_id = ${ownerUserId} and agent_id = ${agentId} and status in ('done', 'cancelled'))`,
        );
      }
      await executor.execute(
        sql`delete from chisabot_schedules where owner_user_id = ${ownerUserId} and agent_id = ${agentId} and status in ('done', 'cancelled')`,
      );
      return;
    }

    if (hasRuns) {
      await executor.execute(
        sql`delete from chisabot_schedule_runs where schedule_id in (select id from chisabot_schedules where agent_id = ${agentId})`,
      );
    }
    await executor.execute(
      sql`delete from chisabot_schedules where agent_id = ${agentId}`,
    );
  }

  async function removeForGood(agentId: string): Promise<number> {
    return database.transaction(async (tx) => {
      const instances = await tx
        .select({ id: botPanelInstances.id })
        .from(botPanelInstances)
        .where(eq(botPanelInstances.botId, agentId));
      const instanceIds = instances.map((row) => row.id);
      const sessions = await tx
        .select({ id: panelAuthoringSessions.id })
        .from(panelAuthoringSessions)
        .where(
          instanceIds.length
            ? or(
                eq(panelAuthoringSessions.botId, agentId),
                inArray(panelAuthoringSessions.targetInstanceId, instanceIds),
              )
            : eq(panelAuthoringSessions.botId, agentId),
        );
      const sessionIds = sessions.map((row) => row.id);

      // Children before parents: none of the panel tables cascade.
      await tx
        .delete(panelDrafts)
        .where(
          or(
            eq(panelDrafts.botId, agentId),
            sessionIds.length
              ? inArray(panelDrafts.sessionId, sessionIds)
              : undefined,
            instanceIds.length
              ? inArray(panelDrafts.targetInstanceId, instanceIds)
              : undefined,
          ),
        );
      if (sessionIds.length)
        await tx
          .delete(panelAuthoringSessions)
          .where(inArray(panelAuthoringSessions.id, sessionIds));
      await tx
        .delete(panelTaskRequests)
        .where(
          or(
            eq(panelTaskRequests.botId, agentId),
            instanceIds.length
              ? inArray(panelTaskRequests.instanceId, instanceIds)
              : undefined,
          ),
        );
      if (instanceIds.length) {
        await tx
          .delete(panelCapabilityGrants)
          .where(inArray(panelCapabilityGrants.instanceId, instanceIds));
        await tx
          .delete(panelStates)
          .where(inArray(panelStates.instanceId, instanceIds));
        await tx
          .delete(botPanelInstanceVersions)
          .where(inArray(botPanelInstanceVersions.instanceId, instanceIds));
        await tx
          .delete(botPanelInstances)
          .where(inArray(botPanelInstances.id, instanceIds));
      }
      await tx
        .delete(panelOperations)
        .where(eq(panelOperations.botId, agentId));
      // 计算机活动记录（CB-101）。
      await tx
        .delete(computerActivitySteps)
        .where(eq(computerActivitySteps.computerId, agentId));
      // 实时面板（2026-10-13 以前删机器人会把它们留下）。
      const live = await tx
        .delete(livePanels)
        .where(eq(livePanels.botId, agentId))
        .returning({ id: livePanels.id });

      await tx
        .delete(groupBotThreads)
        .where(eq(groupBotThreads.agentId, agentId));
      // Rules for a Bot that no longer exists protect nothing.
      await tx.delete(approvalRules).where(eq(approvalRules.botId, agentId));

      // The local conversation store is created at boot outside the migrations; skip it if absent.
      const [local] = await tx.execute<{ present: boolean }>(
        sql`select to_regclass('public.chisabot_local_threads') is not null as present`,
      );
      if ((local as { present?: boolean } | undefined)?.present) {
        // 对话的收件箱（排队消息 / 后台结果）跟着对话走；后台任务的记录和它们隐藏的 worker-* 对话也是
        // 这个机器人的（以前删机器人会留下 chisabot_workers 行和收件箱行，2026-10-13 实测）。
        const [inbox] = await tx.execute<{ present: boolean }>(
          sql`select to_regclass('public.chisabot_thread_inbox') is not null as present`,
        );
        if ((inbox as { present?: boolean } | undefined)?.present)
          await tx.execute(
            sql`delete from chisabot_thread_inbox where thread_id in (select id from chisabot_local_threads where agent_id = ${agentId})`,
          );
        const [inboxControl] = await tx.execute<{ present: boolean }>(
          sql`select to_regclass('public.chisabot_thread_inbox_control') is not null as present`,
        );
        if ((inboxControl as { present?: boolean } | undefined)?.present)
          await tx.execute(
            sql`delete from chisabot_thread_inbox_control where thread_id in (select id from chisabot_local_threads where agent_id = ${agentId})`,
          );
        // OpenBot #42176 借鉴：provider session 的数据库副本随线程一起清干净，
        // 不按 canonical_target 过滤，覆盖所有 provider/core 写入者。
        const coreTables: Array<[string, () => Promise<unknown>]> = [
          [
            "chisabot_thread_core_sessions",
            () =>
              tx.execute(
                sql`delete from chisabot_thread_core_sessions where thread_id in (select id from chisabot_local_threads where agent_id = ${agentId})`,
              ),
          ],
          [
            "chisabot_run_core_bindings",
            () =>
              tx.execute(
                sql`delete from chisabot_run_core_bindings where thread_id in (select id from chisabot_local_threads where agent_id = ${agentId})`,
              ),
          ],
          [
            "chisabot_run_commit_witnesses",
            () =>
              tx.execute(
                sql`delete from chisabot_run_commit_witnesses where thread_id in (select id from chisabot_local_threads where agent_id = ${agentId})`,
              ),
          ],
        ];
        for (const [table, remove] of coreTables) {
          const [present] = await tx.execute<{ present: boolean }>(
            sql`select to_regclass(${`public.${table}`}) is not null as present`,
          );
          if ((present as { present?: boolean } | undefined)?.present)
            await remove();
        }
        await tx.execute(
          sql`delete from chisabot_local_threads where agent_id = ${agentId}`,
        );
      }
      const [workers] = await tx.execute<{ present: boolean }>(
        sql`select to_regclass('public.chisabot_workers') is not null as present`,
      );
      if ((workers as { present?: boolean } | undefined)?.present)
        await tx.execute(
          sql`delete from chisabot_workers where agent_id = ${agentId}`,
        );
      // 这个机器人还在等确认的卡片（§58 / §101.9）：机器人没了，卡片永远等不到下文，作废（记录留着）。
      const [confirms] = await tx.execute<{ present: boolean }>(
        sql`select to_regclass('public.chisabot_confirm_requests') is not null as present`,
      );
      if ((confirms as { present?: boolean } | undefined)?.present)
        await tx.execute(
          sql`update chisabot_confirm_requests set status = 'cancelled', decided_at = now() where agent_id = ${agentId} and status = 'pending'`,
        );
      // 全端同步的「当前对话」指针（bot-threads.ts，DESIGN.md §42，幂等复清）。
      await clearBotThreads(tx, agentId);
      // 彻底移除 Bot 时随带清掉其未走 Drizzle CASCADE 的全部定时任务与运行历史。
      await clearBotSchedules(tx, agentId);
      // 同步清除已彻底删除 Bot 的专属私有记忆（bot_private），保留用户共享/团队/公开记忆。
      const [memoryNotes] = await tx.execute<{ present: boolean }>(
        sql`select to_regclass('public.chisabot_memory_notes') is not null as present`,
      );
      if ((memoryNotes as { present?: boolean } | undefined)?.present) {
        const [visibilityColumn] = await tx.execute<{ present: boolean }>(
          sql`select exists (
            select 1 from information_schema.columns
            where table_schema = 'public' and table_name = 'chisabot_memory_notes' and column_name = 'visibility'
          ) as present`,
        );
        if ((visibilityColumn as { present?: boolean } | undefined)?.present)
          await tx.execute(
            sql`delete from chisabot_memory_notes where agent_id = ${agentId} and visibility = 'bot_private'`,
          );
      }

      // Everything else hangs off `agents` with ON DELETE CASCADE.
      // 部署包机器人的 agents 行要留着：它带着「已被删除」的标记（override.removedAt），删掉它的话
      // 下次同步部署包会把机器人原样建回来。
      await tx
        .delete(agents)
        .where(and(eq(agents.id, agentId), isNull(agents.packageId)));
      return instanceIds.length + live.length;
    });
  }

  async function removeProfileDir(agentId: string) {
    if (!SAFE_ID.test(agentId)) return;
    const root = path.resolve(profilesDir);
    const target = path.resolve(root, agentId);
    if (path.dirname(target) !== root) return;
    try {
      await rm(target, { recursive: true, force: true });
    } catch (error) {
      logger.warn(
        `[agents] could not remove browser profile for ${agentId}:`,
        reasonWithoutStatement(error),
      );
    }
  }

  async function purge(
    actor: AgentActor,
    agentId: string,
  ): Promise<PurgeReport> {
    const report: PurgeReport = {
      agentId,
      reset: null,
      removed: false,
      sharedConversationsKept: 0,
      panelsRemoved: 0,
      mainBotCleared: 0,
    };
    // Only a Bot that has actually been soft-deleted is purged, whatever the caller passed.
    const [profile] = await database
      .select({ deletedAt: agentProfiles.deletedAt })
      .from(agentProfiles)
      .where(eq(agentProfiles.agentId, agentId))
      .limit(1);
    if (!profile?.deletedAt) return report;

    report.reset = await reset.execute(actor, agentId);
    report.mainBotCleared = await clearMainBot(agentId);
    await options
      .retirePanels?.(agentId)
      .catch((error: unknown) =>
        logger.warn(
          `[agents] retiring live panels of ${agentId} failed:`,
          reasonWithoutStatement(error),
        ),
      );
    // 无论是否因共享群聊留成墓碑（sharedConversationsKept > 0），都立刻清掉所有人的 1:1 当前对话指针（CB-026），
    // 同时清理该操作者在本 Bot 下的已完结（done）和随重置取消（cancelled）的定时任务，避免一次性/测试提醒残留在孤儿列表。
    await database.transaction(async (tx) => {
      await clearBotThreads(tx, agentId);
      await clearBotSchedules(tx, agentId, actor.id);
    });
    report.sharedConversationsKept = await liveConversations(agentId);
    if (report.sharedConversationsKept === 0) {
      await options
        .stopWorkers?.(agentId)
        .catch((error: unknown) =>
          logger.warn(
            `[agents] stopping background tasks of ${agentId} failed:`,
            reasonWithoutStatement(error),
          ),
        );
      report.panelsRemoved = await removeForGood(agentId);
      report.removed = true;
      let forgotten = false;
      if (options.forgetComputer) {
        try {
          await options.forgetComputer(agentId, actor);
          forgotten = true;
        } catch (error) {
          logger.warn(
            `[agents] deleting the browser of ${agentId} failed:`,
            reasonWithoutStatement(error),
          );
        }
      }
      if (!forgotten) await removeProfileDir(agentId);
    }
    return report;
  }

  return {
    purge,
    async purgeDeleted(actor) {
      const rows = await database
        .select({ id: agentProfiles.agentId })
        .from(agentProfiles)
        .where(
          and(
            isNotNull(agentProfiles.deletedAt),
            actor.role === "admin"
              ? undefined
              : eq(agentProfiles.ownerUserId, actor.id),
          ),
        );
      const reports: PurgeReport[] = [];
      for (const row of rows) reports.push(await purge(actor, row.id));
      return reports;
    },
  };
}
