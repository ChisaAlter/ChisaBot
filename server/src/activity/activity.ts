/**
 * What one Bot is doing for one person, and what it needs from them.
 *
 * READ FROM THE LEDGERS THAT ALREADY EXIST, never copied into a new one: schedules and their runs
 * (`chisabot_schedules`, DESIGN.md §55 — they replaced upstream routines in slimming P4c),
 * responsibility runs, the hop queue, approval requests, saved questions and follow-ups. A second
 * ledger would drift from the first the moment one of them gained a state, and Activity would then
 * say something the schedules page contradicts.
 *
 * EVERY QUERY IS NARROWED TO THE PERSON FIRST. A public Bot works for many people; this screen shows
 * the work done in the caller's name and nothing of anybody else's.
 */
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { ACTIVITY_STALE_RUN_MS } from "../../../shared/activity-labels";
import { HANDOFF_KIND } from "../agents/handoff";
import { WAKE_UP_KIND, type WakeUpPayload } from "../agents/wake-up";
import type { Database } from "../db/client";
import {
  approvalRequests,
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  responsibilities,
  responsibilityEvents,
  responsibilityRuns,
  workItems,
} from "../db/schema";
import { toIsoString } from "../lib/runtime-helpers";
import { DEFAULT_MAX_ATTEMPTS } from "../work/queue";

export type ActivityKind =
  | "schedule"
  | "responsibility"
  | "handoff"
  | "approval"
  | "question"
  | "follow_up";

export type ActivityItem = {
  /** Unique within the list; for a hop or a follow-up it is also what stop/cancel takes. */
  id: string;
  kind: ActivityKind;
  title: string;
  detail: string | null;
  /** Machine status code (running / failed / …); UI maps via activityStatusZh. */
  status: string;
  /** When it started, is due, or ended, depending on the section. ISO-8601. */
  at: string;
  /** The conversation it belongs to, when one can be named. */
  channelId: string | null;
  /** Whether this item needs the person to do something. */
  needsYou: boolean;
  /** A delegated task that can still be stopped from Activity. */
  stoppable: boolean;
  /** A follow-up that can still be cancelled. */
  cancellable: boolean;
};

export type BotActivity = {
  inProgress: ActivityItem[];
  scheduled: ActivityItem[];
  completed: ActivityItem[];
};

export type BotAttention = {
  agentId: string;
  questions: number;
  approvals: number;
  handoffs: number;
  unread: number;
  /** The most recently updated unread conversation the count includes; where its badge must open. */
  unreadChannelId: string | null;
  /** Newest unresolved failure, or null when none failed or a later run succeeded. */
  errorAt: string | null;
};

const COMPLETED_LIMIT = 25;
const clip = (text: string | null | undefined, max = 200) =>
  text ? Array.from(text).slice(0, max).join("") : null;
const iso = (value: Date | string | null | undefined): string =>
  toIsoString(value) ?? new Date(0).toISOString();

type HandoffPayload = {
  fromBotId?: string;
  toBotId?: string;
  actorId?: string;
  threadId?: string;
  task?: string;
  toName?: string;
  fromName?: string;
  answerIn?: string;
};

type QuestionPayload = {
  actorId?: string;
  botId?: string;
  sourceBotId?: string;
  threadId?: string;
  channelId?: string;
  question?: string;
};

export type ActivityStore = ReturnType<typeof createActivityStore>;

export function createActivityStore(database: Database) {
  /** The channel a thread is shown in, for the items that know only their thread. */
  async function channelsForThreads(
    threadIds: string[],
  ): Promise<Map<string, string>> {
    const unique = [...new Set(threadIds.filter(Boolean))];
    if (unique.length === 0) return new Map();
    const rows = await database
      .select({
        threadId: chisabotChannelMappings.threadId,
        channelId: chisabotChannelMappings.channelId,
      })
      .from(chisabotChannelMappings)
      .where(inArray(chisabotChannelMappings.threadId, unique));
    return new Map(rows.map((row) => [row.threadId, row.channelId]));
  }

  const handoffsFor = (ownerUserId: string, agentId: string) =>
    and(
      eq(workItems.kind, HANDOFF_KIND),
      sql`${workItems.payload}->>'actorId' = ${ownerUserId}`,
      sql`(${workItems.payload}->>'fromBotId' = ${agentId} or ${workItems.payload}->>'toBotId' = ${agentId})`,
      // Forward hops only: a relay or a failure notice is the tail of a hop, not a task of its own.
      sql`${workItems.payload}->>'answerIn' is null`,
    );

  return {
    async forBot(ownerUserId: string, agentId: string): Promise<BotActivity> {
      const activity: BotActivity = {
        inProgress: [],
        scheduled: [],
        completed: [],
      };
      const now = Date.now();

      // Schedules (§55): the standing ones, and each run. The table is created at boot by the
      // schedules service, so a database without it (tests) simply has no schedules.
      type ScheduleRow = {
        id: string;
        title: string;
        instruction: string;
        kind: string;
        cron: string | null;
        timezone: string;
        status: string;
        thread_id: string;
        next_run_at: Date | string | null;
      };
      type ScheduleRunRow = {
        id: string;
        schedule_id: string;
        status: string;
        result: string | null;
        started_at: Date | string;
        finished_at: Date | string | null;
      };
      const [present] = (await database.execute<{ present: boolean }>(
        sql`select to_regclass('public.chisabot_schedules') is not null as present`,
      )) as unknown as { present?: boolean }[];
      if (present?.present) {
        const schedules = (await database.execute(
          sql`select id, title, instruction, kind, cron, timezone, status, thread_id, next_run_at
                from chisabot_schedules
               where owner_user_id = ${ownerUserId} and agent_id = ${agentId}
                 and (status in ('active', 'paused') or updated_at > now() - interval '7 days')`,
        )) as unknown as ScheduleRow[];
        const channelOf = await channelsForThreads(
          schedules.map((row) => row.thread_id),
        );
        for (const row of schedules)
          if (row.status === "active")
            activity.scheduled.push({
              id: `schedule:${row.id}`,
              kind: "schedule",
              title: clip(row.title || row.instruction, 120) ?? "定时任务",
              detail:
                row.kind === "once"
                  ? "一次性"
                  : `${row.cron ?? row.kind} (${row.timezone})`,
              status: "scheduled",
              at: iso(row.next_run_at),
              channelId: channelOf.get(row.thread_id) ?? null,
              needsYou: false,
              stoppable: false,
              cancellable: false,
            });
        if (schedules.length > 0) {
          const byId = new Map(schedules.map((row) => [row.id, row]));
          const runs = (await database.execute(
            sql`select id, schedule_id, status, result, started_at, finished_at
                  from chisabot_schedule_runs
                 where owner_user_id = ${ownerUserId}
                   and schedule_id in (${sql.join(
                     [...byId.keys()].map((id) => sql`${id}`),
                     sql`, `,
                   )})
                 order by started_at desc limit ${COMPLETED_LIMIT * 2}`,
          )) as unknown as ScheduleRunRow[];
          for (const run of runs) {
            const schedule = byId.get(run.schedule_id);
            if (!schedule) continue;
            const startedMs = new Date(run.started_at).getTime();
            const staleRunning =
              run.status === "running" &&
              Number.isFinite(startedMs) &&
              now - startedMs > ACTIVITY_STALE_RUN_MS;
            const status = staleRunning
              ? "failed"
              : run.status === "ok"
                ? "succeeded"
                : run.status;
            const item: ActivityItem = {
              id: `schedule-run:${run.id}`,
              kind: "schedule",
              title: clip(schedule.title || schedule.instruction, 120) ?? "定时任务",
              detail: staleRunning
                ? "运行超时未结束，已按失败展示"
                : clip(run.result),
              status,
              at: iso(run.finished_at ?? run.started_at),
              channelId: channelOf.get(schedule.thread_id) ?? null,
              needsYou: run.status === "waiting" || staleRunning,
              stoppable: false,
              cancellable: false,
            };
            // queued = handed into a turn already running in that conversation (final for the run).
            // Stale "running" must not sit in 进行中 forever (PRD-P2-01).
            if (!staleRunning && (run.status === "running" || run.status === "waiting"))
              activity.inProgress.push(item);
            else activity.completed.push(item);
          }
        }
      }

      // Responsibilities: an active one is standing work; each run is a piece of it.
      const goals = await database
        .select()
        .from(responsibilities)
        .where(
          and(
            eq(responsibilities.ownerUserId, ownerUserId),
            eq(responsibilities.agentId, agentId),
          ),
        );
      for (const goal of goals)
        if (goal.status === "active")
          activity.scheduled.push({
            id: `responsibility:${goal.id}`,
            kind: "responsibility",
            title: goal.title,
            detail: goal.subscriptions.length
              ? `订阅：${goal.subscriptions.map((s) => `${s.source}/${s.eventType}`).join("、")}`
              : "按需运行",
            status: "active",
            at: iso(goal.updatedAt),
            channelId: goal.channelId,
            needsYou: false,
            stoppable: false,
            cancellable: false,
          });
      if (goals.length > 0) {
        const byId = new Map(goals.map((goal) => [goal.id, goal]));
        const runs = await database
          .select({
            run: responsibilityRuns,
            eventType: responsibilityEvents.type,
            source: responsibilityEvents.source,
          })
          .from(responsibilityRuns)
          .innerJoin(
            responsibilityEvents,
            eq(responsibilityEvents.id, responsibilityRuns.eventId),
          )
          .where(inArray(responsibilityRuns.responsibilityId, [...byId.keys()]))
          .orderBy(desc(responsibilityRuns.createdAt))
          .limit(COMPLETED_LIMIT * 2);
        for (const { run, eventType, source } of runs) {
          const goal = byId.get(run.responsibilityId);
          if (!goal) continue;
          const item: ActivityItem = {
            id: `responsibility-run:${run.id}`,
            kind: "responsibility",
            title: goal.title,
            detail:
              clip(run.error ?? run.replyText) ?? `${source}/${eventType}`,
            status: run.status,
            at: iso(run.finishedAt ?? run.startedAt ?? run.createdAt),
            channelId: goal.channelId,
            needsYou: run.status === "waiting",
            stoppable: false,
            cancellable: false,
          };
          if (run.status === "queued") activity.scheduled.push(item);
          else if (run.status === "running" || run.status === "waiting")
            activity.inProgress.push(item);
          else activity.completed.push(item);
        }
      }

      // Delegated tasks: hops this Bot asked for, or was asked to do, on this person's behalf.
      const hops = await database
        .select()
        .from(workItems)
        .where(handoffsFor(ownerUserId, agentId))
        .orderBy(desc(workItems.createdAt))
        .limit(COMPLETED_LIMIT * 2);
      const hopChannels = await channelsForThreads(
        hops.map((hop) => (hop.payload as HandoffPayload).threadId ?? ""),
      );
      for (const hop of hops) {
        const work = hop.payload as HandoffPayload;
        const asked = work.fromBotId === agentId;
        const other = asked
          ? (work.toName ?? work.toBotId)
          : (work.fromName ?? work.fromBotId);
        const running =
          !hop.finishedAt &&
          hop.claimedBy !== null &&
          hop.leaseUntil !== null &&
          hop.leaseUntil.getTime() > now;
        const gaveUp = !hop.finishedAt && hop.attempts >= DEFAULT_MAX_ATTEMPTS;
        const item: ActivityItem = {
          id: hop.key,
          kind: "handoff",
          title: clip(work.task, 120) ?? "委派任务",
          detail: asked ? `已委派给 ${other}` : `由 ${other} 委派`,
          status: hop.finishedAt
            ? hop.lastError === "Stopped by the person"
              ? "stopped"
              : "delivered"
            : gaveUp
              ? "failed"
              : running
                ? "running"
                : hop.attempts > 0
                  ? "retrying"
                  : "queued",
          at: iso(hop.finishedAt ?? hop.updatedAt),
          channelId: hopChannels.get(work.threadId ?? "") ?? null,
          needsYou: gaveUp,
          stoppable: !hop.finishedAt && !gaveUp,
          cancellable: false,
        };
        if (hop.finishedAt) activity.completed.push(item);
        else if (running || gaveUp) activity.inProgress.push(item);
        else activity.scheduled.push(item);
      }

      // Approvals waiting on this person for this Bot.
      const approvals = await database
        .select({
          id: approvalRequests.id,
          createdAt: approvalRequests.createdAt,
          toolRef: sql<string>`${approvalRequests.action}->>'toolRef'`,
          effect: sql<string>`${approvalRequests.action}->>'effect'`,
          threadId: sql<string>`${approvalRequests.action}->>'threadId'`,
        })
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.ownerUserId, ownerUserId),
            eq(approvalRequests.status, "pending"),
            sql`${approvalRequests.action}->>'botId' = ${agentId}`,
          ),
        )
        .orderBy(desc(approvalRequests.createdAt))
        .limit(50);
      const approvalChannels = await channelsForThreads(
        approvals.map((approval) => approval.threadId),
      );
      for (const approval of approvals)
        activity.inProgress.push({
          id: `approval:${approval.id}`,
          kind: "approval",
          title: `批准 ${approval.toolRef}`,
          detail: approval.effect,
          status: "waiting for you",
          at: iso(approval.createdAt),
          channelId: approvalChannels.get(approval.threadId) ?? null,
          needsYou: true,
          stoppable: false,
          cancellable: false,
        });

      // Questions this Bot asked this person and is waiting on.
      const questions = await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "person.question"),
            isNull(workItems.finishedAt),
            sql`${workItems.payload}->>'actorId' = ${ownerUserId}`,
            sql`coalesce(${workItems.payload}->>'sourceBotId', ${workItems.payload}->>'botId') = ${agentId}`,
          ),
        )
        .orderBy(desc(workItems.createdAt))
        .limit(50);
      const questionChannels = await channelsForThreads(
        questions.map((row) => (row.payload as QuestionPayload).threadId ?? ""),
      );
      for (const row of questions) {
        const question = row.payload as QuestionPayload;
        activity.inProgress.push({
          id: `question:${row.key}`,
          kind: "question",
          title: clip(question.question, 160) ?? "一个问题",
          detail: null,
          status: "waiting for you",
          at: iso(row.createdAt),
          channelId:
            question.channelId ??
            questionChannels.get(question.threadId ?? "") ??
            null,
          needsYou: true,
          stoppable: false,
          cancellable: false,
        });
      }

      // Follow-ups the Bot scheduled for itself.
      const wakeUps = await database
        .select()
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, WAKE_UP_KIND),
            sql`${workItems.payload}->>'ownerUserId' = ${ownerUserId}`,
            sql`${workItems.payload}->>'agentId' = ${agentId}`,
          ),
        )
        .orderBy(desc(workItems.runAt))
        .limit(COMPLETED_LIMIT * 2);
      for (const row of wakeUps) {
        const payload = row.payload as WakeUpPayload;
        const running =
          !row.finishedAt &&
          row.claimedBy !== null &&
          row.leaseUntil !== null &&
          row.leaseUntil.getTime() > now;
        const item: ActivityItem = {
          id: row.key,
          kind: "follow_up",
          title: clip(payload.reason, 160) ?? "跟进",
          detail: clip(payload.outcome?.detail ?? payload.instruction),
          status: row.finishedAt
            ? (payload.outcome?.status ?? "done")
            : running
              ? "running"
              : "scheduled",
          at: row.finishedAt
            ? iso(payload.outcome?.at ?? row.finishedAt)
            : iso(payload.dueAt ?? row.runAt),
          channelId: payload.channelId ?? null,
          needsYou: false,
          stoppable: false,
          cancellable: !row.finishedAt && !running,
        };
        if (row.finishedAt) activity.completed.push(item);
        else if (running) activity.inProgress.push(item);
        else activity.scheduled.push(item);
      }

      activity.inProgress.sort((a, b) => b.at.localeCompare(a.at));
      activity.scheduled.sort((a, b) => a.at.localeCompare(b.at));
      activity.completed.sort((a, b) => b.at.localeCompare(a.at));
      activity.completed = activity.completed.slice(0, COMPLETED_LIMIT);
      return activity;
    },

    /**
     * Stop a delegated task that has not finished, on this person's behalf.
     *
     * Marked finished with a reason, which the hop runner reads as "no longer mine": a queued hop is
     * never claimed, and one being delivered has its relay dropped because `finish` answers false.
     * Returns what was stopped, or null when there was nothing of theirs to stop.
     */
    async stopHandoff(
      ownerUserId: string,
      agentId: string,
      key: string,
    ): Promise<{ key: string; toBotId: string | null } | null> {
      const [row] = await database
        .update(workItems)
        .set({
          finishedAt: sql`now()`,
          claimedBy: null,
          leaseUntil: null,
          lastError: "Stopped by the person",
          updatedAt: sql`now()`,
        })
        .where(
          and(
            handoffsFor(ownerUserId, agentId),
            eq(workItems.key, key),
            isNull(workItems.finishedAt),
          ),
        )
        .returning({ key: workItems.key, payload: workItems.payload });
      if (!row) return null;
      return {
        key: row.key,
        toBotId: (row.payload as HandoffPayload).toBotId ?? null,
      };
    },

    /** Per Bot: how many things wait on this person, and how many conversations have unread replies. */
    async attention(ownerUserId: string): Promise<BotAttention[]> {
      const byBot = new Map<string, BotAttention>();
      const entry = (agentId: string) => {
        let found = byBot.get(agentId);
        if (!found) {
          found = {
            agentId,
            questions: 0,
            approvals: 0,
            handoffs: 0,
            unread: 0,
            unreadChannelId: null,
            errorAt: null,
          };
          byBot.set(agentId, found);
        }
        return found;
      };

      const questions = await database
        .select({
          agentId: sql<string>`coalesce(${workItems.payload}->>'sourceBotId', ${workItems.payload}->>'botId')`,
          total: sql<number>`count(*)::int`,
        })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, "person.question"),
            isNull(workItems.finishedAt),
            sql`${workItems.payload}->>'actorId' = ${ownerUserId}`,
          ),
        )
        .groupBy(
          sql`coalesce(${workItems.payload}->>'sourceBotId', ${workItems.payload}->>'botId')`,
        );
      for (const row of questions)
        if (row.agentId) entry(row.agentId).questions += row.total;

      const approvals = await database
        .select({
          agentId: sql<string>`${approvalRequests.action}->>'botId'`,
          total: sql<number>`count(*)::int`,
        })
        .from(approvalRequests)
        .where(
          and(
            eq(approvalRequests.ownerUserId, ownerUserId),
            eq(approvalRequests.status, "pending"),
          ),
        )
        .groupBy(sql`${approvalRequests.action}->>'botId'`);
      for (const row of approvals)
        if (row.agentId) entry(row.agentId).approvals += row.total;

      // A delegated task that ran out of attempts: the chain stopped and only the person can pick it up.
      const handoffs = await database
        .select({
          agentId: sql<string>`${workItems.payload}->>'fromBotId'`,
          total: sql<number>`count(*)::int`,
        })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, HANDOFF_KIND),
            isNull(workItems.finishedAt),
            gte(workItems.attempts, DEFAULT_MAX_ATTEMPTS),
            sql`${workItems.payload}->>'actorId' = ${ownerUserId}`,
            sql`${workItems.payload}->>'answerIn' is null`,
          ),
        )
        .groupBy(sql`${workItems.payload}->>'fromBotId'`);
      for (const row of handoffs)
        if (row.agentId) entry(row.agentId).handoffs += row.total;

      // The same rule as the roster's unread dot: a Bot spoke after this person last looked.
      const unread = await database
        .select({
          agentId: channelAgents.agentId,
          total: sql<number>`count(distinct ${channels.id})::int`,
          unreadChannelId: sql<
            string | null
          >`(array_agg(${channels.id} order by ${channels.lastMessageAt} desc nulls last, ${channels.id}))[1]`,
        })
        .from(channels)
        .innerJoin(
          channelMemberships,
          and(
            eq(channelMemberships.channelId, channels.id),
            eq(channelMemberships.userId, ownerUserId),
          ),
        )
        .innerJoin(channelAgents, eq(channelAgents.channelId, channels.id))
        .where(
          and(
            isNull(channels.deletedAt),
            sql`${channels.lastMessageAgentId} is not null`,
            or(
              isNull(channelMemberships.lastReadAt),
              sql`${channels.lastMessageAt} > ${channelMemberships.lastReadAt}`,
            ),
          ),
        )
        .groupBy(channelAgents.agentId);
      for (const row of unread) {
        const found = entry(row.agentId);
        found.unread += row.total;
        found.unreadChannelId = row.unreadChannelId;
      }

      /*
       * A Bot is in error while its most recent finished run failed and nothing has succeeded
       * since. The sources are the same durable ledgers Activity already reads — schedule runs,
       * responsibility runs and self-scheduled follow-ups — so the sidebar cannot show a failure
       * the Activity page does not. A later success is what resolves the error, which is why this
       * compares the newest failure with the newest success instead of latching any old failure.
       */
      const failureAt = new Map<string, number>();
      const successAt = new Map<string, number>();
      const noteOutcome = (
        agentId: string | null | undefined,
        outcomeAt: Date | string | null | undefined,
        ok: boolean,
      ) => {
        if (!agentId || !outcomeAt) return;
        const ms = new Date(outcomeAt).getTime();
        if (!Number.isFinite(ms)) return;
        const map = ok ? successAt : failureAt;
        if (ms > (map.get(agentId) ?? -Infinity)) map.set(agentId, ms);
      };

      // A schedule run fails the way Activity draws it: an explicit failure, or a stale running
      // row older than the same deadline Activity uses.
      const scheduleOutcomes = (await database.execute(
        sql`select s.agent_id as agent_id,
                   max(case when r.status in ('failed', 'error')
                              or (r.status = 'running'
                                  and r.started_at < now() - ${ACTIVITY_STALE_RUN_MS} * interval '1 millisecond')
                            then coalesce(r.finished_at, r.started_at) end) as failure_at,
                   max(case when r.status = 'ok'
                            then coalesce(r.finished_at, r.started_at) end) as success_at
              from chisabot_schedule_runs r
              inner join chisabot_schedules s on s.id = r.schedule_id
             where r.owner_user_id = ${ownerUserId}
             group by s.agent_id`,
      )) as unknown as {
        agent_id: string | null;
        failure_at: Date | string | null;
        success_at: Date | string | null;
      }[];
      for (const row of scheduleOutcomes) {
        noteOutcome(row.agent_id, row.failure_at, false);
        noteOutcome(row.agent_id, row.success_at, true);
      }

      const responsibilityOutcomes = await database
        .select({
          agentId: responsibilities.agentId,
          failureAt: sql<
            Date | string | null
          >`max(case when ${responsibilityRuns.status} = 'failed' then coalesce(${responsibilityRuns.finishedAt}, ${responsibilityRuns.startedAt}, ${responsibilityRuns.createdAt}) end)`,
          successAt: sql<
            Date | string | null
          >`max(case when ${responsibilityRuns.status} = 'succeeded' then coalesce(${responsibilityRuns.finishedAt}, ${responsibilityRuns.startedAt}, ${responsibilityRuns.createdAt}) end)`,
        })
        .from(responsibilityRuns)
        .innerJoin(
          responsibilities,
          eq(responsibilities.id, responsibilityRuns.responsibilityId),
        )
        .where(eq(responsibilities.ownerUserId, ownerUserId))
        .groupBy(responsibilities.agentId);
      for (const row of responsibilityOutcomes) {
        noteOutcome(row.agentId, row.failureAt, false);
        noteOutcome(row.agentId, row.successAt, true);
      }

      const followUpOutcomes = await database
        .select({
          agentId: sql<string | null>`${workItems.payload}->>'agentId'`,
          failureAt: sql<
            Date | string | null
          >`max(case when ${workItems.payload}->'outcome'->>'status' in ('failed', 'error')
                     then coalesce((${workItems.payload}->'outcome'->>'at')::timestamptz, ${workItems.finishedAt}, ${workItems.updatedAt}) end)`,
          successAt: sql<
            Date | string | null
          >`max(case when ${workItems.payload}->'outcome'->>'status' in ('succeeded', 'done')
                     then coalesce((${workItems.payload}->'outcome'->>'at')::timestamptz, ${workItems.finishedAt}, ${workItems.updatedAt}) end)`,
        })
        .from(workItems)
        .where(
          and(
            eq(workItems.kind, WAKE_UP_KIND),
            sql`${workItems.payload}->>'ownerUserId' = ${ownerUserId}`,
          ),
        )
        .groupBy(sql`${workItems.payload}->>'agentId'`);
      for (const row of followUpOutcomes) {
        noteOutcome(row.agentId, row.failureAt, false);
        noteOutcome(row.agentId, row.successAt, true);
      }

      for (const [agentId, failedMs] of failureAt) {
        if (failedMs > (successAt.get(agentId) ?? -Infinity)) {
          entry(agentId).errorAt = new Date(failedMs).toISOString();
        }
      }

      return [...byBot.values()];
    },
  };
}
