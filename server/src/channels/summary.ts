/**
 * A few words saying what a conversation is about, since a channel's name is only its Bots' names.
 *
 * Not a headless turn: `run-turn.ts` takes the thread lock, which would refuse the person's own next
 * message with 409 for the lock's TTL. `getThreadMessages` takes no lock, so this reads and asks.
 *
 * Offer then claim, like `work/culler.ts`. The offer is derived from the table rather than from an
 * event, so a missed sweep only delays the title until the next pass.
 */
import {
  and,
  asc,
  eq,
  exists,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { readWakeUpTurn } from "../../../shared/follow-up-turn";
import { readResponsibilityTurn } from "../../../shared/responsibility-turn";
import { readFiring } from "../../../shared/routine-firing";
import { historyOrEmpty } from "../conversation-runtime";
import type { Database } from "../db/client";
import {
  channelAgents,
  channelMemberships,
  channels,
  chisabotChannelMappings,
  groupMessages,
  localThreads,
  workItems,
} from "../db/schema";
import { logger } from "../lib/logger";
import { markUntrusted } from "../untrusted-content";
import { DEFAULT_MAX_ATTEMPTS, type WorkQueue } from "../work/queue";
import { CHANNEL_ACTIVITY_TOPIC, type ChannelActivityEvent } from "./events";
import { oneLine } from "./text";
export const CHANNEL_SUMMARY_KIND = "channel.summary";
const NOT_READABLE = "the conversation is not readable yet";

/** A title long enough to truncate says no more than the preview it replaced. */
const MAX_SUMMARY_GRAPHEMES = 60;

/** How much of the opening exchange the model is shown. Enough to see the topic, not the whole run. */
const MAX_EXCERPT_GRAPHEMES = 600;

/** A seam, so a test drives every path with no key and no network. Null means nothing worth writing. */
export type ChannelTitler = (excerpt: string) => Promise<string | null>;

/** The one method of the Intelligence client this file uses. Narrowed for the same reason. */
export type ThreadTranscript = {
  getThreadMessages(params: { threadId: string; userId: string }): Promise<{
    messages: { role: string; content?: unknown }[];
  }>;
};

export type ChannelSummaryOptions = {
  database: Database;
  queue: WorkQueue;
  transcript: ThreadTranscript;
  title: ChannelTitler;
  /** Who this replica is, for the lease. */
  owner: string;
  leaseMs?: number;
  maxAttempts?: number;
  /** How many channels one pass will offer, and how many it will claim. */
  limit?: number;
};

export type SummaryReport = {
  considered: number;
  written: string[];
  skipped: { channelId: string; reason: string }[];
};

// A multi-Bot channel uses the shared transcript. Even if a Bot has since
// left, a title visible to multiple people must not come from private history.
const sharedChannel = sql<boolean>`(exists (
  select 1 from ${channelAgents}
  where ${channelAgents.channelId} = ${channels.id} offset 1
) or exists (
  select 1 from ${channelMemberships}
  where ${channelMemberships.channelId} = ${channels.id} offset 1
))`;

function groupOpening(
  database: Database,
  channelId: string | typeof channels.id,
  expectedId?: string,
) {
  return database
    .select({ id: groupMessages.id, text: groupMessages.text })
    .from(groupMessages)
    .innerJoin(
      channelMemberships,
      and(
        eq(channelMemberships.channelId, groupMessages.channelId),
        eq(channelMemberships.userId, groupMessages.ownerUserId),
      ),
    )
    .where(
      and(
        eq(groupMessages.channelId, channelId),
        expectedId === undefined ? undefined : eq(groupMessages.id, expectedId),
        isNull(groupMessages.agentId),
        eq(groupMessages.status, "completed"),
        sql`${groupMessages.details}->>'silent' is distinct from 'true'`,
        sql`btrim(${groupMessages.text}) <> ''`,
      ),
    )
    .orderBy(asc(groupMessages.createdAt), asc(groupMessages.id))
    .limit(1);
}

function openingThread(
  database: Database,
  channelId: string | typeof channels.id,
  expected?: { threadId: string; userId: string },
) {
  // A membership, its mapping and the persisted owner must all agree.
  return database
    .select({ userId: channelMemberships.userId, threadId: localThreads.id })
    .from(channelMemberships)
    .innerJoin(
      chisabotChannelMappings,
      and(
        eq(chisabotChannelMappings.channelId, channelMemberships.channelId),
        eq(chisabotChannelMappings.userId, channelMemberships.userId),
      ),
    )
    .innerJoin(
      localThreads,
      and(
        eq(localThreads.id, chisabotChannelMappings.threadId),
        eq(localThreads.ownerUserId, channelMemberships.userId),
      ),
    )
    .where(
      and(
        eq(channelMemberships.channelId, channelId),
        expected && eq(localThreads.id, expected.threadId),
        expected && eq(localThreads.ownerUserId, expected.userId),
        sql`${localThreads.messages} @? '$[*] ? (@.role == "user" &&
          (@.content like_regex "[^[:space:]]" || @.content[*].text like_regex "[^[:space:]]"))'`,
      ),
    );
}

/**
 * Offer only conversations with an opening to read. A mapping can be minted
 * long before the first message, and activity alone does not prove persistence.
 *
 * `channels_awaiting_summary_idx` keeps this off a full scan; `offer` is idempotent on (kind, key),
 * so every replica and every later pass collapse onto one row.
 */
export async function offerChannelsAwaitingSummary(
  options: Pick<
    ChannelSummaryOptions,
    "database" | "queue" | "limit" | "maxAttempts"
  >,
): Promise<{ offered: string[] }> {
  // Old sweeps could exhaust all attempts before a history existed. Reopen only
  // those stranded items once readable, leaving live leases and model backoff intact.
  const stranded = and(
    isNull(workItems.finishedAt),
    isNull(workItems.claimedBy),
    isNull(workItems.leaseUntil),
    gte(workItems.attempts, options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
    lte(workItems.runAt, sql`now()`),
    inArray(workItems.lastError, ["Thread not found", NOT_READABLE]),
  );
  const rows = await options.database
    .select({ id: channels.id, queued: workItems.key })
    .from(channels)
    .leftJoin(
      workItems,
      and(
        eq(workItems.kind, CHANNEL_SUMMARY_KIND),
        eq(workItems.key, channels.id),
      ),
    )
    .where(
      and(
        isNull(channels.summary),
        isNull(channels.deletedAt),
        isNotNull(channels.lastMessageAt),
        // Filter before LIMIT so stale mappings and settled rows cannot starve new work.
        or(isNull(workItems.key), stranded),
        sql`case when ${sharedChannel}
          then ${exists(groupOpening(options.database, channels.id))}
          else ${exists(openingThread(options.database, channels.id))} end`,
      ),
    )
    .limit(options.limit ?? 20);

  const offered: string[] = [];
  for (const row of rows) {
    if (row.queued !== null) {
      const [restored] = await options.database
        .update(workItems)
        .set({ attempts: 0, updatedAt: sql`now()`, lastError: null })
        .where(
          and(
            eq(workItems.kind, CHANNEL_SUMMARY_KIND),
            eq(workItems.key, row.id),
            stranded,
          ),
        )
        .returning({ key: workItems.key });
      if (restored) offered.push(row.id);
      continue;
    }
    const result = await options.queue.offer({
      kind: CHANNEL_SUMMARY_KIND,
      key: row.id,
      payload: { channelId: row.id },
    });
    if (result === "queued") offered.push(row.id);
  }
  return { offered };
}

/** Name what this replica can claim. The lease is renewed per item: a model call is not instant. */
export async function summariseClaimedChannels(
  options: ChannelSummaryOptions,
): Promise<SummaryReport> {
  const leaseMs = options.leaseMs ?? 60_000;
  const claimed = await options.queue.claim({
    kind: CHANNEL_SUMMARY_KIND,
    owner: options.owner,
    leaseMs,
    limit: options.limit ?? 5,
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
  });

  const report: SummaryReport = {
    considered: claimed.length,
    written: [],
    skipped: [],
  };

  for (const item of claimed) {
    const channelId = String(item.payload.channelId ?? item.key);
    if (
      !(await options.queue.renew({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
        leaseMs,
      }))
    ) {
      report.skipped.push({
        channelId,
        reason: "the lease went to another replica",
      });
      continue;
    }

    try {
      const attempt = await summariseOne(options, channelId);
      if (attempt === "not yet") {
        // Put back, not finished: Intelligence has not persisted the message yet.
        await options.queue.release({
          kind: CHANNEL_SUMMARY_KIND,
          key: item.key,
          owner: options.owner,
          delayMs: 15_000,
          reason: NOT_READABLE,
        });
        report.skipped.push({ channelId, reason: "not readable yet" });
        continue;
      }
      await options.queue.finish({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
      });
      if (attempt === "written") report.written.push(channelId);
      else report.skipped.push({ channelId, reason: attempt });
    } catch (error) {
      // Released and pushed out: a model that just refused will refuse again, and nothing is broken meanwhile.
      const reason =
        error instanceof Error ? error.message : "could not be summarised";
      await options.queue.release({
        kind: CHANNEL_SUMMARY_KIND,
        key: item.key,
        owner: options.owner,
        delayMs: 60_000,
        reason,
      });
      // Said out loud when it gives up, because at the cap this loop simply never sees the channel
      // again and every pass afterwards looks clean.
      if (item.attempts >= (options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS)) {
        logger.warn(
          JSON.stringify({
            type: "channel-summary-gave-up",
            channelId,
            attempts: item.attempts,
            reason,
          }),
        );
      }
      report.skipped.push({ channelId, reason });
    }
  }

  return report;
}

/**
 * Three words, not a boolean, so `"not yet"` is told apart from the rest: a conversation offered the
 * instant somebody speaks may have no message in Intelligence yet, and finishing it never names it.
 */
type Attempt = "written" | "not yet" | "nothing to name it with";

async function summariseOne(
  options: ChannelSummaryOptions,
  channelId: string,
): Promise<Attempt> {
  /* A queue key is not a foreign key, so work outlives its channel. Gone is final, not not-yet. */
  const live = and(
    eq(channels.id, channelId),
    isNull(channels.deletedAt),
    isNull(channels.summary),
  );
  const [existing] = await options.database
    .select({ shared: sharedChannel })
    .from(channels)
    .where(live);
  if (!existing) return "nothing to name it with";

  // A model call can outlive a membership or a mapping. Bind publication to
  // the same source and audience that supplied the opening.
  let excerpt: string | null;
  let sameSource: SQL;
  if (existing.shared) {
    const [message] = await groupOpening(options.database, channelId);
    if (!message) return "not yet";
    excerpt = oneLine(`Asked: ${message.text}`, MAX_EXCERPT_GRAPHEMES);
    sameSource = exists(groupOpening(options.database, channelId, message.id));
  } else {
    const owners = await openingThread(options.database, channelId);
    const [owner] = owners;
    if (!owner || owners.length !== 1) return "not yet";
    excerpt = await openingOf(options.transcript, owner);
    sameSource = exists(openingThread(options.database, channelId, owner));
  }
  if (!excerpt) return "not yet";

  // Final, unlike the two above: no key or nothing usable does not change a minute later.
  const answer = await options.title(
    markUntrusted(excerpt, "conversation opening"),
  );
  if (!answer) return "nothing to name it with";

  const title = oneLine(stripWrappingQuotes(answer), MAX_SUMMARY_GRAPHEMES);
  if (!title) return "nothing to name it with";

  return await options.database.transaction<Attempt>(
    async (transaction) => {
      // Conditional, not check-then-write: a second replica changes no rows and announces nothing.
      const applied = await transaction
        .update(channels)
        .set({ summary: title, summaryAt: new Date(), updatedAt: new Date() })
        .where(and(live, eq(sharedChannel, existing.shared), sameSource))
        .returning({ id: channels.id });
      if (applied.length === 0) {
        // Deleted or already named is final. A changed mapping needs a fresh read.
        const [pending] = await transaction
          .select({ id: channels.id })
          .from(channels)
          .where(live);
        return pending ? "not yet" : "nothing to name it with";
      }

      const members = await transaction
        .select({ userId: channelMemberships.userId })
        .from(channelMemberships)
        .where(eq(channelMemberships.channelId, channelId));

      // Announced inside the transaction, so it is delivered on commit and a write that rolls back
      // is never announced — the rule every other writer in this area follows.
      const event: ChannelActivityEvent = {
        channelId,
        memberIds: members.map((member) => member.userId),
        lastMessage: null,
        lastMessageAt: null,
        lastMessageAgentId: null,
        summary: title,
      };
      await transaction.execute(
        sql`select pg_notify(${CHANNEL_ACTIVITY_TOPIC}, ${JSON.stringify(event)})`,
      );
      return "written";
    },
    { isolationLevel: "read committed" },
  );
}

/* The opening exchange only: a conversation that wandered is still filed under what it opened for. */
async function openingOf(
  transcript: ThreadTranscript,
  owner: { threadId: string; userId: string },
): Promise<string | null> {
  const history = await historyOrEmpty(
    () => transcript.getThreadMessages(owner),
    { messages: [] },
  );
  const question = history.messages.findIndex(
    (message) => message.role === "user" && textOf(message.content),
  );
  if (question < 0) return null;
  const answer = history.messages.find(
    (message, index) => index > question && message.role === "assistant",
  );

  const rawAsked = textOf(history.messages[question].content);
  // A channel a routine opened has the firing frame wrapped around its first message, not a
  // person's words. Unwrapped before it can become the title, same as the transcript unwraps it
  // before it can become what a person reads — and a responsibility's or follow-up's instruction
  // inside that frame is another envelope around the model, so it is unwrapped one layer further.
  const firing = readFiring(rawAsked);
  const asked =
    firing === null
      ? rawAsked
      : readResponsibilityTurn(firing)?.instruction ||
        readWakeUpTurn(firing)?.reason ||
        firing;
  const replied = answer ? textOf(answer.content) : "";

  return oneLine(
    replied ? `Asked: ${asked}\nAnswered: ${replied}` : `Asked: ${asked}`,
    MAX_EXCERPT_GRAPHEMES,
  );
}

/* `content` is a string or an array of parts; anything else is no text, not `[object Object]`. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) =>
      part && typeof part === "object" && "text" in part
        ? String((part as { text?: unknown }).text ?? "")
        : "",
    )
    .join(" ")
    .trim();
}

/* Only a matched pair wrapping the whole answer: a title containing a quote keeps it. */
function stripWrappingQuotes(text: string): string {
  const trimmed = text.trim();
  const pairs: [string, string][] = [
    ['"', '"'],
    ["'", "'"],
    ["\u201c", "\u201d"],
    ["\u00ab", "\u00bb"],
  ];
  for (const [open, close] of pairs) {
    if (
      trimmed.length > 1 &&
      trimmed.startsWith(open) &&
      trimmed.endsWith(close)
    ) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
}

/* Finished rows kept an hour, given-up rows a day. That day IS the backoff before a fresh offer. */
export async function forgetSettledSummaries(
  options: Pick<ChannelSummaryOptions, "queue" | "maxAttempts">,
): Promise<number> {
  return await options.queue.purge({
    kind: CHANNEL_SUMMARY_KIND,
    olderThanMs: 24 * 60 * 60 * 1_000,
    finishedOlderThanMs: 60 * 60 * 1_000,
    ...(options.maxAttempts === undefined
      ? {}
      : { maxAttempts: options.maxAttempts }),
  });
}
