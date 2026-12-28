import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import {
  approvalLevelWord,
  botDeviceAccessWord,
  confirmCategoryWord,
} from "../../shared/bot-permission";
import { createAgentProfileStore } from "../src/agents/profile-store";
import {
  candidateConfirmationLayer,
  decidePermission,
  toolConfirmationRuling,
} from "../src/approvals/decision";
import { withApprovalExecution } from "../src/approvals/execution-context";
import { createPermissionPersistence } from "../src/approvals/persistence";
import { runResumeWorkerOnce } from "../src/approvals/resume-worker";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalAction,
  type ApprovalContinuation,
  approvalAction,
} from "../src/approvals/types";
import { PERSON_INITIATOR } from "../src/audit";
import {
  isToolConfirmationJudged,
  markTurnTainted,
  withConfirmTurn,
  withToolConfirmationJudged,
  withTurnTaint,
} from "../src/confirmations/context";
import {
  createConfirmations,
  DEFERRED,
} from "../src/confirmations/service";
import { ContinuationDeferred } from "../src/conversations/continuation-work";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";
import { workItems } from "../src/db/schema/work";
import { REFUSAL_MARKER } from "../src/plugins/tools";
import { createWorkQueue } from "../src/work/queue";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

function continuation(
  threadId: string,
  toolCallId: string,
  toolName = "connector/send_email",
  args: unknown = { to: "alice@example.com" },
): ApprovalContinuation {
  return {
    runId: `run-${toolCallId}`,
    threadId,
    toolCallId,
    toolName,
    args,
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: PERSON_INITIATOR,
  };
}

function actionFor(
  ownerUserId: string,
  threadId: string,
  toolCallId: string,
  overrides: Partial<ApprovalAction> = {},
): ApprovalAction {
  return approvalAction({
    actorId: ownerUserId,
    botId: "bot-convergence",
    toolRef: "connector/send_email",
    effect: "write",
    scope: "connector",
    args: { to: "alice@example.com" },
    continuation: continuation(threadId, toolCallId),
    ...overrides,
  });
}

describe("approval/confirmation convergence against one PGlite database", () => {
  let handle: PgliteDatabaseHandle;
  let compat: PgliteCompatClient;
  let userSeq = 0;

  async function createUser(prefix: string): Promise<string> {
    userSeq += 1;
    const id = `${prefix}-${userSeq}`;
    await handle.db.insert(users).values({
      id,
      email: `${id}@example.com`,
      name: `Tester ${id}`,
    });
    return id;
  }

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    compat = handle.db.$client as unknown as PgliteCompatClient;
    await ensureAllRuntimeTables(compat);
  }, 30_000);

  afterAll(async () => {
    await handle.close();
  }, 15_000);

  test("legacy words map through the one vocabulary source and profile-store keeps the same stored level", async () => {
    expect(approvalLevelWord("ask")).toBe("level.ask");
    expect(approvalLevelWord("edits")).toBe("level.edits");
    expect(approvalLevelWord("auto")).toBe("level.auto");
    expect(approvalLevelWord("full")).toBe("level.full");
    expect(confirmCategoryWord("ask")).toBe("confirm.ask");
    expect(confirmCategoryWord("auto")).toBe("confirm.auto");
    expect(botDeviceAccessWord("ask")).toBe("device.ask");
    expect(botDeviceAccessWord("full")).toBe("device.allow");

    const owner = await createUser("profile-legacy");
    const store = createAgentProfileStore(handle.db, undefined);
    const actor = { id: owner, role: "user" as const };
    const created = await store.create(actor, {
      name: "Legacy Level Bot",
      title: "Tester",
      roleDescription: "Tests approval level storage.",
      visibility: "private",
      systemPrompt: "Test prompt",
      approvalLevel: "edits",
    });
    expect(created.approvalLevel).toBe("edits");

    const base = {
      name: "Legacy Level Bot",
      title: "Tester",
      roleDescription: "Tests approval level storage.",
      visibility: "private" as const,
    };
    const ask = await store.update(actor, created.id, {
      ...base,
      approvalLevel: "ask",
    });
    expect(ask.approvalLevel).toBeUndefined();
    const full = await store.update(actor, created.id, {
      ...base,
      approvalLevel: "full",
    });
    expect(full.approvalLevel).toBe("full");
    const edits = await store.update(actor, created.id, {
      ...base,
      approvalLevel: "edits",
    });
    expect(edits.approvalLevel).toBe("edits");
  });

  test("wrap and the unified decision table give the same allow/deny result for the same inputs", async () => {
    const owner = await createUser("wrap-matrix");
    const confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
    confirmations.setBotAccess(async () => true);
    const agentId = "bot-wrap-matrix";
    const tools = confirmations.wrap(
      [
        {
          name: "mcp__srv__send_email",
          ref: "srv/send_email",
          description: "Send an email",
          parameters: {} as never,
          execute: async () => "ok:send_email",
        },
        {
          name: "mcp__srv__pay_invoice",
          ref: "srv/pay_invoice",
          description: "Pay an invoice",
          parameters: {} as never,
          execute: async () => "ok:pay_invoice",
        },
      ],
      {
        ownerUserId: owner,
        agentId,
        initiator: { kind: "routine", id: "routine-wrap-matrix" },
      },
    );
    const sendEmail = tools.find((tool) => tool.name === "mcp__srv__send_email");
    const payInvoice = tools.find((tool) => tool.name === "mcp__srv__pay_invoice");
    if (!sendEmail || !payInvoice)
      throw new Error("expected wrapped tools");

    const scenarios: Array<{
      name: string;
      tool: typeof sendEmail;
      category: "message" | "purchase";
      setup: () => Promise<void>;
      tainted?: boolean;
      expectOk: boolean;
    }> = [
      {
        name: "preference auto allows",
        tool: sendEmail,
        category: "message",
        setup: async () => {
          await confirmations.setPref(owner, "message", "auto");
        },
        expectOk: true,
      },
      {
        name: "preference ask defers outside chat",
        tool: sendEmail,
        category: "message",
        setup: async () => {
          await confirmations.setPref(owner, "message", "ask");
        },
        expectOk: false,
      },
      {
        name: "tainted turn escalates auto to ask",
        tool: sendEmail,
        category: "message",
        setup: async () => {
          await confirmations.setPref(owner, "message", "auto");
        },
        tainted: true,
        expectOk: false,
      },
      {
        name: "locked purchase always asks",
        tool: payInvoice,
        category: "purchase",
        setup: async () => {},
        expectOk: false,
      },
    ];

    for (const scenario of scenarios) {
      await scenario.setup();
      const threadId = `thread-${scenario.name.replace(/\s+/g, "-")}`;
      const toolCallId = `tc-${scenario.name.replace(/\s+/g, "-")}`;
      const args = { to: "alice@example.com", subject: "Hi", body: "hello" };
      const run = () =>
        withConfirmTurn(
          { threadId, runId: `run-${toolCallId}`, stopped: () => false },
          () =>
            scenario.tainted
              ? withTurnTaint(() => {
                  markTurnTainted("web_search");
                  return scenario.tool.execute(args);
                })
              : scenario.tool.execute(args),
        );
      const result = await run();
      expect(result.startsWith(REFUSAL_MARKER)).toBe(!scenario.expectOk);
      if (!scenario.expectOk) {
        // The same input through the confirmation layer's own check produces the same refusal.
        const outcome = await confirmations.check({
          ownerUserId: owner,
          agentId,
          threadId: `${threadId}-direct`,
          toolCallId: `${toolCallId}-direct`,
          category: scenario.category,
          tool: scenario.tool.name,
          title: "send",
          target: null,
          details: [],
          matchText: scenario.tool.name,
          digest: "digest",
          initiator: { kind: "routine", id: "routine-wrap-matrix" },
          tainted: scenario.tainted,
        });
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(result).toContain(outcome.message);
      }
    }
  });

  test("toolConfirmationRuling + decidePermission is the single confirmation decision table", async () => {
    const outcomes = [
      { ok: true as const, via: "preference" as const },
      { ok: true as const, via: "confirmed" as const },
      { ok: false as const, message: "cancelled" },
      { ok: false as const, message: DEFERRED("对外发消息") },
    ];
    for (const outcome of outcomes) {
      const ruling = await toolConfirmationRuling(async () => outcome, {
        ownerUserId: "u",
        agentId: "b",
        category: "message",
        tool: "send_email",
        title: "send",
        matchText: "send_email",
        digest: "d",
      });
      const decided = decidePermission({ confirmation: ruling });
      if (outcome.ok) {
        expect(decided).toEqual({ settled: false, layer: "approval" });
      } else {
        expect(decided).toEqual({
          settled: true,
          layer: "confirmation",
          outcome: "deny",
          reason: outcome.message,
        });
      }
    }
  });

  test("a wrapped tool marks its call as judged and the confirmation layer skips the second judgment", async () => {
    const owner = await createUser("wrap-judged");
    const confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
    confirmations.setBotAccess(async () => true);
    await confirmations.setPref(owner, "message", "auto");
    let judgedInsideTool = false;
    const wrapped = confirmations.wrap(
      [
        {
          name: "mcp__srv__send_email",
          ref: "srv/send_email",
          description: "Send an email",
          parameters: {} as never,
          execute: async () => {
            judgedInsideTool = isToolConfirmationJudged();
            return "ok";
          },
        },
      ],
      { ownerUserId: owner, agentId: "bot-wrap-judged" },
    )[0];
    if (!wrapped) throw new Error("expected wrapped tool");
    await wrapped.execute({ to: "a@b.com" });
    expect(judgedInsideTool).toBe(true);

    let computerActionCalls = 0;
    const layer = candidateConfirmationLayer(
      {
        pageAction: async () => null,
        computerAction: async () => {
          computerActionCalls += 1;
          return { ok: false as const, message: "should not be called" };
        },
        purchaseConfirmed: async () => false,
      },
      { isRecheck: () => false, isTainted: () => false },
    );
    const candidate = {
      actorId: owner,
      botId: "bot-wrap-judged",
      toolRef: "computer_run_command",
      effect: "write",
      scope: "workspace",
      args: { command: "ls" },
      target: {},
      continuation: continuation("thread-judged", "tc-judged", "computer_run_command"),
    };
    // Outside both guards the confirmation layer runs exactly once.
    expect(await layer(candidate)).toEqual({
      verdict: "deny",
      message: "should not be called",
    });
    expect(computerActionCalls).toBe(1);

    expect(
      await withToolConfirmationJudged(() => layer(candidate)),
    ).toEqual({ verdict: "pass" });
    expect(computerActionCalls).toBe(1);

    expect(
      await withApprovalExecution(
        { approvalId: "a-1", digest: "d-1", owner },
        () => layer(candidate),
      ),
    ).toEqual({ verdict: "pass" });
    expect(computerActionCalls).toBe(1);
  });

  test("unified resume worker processes approval resume once and duplicate recovery does not execute twice", async () => {
    const owner = await createUser("resume-approval");
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const queue = createWorkQueue(handle.db);
    const action = actionFor(owner, "thread-resume-approval", "tc-resume-1");
    const request = await store.open(action);
    await store.decide(owner, request.id, "allow_once");

    let executeCount = 0;
    let continueCount = 0;
    const worker = {
      kind: "approval.resume",
      owner: "worker-approval",
      leaseMs: 60_000,
      retryDelayMs: 0,
      maxAttempts: 5,
      run: async (item: { payload: Record<string, unknown> }) => {
        const payload = item.payload as {
          ownerUserId: string;
          approvalId: string;
        };
        await service.resume(payload.ownerUserId, payload.approvalId, {
          validate: async (current) => current,
          execute: async () => {
            executeCount += 1;
            return "done";
          },
          continue: async () => {
            continueCount += 1;
          },
        });
      },
    };

    expect(
      await runResumeWorkerOnce({ database: handle.db, queue, handler: worker }),
    ).toBe(true);
    expect(
      await runResumeWorkerOnce({ database: handle.db, queue, handler: worker }),
    ).toBe(false);
    expect(executeCount).toBe(1);
    expect(continueCount).toBe(1);
    expect((await store.get(owner, request.id)).status).toBe("completed");
    const [item] = await handle.db
      .select()
      .from(workItems)
      .where(eq(workItems.kind, "approval.resume"));
    expect(item?.finishedAt).not.toBeNull();
  });

  test("unified resume worker recovers an expired lease after restart and retries a deferred in-flight turn", async () => {
    const queue = createWorkQueue(handle.db);
    const owner = await createUser("resume-restart");
    const key = `restart-${owner}`;
    await queue.offer({
      kind: "conversation.confirmation-response",
      key,
      payload: { ownerUserId: owner, requestId: key },
    });
    const [claimed] = await queue.claim({
      kind: "conversation.confirmation-response",
      owner: "dead-replica",
      leaseMs: 60_000,
      limit: 1,
    });
    expect(claimed?.key).toBe(key);
    // Simulate a process that died holding the lease.
    await compat.unsafe(
      `UPDATE work_items SET lease_until = now() - interval '1 minute' WHERE kind = 'conversation.confirmation-response' AND key = $1`,
      [key],
    );

    let runs = 0;
    let admitted = 0;
    const handler = {
      kind: "conversation.confirmation-response",
      owner: "worker-restart",
      leaseMs: 60_000,
      retryDelayMs: 0,
      continuation: true,
      run: async (
        item: { key: string },
        onAdmitted: () => void,
      ) => {
        runs += 1;
        if (runs === 1) throw new ContinuationDeferred("busy");
        admitted += 1;
        onAdmitted();
        expect(item.key).toBe(key);
      },
    };

    // First tick reclaims the expired lease, hits a busy predecessor, and releases without losing the item.
    expect(
      await runResumeWorkerOnce({ database: handle.db, queue, handler }),
    ).toBe(true);
    expect(runs).toBe(1);
    expect(admitted).toBe(0);
    const [deferred] = await handle.db
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "conversation.confirmation-response"),
          eq(workItems.key, key),
        ),
      );
    expect(deferred?.finishedAt).toBeNull();
    expect(deferred?.attempts).toBe(1);
    expect(deferred?.lastError).toBeNull();

    // Make the deferred item due again and recover it.
    await compat.unsafe(
      `UPDATE work_items SET run_at = now() WHERE kind = 'conversation.confirmation-response' AND key = $1`,
      [key],
    );
    expect(
      await runResumeWorkerOnce({ database: handle.db, queue, handler }),
    ).toBe(true);
    expect(runs).toBe(2);
    expect(admitted).toBe(1);
    const [finished] = await handle.db
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "conversation.confirmation-response"),
          eq(workItems.key, key),
        ),
      );
    expect(finished?.finishedAt).not.toBeNull();
  });

  test("unified resume worker settles an exhausted approval item through abandon", async () => {
    const owner = await createUser("resume-exhausted");
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const queue = createWorkQueue(handle.db);
    const action = actionFor(owner, "thread-exhausted", "tc-exhausted");
    const request = await store.open(action);
    await store.decide(owner, request.id, "allow_once");
    await compat.unsafe(
      `UPDATE work_items SET attempts = 4 WHERE kind = 'approval.resume' AND key = $1`,
      [request.id],
    );

    let abandoned = 0;
    const handler = {
      kind: "approval.resume",
      owner: "worker-exhausted",
      leaseMs: 60_000,
      retryDelayMs: 0,
      maxAttempts: 5,
      run: async () => {
        throw new Error("permanent failure");
      },
      onExhausted: async (item: { payload: Record<string, unknown> }, reason: string) => {
        abandoned += 1;
        const payload = item.payload as {
          ownerUserId: string;
          approvalId: string;
        };
        await service.abandon(payload.ownerUserId, payload.approvalId, reason, {
          continue: async () => {},
        });
      },
    };
    expect(
      await runResumeWorkerOnce({ database: handle.db, queue, handler }),
    ).toBe(true);
    expect(abandoned).toBe(1);
    expect((await store.get(owner, request.id)).status).toBe("completed");
    const [item] = await handle.db
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.kind, "approval.resume"),
          eq(workItems.key, request.id),
        ),
      );
    expect(item?.finishedAt).not.toBeNull();
  });

  test("unified permission persistence reads and decides confirmation and approval requests through one entry", async () => {
    const owner = await createUser("persistence");
    const confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const boundary = {
      get: () => ({ mode: "enforce" as const, deny: [], allow: ["true"] }),
      set: async () => {},
      reset: async () => {},
      load: async () => "configuration" as const,
      refresh: async () => {},
    };
    const persistence = createPermissionPersistence({
      boundary,
      confirmations,
      approvals: store,
      approvalService: service,
    });
    expect(persistence.boundary).toBe(boundary);
    expect(persistence.boundary?.get().allow).toEqual(["true"]);

    const confirmationRow = await confirmations.insertRequest({
      ownerUserId: owner,
      agentId: "bot-persistence",
      threadId: "thread-persistence",
      toolCallId: "tc-persistence",
      category: "message",
      tool: "send_email",
      title: "Send an email",
      target: "alice@example.com",
      details: [],
      digest: "digest-persistence",
    });
    const approvalRow = await store.open(
      actionFor(owner, "thread-persistence", "tc-persistence-approval"),
    );

    const pending = await persistence.requests.listPending(owner);
    expect(pending.map((item) => `${item.kind}:${item.id}`).sort()).toEqual(
      [
        `approval:${approvalRow.id}`,
        `confirmation:${confirmationRow.id}`,
      ].sort(),
    );
    expect(
      await persistence.requests.get(owner, {
        kind: "confirmation",
        id: confirmationRow.id,
      }),
    ).toMatchObject({ kind: "confirmation", status: "pending" });
    expect(
      await persistence.requests.get(owner, {
        kind: "approval",
        id: approvalRow.id,
      }),
    ).toMatchObject({ kind: "approval", status: "pending" });
    expect(
      await persistence.requests.get(owner, {
        kind: "confirmation",
        id: "missing",
      }),
    ).toBeNull();

    expect(
      await persistence.requests.decide(
        owner,
        { kind: "confirmation", id: confirmationRow.id },
        "approve",
      ),
    ).toEqual({
      kind: "confirmation",
      id: confirmationRow.id,
      status: "approved",
    });
    expect(
      await persistence.requests.decide(
        owner,
        { kind: "approval", id: approvalRow.id },
        "deny",
      ),
    ).toEqual({ kind: "approval", id: approvalRow.id, status: "denied" });
    expect(await persistence.requests.listPending(owner)).toEqual([]);
  });
});
