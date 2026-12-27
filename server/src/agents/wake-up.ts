/**
 * A Bot deciding to come back later, on its own: "I will check the build again in an hour."
 *
 * ONE-SHOT AND BOUNDED. A follow-up is one future turn with a stated reason, no sooner than a
 * minute and no later than a week away, and a Bot may hold only a few at once per person and start
 * only so many a day. A Bot that schedules a follow-up from inside a follow-up is still inside the
 * same caps, so it cannot build itself a loop.
 *
 * THE CAPS LIVE IN THE PROACTIVE BUDGET LEDGER, not here: maxWakeUpsPerDay / maxWakeUpsPending
 * come from the same policy that bounds task-center surface and triage, so the two proactive
 * paths are visible to each other. The ledger is the work_items rows themselves — scheduling is a
 * single locked transaction that counts and inserts, so concurrent asks cannot both pass a cap.
 *
 * THE SAME QUEUE AND THE SAME TURN AS A ROUTINE. The follow-up is a `work_items` row of kind
 * `bot.wakeup`, claimed with a lease like every other durable job here, and it runs through the
 * headless turn runner, which is the normal AG-UI path: the Bot's own tools, its governance, its
 * approvals, and the pause guard at the top of every headless turn.
 *
 * Identities come from the run that scheduled it, never from model arguments: the person and the
 * Bot are bound when the tools are built.
 */
import { randomUUID } from "node:crypto";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import { buildWakeUpInstruction } from "../../../shared/follow-up-turn";
import { resolveTurnContext } from "../../../shared/turn-context";
import type { AuditInitiator, AuditStore } from "../audit";
import { recordAuditEvent } from "../audit";
import type { AgentChannel } from "../channels/routes";
import { HeadlessToolSuspension } from "../computer/headless-tools";
import type { Database } from "../db/client";
import { workItems } from "../db/schema/work";
import { logger } from "../lib/logger";
import type { GrantedTool } from "../plugins/tools";
import { REFUSAL_MARKER } from "../plugins/tools";
import { createProactiveBudgetLedger, type ProactiveBudgetLedger } from "../task-center/proactive-budget";
import type { WorkQueue } from "../work/queue";
import { BotPausedError } from "./lifecycle";
import type { AgentActor } from "./profile-types";
import {
  canFlushStreamingPrefix,
  defaultTurnRetryClaimLedger,
  evaluateReplyGate,
} from "./reply-gate";
export const WAKE_UP_KIND = "bot.wakeup";
export const WAKE_UP_MIN_DELAY_MS = 60_000;
export const WAKE_UP_MAX_DELAY_MS = 7 * 24 * 60 * 60_000;
/** Defaults, mirrored in DEFAULT_PROACTIVE_BUDGET_POLICY; read the policy for the live cap. */
export const WAKE_UP_MAX_PENDING = 5;
export const WAKE_UP_MAX_PER_DAY = 20;

export type WakeUpPayload = {
  ownerUserId: string;
  agentId: string;
  reason: string;
  instruction?: string;
  /** Where to wake up. Absent means the person's own conversation with this Bot. */
  channelId?: string;
  dueAt: string;
  scheduledAt: string;
  /** Written when it has run, was cancelled, or was skipped. */
  outcome?: {
    status: "succeeded" | "failed" | "waiting" | "skipped" | "cancelled";
    at: string;
    detail?: string;
  };
};

export type WakeUpRecord = WakeUpPayload & {
  id: string;
  state: "scheduled" | "running" | "done";
};

export class WakeUpRefusedError extends Error {
  override name = "WakeUpRefusedError";
}

const scheduleSchema = z
  .strictObject({
    reason: z.string().trim().min(1).max(500),
    in_minutes: z
      .number()
      .int()
      .min(WAKE_UP_MIN_DELAY_MS / 60_000)
      .max(WAKE_UP_MAX_DELAY_MS / 60_000)
      .optional(),
    at: z.iso.datetime({ offset: true }).optional(),
    instruction: z.string().trim().max(2000).optional(),
  })
  .refine(
    (value) => (value.in_minutes === undefined) !== (value.at === undefined),
    {
      message: "Give exactly one of in_minutes or at.",
    },
  );

const keyPrefix = (ownerUserId: string, agentId: string) =>
  `wake:${JSON.stringify([ownerUserId, agentId])}:`;

const owned = (ownerUserId: string, agentId: string) =>
  and(
    eq(workItems.kind, WAKE_UP_KIND),
    sql`${workItems.payload}->>'ownerUserId' = ${ownerUserId}`,
    sql`${workItems.payload}->>'agentId' = ${agentId}`,
  );

function toRecord(row: typeof workItems.$inferSelect): WakeUpRecord {
  const payload = row.payload as WakeUpPayload;
  const running =
    !row.finishedAt &&
    row.claimedBy !== null &&
    row.leaseUntil !== null &&
    row.leaseUntil.getTime() > Date.now();
  return {
    ...payload,
    id: row.key,
    state: row.finishedAt ? "done" : running ? "running" : "scheduled",
  };
}

export type WakeUpStore = ReturnType<typeof createWakeUpStore>;

export function createWakeUpStore(
  database: Database,
  options: {
    auditStore?: AuditStore;
    now?: () => Date;
    /** 共用任务中心的主动行为账本；缺省时按同一实现现建一个（同一张 policy 表、同一份默认额度）。 */
    budget?: Pick<ProactiveBudgetLedger, "reserveWakeUpBudget" | "getBudgetPolicy">;
  } = {},
) {
  const now = options.now ?? (() => new Date());
  const budget =
    options.budget ?? createProactiveBudgetLedger(database, { now });

  async function audit(
    eventType: "bot.follow_up_scheduled" | "bot.follow_up_cancelled",
    payload: WakeUpPayload & { id: string },
    initiator?: AuditInitiator,
  ) {
    if (!options.auditStore) return;
    try {
      await recordAuditEvent(options.auditStore, {
        eventType,
        targetType: "agent",
        targetId: payload.agentId,
        actorUserId: payload.ownerUserId,
        ...(initiator ? { initiator } : {}),
        payload: {
          bot: payload.agentId,
          followUp: payload.id,
          reason: payload.reason.slice(0, 500),
          dueAt: payload.dueAt,
        },
      });
    } catch (error) {
      logger.error(
        JSON.stringify({
          type: "follow-up-audit-write-failed",
          eventType,
          error: String(error),
        }),
      );
    }
  }

  return {
    /**
     * Schedule one follow-up, inside the caps, as one serialised step per person and Bot so a
     * model asking five times at once cannot pass a cap of five with six.
     */
    async schedule(input: {
      ownerUserId: string;
      agentId: string;
      reason: string;
      dueAt: Date;
      instruction?: string;
      channelId?: string;
      initiator?: AuditInitiator;
    }): Promise<WakeUpRecord> {
      const delay = input.dueAt.getTime() - now().getTime();
      if (!Number.isFinite(delay) || delay < WAKE_UP_MIN_DELAY_MS - 1_000)
        throw new WakeUpRefusedError(
          "A follow-up has to be at least a minute away.",
        );
      if (delay > WAKE_UP_MAX_DELAY_MS)
        throw new WakeUpRefusedError(
          "A follow-up can be at most seven days away.",
        );
      const id = `${keyPrefix(input.ownerUserId, input.agentId)}${randomUUID()}`;
      const payload: WakeUpPayload = {
        ownerUserId: input.ownerUserId,
        agentId: input.agentId,
        reason: input.reason,
        ...(input.instruction ? { instruction: input.instruction } : {}),
        ...(input.channelId ? { channelId: input.channelId } : {}),
        dueAt: input.dueAt.toISOString(),
        scheduledAt: now().toISOString(),
      };
      /*
       * 额度与入队同属一本账：由主动行为账本在同一个事务里持 (owner, agent) 锁、数 pending/today、
       * 判定后写入 work_items。上限来自 task-center 的 proactive budget policy，不再有第二套互不可见的
       * 硬编码常量（默认值 20/5 与旧行为一致）。
       */
      const reserved = await budget.reserveWakeUpBudget(
        input.ownerUserId,
        input.agentId,
        async (tx) => {
          await tx.unsafe(
            "INSERT INTO work_items(kind,key,run_at,payload) VALUES($1,$2,$3,$4::text::jsonb)",
            [WAKE_UP_KIND, id, input.dueAt.toISOString(), JSON.stringify(payload)],
          );
        },
      );
      if (!reserved.allowed) {
        const policy = await budget.getBudgetPolicy(input.ownerUserId);
        throw new WakeUpRefusedError(
          reserved.reason === "wakeups_pending_exhausted"
            ? `This Bot already has ${policy.maxWakeUpsPending} follow-ups waiting. Cancel one first.`
            : `This Bot has scheduled ${policy.maxWakeUpsPerDay} follow-ups today, which is the most it may.`,
        );
      }
      await audit(
        "bot.follow_up_scheduled",
        { ...payload, id },
        input.initiator,
      );
      return { ...payload, id, state: "scheduled" };
    },

    /** This person's follow-ups with this Bot: waiting, running, and the last few that are done. */
    async list(ownerUserId: string, agentId: string): Promise<WakeUpRecord[]> {
      const rows = await database
        .select()
        .from(workItems)
        .where(owned(ownerUserId, agentId))
        .orderBy(asc(workItems.runAt))
        .limit(100);
      return rows.map(toRecord);
    },

    /** Cancel one that has not started. False when it is not theirs, not there, or already over. */
    async cancel(
      ownerUserId: string,
      agentId: string,
      id: string,
      initiator?: AuditInitiator,
    ): Promise<boolean> {
      const [row] = await database
        .select()
        .from(workItems)
        .where(and(owned(ownerUserId, agentId), eq(workItems.key, id)))
        .limit(1);
      if (!row || row.finishedAt) return false;
      const payload = row.payload as WakeUpPayload;
      const cancelled: WakeUpPayload = {
        ...payload,
        outcome: { status: "cancelled", at: now().toISOString() },
      };
      const [updated] = await database
        .update(workItems)
        .set({
          finishedAt: sql`now()`,
          claimedBy: null,
          leaseUntil: null,
          lastError: "Cancelled",
          payload: cancelled,
          updatedAt: sql`now()`,
        })
        .where(
          and(
            owned(ownerUserId, agentId),
            eq(workItems.key, id),
            isNull(workItems.finishedAt),
          ),
        )
        .returning({ key: workItems.key });
      if (!updated) return false;
      await audit("bot.follow_up_cancelled", { ...payload, id }, initiator);
      return true;
    },

    /** Record how a follow-up ended, on its own row. */
    async settle(id: string, outcome: NonNullable<WakeUpPayload["outcome"]>) {
      await database
        .update(workItems)
        .set({
          payload: sql`${workItems.payload} || ${JSON.stringify({ outcome })}::jsonb`,
          updatedAt: sql`now()`,
        })
        .where(and(eq(workItems.kind, WAKE_UP_KIND), eq(workItems.key, id)));
    },
  };
}

/**
 * Who may set or cancel a follow-up. Only the person's own turn (or the follow-up's own wake turn,
 * which may re-arm within the caps) can change them: a schedule firing, another Bot's handoff or
 * any other event-driven run must not replace or cancel a return the Bot promised the person.
 */
export function mayManageFollowUps(initiator?: AuditInitiator): boolean {
  if (!initiator || initiator.kind === "person") return true;
  if (initiator.kind !== "routine") return false;
  // The follow-up's own wake turn may re-arm within the caps; an IM message is a person talking.
  return (
    initiator.id.startsWith("follow-up:") || initiator.id.startsWith("im:")
  );
}

/** The Bot's own tools for this, bound to the person and the Bot of the run that is offered them. */
export function wakeUpTools(options: {
  store: WakeUpStore;
  ownerUserId: string;
  agentId: string;
  initiator?: AuditInitiator;
  now?: () => Date;
}): GrantedTool[] {
  const { store, ownerUserId, agentId, initiator } = options;
  const now = options.now ?? (() => new Date());
  const assertMayManage = () => {
    if (!mayManageFollowUps(initiator))
      throw new WakeUpRefusedError(
        "延时唤醒只能在用户本人的对话里设置或取消；外部事件、定时任务和其他机器人的回合不能改动它。",
      );
  };
  function tool<T>(
    name: string,
    description: string,
    parameters: z.ZodType<T>,
    execute: (value: T) => Promise<unknown>,
    effect?: "read" | "write",
  ): GrantedTool {
    return {
      name,
      ref: `lifecycle/${name}`,
      ...(effect ? { effect } : {}),
      description,
      parameters,
      async execute(args) {
        const value = parameters.safeParse(args);
        if (!value.success)
          return `${REFUSAL_MARKER} ${value.error.issues[0]?.message ?? "Invalid follow-up arguments."}`;
        try {
          return JSON.stringify(await execute(value.data));
        } catch (error) {
          if (error instanceof WakeUpRefusedError)
            return `${REFUSAL_MARKER} ${error.message}`;
          throw error;
        }
      },
    };
  }
  return [
    tool(
      "schedule_follow_up",
      `给自己排一个延时唤醒（1 分钟到 7 天内），到点自动醒来继续处理未完成的事。仅在用户明确约定后续复查或当前流程（例如构建/部署等待结果、截止前核实）确实需要跟进时调用；平常不要擅自高频重排。传 reason（给用户看的跟进原因）、instruction（醒来时要执行的具体检查动作）以及 in_minutes 或 ISO-8601 时间 at。同一时间最多保留 ${WAKE_UP_MAX_PENDING} 个待触发跟进。周期性日常提醒或巡检请用 schedule_create。`,
      scheduleSchema,
      async (value) => {
        assertMayManage();
        const dueAt =
          value.at !== undefined
            ? new Date(value.at)
            : new Date(now().getTime() + (value.in_minutes ?? 0) * 60_000);
        const record = await store.schedule({
          ownerUserId,
          agentId,
          reason: value.reason,
          dueAt,
          ...(value.instruction ? { instruction: value.instruction } : {}),
          ...(initiator ? { initiator } : {}),
        });
        return { scheduled: record.id, dueAt: record.dueAt };
      },
    ),
    tool(
      "list_follow_ups",
      "List the follow-ups you have scheduled for yourself with this person.",
      z.strictObject({}),
      async () =>
        (await store.list(ownerUserId, agentId))
          .filter((record) => record.state !== "done")
          .map(({ id, reason, dueAt, state }) => ({
            id,
            reason,
            dueAt,
            state,
          })),
      "read",
    ),
    tool(
      "cancel_follow_up",
      "Cancel a follow-up you scheduled that has not started yet.",
      z.strictObject({ id: z.string().min(1).max(400) }),
      async ({ id }) => {
        assertMayManage();
        if (await store.cancel(ownerUserId, agentId, id, initiator))
          return { cancelled: true };
        // schedule_follow_up 回的 id 形如 `wake:["user","agent"]:<uuid>`，模型常常只抄最后的 uuid
        // （实测 2026-10-13：抄短了就 cancelled:false，提醒照样到点叫醒）。只认这个人、这个机器人
        // 自己还没开始的提醒里唯一一条以它结尾的。
        const tail = id.trim();
        const matches =
          tail.length >= 8
            ? (await store.list(ownerUserId, agentId)).filter(
                (record) =>
                  record.state !== "done" &&
                  record.id !== tail &&
                  record.id.endsWith(`:${tail}`),
              )
            : [];
        const match = matches.length === 1 ? matches[0] : undefined;
        if (!match) return { cancelled: false };
        return {
          cancelled: await store.cancel(
            ownerUserId,
            agentId,
            match.id,
            initiator,
          ),
        };
      },
    ),
  ];
}

/** The message the Bot wakes up to. The reason is its own words, quoted back to it. */
export function wakeUpInstruction(payload: WakeUpPayload): string {
  return buildWakeUpInstruction(payload);
}

export type WakeUpTurn = (input: {
  ownerUserId: string;
  routineId: string;
  agentId: string;
  threadId: string;
  instruction: string;
  initiator: AuditInitiator;
  forwardedProps?: Record<string, unknown>;
  onText?: (text: string) => void;
}) => Promise<{ replyText: string; silent?: boolean }>;

/**
 * Run the follow-ups that are due, one claim at a time.
 *
 * NO RETRY. A follow-up whose turn failed is recorded as failed rather than handed out again: the
 * failed turn may already have called a tool, and a Bot waking twice for one reason is the kind of
 * surprise this feature must not produce.
 */
export function createWakeUpRunner(options: {
  queue: Pick<WorkQueue, "claim" | "finish" | "purge">;
  store: WakeUpStore;
  owner: string;
  actorFor: (ownerUserId: string) => Promise<AgentActor>;
  channels: {
    get(actor: AgentActor, channelId: string): Promise<AgentChannel | null>;
    direct(actor: AgentActor, agentId: string): Promise<AgentChannel>;
    recordActivity(
      actor: AgentActor,
      channelId: string,
      activity: { text: string; agentId: string | null; at: Date },
      source?: { id: string },
    ): Promise<void>;
  };
  runTurn: WakeUpTurn;
  /** 可选流式进展回调，仅在通过 ReplyGate 安全前缀检查后才输出。 */
  onText?: (key: string, text: string) => void;
  /** Tell the person off the web (push, Slack, SMS), subject to their routing. Best effort. */
  notify?: (
    scope: {
      ownerUserId: string;
      channelId: string;
      agentId: string;
      threadId: string;
    },
    input: { id: string; text: string; kind: "reply" },
  ) => Promise<void>;
  leaseMs?: number;
}) {
  const { queue, store, owner, actorFor, channels, runTurn, notify } = options;
  const leaseMs = options.leaseMs ?? 15 * 60_000;
  return {
    async sweep(): Promise<{ ran: string[]; skipped: string[] }> {
      const report = { ran: [] as string[], skipped: [] as string[] };
      const claimed = await queue.claim({
        kind: WAKE_UP_KIND,
        owner,
        leaseMs,
        limit: 1,
        maxAttempts: 1,
      });
      for (const item of claimed) {
        const payload = item.payload as unknown as WakeUpPayload;
        const at = () => new Date().toISOString();
        const done = async (
          outcome: NonNullable<WakeUpPayload["outcome"]>["status"],
          detail?: string,
        ) => {
          await store.settle(item.key, {
            status: outcome,
            at: at(),
            ...(detail ? { detail: detail.slice(0, 500) } : {}),
          });
          await queue.finish({ kind: WAKE_UP_KIND, key: item.key, owner });
        };
        try {
          if (!payload?.ownerUserId || !payload.agentId) {
            await done("skipped", "not a follow-up");
            report.skipped.push(item.key);
            continue;
          }
          const actor = await actorFor(payload.ownerUserId);
          const channel =
            (payload.channelId
              ? await channels.get(actor, payload.channelId)
              : null) ?? (await channels.direct(actor, payload.agentId));
          const initiator: AuditInitiator = {
            kind: "routine",
            id: `follow-up:${item.key}`,
          };
          const turnContext = resolveTurnContext({
            trigger: "wake_up",
            conversationId: channel.threadId,
            forwardedProps: {
              chisabotWakeUp: { key: item.key, reason: payload.reason },
            },
          });
          try {
            const turnResult = await runTurn({
              ownerUserId: payload.ownerUserId,
              routineId: `follow-up:${item.key}`,
              agentId: payload.agentId,
              threadId: channel.threadId,
              instruction: wakeUpInstruction(payload),
              initiator,
              forwardedProps: {
                chisabotWakeUp: { key: item.key, reason: payload.reason },
              },
              ...(options.onText
                ? {
                    onText: (partial) => {
                      if (
                        canFlushStreamingPrefix(partial, turnContext, false)
                      ) {
                        options.onText?.(item.key, partial);
                      }
                    },
                  }
                : {}),
            });
            const gateDecision =
              turnResult.silent === true
                ? ({ kind: "silent", reason: "wakeup_silent" } as const)
                : evaluateReplyGate(
                    {
                      turnId: `follow-up:${item.key}`,
                      context: turnContext,
                      candidateText: turnResult.replyText,
                      userText: payload.instruction ?? payload.reason,
                      executedToolCount: 0,
                      hasToolsAvailable: false,
                    },
                    defaultTurnRetryClaimLedger,
                  );
            if (gateDecision.kind === "failed") {
              await done("failed", gateDecision.reason);
              report.skipped.push(item.key);
              continue;
            }
            if (gateDecision.kind === "silent") {
              await done("succeeded", "wakeup_silent");
              report.ran.push(item.key);
              continue;
            }
            const replyText =
              gateDecision.kind === "publish"
                ? gateDecision.text
                : turnResult.replyText;
            await channels.recordActivity(
              actor,
              channel.id,
              { text: replyText, agentId: payload.agentId, at: new Date() },
              { id: `follow-up:${item.key}` },
            );
            await done("succeeded");
            report.ran.push(item.key);
            await notify?.(
              {
                ownerUserId: payload.ownerUserId,
                channelId: channel.id,
                agentId: payload.agentId,
                threadId: channel.threadId,
              },
              { id: `follow-up:${item.key}`, text: replyText, kind: "reply" },
            ).catch((error: unknown) =>
              logger.warn("Could not notify about a follow-up.", error),
            );
          } catch (error) {
            if (error instanceof BotPausedError) {
              await done("skipped", error.message);
              report.skipped.push(item.key);
            } else if (error instanceof HeadlessToolSuspension) {
              await channels
                .recordActivity(
                  actor,
                  channel.id,
                  {
                    text: error.message,
                    agentId: payload.agentId,
                    at: new Date(),
                  },
                  { id: `follow-up:${item.key}` },
                )
                .catch(() => {});
              await done("waiting", error.message);
              report.ran.push(item.key);
            } else {
              await done(
                "failed",
                error instanceof Error ? error.message : String(error),
              );
              report.skipped.push(item.key);
            }
          }
        } catch (error) {
          // The channel or the person could not be resolved: over, and said on the row.
          await done(
            "failed",
            error instanceof Error ? error.message : String(error),
          ).catch(() => {});
          report.skipped.push(item.key);
        }
      }
      return report;
    },
    /** Drop follow-ups that ended more than a week ago. */
    reap: () =>
      queue.purge({
        kind: WAKE_UP_KIND,
        olderThanMs: 7 * 24 * 60 * 60_000,
        maxAttempts: 1,
      }),
  };
}
