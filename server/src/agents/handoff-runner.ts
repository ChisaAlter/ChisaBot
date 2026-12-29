/**
 * Delivering a hop: running the Bot that was addressed, and putting its answer in the conversation.
 *
 * The other half of `handoff.ts`. Deciding happens inside somebody's run and has to be quick and
 * fail closed; delivering is a whole agent turn against a model, and it has to survive the pod it
 * started on. So the two are separated by the queue rather than by a function call.
 *
 * CLAIMED, NOT ASSIGNED. Any replica may take any hop, which is what makes this work on a cluster
 * where the Bot being addressed is very unlikely to be on the pod that addressed it. The lease is
 * renewed for as long as the run takes, because a run is minutes and a lease that lapses mid-answer
 * hands the same hop to a second replica and bills for it twice.
 */
import {
  AUTHORITY,
  authorityForHandoff,
  escapeNotes,
  fromNote,
} from "../../../shared/provenance";
import type { ApprovalLevel } from "../approvals/level";
import {
  type AuditInitiator,
  type AuditStore,
  recordAuditEvent,
} from "../audit";
import { cutAtCodeUnits } from "../channels/text";
import { logger } from "../lib/logger";
import { sha256Hex } from "../lib/runtime-helpers";
import { BackgroundTurnNeedsReview } from "../turns/durable-outcome";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../work/queue";
import { HANDOFF_KIND } from "./handoff";
import { HandoffQuotaPausedError, ThreadBusyError } from "./handoff-delivery";
import type { HandoffExecution, HandoffExecutions } from "./handoff-execution";
import {
  BOT_GONE_REASON,
  BOT_PAUSED_REASON,
  isBotGone,
  isBotPaused,
} from "./lifecycle";
/** What a hop carries, as `handoff.ts` wrote it. */
export type HandoffWork = {
  fromBotId: string;
  toBotId: string;
  actorId: string;
  threadId: string;
  runId: string;
  depth: number;
  /** What started the original run, preserved across queued delivery and relay hops. */
  initiator?: AuditInitiator;
  task: string;
  constraints?: string;
  expecting?: string;
  /** The asking Bot's display name, for the line a person reads. Absent falls back to its id. */
  fromName?: string;
  /** The addressed Bot's display name, for the same reason. */
  toName?: string;
  /** Effective approval level computed when the hop was offered (only raises, capped by engine). */
  approvalLevel?: ApprovalLevel;
  approvalLevelSource?: "own" | "chief" | "engine_cap";
  /**
   * Where the answer belongs, when it is not the addressed Bot's own conversation.
   *
   * Set on the one kind of hop that goes backwards: telling the asking Bot, in the conversation the
   * person is actually watching, that the Bot it asked never answered. That conversation belongs to
   * the asking Bot, which is why it can speak in it at all.
   */
  answerIn?: string;
  /**
   * How many relays deep the chain this hop answers to is, when it answers one.
   *
   * Zero or absent for a fresh ask. A relay hop carries one more than the hop it answers, and the
   * forward hops a relaying run offers are refused once this reaches the chain cap — at which point
   * the only honest moves left are relaying the answer itself or asking the person. The cap is what
   * keeps an answer bouncing between Bots from spending money going round: exactly the loop the
   * depth cap already stops for forward asks, arriving one hop later through the answer path.
   */
  chainDepth?: number;
  /**
   * The forward hop this hop is the answer to, when it is one.
   *
   * Written into the relaying run's signed assertion, where the desk reads it: a run answering one
   * ask may not simply forward the whole thing to a third Bot, because nothing then closes the ask
   * it is answering — the original requester watches a request that every Bot in the middle
   * considers finished, and the answer never comes home.
   */
  relayFor?: string;
  /**
   * How the answer comes back to the asking Bot.
   *
   * Default `wake`: the answer is relayed into the asking conversation and the asking Bot is woken
   * to pass it on, which is what its natural "I will let you know" promise assumes. `silent` means
   * the asking Bot is not woken for the answer or for a failure notice, and its prompt says so.
   *
   * The desk builds the queue payload, so the tool carries the choice as a marker in `expecting`
   * (see `withSilentDeliveryMarker`); this field is also honoured when a caller sets it directly.
   */
  delivery?: "wake" | "silent";
  execution?: HandoffExecution;
};

/** Marker appended to `expecting` so the silent choice survives the desk's payload round-trip. */
export const SILENT_DELIVERY_MARKER = "[chisabot:delivery=silent]";

export function withSilentDeliveryMarker(expecting?: string): string {
  const trimmed = expecting?.trim();
  return trimmed
    ? `${trimmed}\n\n${SILENT_DELIVERY_MARKER}`
    : SILENT_DELIVERY_MARKER;
}

export function deliveryModeOf(
  work: Pick<HandoffWork, "delivery" | "expecting">,
): "wake" | "silent" {
  if (work.delivery === "silent") return "silent";
  return work.expecting?.includes(SILENT_DELIVERY_MARKER) ? "silent" : "wake";
}

export function expectingOf(
  work: Pick<HandoffWork, "expecting">,
): string | undefined {
  const cleaned = work.expecting?.replace(SILENT_DELIVERY_MARKER, "").trim();
  return cleaned ? cleaned : undefined;
}

/**
 * The request graph one pod remembers, for refusing a handoff that would close a loop.
 *
 * A asks B, B asks A: the depth cap eventually stops it, but only after the work has gone round
 * several times and spent real money. The graph records each delivered forward request's edge and
 * its parent request, so a tool call from B asking A can be refused before it is even queued.
 * Answers and notices are not requests and are deliberately left out, so a failure notice does not
 * make a later legitimate ask look like a loop. Best-effort across pods — the runner also checks
 * the graph before delivering a hop, and the depth cap remains the blunt backstop.
 */
export type RequestHop = {
  key: string;
  fromBotId: string;
  toBotId: string;
  fromName?: string;
  toName?: string;
  parentKey?: string;
  executionRunId?: string;
};

const REQUEST_GRAPH_CAPACITY = 4_096;
const requestHops = new Map<string, RequestHop>();
const hopByExecutionRun = new Map<string, string>();

export function rememberRequestHop(hop: RequestHop): void {
  const previous = requestHops.get(hop.key);
  if (
    previous?.executionRunId &&
    hopByExecutionRun.get(previous.executionRunId) === hop.key
  )
    hopByExecutionRun.delete(previous.executionRunId);
  requestHops.delete(hop.key);
  requestHops.set(hop.key, hop);
  if (hop.executionRunId) hopByExecutionRun.set(hop.executionRunId, hop.key);
  while (requestHops.size > REQUEST_GRAPH_CAPACITY) {
    const oldest = requestHops.keys().next();
    if (oldest.done) break;
    const evicted = requestHops.get(oldest.value);
    requestHops.delete(oldest.value);
    if (
      evicted?.executionRunId &&
      hopByExecutionRun.get(evicted.executionRunId) === evicted.key
    )
      hopByExecutionRun.delete(evicted.executionRunId);
  }
}

export function requestParentOf(runId: string | undefined): string | undefined {
  return runId ? hopByExecutionRun.get(runId) : undefined;
}

export function requestWouldCycle(input: {
  parentKey?: string;
  runId?: string;
  target: string;
  targetName?: string;
}): boolean {
  const wanted = new Set(
    [input.target, input.targetName]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.trim().toLowerCase()),
  );
  if (wanted.size === 0) return false;
  let key = input.parentKey ?? requestParentOf(input.runId);
  const seen = new Set<string>();
  while (key && !seen.has(key)) {
    seen.add(key);
    const hop = requestHops.get(key);
    if (!hop) break;
    for (const candidate of [
      hop.fromBotId,
      hop.toBotId,
      hop.fromName,
      hop.toName,
    ]) {
      if (candidate && wanted.has(candidate.trim().toLowerCase())) return true;
    }
    key = hop.parentKey;
  }
  return false;
}

/** Test seam: the graph is process-wide so the tool and the runner see the same edges. */
export function clearRequestGraph(): void {
  requestHops.clear();
  hopByExecutionRun.clear();
}

export type HandoffDelivery = {
  /**
   * Run the addressed Bot against the conversation, and resolve when its turn is on record.
   *
   * Rejecting means the hop did not happen and is worth another go. Resolving means it did, whatever
   * the Bot said: a Bot that answers "I could not find that" has answered, and retrying would ask it
   * the same question again and bill for the same non-answer.
   *
   * Resolves with what the Bot said, because its turn runs in a scratch thread nobody is shown:
   * the words it comes back with exist for the relay or not at all. Null means a turn of nothing
   * but tool calls, which is a turn that happened and nothing worth carrying back.
   */
  deliver: (input: {
    work: HandoffWork;
    /** The message the addressed Bot sees, already attributed by the deployment. */
    message: string;
    /**
     * The one line of it that belongs in the transcript, if any.
     *
     * TWO TEXTS, because they have two readers. The model needs the envelope: who is asking, the
     * task, its constraints, what a good answer looks like, and an instruction about who to write
     * for. A person scrolling their conversation with the addressed Bot needs to know why it
     * suddenly said something, in one sentence. Persisting the envelope puts a paragraph of
     * machine instructions in their transcript, in a bubble that looks like something they wrote.
     *
     * Absent means nothing is kept, which is right for a Bot going back to its own conversation to
     * report a failure: what it says already explains why it spoke, and the instruction that made it
     * speak is addressed to a model.
     */
    shown?: string;
    /** The signed statement of the run it is starting, carrying its depth. */
    assertion: string;
  }) => Promise<{ answer: string | null }>;
};

export type HandoffRunReport = {
  delivered: string[];
  skipped: { key: string; reason: string }[];
};

/**
 * How often a claim is refreshed while a hop is being delivered.
 *
 * Comfortably inside the lease, because a renewal that lands after it has lapsed is not a renewal:
 * the item has already gone to somebody else, and this one is now the second replica running it.
 */
const RENEW_EVERY_MS = 20_000;

/**
 * How long a hop that is over is kept before it is dropped.
 *
 * Long past the point where its key still has to stop a duplicate — that is the asking run's own
 * lifetime, minutes — and short enough that this table holds about a day of work rather than all of
 * it. Both the finished ones and the ones that ran out of attempts: the second is a terminal state
 * somebody can query, and a day is long enough to query it in.
 */
const REAP_OLDER_THAN_MS = 24 * 60 * 60 * 1_000;

export function createHandoffRunner(options: {
  queue: WorkQueue;
  delivery: HandoffDelivery;
  /** Who this replica is, for the lease. */
  owner: string;
  /** How the deployment signs what the addressed Bot's run is. */
  sign: (work: HandoffWork, claim: { key: string; owner: string }) => string;
  auditStore: AuditStore;
  executions?: HandoffExecutions;
  /**
   * Remember what one delivered forward hop asked, keyed by its queue key.
   *
   * Feeds the desk's request-lifecycle refusal: a relaying run handing the answered ask back to the
   * Bot that asked it is recognised by what this hop asked. Absent in tests that exercise the queue
   * alone; the refusal simply never has an entry to compare against, which is the same posture as a
   * hop delivered on another pod.
   */
  rememberHop?: (
    key: string,
    entry: { fromBotId: string; toBotId: string; task: string },
  ) => void;
  /** How long a claim lasts before anything may take it back. */
  leaseMs?: number;
  /** How many hops one sweep will take. */
  limit?: number;
  /** After how many tries a hop is given up on. Told to `claim` as well as gating the notice. */
  maxAttempts?: number;
  /**
   * How often a claim is refreshed. Comfortably inside the lease.
   *
   * Injectable so the thing it protects against can be driven in a test in milliseconds rather than
   * in minutes. What it protects against is a batch whose tail expires while its head is delivering,
   * which is a matter of one duration outrunning another and does not care about the scale.
   */
  renewEveryMs?: number;
}) {
  const {
    queue,
    delivery,
    owner,
    sign,
    auditStore,
    leaseMs = 60_000,
    limit = 5,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    renewEveryMs = RENEW_EVERY_MS,
  } = options;

  /**
   * Put the failure in front of the person, by running the Bot that asked in the conversation they
   * are watching.
   *
   * THROUGH THE SAME QUEUE, not by writing a line somewhere. The asking Bot is the only thing that
   * can speak in that conversation, and what the person needs is a sentence in its voice saying who
   * it asked and that nothing came back. A row written past the Bot would be a message from nobody.
   *
   * Marked with `answerIn`, which is also what stops this recursing: a notice that fails is not
   * itself worth a notice, and the check above skips any hop that carries one.
   */
  /**
   * Put the answer in front of the person, the same way a failure is: by running the Bot that
   * asked, in the conversation they are watching.
   *
   * THE ADDRESSED BOT NEVER SPEAKS THERE — the platform gives a thread exactly one agent — so its
   * words come home in the asking Bot's voice, attributed. The same `answerIn` marker that stops a
   * notice recursing stops a relay relaying: a hop that carries one enqueues nothing when it lands.
   *
   * The answer is clipped rather than trusted to be a paragraph. It rides inside the prompt of the
   * relaying run, and a Bot that came back with a report the length of a book would otherwise spend
   * the relay's whole context window repeating it.
   */
  const relay = (work: HandoffWork, key: string, answer: string) =>
    queue.offer({
      kind: HANDOFF_KIND,
      // Outside the run's fan-out prefix and keyed on the hop, for the same two reasons as the
      // notice below: a relay is not a Bot this run asked for, and one run may legally ask the
      // same Bot two different things.
      key: `relay:${key}`,
      payload: {
        fromBotId: work.toBotId,
        toBotId: work.fromBotId,
        actorId: work.actorId,
        threadId: work.threadId,
        runId: work.runId,
        depth: work.depth,
        ...(work.initiator ? { initiator: work.initiator } : {}),
        answerIn: work.threadId,
        // One deeper than the hop being answered: this relay closes it, and whatever it does with
        // the answer — including relaying it on to its own asker — is part of the chain above.
        chainDepth: (work.chainDepth ?? 0) + 1,
        relayFor: key,
        task: `You asked ${work.toName ?? work.toBotId} to help with this: ${work.task}\n\nIt answered:\n\n${clip(answer)}\n\nGive the person the outcome. Keep what matters, drop the pleasantries, and say it came from ${work.toName ?? work.toBotId}.`,
      } as unknown as Record<string, unknown>,
    });

  /*
   * Same content, same conversation, same two Bots: one relay, not one per wake-up.
   *
   * A teammate woken repeatedly (a routine, a retry, a fresh hop with the same ask) can answer
   * "no new messages" every time. Each wake-up used to forward that identical sentence to the
   * asking Bot again, so the person saw the same non-answer repeated. The content is the signal;
   * the wake-up count is not. Bounded and per-process, like the hop index: a restart forgets it,
   * which is the same best-effort posture as the rest of the relay path.
   */
  const relayedContent = new Map<string, true>();
  const RELAYED_CONTENT_CAPACITY = 4_096;
  const relayContentKey = (work: HandoffWork, answer: string) =>
    sha256Hex(
      [
        work.actorId,
        work.threadId,
        work.fromBotId,
        work.toBotId,
        answer.trim().replace(/\s+/g, " ").toLowerCase(),
      ].join("\u0000"),
    );
  const alreadyRelayed = (key: string) => relayedContent.has(key);
  const rememberRelayed = (key: string) => {
    relayedContent.delete(key);
    relayedContent.set(key, true);
    while (relayedContent.size > RELAYED_CONTENT_CAPACITY) {
      const oldest = relayedContent.keys().next();
      if (oldest.done) break;
      relayedContent.delete(oldest.value);
    }
  };

  /*
   * OUTSIDE THE RUN'S OWN PREFIX, and carrying the hop's key.
   *
   * Outside, because the fan-out cap counts every row whose key starts with `${runId}:` and a
   * notice is not one of the Bots this run asked for. A hop that failed for good while the run
   * was still going would otherwise spend a third of a three-Bot budget on the message saying
   * so, and the run's next legitimate ask would be refused with "this turn has already asked 3
   * Bots" after asking two.
   *
   * Carrying the hop's key, because one run may legally ask the same Bot two different things.
   * Keyed on the Bot alone both notices are the same work to `offer`, the second is dropped on
   * conflict, and the person hears about one of their two lost questions with the other's
   * reason — for a whole day, until `reap` drops the row that is blocking it.
   *
   * The suffix separates a terminal failure notice from a pause/retry notice for the same hop:
   * a quota pause can be followed later by a terminal failure, and both are worth telling.
   */
  const notice = (
    work: HandoffWork,
    key: string,
    suffix: string,
    task: string,
  ) =>
    queue.offer({
      kind: HANDOFF_KIND,
      key: `notice:${key}${suffix}`,
      payload: {
        fromBotId: work.toBotId,
        toBotId: work.fromBotId,
        actorId: work.actorId,
        threadId: work.threadId,
        runId: work.runId,
        depth: work.depth,
        ...(work.initiator ? { initiator: work.initiator } : {}),
        answerIn: work.threadId,
        // The same chain accounting as the relay above: a notice also closes the hop it answers,
        // and is part of the chain above it.
        chainDepth: (work.chainDepth ?? 0) + 1,
        relayFor: key,
        task,
      } as unknown as Record<string, unknown>,
    });

  const tell = (work: HandoffWork, key: string, reason: string) =>
    notice(
      work,
      key,
      "",
      `You asked ${work.toName ?? work.toBotId} to help with this and it never answered: ${forThePerson(reason)}. Tell the person plainly that it did not come back, say what you had asked it for, and offer what you can do yourself.`,
    );

  const tellPaused = (work: HandoffWork, key: string) =>
    notice(
      work,
      key,
      ":paused",
      `You asked ${work.toName ?? work.toBotId} to help with this, but it is paused, so the task will not run until the person resumes it. Tell the person plainly that ${work.toName ?? work.toBotId} is paused and the work is waiting on them to resume it — do not say it is still working right now.`,
    );

  const tellQuota = (
    work: HandoffWork,
    key: string,
    error: HandoffQuotaPausedError,
  ) => {
    const name = work.toName ?? work.toBotId;
    const model = error.model ? ` (${error.model})` : "";
    return notice(
      work,
      key,
      ":quota",
      `You asked ${name} to help with this, and its model${model} is paused on its quota limit; it should recover ${quotaResetText(error)}. The task is still queued and will continue on its own when the limit resets. Tell the person plainly that ${name} is waiting on its model limit and that the work will continue automatically — do not say it is still working right now.`,
    );
  };

  const tellRetry = (work: HandoffWork, key: string, reason: string) =>
    notice(
      work,
      key,
      ":retry",
      `You asked ${work.toName ?? work.toBotId} to help with this, and this attempt failed: ${forThePerson(reason)}. It will be tried again automatically. Tell the person plainly that ${work.toName ?? work.toBotId} hit a problem and the work is being retried — do not say it is still working right now.`,
    );

  const tellCycle = (work: HandoffWork, key: string) =>
    notice(
      work,
      key,
      ":cycle",
      `You asked ${work.toName ?? work.toBotId} to help with this, but that would send the request back around a loop it is already part of, so it was stopped. Tell the person plainly that the request was stopped because it would loop between Bots, and answer with what you have or ask the person.`,
    );

  return {
    /**
     * Drop hops that are over, long after they were.
     *
     * NOTHING ELSE REAPS THIS KIND. A finished hop is kept rather than deleted, because a key that
     * is still there is what makes `offer` idempotent and stops a retried delivery running the other
     * Bot twice. Kept for ever, though, the table only grows — and the fan-out cap counts rows under
     * a run's prefix with a `LIKE` that no index serves, so every offer pays for every hop the
     * deployment has ever made.
     *
     * The window is what keeps both true at once. Idempotency only has to hold while the asking run
     * could still offer the same hop again, which is minutes; a day is far past that and still short
     * enough that the table reflects roughly a day's work.
     */
    async reap(): Promise<number> {
      return queue.purge({
        kind: HANDOFF_KIND,
        olderThanMs: REAP_OLDER_THAN_MS,
        maxAttempts,
      });
    },

    /** Deliver whatever this replica can claim. */
    async sweep(): Promise<HandoffRunReport> {
      const claimed = await queue.claim({
        kind: HANDOFF_KIND,
        owner,
        leaseMs,
        limit,
        /*
         * The same ceiling the notice below is gated on, because two different ceilings is two
         * different ideas of when a hop is over.
         *
         * `claim` stops serving a row at its own cutoff. Set higher here than there and the row is
         * never handed out again, `attempts` never reaches this number, and the notice that exists
         * to stop a person waiting for ever is never sent: the silent stop, arriving through the
         * feature built to prevent it. Set lower and the person is told it failed for good while
         * the queue keeps handing it out, so the Bot may answer after they were told it would not.
         */
        maxAttempts,
      });
      const report: HandoffRunReport = { delivered: [], skipped: [] };

      /*
       * EVERY CLAIMED HOP IS RENEWED, not just the one being delivered.
       *
       * A claim leases the whole batch from one moment and this loop delivers them one at a time, so
       * a heartbeat started per item leaves the rest of the batch on a lease that is quietly running
       * out while the first delivery runs. A delivery is minutes and the lease is one, so the tail of
       * every batch expired, was claimed by another replica, and was delivered twice: two model
       * calls, two answers in the person's conversation, and both replicas reporting success.
       *
       * Reproduced against a real PostgreSQL with two replicas, which is the only way this shows up:
       * the item in flight is fine, and the ones waiting behind it are not.
       */
      const ours = new Set(claimed.map((item) => item.key));
      const heartbeat = setInterval(() => {
        for (const key of ours) {
          void queue
            .renew({ kind: HANDOFF_KIND, key, owner, leaseMs })
            .then((kept) => {
              // False means it went to somebody else. Dropped rather than renewed again, so the
              // loop below knows not to spend a model call on work it no longer holds.
              if (!kept) ours.delete(key);
            })
            .catch(() => {});
        }
      }, renewEveryMs);

      try {
        for (const item of claimed) {
          const work = item.payload as unknown as HandoffWork;
          if (!work?.toBotId || !work.threadId) {
            /*
             * A hop nothing can be done with. Finished rather than released, because releasing it puts
             * the same unusable row back on the queue for ever.
             */
            await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            report.skipped.push({ key: item.key, reason: "not a hop" });
            continue;
          }
          // A hop to a Bot its person paused is dropped, not delivered. See agents/lifecycle.ts.
          if (await isBotPaused(work.actorId, work.toBotId)) {
            if (!work.answerIn && deliveryModeOf(work) !== "silent") {
              await tellPaused(work, item.key).catch((failure) => {
                logger.warn(
                  "Could not queue the notice for a hop whose Bot is paused.",
                  failure,
                );
              });
            }
            await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            ours.delete(item.key);
            report.skipped.push({ key: item.key, reason: BOT_PAUSED_REASON });
            await recordAuditEvent(auditStore, {
              eventType: "agent.handoff_failed",
              targetType: "agent",
              targetId: work.toBotId,
              ...(work.actorId ? { actorUserId: work.actorId } : {}),
              initiator: { kind: "handoff", id: work.fromBotId },
              payload: {
                bot: work.fromBotId,
                from: work.fromBotId,
                to: work.toBotId,
                run: work.runId,
                attempt: item.attempts,
                reason: BOT_PAUSED_REASON,
                ms: 0,
              },
            });
            continue;
          }

          /*
           * A hop to a Bot that no longer exists ends here, with the asking side told.
           *
           * THE DELETED-ENTITY CLEANUP. Paused work waits because a pause is reversible; deleted
           * work cannot, because the Bot it addresses will never run again and every retry is a
           * model-call-priced wait for an answer that was never possible. Ending the hop here —
           * terminally, not released — is what lets the failure notice below close the asking
           * side's request while the deletion is still fresh, rather than at the attempt cap
           * minutes later. The notice is only for forward hops, as everywhere else in this sweep:
           * a relay or a notice that itself goes missing announces nothing, because the deletion
           * the person just performed is the announcement.
           */
          if (await isBotGone(work.toBotId)) {
            if (!work.answerIn && deliveryModeOf(work) !== "silent") {
              await tell(work, item.key, BOT_GONE_REASON).catch((failure) => {
                logger.warn(
                  "Could not queue the notice for a hop whose Bot was deleted.",
                  failure,
                );
              });
            }
            await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            ours.delete(item.key);
            report.skipped.push({ key: item.key, reason: BOT_GONE_REASON });
            await recordAuditEvent(auditStore, {
              eventType: "agent.handoff_failed",
              targetType: "agent",
              targetId: work.toBotId,
              ...(work.actorId ? { actorUserId: work.actorId } : {}),
              initiator: { kind: "handoff", id: work.fromBotId },
              payload: {
                bot: work.fromBotId,
                from: work.fromBotId,
                to: work.toBotId,
                run: work.runId,
                attempt: item.attempts,
                reason: BOT_GONE_REASON,
                ms: 0,
              },
            });
            continue;
          }

          /*
           * A hop that has already been tried is not a fresh one, and the difference matters here more
           * than anywhere else this queue is used: a first attempt has certainly not run the other
           * Bot, while a second may already have run it, spent a model call and posted an answer
           * before its owner died. Recorded rather than guessed at, so somebody reading the trail can
           * tell a duplicate answer from a mystery.
           */
          if (item.attempts > 1) {
            await recordAuditEvent(auditStore, {
              eventType: "agent.handoff_retried",
              targetType: "agent",
              targetId: work.toBotId,
              ...(work.actorId ? { actorUserId: work.actorId } : {}),
              initiator: { kind: "handoff", id: work.fromBotId },
              payload: {
                // See the same key on `agent.handoff_delivered` below: the Audit screen's Bot
                // column reads `payload.bot`, so a row without it names no Bot.
                bot: work.fromBotId,
                from: work.fromBotId,
                to: work.toBotId,
                run: work.runId,
                attempt: item.attempts,
                note: "A previous attempt may already have run this Bot.",
              },
            });
          }

          /*
           * How long the hop took, recorded either way. A hop is a run nobody is watching, so the
           * trail is the only place its duration is visible: "delivered in 4s" and "delivered in 4m"
           * are the same row otherwise, and the second is what a person waiting was actually shown.
           */
          const startedAt = Date.now();
          /*
           * Still ours, ASKED OF THE DATABASE, immediately before a model call rather than after it.
           *
           * Consulting the heartbeat's own set would only catch a renewal that had been attempted
           * and refused. A process paused long enough for the lease to lapse never attempted one, so
           * its set still says the hop is his, and he delivers it on top of whoever has since taken
           * it. The renewal is the question and the answer at once, and it puts a fresh lease under
           * the delivery about to start, which is the moment one is most needed.
           *
           * Running a hop that is no longer ours is the expensive half of a duplicate: a whole agent
           * turn, billed, ending in a second answer in somebody's conversation.
           */
          const stillOurs = await queue.renew({
            kind: HANDOFF_KIND,
            key: item.key,
            owner,
            leaseMs,
          });
          if (!stillOurs) {
            ours.delete(item.key);
            report.skipped.push({
              key: item.key,
              reason: "the lease went elsewhere",
            });
            continue;
          }

          try {
            const shown = summarise(work);
            if (options.executions && item.attempts > 1 && !work.execution)
              throw new BackgroundTurnNeedsReview(
                "This older handoff has a prior attempt without a durable execution identity; check its existing effects before starting new work.",
              );
            const execution = await options.executions?.ensure(
              item.key,
              owner,
              work,
            );
            if (execution) work.execution = execution;
            const previous = execution
              ? await options.executions?.read(work, execution)
              : null;
            if (previous?.status === "failed")
              throw new BackgroundTurnNeedsReview(
                previous.error ??
                  "The original handoff execution failed; it will not be executed again.",
              );
            if (
              previous?.status === "waiting" ||
              previous?.status === "running"
            ) {
              await options.executions?.defer(item.key, owner, previous.status);
              ours.delete(item.key);
              report.skipped.push({
                key: item.key,
                reason: `execution_${previous.status}`,
              });
              continue;
            }
            const parentKey = work.answerIn
              ? undefined
              : requestParentOf(work.runId);
            if (
              !work.answerIn &&
              previous?.status !== "finished" &&
              requestWouldCycle({
                parentKey,
                target: work.toBotId,
                targetName: work.toName,
              })
            ) {
              if (deliveryModeOf(work) !== "silent") {
                await tellCycle(work, item.key).catch((failure) => {
                  logger.warn(
                    "Could not queue the notice for a hop that would loop.",
                    failure,
                  );
                });
              }
              await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
              ours.delete(item.key);
              report.skipped.push({
                key: item.key,
                reason: "cycle_detected",
              });
              await recordAuditEvent(auditStore, {
                eventType: "agent.handoff_failed",
                targetType: "agent",
                targetId: work.toBotId,
                ...(work.actorId ? { actorUserId: work.actorId } : {}),
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  reason: "cycle_detected",
                  ms: Date.now() - startedAt,
                },
              });
              continue;
            }
            const executionRunId = execution?.runId ?? work.execution?.runId;
            if (!work.answerIn)
              rememberRequestHop({
                key: item.key,
                fromBotId: work.fromBotId,
                toBotId: work.toBotId,
                ...(work.fromName ? { fromName: work.fromName } : {}),
                ...(work.toName ? { toName: work.toName } : {}),
                ...(parentKey ? { parentKey } : {}),
                ...(executionRunId ? { executionRunId } : {}),
              });
            const { answer } =
              previous?.status === "finished"
                ? { answer: previous.replyText || null }
                : await delivery.deliver({
                    work,
                    message: attribute(work),
                    ...(shown ? { shown } : {}),
                    assertion: sign(work, { key: item.key, owner }),
                  });
            const current = execution
              ? await options.executions?.read(work, execution)
              : null;
            if (
              current?.status === "waiting" ||
              current?.status === "running"
            ) {
              await options.executions?.defer(item.key, owner, current.status);
              ours.delete(item.key);
              report.skipped.push({
                key: item.key,
                reason: `execution_${current.status}`,
              });
              continue;
            }
            if (current?.status === "failed")
              throw new BackgroundTurnNeedsReview(
                current.error ??
                  "The original handoff execution failed; it will not be executed again.",
              );
            /*
             * Remember what this hop asked before queuing its relay, so the desk's lifecycle refusal
             * has the entry the relay's key points at. A forward hop only — a relay or a notice is
             * an answer going home, and indexing it would let a chain of relays refuse each other.
             */
            if (!work.answerIn && work.task)
              options.rememberHop?.(item.key, {
                fromBotId: work.fromBotId,
                toBotId: work.toBotId,
                task: work.task,
              });
            // Queue the idempotent relay before finishing its source. A crash between these writes
            // recovers the same durable answer and collides with the already queued relay.
            const deliveryMode = deliveryModeOf(work);
            let relaySkipped: "silent" | "duplicate_content" | undefined;
            if (!work.answerIn && answer) {
              if (deliveryMode === "silent") relaySkipped = "silent";
              else {
                const contentKey = relayContentKey(work, answer);
                if (alreadyRelayed(contentKey))
                  relaySkipped = "duplicate_content";
                else {
                  await relay(work, item.key, answer);
                  rememberRelayed(contentKey);
                }
              }
            }
            const kept = await queue.finish({
              kind: HANDOFF_KIND,
              key: item.key,
              owner,
            });
            ours.delete(item.key);
            /*
             * `finish` answering false means the lease went elsewhere while this ran, so another
             * replica may have delivered the same hop. The turn happened either way and the trail has
             * to say so; what it must not say is that this replica finished the work, because it did
             * not, and a person reading two similar answers would have nothing to tell a duplicate
             * from a mystery.
             */
            if (!kept) {
              report.skipped.push({
                key: item.key,
                reason: "delivered, but the lease had gone elsewhere",
              });
              await recordAuditEvent(auditStore, {
                eventType: "agent.handoff_retried",
                targetType: "agent",
                targetId: work.toBotId,
                ...(work.actorId ? { actorUserId: work.actorId } : {}),
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  // See the same key on `agent.handoff_delivered` below.
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  note: "This replica delivered a hop whose lease had already gone elsewhere. Another may have delivered it too.",
                },
              });
              continue;
            }
            report.delivered.push(work.toBotId);
            await recordAuditEvent(auditStore, {
              eventType: "agent.handoff_delivered",
              targetType: "agent",
              targetId: work.toBotId,
              ...(work.actorId ? { actorUserId: work.actorId } : {}),
              initiator: { kind: "handoff", id: work.fromBotId },
              payload: {
                // See the same key on `agent.handoff_offered`: the Audit screen's Bot column reads
                // `payload.bot`, so a row without it names no Bot.
                bot: work.fromBotId,
                from: work.fromBotId,
                to: work.toBotId,
                run: work.runId,
                depth: work.depth,
                ms: Date.now() - startedAt,
                ...(relaySkipped ? { relaySkipped } : {}),
              },
            });
          } catch (error) {
            const reason =
              error instanceof Error ? error.message : "could not be delivered";
            const silent = deliveryModeOf(work) === "silent";
            /*
             * A model limit is a pause, not a failed attempt: the work is still wanted and the
             * model will recover, so the hop goes back on the queue and the asking side is told
             * why nothing has come back yet. Without the notice the asking Bot keeps telling the
             * person the work is in progress while the hop silently retries.
             */
            if (error instanceof HandoffQuotaPausedError) {
              if (!work.answerIn && !silent) {
                await tellQuota(work, item.key, error).catch((failure) => {
                  logger.warn(
                    "Could not queue the notice for a hop paused on its model limit.",
                    failure,
                  );
                });
              }
              const delayMs =
                typeof error.cooldownSeconds === "number" &&
                error.cooldownSeconds > 0
                  ? Math.min(
                      Math.max(Math.round(error.cooldownSeconds * 1000), 5_000),
                      15 * 60_000,
                    )
                  : 60_000;
              await queue.release({
                kind: HANDOFF_KIND,
                key: item.key,
                owner,
                delayMs,
                reason,
              });
              ours.delete(item.key);
              report.skipped.push({ key: item.key, reason: "quota_paused" });
              await recordAuditEvent(auditStore, {
                eventType: "agent.handoff_failed",
                targetType: "agent",
                targetId: work.toBotId,
                ...(work.actorId ? { actorUserId: work.actorId } : {}),
                initiator: { kind: "handoff", id: work.fromBotId },
                payload: {
                  bot: work.fromBotId,
                  from: work.fromBotId,
                  to: work.toBotId,
                  run: work.runId,
                  attempt: item.attempts,
                  reason: "quota_paused",
                  model: error.model,
                  cooldownSeconds: error.cooldownSeconds,
                  indefinite: error.indefinite,
                  ms: Date.now() - startedAt,
                },
              });
              continue;
            }
            /*
             * The last try, so the person is told rather than left waiting.
             *
             * Enqueued before the release, because the release is what makes this attempt the last
             * one: after it the row will never be claimed again and nothing else will ever look at
             * this hop. A person who was told their question had been handed on, and then hears
             * nothing for ever, has no way to tell a slow Bot from a broken one.
             */
            // The deployment's controls refused it (Use Bots, the model allowlist). Trying again in a
            // minute gets the same answer, so this is the last try, whatever the count says.
            const refused =
              error instanceof BackgroundTurnNeedsReview ||
              (error instanceof Error &&
                error.name === "CapabilityRefusedError");
            const terminal = refused || item.attempts >= maxAttempts;
            if (terminal && !work.answerIn && !silent) {
              await tell(work, item.key, reason).catch((failure) => {
                // A notice that cannot be queued must not take the release with it: leaving the row
                // claimed would be worse than a hop nobody was told about.
                logger.warn(
                  "Could not queue the notice for a hop that failed for good.",
                  failure,
                );
              });
            } else if (
              !terminal &&
              !work.answerIn &&
              !silent &&
              !(error instanceof ThreadBusyError)
            ) {
              await tellRetry(work, item.key, reason).catch((failure) => {
                logger.warn(
                  "Could not queue the notice for a hop that failed and will retry.",
                  failure,
                );
              });
            }
            /*
             * Released and pushed out rather than dropped. The work still wants doing, and whatever
             * refused it once will probably refuse it again in the next second. A refusal by the
             * controls is the exception: it is final, so the work ends here.
             */
            if (refused)
              await queue.finish({ kind: HANDOFF_KIND, key: item.key, owner });
            else
              await queue.release({
                kind: HANDOFF_KIND,
                key: item.key,
                owner,
                // A busy conversation on the first try is almost always the asking Bot finishing its
                // own reply, a second or two from free. Later tries keep the minute, so a person
                // mid-conversation still gets the same few minutes of patience.
                delayMs:
                  error instanceof ThreadBusyError && item.attempts <= 1
                    ? 5_000
                    : 60_000,
                reason,
              });
            ours.delete(item.key);
            report.skipped.push({ key: item.key, reason });
            await recordAuditEvent(auditStore, {
              eventType: "agent.handoff_failed",
              targetType: "agent",
              targetId: work.toBotId,
              ...(work.actorId ? { actorUserId: work.actorId } : {}),
              initiator: { kind: "handoff", id: work.fromBotId },
              payload: {
                // See the same key on `agent.handoff_delivered` above. This row is the one a
                // person's unanswered question ends on, so a Bot column showing a dash on it is
                // the worst place in the set to have one.
                bot: work.fromBotId,
                from: work.fromBotId,
                to: work.toBotId,
                run: work.runId,
                attempt: item.attempts,
                reason,
                ms: Date.now() - startedAt,
              },
            });
          }
        }
      } finally {
        clearInterval(heartbeat);
      }

      return report;
    },
  };
}

/**
 * How much of an answer one relay will carry.
 *
 * Generous, because with the answer living nowhere a person is shown, what the relay drops is gone:
 * the scratch thread that holds the rest is never mapped to a channel. The cap exists for the Bot
 * that comes back with a book — an answer that size swamps the relaying run's prompt, and the
 * asking Bot was told what a good answer looks like precisely so this stays a paragraph.
 */
const RELAY_ANSWER_LIMIT = 12_000;

function clip(answer: string): string {
  if (answer.length <= RELAY_ANSWER_LIMIT) return answer;
  return `${cutAtCodeUnits(answer, RELAY_ANSWER_LIMIT)}\n\n[…the answer was cut here for length]`;
}

/**
 * The same failure, in words that can be said out loud.
 *
 * The reason on a failed hop is whatever threw, and one of the things that throws is the platform
 * client, whose message is `Intelligence platform error 409: {"error":{...}}` — a response body,
 * verbatim. That reason is interpolated into the notice a Bot then paraphrases to a person, so an
 * internal error envelope ends up in somebody's chat. The trail keeps the whole thing; the sentence
 * gets the shape of the problem.
 */
function forThePerson(reason: string): string {
  const platform = reason.match(/^Intelligence platform error (\d{3})\b/);
  if (platform) {
    return `the platform answered ${platform[1]} (the full response is in the trail)`;
  }
  return reason;
}

/** When the provider said the limit resets, in words the asking Bot can repeat. */
function quotaResetText(error: HandoffQuotaPausedError): string {
  if (error.indefinite)
    return "when the provider resets it (no reset time was given)";
  if (typeof error.cooldownSeconds === "number" && error.cooldownSeconds > 0) {
    const seconds = Math.round(error.cooldownSeconds);
    const at = new Date(Date.now() + seconds * 1000).toISOString();
    return `in about ${seconds >= 60 ? `${Math.round(seconds / 60)} minutes` : `${seconds} seconds`} (around ${at})`;
  }
  return "when the provider resets it (no reset time was given)";
}

/**
 * What the addressed Bot is shown.
 *
 * WHO IS ASKING IS STAMPED HERE, from the row this deployment wrote, and never taken from anything a
 * model produced. A Bot able to write its own attribution is a Bot able to claim to be another one,
 * and the whole point of naming the sender is that the answer can be trusted to say who wanted it.
 *
 * The parts stay parts. The asking model was made to name the task, its constraints and what a good
 * answer looks like precisely so the receiving one does not have to infer them out of a paragraph,
 * and flattening them back into prose here would throw that away at the last step.
 */
function attribute(work: HandoffWork): string {
  /*
   * A notice is not a request for help, and must not read as one.
   *
   * This one goes to the Bot that ASKED, in the conversation it is already in, and its whole content
   * is what became of the hop. Dressed in the wording below it would tell a Bot that the Bot it
   * asked has now asked it for something, which is the beginning of a loop rather than the end of
   * one.
   */
  if (work.answerIn) {
    const note = fromNote({
      from: work.fromBotId,
      what: "handoff result",
      authority: AUTHORITY.informationOnly,
    });
    return `${note}\n${escapeNotes(work.task)}\n\nSay this in your own words to the person in this conversation, in a sentence or two. Do not hand it to another Bot.`;
  }
  const authority = authorityForHandoff(work);
  const note = fromNote({
    from: work.fromName ?? work.fromBotId,
    what: "handoff task",
    authority,
  });
  const lines = [
    note,
    `${work.fromBotId} has asked you to help with this, on behalf of the person in this conversation.`,
    "",
    `Task: ${escapeNotes(work.task)}`,
  ];
  if (work.constraints)
    lines.push(`Constraints: ${escapeNotes(work.constraints)}`);
  const expecting = expectingOf(work);
  if (expecting)
    lines.push(`What a good answer looks like: ${escapeNotes(expecting)}`);
  lines.push(
    "",
    "Answer in this conversation as yourself. The person can see it, so write it for them rather than for the Bot that asked.",
  );
  return lines.join("\n");
}

/**
 * The same hop, in one line, for the person who will scroll past it.
 *
 * They did not send this and it is not addressed to them: their conversation with one Bot has a
 * message in it because a different Bot asked for something. So it says exactly that, and leaves the
 * constraints and the shape-of-answer notes out. Those are instructions to a model, and reading
 * somebody else's instructions to a model is how a transcript stops being a conversation.
 */
function summarise(work: HandoffWork): string | null {
  /*
   * Nothing, for a Bot going back to its own conversation to say a hop failed. Its own sentence is
   * the whole message; the text that prompted it is an instruction to a model, and shown here it
   * appears as something the person typed and then had read back to them.
   */
  if (work.answerIn) return null;
  return `${work.fromName ?? work.fromBotId} asked ${work.toName ?? work.toBotId} for this on your behalf: ${work.task}`;
}
