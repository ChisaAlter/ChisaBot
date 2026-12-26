import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  mintRunAssertion,
  type RunAssertion,
  readRunAssertion,
} from "../src/agents/callback-token";
import {
  createHandoffDesk,
  HANDOFF_KIND,
  type HandoffCaps,
} from "../src/agents/handoff";
import {
  bindHandoffExecution,
  coordinationSourceRun,
  handoffDeliveryRunAssertion,
  refreshApprovedHandoffRun,
  signHandoffDeliveryRun,
} from "../src/agents/handoff-signing";
import {
  authoriseCoordinationRun,
  HANDED_OVER,
  HANDOFF_TOOL,
  handoffTool,
  readCoordinationHandoffClaim,
} from "../src/agents/handoff-tool";
import {
  configureBotLifecycle,
  createBotLifecycleStore,
} from "../src/agents/lifecycle";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentProfile } from "../src/agents/profile-types";
import {
  type ApprovalGate,
  ApprovalRefusedError,
  withApprovalContext,
} from "../src/approvals/types";
import type { AuditEventInput, AuditStore } from "../src/audit";
import { createPgliteDatabase, type Database } from "../src/db/client";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import { createWorkQueue } from "../src/work/queue";

const ENCRYPTION_KEY = "handoff-desk-and-signing-test-secret-key-32b";
const MIGRATIONS_DIR = resolve(
  fileURLToPath(new URL("../drizzle", import.meta.url)),
);

function makeProfile(id: string, name: string): AgentProfile {
  return {
    id,
    name,
    description: "",
    systemPrompt: "",
    model: "test/model",
    visibility: "public",
    hidden: false,
    deletedAt: null,
    createdByUserId: "user-1",
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  } as unknown as AgentProfile;
}

function makeMemoryAudit(): { store: AuditStore; events: AuditEventInput[] } {
  const events: AuditEventInput[] = [];
  const store = {
    insert: async (event: AuditEventInput) => {
      events.push(event);
    },
  } as unknown as AuditStore;
  return { store, events };
}

function makeProfilesStub(list: AgentProfile[]): AgentProfileStore {
  return {
    list: async () => list,
    getById: async (id: string) => list.find((item) => item.id === id) ?? null,
    getByIdForActor: async (id: string) =>
      list.find((item) => item.id === id) ?? null,
  } as unknown as AgentProfileStore;
}

describe("handoff-signing", () => {
  const baseRun: RunAssertion = {
    botId: "bot-target",
    actorId: "user-1",
    runId: "run-1",
    threadId: "thread-src",
    depth: 1,
    initiator: { kind: "person" },
    handoff: { key: "hop-1", owner: "replica-a" },
  };

  test("refreshApprovedHandoffRun re-mints matching handoff and rejects mismatched owner/bot", () => {
    const signed = mintRunAssertion(baseRun, ENCRYPTION_KEY);
    const refreshed = refreshApprovedHandoffRun(
      signed,
      "user-1",
      "bot-target",
      ENCRYPTION_KEY,
    );
    expect(refreshed).not.toBeNull();
    const parsed = readRunAssertion(refreshed, ENCRYPTION_KEY);
    expect(parsed).toEqual(baseRun);

    const directSigned = mintRunAssertion(
      { botId: "bot-target", actorId: "user-1", runId: "r", threadId: "t" },
      ENCRYPTION_KEY,
    );
    expect(
      refreshApprovedHandoffRun(
        directSigned,
        "user-1",
        "bot-target",
        ENCRYPTION_KEY,
      ),
    ).toBeNull();

    expect(() =>
      refreshApprovedHandoffRun(
        signed,
        "user-other",
        "bot-target",
        ENCRYPTION_KEY,
      ),
    ).toThrow(/does not belong/);
    expect(() =>
      refreshApprovedHandoffRun(
        signed,
        "user-1",
        "bot-other",
        ENCRYPTION_KEY,
      ),
    ).toThrow(/does not belong/);
  });

  test("bindHandoffExecution preserves sourceThreadId & executionRunId and validates bounds", () => {
    const bound = bindHandoffExecution(
      baseRun,
      {
        botId: "bot-target",
        actorId: "user-1",
        runId: "run-continuation",
        threadId: "thread-exec",
      },
      ENCRYPTION_KEY,
    );
    const decoded = readRunAssertion(bound, ENCRYPTION_KEY);
    expect(decoded?.threadId).toBe("thread-exec");
    expect(decoded?.runId).toBe("run-continuation");
    expect(decoded?.handoff?.sourceThreadId).toBe("thread-src");
    expect(decoded?.handoff?.executionRunId).toBe("run-1");

    // Re-binding a continuation preserves original sourceThreadId and executionRunId
    const rebound = bindHandoffExecution(
      decoded as RunAssertion,
      {
        botId: "bot-target",
        actorId: "user-1",
        runId: "run-continuation-2",
        threadId: "thread-exec",
      },
      ENCRYPTION_KEY,
    );
    const decoded2 = readRunAssertion(rebound, ENCRYPTION_KEY);
    expect(decoded2?.handoff?.sourceThreadId).toBe("thread-src");
    expect(decoded2?.handoff?.executionRunId).toBe("run-1");

    // coordinationSourceRun restores the originating thread
    expect(coordinationSourceRun(decoded as RunAssertion).threadId).toBe(
      "thread-src",
    );
    expect(
      coordinationSourceRun({
        botId: "bot-a",
        actorId: "user-1",
        runId: "r",
        threadId: "thread-direct",
      }).threadId,
    ).toBe("thread-direct");

    // Rejects non-handoff, mismatched bot/actor, or missing threadIds
    expect(() =>
      bindHandoffExecution(
        { botId: "bot-target", actorId: "user-1", runId: "r", threadId: "t" },
        { botId: "bot-target", actorId: "user-1", runId: "r2", threadId: "t2" },
        ENCRYPTION_KEY,
      ),
    ).toThrow(/does not match/);

    expect(() =>
      bindHandoffExecution(
        baseRun,
        { botId: "bot-wrong", actorId: "user-1", runId: "r2", threadId: "t2" },
        ENCRYPTION_KEY,
      ),
    ).toThrow(/does not match/);

    expect(() =>
      bindHandoffExecution(
        { ...baseRun, threadId: "" },
        { botId: "bot-target", actorId: "user-1", runId: "r2", threadId: "t2" },
        ENCRYPTION_KEY,
      ),
    ).toThrow(/missing its source or execution conversation/);

    expect(() =>
      bindHandoffExecution(
        baseRun,
        { botId: "bot-target", actorId: "user-1", runId: "r2", threadId: "" },
        ENCRYPTION_KEY,
      ),
    ).toThrow(/missing its source or execution conversation/);
  });

  test("handoffDeliveryRunAssertion and signHandoffDeliveryRun encode work, claim, and execution runId", () => {
    const work = {
      fromBotId: "bot-from",
      toBotId: "bot-to",
      actorId: "user-7",
      threadId: "thread-ask",
      runId: "run-ask",
      depth: 2,
      task: "check status",
      initiator: { kind: "workflow" as const, id: "wf-1" },
      execution: { threadId: "thread-scratch", runId: "exec-run-99" },
    };
    const claim = { key: "hop-k", owner: "pod-1" };
    const assertion = handoffDeliveryRunAssertion(work, "explicit-run", claim);
    expect(assertion).toEqual({
      botId: "bot-to",
      actorId: "user-7",
      runId: "explicit-run",
      threadId: "thread-ask",
      depth: 2,
      initiator: { kind: "workflow", id: "wf-1" },
      handoff: claim,
    });

    const signed = signHandoffDeliveryRun(work, ENCRYPTION_KEY, undefined, claim);
    const verified = readRunAssertion(signed, ENCRYPTION_KEY);
    expect(verified?.runId).toBe("exec-run-99");
    expect(verified?.botId).toBe("bot-to");
    expect(verified?.handoff).toEqual(claim);
  });
});

describe("handoff desk, tool, and coordination authority (PGlite)", () => {
  let tempRoot: string;
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let db: Database;

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-handoff-desk-"));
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
    await db.$client.unsafe(
      `INSERT INTO agents (id, name, type, configuration) VALUES ('bot-finance', 'Finance', 'built_in', '{}'::jsonb) ON CONFLICT (id) DO NOTHING`,
    );
  });

  beforeEach(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM bot_lifecycle");
    await db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_dsh_runs");
  });

  afterAll(async () => {
    configureBotLifecycle({ database: undefined as unknown as Database });
    await handle.close();
    rmSync(tempRoot, { recursive: true, force: true });
  });

  const actor = { id: "user-1", role: "user" as const };
  const botFrom = makeProfile("bot-from", "Planner");
  const botFinance = makeProfile("bot-finance", "Finance");
  const botOps = makeProfile("bot-ops", "Ops");
  const botSupport1 = makeProfile("bot-sup-1", "Helper");
  const botSupport2 = makeProfile("bot-sup-2", "Helper");

  function buildDesk(options?: {
    profiles?: AgentProfile[];
    caps?: HandoffCaps;
    mayAddress?: (from: string, to: string) => Promise<boolean>;
    actorFor?: (id: string) => Promise<typeof actor | null>;
  }) {
    const queue = createWorkQueue(db);
    const audit = makeMemoryAudit();
    const desk = createHandoffDesk({
      queue,
      profiles: makeProfilesStub(
        options?.profiles ?? [
          botFrom,
          botFinance,
          botOps,
          botSupport1,
          botSupport2,
        ],
      ),
      mayAddress: options?.mayAddress ?? (async () => true),
      actorFor: options?.actorFor ?? (async () => actor),
      auditStore: audit.store,
      caps: options?.caps ?? { maxDepth: 2, maxPerRun: 3 },
    });
    return { desk, queue, audit };
  }

  const fromRun: RunAssertion = {
    botId: "bot-from",
    actorId: "user-1",
    runId: "run-origin-1",
    threadId: "thread-origin-1",
    depth: 0,
    initiator: { kind: "person" },
  };

  test("queues valid handoff, prevents duplicate, and enforces refusal reasons with audit trail", async () => {
    const { desk, audit } = buildDesk({
      mayAddress: async (_from, to) => to !== "bot-ops",
    });

    // Valid offer
    const ok = await desk.send({
      from: fromRun,
      target: "Finance",
      envelope: { task: "Summarise Q3 variance", expecting: "bullet points" },
    });
    expect(ok).toEqual({ ok: true, to: "bot-finance", toName: "Finance" });
    expect(
      audit.events.some((e) => e.eventType === "agent.handoff_offered"),
    ).toBe(true);

    // Duplicate same run + target + task
    const dup = await desk.send({
      from: fromRun,
      target: "Finance",
      envelope: { task: "Summarise Q3 variance", expecting: "bullet points" },
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.refusal).toContain("already asked");

    // Depth cap
    const deep = await desk.send({
      from: { ...fromRun, depth: 2 },
      target: "Finance",
      envelope: { task: "too deep" },
    });
    expect(deep.ok).toBe(false);

    // No such bot
    const missing = await desk.send({
      from: fromRun,
      target: "GhostBot",
      envelope: { task: "ping" },
    });
    expect(missing.ok).toBe(false);

    // Ambiguous bot name
    const ambiguous = await desk.send({
      from: fromRun,
      target: "Helper",
      envelope: { task: "help" },
    });
    expect(ambiguous.ok).toBe(false);

    // Self handoff
    const selfRes = await desk.send({
      from: fromRun,
      target: "Planner",
      envelope: { task: "do it myself" },
    });
    expect(selfRes.ok).toBe(false);

    // Not granted
    const denied = await desk.send({
      from: fromRun,
      target: "Ops",
      envelope: { task: "restart" },
    });
    expect(denied.ok).toBe(false);

    // Unknown actor
    const { desk: noActorDesk } = buildDesk({ actorFor: async () => null });
    const noActor = await noActorDesk.send({
      from: fromRun,
      target: "Finance",
      envelope: { task: "x" },
    });
    expect(noActor.ok).toBe(false);

    // Paused target bot
    configureBotLifecycle({ database: db });
    const lifecycle = createBotLifecycleStore(db);
    await lifecycle.pause("user-1", "bot-finance");
    const paused = await desk.send({
      from: { ...fromRun, runId: "run-paused-check" },
      target: "Finance",
      envelope: { task: "new task while paused" },
    });
    expect(paused.ok).toBe(false);
    await lifecycle.resume("user-1", "bot-finance");
    configureBotLifecycle({ database: undefined as unknown as Database });

    const refusedReasons = audit.events
      .filter((e) => e.eventType === "agent.handoff_refused")
      .map((e) => (e.payload as { reason?: string }).reason);
    expect(refusedReasons).toEqual(
      expect.arrayContaining([
        "duplicate",
        "depth_cap",
        "no_such_bot",
        "ambiguous_bot",
        "self",
        "not_granted",
        "paused",
      ]),
    );
  });

  test("enforces atomic fanout_cap across concurrent sends in one run", async () => {
    const bots = [
      botFrom,
      makeProfile("bot-1", "Worker1"),
      makeProfile("bot-2", "Worker2"),
      makeProfile("bot-3", "Worker3"),
      makeProfile("bot-4", "Worker4"),
      makeProfile("bot-5", "Worker5"),
    ];
    const { desk } = buildDesk({
      profiles: bots,
      caps: { maxDepth: 2, maxPerRun: 2 },
    });

    const results = await Promise.all(
      ["Worker1", "Worker2", "Worker3", "Worker4", "Worker5"].map(
        (target, idx) =>
          desk.send({
            from: { ...fromRun, runId: "run-fanout-atomic" },
            target,
            envelope: { task: `parallel task ${idx}` },
          }),
      ),
    );
    const accepted = results.filter((r) => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(accepted).toHaveLength(2);
    expect(refused).toHaveLength(3);
  });

  test("handoffTool omits tool under caps and honors approvalGate & privateShare", async () => {
    const { desk } = buildDesk();
    expect(
      handoffTool({
        desk,
        from: fromRun,
        hasSomebodyToAsk: false,
        maxDepth: 2,
        maxPerRun: 2,
      }),
    ).toBeNull();
    expect(
      handoffTool({
        desk,
        from: fromRun,
        hasSomebodyToAsk: true,
        maxDepth: 0,
        maxPerRun: 2,
      }),
    ).toBeNull();
    expect(
      handoffTool({
        desk,
        from: fromRun,
        hasSomebodyToAsk: true,
        maxDepth: 2,
        maxPerRun: 0,
      }),
    ).toBeNull();
    expect(
      handoffTool({
        desk,
        from: { ...fromRun, depth: 2 },
        hasSomebodyToAsk: true,
        maxDepth: 2,
        maxPerRun: 2,
      }),
    ).toBeNull();

    // Success & refusal markers
    const plainTool = handoffTool({
      desk,
      from: { ...fromRun, runId: "run-tool-1" },
      hasSomebodyToAsk: true,
      maxDepth: 2,
      maxPerRun: 2,
    });
    expect(plainTool?.name).toBe(HANDOFF_TOOL);
    const okOut = await plainTool?.execute({
      bot: "Finance",
      task: "Audit invoice",
    });
    expect(String(okOut)).toContain(HANDED_OVER);

    const badOut = await plainTool?.execute({
      bot: "MissingBot",
      task: "Audit invoice",
    });
    expect(String(badOut)).toContain('no Bot called "MissingBot"');

    // Approval gate refusal returns refusal sentence and replay returns cached output
    let seenGateArgs: Record<string, unknown> | undefined;
    const refusingGate: ApprovalGate = async (input) => {
      seenGateArgs = input.args as Record<string, unknown> | undefined;
      throw new ApprovalRefusedError("user denied delegation");
    };
    const gatedTool = handoffTool({
      desk,
      from: { ...fromRun, runId: "run-tool-gated" },
      hasSomebodyToAsk: true,
      maxDepth: 2,
      maxPerRun: 2,
      approvalGate: refusingGate,
    });
    const refusedOut = await withApprovalContext(
      {
        runId: "run-tool-gated",
        threadId: "thread-origin-1",
        toolCallId: "tc-1",
        toolName: HANDOFF_TOOL,
        args: { bot: "Finance", task: "Wire transfer" },
        messages: [],
        state: {},
        context: [],
        forwardedProps: {},
      },
      () => {
        if (!gatedTool) throw new Error("expected gatedTool");
        return gatedTool.execute({ bot: "Finance", task: "Wire transfer" });
      },
    );
    expect(String(refusedOut)).toBe(
      "That handoff was not sent: user denied delegation",
    );
    expect(seenGateArgs?.bot).toBe("Finance");

    const replayTool = handoffTool({
      desk,
      from: { ...fromRun, runId: "run-tool-replay" },
      hasSomebodyToAsk: true,
      maxDepth: 2,
      maxPerRun: 2,
      approvalGate: async () => ({
        replay: "replayed-handoff-result",
        complete: async () => {},
      }),
    });
    const replayedOut = await replayTool?.execute({
      bot: "Finance",
      task: "Wire transfer",
    });
    expect(replayedOut).toBe("replayed-handoff-result");

    // Private share gate hold stops desk.send and returns waiting message
    let deskCalled = false;
    const heldTool = handoffTool({
      desk: {
        send: async () => {
          deskCalled = true;
          return { ok: true, to: "bot-finance", toName: "Finance" };
        },
      },
      from: { ...fromRun, runId: "run-tool-private" },
      hasSomebodyToAsk: true,
      maxDepth: 2,
      maxPerRun: 2,
      privateShare: {
        audienceFor: async () => ({
          kind: "handoff",
          id: "user-2",
          label: "Bob",
          recipientUserIds: ["user-2"],
        }),
        check: async () => ({
          status: "denied",
          message: "Contains private salary detail",
        }),
      },
    });
    const heldOut = await heldTool?.execute({
      bot: "Finance",
      task: "Share Alice salary",
    });
    expect(deskCalled).toBe(false);
    expect(String(heldOut)).toBe(
      "That handoff was not sent: Contains private salary detail",
    );
  });

  test("readCoordinationHandoffClaim validates live leases and durable approval continuations", async () => {
    const queue = createWorkQueue(db);
    const workPayload = {
      fromBotId: "bot-from",
      toBotId: "bot-finance",
      actorId: "user-1",
      threadId: "thread-src",
      runId: "run-src",
      depth: 1,
      task: "compute",
      execution: { threadId: "thread-exec-1", runId: "exec-run-1" },
      initiator: { kind: "person" as const },
    };
    await queue.offer({
      kind: HANDOFF_KIND,
      key: "hop-lease-1",
      payload: workPayload,
    });
    await queue.claim({
      kind: HANDOFF_KIND,
      owner: "replica-1",
      leaseMs: 60_000,
    });

    const activeClaim = await readCoordinationHandoffClaim(db, {
      key: "hop-lease-1",
      owner: "replica-1",
    });
    expect(activeClaim?.active).toBe(true);
    expect(activeClaim?.work.toBotId).toBe("bot-finance");

    // Wrong owner returns null when no continuation run matches
    const wrongOwner = await readCoordinationHandoffClaim(db, {
      key: "hop-lease-1",
      owner: "replica-2",
    });
    expect(wrongOwner).toBeNull();

    // Expire lease in DB: rejected without active durable run, allowed with active continuation run
    await db.$client.unsafe(
      `UPDATE work_items SET lease_until = now() - interval '10 seconds' WHERE key = 'hop-lease-1'`,
    );
    const expiredNoCont = await readCoordinationHandoffClaim(db, {
      key: "hop-lease-1",
      owner: "replica-1",
    });
    expect(expiredNoCont).toBeNull();

    await db.$client.unsafe(
      `INSERT INTO chisabot_dsh_runs
         (run_id, owner_user_id, thread_id, bot_id, session_id, binding_revision, generation, baseline, status, input, stop_requested)
       VALUES ($1, $2, $3, $4, 'sess-1', 1, 'gen-1', 0, 'observing', '{}'::jsonb, false)`,
      ["exec-run-1", "user-1", "thread-exec-1", "bot-finance"],
    );
    const resumed = await readCoordinationHandoffClaim(
      db,
      { key: "hop-lease-1", owner: "replica-1", executionRunId: "exec-run-1" },
      {
        botId: "bot-finance",
        actorId: "user-1",
        runId: "approval-cont-run",
        threadId: "thread-exec-1",
        depth: 1,
      },
    );
    expect(resumed?.active).toBe(true);

    // Stop requested blocks continuation
    await db.$client.unsafe(
      `UPDATE chisabot_dsh_runs SET stop_requested = true WHERE run_id = 'exec-run-1'`,
    );
    const stopped = await readCoordinationHandoffClaim(
      db,
      { key: "hop-lease-1", owner: "replica-1", executionRunId: "exec-run-1" },
      {
        botId: "bot-finance",
        actorId: "user-1",
        runId: "approval-cont-run",
        threadId: "thread-exec-1",
        depth: 1,
      },
    );
    expect(stopped).toBeNull();
  });

  test("authoriseCoordinationRun enforces direct vs delegated scope and initiator parity", async () => {
    const delegatedWork = {
      fromBotId: "bot-from",
      toBotId: "bot-finance",
      actorId: "user-1",
      threadId: "thread-src",
      runId: "run-src",
      depth: 1,
      task: "verify",
      initiator: { kind: "workflow" as const, id: "wf-9" },
    };

    const authority = {
      canUseBot: async (run: RunAssertion) => run.actorId === "user-1",
      sourceThread: async (run: RunAssertion) =>
        run.threadId === "thread-src" ? { botId: "bot-from" } : null,
      delegationFor: async () => ({
        work: delegatedWork,
        owner: "replica-1",
        active: true,
      }),
    };

    // Direct run: allowed at depth 0 for thread's own bot, rejected at depth > 0 or wrong bot
    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-from",
          actorId: "user-1",
          runId: "r-1",
          threadId: "thread-src",
          depth: 0,
        },
        authority,
      ),
    ).toBe(true);

    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-from",
          actorId: "user-1",
          runId: "r-1",
          threadId: "thread-src",
          depth: 1,
        },
        authority,
      ),
    ).toBe(false);

    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-finance",
          actorId: "user-1",
          runId: "r-1",
          threadId: "thread-src",
          depth: 0,
        },
        authority,
      ),
    ).toBe(false);

    // Delegated run with bound sourceThreadId matches
    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-finance",
          actorId: "user-1",
          runId: "r-exec",
          threadId: "thread-scratch",
          depth: 1,
          initiator: { kind: "workflow", id: "wf-9" },
          handoff: {
            key: "hop-1",
            owner: "replica-1",
            sourceThreadId: "thread-src",
          },
        },
        authority,
      ),
    ).toBe(true);

    // Initiator id mismatch rejected
    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-finance",
          actorId: "user-1",
          runId: "r-exec",
          threadId: "thread-scratch",
          depth: 1,
          initiator: { kind: "workflow", id: "wf-other" },
          handoff: {
            key: "hop-1",
            owner: "replica-1",
            sourceThreadId: "thread-src",
          },
        },
        authority,
      ),
    ).toBe(false);

    // Depth mismatch rejected
    expect(
      await authoriseCoordinationRun(
        {
          botId: "bot-finance",
          actorId: "user-1",
          runId: "r-exec",
          threadId: "thread-scratch",
          depth: 2,
          initiator: { kind: "workflow", id: "wf-9" },
          handoff: {
            key: "hop-1",
            owner: "replica-1",
            sourceThreadId: "thread-src",
          },
        },
        authority,
      ),
    ).toBe(false);
  });
});
