/**
 * Wave 8 regression tests: the multi-agent delegation request lifecycle, the watch-item overflow
 * degradation, and the pending cleanup for hops whose Bot was deleted.
 *
 * Sources (competitor-watch R3-4.1 / R3-4.2 / R3-4.3, ideas only):
 *  - a relaying run must not hand the answered ask back to the Bot that just answered it;
 *  - a full watch list degrades the oldest quiet item into history rather than dropping the new one;
 *  - a hop addressed to a deleted Bot ends terminally with the asking side told, instead of being
 *    retried to its attempt cap for an answer that was never possible.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RunAssertion } from "../src/agents/callback-token";
import { createHandoffDesk, taskOverlap } from "../src/agents/handoff";
import { createHandoffIndex } from "../src/agents/handoff-index";
import {
  createHandoffRunner,
  type HandoffDelivery,
  type HandoffWork,
} from "../src/agents/handoff-runner";
import {
  BOT_GONE_REASON,
  configureBotLifecycle,
} from "../src/agents/lifecycle";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentProfile } from "../src/agents/profile-types";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createTaskCenterProactiveGate } from "../src/task-center/proactive-gate";
import { createWorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

function makeMemoryAudit(): { store: AuditStore; events: AuditEventInput[] } {
  const events: AuditEventInput[] = [];
  const store = {
    insert: async (event: AuditEventInput) => {
      events.push(event);
    },
  } as unknown as AuditStore;
  return { store, events };
}

function makeProfile(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    visibility: "public",
    hidden: false,
    deletedAt: null,
  } as unknown as AgentProfile;
}

function makeProfilesStub(list: AgentProfile[]): AgentProfileStore {
  return {
    list: async () => list,
    getById: async (id: string) => list.find((item) => item.id === id) ?? null,
  } as unknown as AgentProfileStore;
}

describe("wave8 delegation lifecycle, overflow degradation and pending cleanup (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-wave8-"));
    const dbDir = join(tempRoot, "pg");
    handle = await createPgliteDatabase(
      `pglite://${dbDir.replace(/\\/g, "/")}`,
      { migrationsDir: MIGRATIONS_DIR },
    );
    await ensureAllRuntimeTables(handle.db.$client);
    db = handle.db;
    await db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('user-1', 'user1@example.com', 'User 1') ON CONFLICT (id) DO NOTHING`,
    );
  });

  beforeEach(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM bot_lifecycle");
    await db.$client
      .unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_task_center_watch_items")
      .catch(() => {});
  });

  afterAll(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const actor = { id: "user-1", role: "user" as const };
  const botAsker = makeProfile("bot-asker", "Planner");
  const botWorker = makeProfile("bot-worker", "Ops");
  const botThird = makeProfile("bot-third", "Research");

  function buildDesk(index: ReturnType<typeof createHandoffIndex>) {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const desk = createHandoffDesk({
      queue,
      profiles: makeProfilesStub([botAsker, botWorker, botThird]),
      mayAddress: async () => true,
      actorFor: async () => actor,
      auditStore: audit.store,
      caps: { maxDepth: 6, maxPerRun: 3 },
      relayedTaskOf: index.relayedTaskOf,
    });
    return { desk, queue, audit };
  }

  test("taskOverlap scores shared wording high and unrelated tasks low", () => {
    expect(
      taskOverlap(
        "Check the deployment health of the production server",
        "Please check the deployment health of our production server now",
      ),
    ).toBeGreaterThanOrEqual(0.5);
    expect(
      taskOverlap("Check the deployment health", "Write a haiku about autumn leaves"),
    ).toBeLessThan(0.5);
    expect(taskOverlap("", "anything")).toBe(0);
  });

  test("a relaying run handing the answered ask back to the answering Bot is refused", async () => {
    const index = createHandoffIndex();
    const { desk, queue, audit } = buildDesk(index);
    // The forward hop A→B as the runner delivered it.
    index.remember("hop:f1", {
      fromBotId: "bot-asker",
      toBotId: "bot-worker",
      task: "Check the deployment health of the production server",
    });

    // The relaying run: it speaks for bot-asker, answering hop:f1.
    const relayRun: RunAssertion = {
      botId: "bot-asker",
      actorId: "user-1",
      runId: "run-relay-1",
      threadId: "thread-origin",
      depth: 1,
      initiator: { kind: "person" },
      handoff: { key: "relay:hop:f1", owner: "replica-a", chainDepth: 1, relayFor: "hop:f1" },
    };

    // Forwarding the same question back to the Bot that just answered it: refused.
    const forwarded = await desk.send({
      from: relayRun,
      target: "bot-worker",
      envelope: { task: "Please check the deployment health of the production server" },
    });
    expect(forwarded.ok).toBe(false);
    if (!forwarded.ok) {
      expect(forwarded.refusal).toContain("does not answer it");
    }
    expect(
      audit.events.some((event) => event.payload?.reason === "relay_forwarded"),
    ).toBe(true);

    // Genuinely new work to the same Bot is a legitimate hop, even for the same run.
    const fresh = await desk.send({
      from: relayRun,
      target: "bot-worker",
      envelope: { task: "While you are here, rotate the expired TLS certificate" },
    });
    expect(fresh.ok).toBe(true);

    // A different target with the answered task is not the loop this rule exists for.
    const other = await desk.send({
      from: relayRun,
      target: "bot-third",
      envelope: { task: "Please check the deployment health of the production server" },
    });
    expect(other.ok).toBe(true);

    // And a run that is not answering anything hands work on exactly as before.
    const plainRun: RunAssertion = {
      botId: "bot-asker",
      actorId: "user-1",
      runId: "run-plain-1",
      threadId: "thread-origin",
      depth: 0,
      initiator: { kind: "person" },
    };
    const plain = await desk.send({
      from: plainRun,
      target: "bot-worker",
      envelope: { task: "Please check the deployment health of the production server" },
    });
    expect(plain.ok).toBe(true);
    const rows = await db.$client.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM work_items WHERE kind='bot.message'",
    );
    expect(rows[0]?.count ?? 0).toBeGreaterThan(0);
    void queue;
  });

  test("the chain cap refuses coordination once the answer has passed through too many Bots", async () => {
    const index = createHandoffIndex();
    const { desk, audit } = buildDesk(index);
    const deepRun: RunAssertion = {
      botId: "bot-asker",
      actorId: "user-1",
      runId: "run-deep-1",
      threadId: "thread-origin",
      depth: 1,
      initiator: { kind: "person" },
      handoff: { key: "relay:hop:x", owner: "replica-a", chainDepth: 6, relayFor: "hop:x" },
    };
    const outcome = await desk.send({
      from: deepRun,
      target: "bot-third",
      envelope: { task: "Completely new work nobody has asked yet" },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.refusal).toContain("too many Bots");
    }
    expect(
      audit.events.some((event) => event.payload?.reason === "chain_cap"),
    ).toBe(true);

    // One below the cap still passes.
    const belowRun: RunAssertion = {
      ...deepRun,
      handoff: { key: "relay:hop:x", owner: "replica-a", chainDepth: 5, relayFor: "hop:x" },
    };
    const allowed = await desk.send({
      from: belowRun,
      target: "bot-third",
      envelope: { task: "Completely new work nobody has asked yet" },
    });
    expect(allowed.ok).toBe(true);
  });

  test("relay and notice hops carry chainDepth and relayFor into their assertions", async () => {
    // End-to-end through the runner: deliver a forward hop, and the relay it produces must carry
    // the chain markers the desk reads.
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const work: HandoffWork = {
      fromBotId: "bot-asker",
      toBotId: "bot-worker",
      actorId: "user-1",
      threadId: "thread-origin",
      runId: "run-origin",
      depth: 1,
      task: "Check the deployment health",
      chainDepth: 2,
    };
    await queue.offer({
      kind: "bot.message",
      key: "hop-chain-1",
      payload: work as unknown as Record<string, unknown>,
    });
    const captured: Record<string, unknown>[] = [];
    const delivery: HandoffDelivery = {
      deliver: async () => ({ answer: "All healthy." }),
    };
    const runner = createHandoffRunner({
      queue,
      delivery,
      owner: "replica-test",
      sign: (_work, _claim) => "signed",
      auditStore: audit.store,
    });
    const report = await runner.sweep();
    expect(report.delivered).toContain("bot-worker");
    const relays = await db.$client.unsafe<
      { key: string; payload: Record<string, unknown> }[]
    >("SELECT key, payload FROM work_items WHERE key LIKE 'relay:%'");
    expect(relays.length).toBe(1);
    expect(relays[0]?.payload.chainDepth).toBe(3);
    expect(relays[0]?.payload.relayFor).toBe("hop-chain-1");
    void captured;
  });

  test("watch item overflow demotes the oldest quiet item instead of refusing the new one", async () => {
    const gate = createTaskCenterProactiveGate(db);
    await gate.ensure();
    const owner = "user-1";
    // Fill the list to capacity with items whose age increases with their index: item-000 is the
    // stalest, item-099 the freshest.
    for (let i = 0; i < 100; i += 1) {
      const created = await gate.createWatchItem(owner, {
        title: `watch-${String(i).padStart(3, "0")}`,
        reason: "testing overflow",
      });
      // Age them deterministically: the lower the index, the longer since anything checked it.
      await db.$client.unsafe(
        "UPDATE chisabot_task_center_watch_items SET last_checked_at=$2, updated_at=$2 WHERE id=$1",
        [created.id, new Date(Date.now() - (200 - i) * 60_000).toISOString()],
      );
    }
    const before = await gate.listWatchItems(owner);
    expect(before.length).toBe(100);

    // The hundred-and-first used to be refused. Now it lands, and the stalest one steps aside.
    const added = await gate.createWatchItem(owner, {
      title: "the new signal that just looked worth watching",
      reason: "would previously have been refused outright",
    });
    expect(added.status).toBe("watching");

    const watching = await gate.listWatchItems(owner);
    expect(watching.length).toBe(100);
    expect(watching.some((item) => item.id === added.id)).toBe(true);
    expect(watching.some((item) => item.title === "watch-000")).toBe(false);
    // The freshest ninety-nine all survived; only the stalest one stepped aside.
    expect(watching.some((item) => item.title === "watch-099")).toBe(true);

    // The demoted item is still on record, never dropped: visible in the closed list.
    const everything = await gate.listWatchItems(owner, { includeClosed: true });
    const overflowed = everything.filter((item) => item.status === "overflowed");
    expect(overflowed.length).toBe(1);
    const demoted = overflowed[0];
    expect(demoted?.title).toBe("watch-000");
    expect(demoted?.nextCheckAt).toBeNull();
    if (!demoted) throw new Error("fixture: expected one overflowed item");

    // And it is one click from watching again: reopening makes room the same way.
    const reopened = await gate.reopenWatchItem(owner, demoted.id);
    expect(reopened.status).toBe("watching");
    const afterReopen = await gate.listWatchItems(owner);
    expect(afterReopen.length).toBe(100);
    expect(afterReopen.some((item) => item.id === demoted.id)).toBe(true);
    // Reopening pushed out the next-stalest, never the item that was just reopened.
    const closedAgain = await gate.listWatchItems(owner, { includeClosed: true });
    expect(
      closedAgain.filter((item) => item.status === "overflowed").length,
    ).toBe(1);
    expect(
      closedAgain.some(
        (item) => item.status === "overflowed" && item.id === demoted.id,
      ),
    ).toBe(false);

    // A decided item is not reopenable: resolved and dismissed stay closed.
    const decided = await gate.createWatchItem(owner, {
      title: "decided item",
      reason: "will be resolved",
    });
    await gate.resolveWatchItem(owner, decided.id, { outcome: "resolved" });
    await expect(gate.reopenWatchItem(owner, decided.id)).rejects.toThrow();
  });

  test("a hop addressed to a deleted Bot ends terminally with the asking side told", async () => {
    // The worker Bot existed when the hop was offered and is gone before delivery: the profiles row
    // says deleted (or is missing entirely, which is the purged case this also covers).
    configureBotLifecycle({ database: db });
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const work: HandoffWork = {
      fromBotId: "bot-asker",
      toBotId: "bot-never-existed",
      actorId: "user-1",
      threadId: "thread-origin",
      runId: "run-origin",
      depth: 1,
      task: "Check the deployment health",
    };
    await queue.offer({
      kind: "bot.message",
      key: "hop-deleted-1",
      payload: work as unknown as Record<string, unknown>,
    });
    let delivered = 0;
    const delivery: HandoffDelivery = {
      deliver: async () => {
        delivered += 1;
        return { answer: "should never happen" };
      },
    };
    const runner = createHandoffRunner({
      queue,
      delivery,
      owner: "replica-test",
      sign: () => "signed",
      auditStore: audit.store,
    });
    const report = await runner.sweep();

    // Never delivered, never retried: finished on the first sight of the deletion.
    expect(delivered).toBe(0);
    expect(report.delivered.length).toBe(0);
    expect(report.skipped.some((skip) => skip.reason === BOT_GONE_REASON)).toBe(
      true,
    );
    const rows = await db.$client.unsafe<
      { finished_at: string | null; attempts: number }[]
    >("SELECT finished_at, attempts FROM work_items WHERE key='hop-deleted-1'");
    expect(rows[0]?.finished_at).not.toBeNull();

    // And the asking side is told, once, through the same notice path every other terminal
    // failure uses — the person is not left waiting on an answer that can never come.
    const notices = await db.$client.unsafe<
      { key: string; payload: Record<string, unknown> }[]
    >("SELECT key, payload FROM work_items WHERE key LIKE 'notice:%'");
    expect(notices.length).toBe(1);
    expect(String(notices[0]?.payload.task ?? "")).toContain("never answered");
    expect(
      audit.events.some(
        (event) =>
          event.eventType === "agent.handoff_failed" &&
          event.payload?.reason === BOT_GONE_REASON,
      ),
    ).toBe(true);

    // A second sweep never re-delivers the settled hop: the only row it can still claim is the
    // notice itself — which is the asking side being told, exactly once, on its own delivery.
    const second = await runner.sweep();
    expect(
      second.skipped.every((skip) => skip.key.startsWith("notice:")),
    ).toBe(true);
    expect(second.delivered.length).toBe(0);
  });

  test("a relay or notice for a deleted asking Bot finishes silently without a further notice", async () => {
    configureBotLifecycle({ database: db });
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    // A notice hop whose target (the asking Bot) is itself gone: nothing can be said anywhere,
    // and — crucially — no notice about the notice is queued.
    const work: HandoffWork = {
      fromBotId: "bot-worker",
      toBotId: "bot-asker-gone",
      actorId: "user-1",
      threadId: "thread-origin",
      runId: "run-origin",
      depth: 1,
      answerIn: "thread-origin",
      task: "You asked bot-worker to help and it never answered",
    };
    await queue.offer({
      kind: "bot.message",
      key: "notice:hop-gone-asker",
      payload: work as unknown as Record<string, unknown>,
    });
    const runner = createHandoffRunner({
      queue,
      delivery: {
        deliver: async () => ({ answer: null }),
      },
      owner: "replica-test",
      sign: () => "signed",
      auditStore: audit.store,
    });
    const report = await runner.sweep();
    expect(report.skipped.some((skip) => skip.reason === BOT_GONE_REASON)).toBe(
      true,
    );
    // No new notice rows: a notice about a notice is the loop the answerIn marker exists to stop.
    const notices = await db.$client.unsafe<{ count: number }[]>(
      "SELECT count(*)::int AS count FROM work_items WHERE key LIKE 'notice:notice:%'",
    );
    expect(notices[0]?.count ?? 0).toBe(0);
  });
});
