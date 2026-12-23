import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { decideAction } from "../src/approvals/policy";
import { createApprovalRoutes } from "../src/approvals/routes";
import {
  createApprovalService,
  WITHDRAWN_SESSION_ALLOWS,
} from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import type {
  ApprovalCandidate,
  ApprovalContinuation,
  ApprovalSessionGrant,
} from "../src/approvals/types";
import type { AppVariables } from "../src/auth/guards";
import { createConfirmations } from "../src/confirmations/service";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  approvalRequests,
  approvalSessionGrants,
} from "../src/db/schema/approvals";
import { auditEvents, users } from "../src/db/schema/core";
import { workItems } from "../src/db/schema/work";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

function makeContinuation(
  threadId: string,
  toolCallId: string,
  runId = `run-${toolCallId}`,
): ApprovalContinuation {
  return {
    runId,
    threadId,
    toolCallId,
    toolName: "computer_write_file",
    args: { path: "/workspace/app.yaml" },
    messages: [],
    state: {},
    context: [],
    forwardedProps: {},
    initiator: { kind: "person" },
  };
}

function makeCandidate(
  ownerUserId: string,
  threadId: string,
  toolCallId: string,
  overrides: Partial<ApprovalCandidate> = {},
): ApprovalCandidate {
  return {
    actorId: ownerUserId,
    botId: "bot-1",
    toolRef: "computer_write_file",
    effect: "write",
    scope: "/workspace/app.yaml",
    args: { path: "/workspace/app.yaml", content: "port: 8080" },
    continuation: makeContinuation(threadId, toolCallId),
    ...overrides,
  };
}

describe("approval policy precedence with thread-scoped session grants", () => {
  const activeGrant: ApprovalSessionGrant = {
    id: "grant-1",
    ownerUserId: "u-1",
    threadId: "thread-a",
    botId: "bot-1",
    toolRef: "computer_write_file",
    effect: "write",
    scope: "/workspace/app.yaml",
    expiresAt: new Date(Date.now() + 60_000),
    revokedAt: null,
    createdAt: new Date(),
  };

  test("allows matching action in the same thread without a permanent rule", async () => {
    const outcome = await decideAction({
      candidate: makeCandidate("u-1", "thread-a", "tc-1"),
      team: [],
      personal: [],
      sessionGrants: [activeGrant],
      threadId: "thread-a",
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    });
    expect(outcome.behaviour).toBe("allow");
    expect(outcome.source).toBe("session_grant");
  });

  test("does not inherit session grants across different threads", async () => {
    const outcome = await decideAction({
      candidate: makeCandidate("u-1", "thread-b", "tc-2"),
      team: [],
      personal: [],
      sessionGrants: [activeGrant],
      threadId: "thread-b",
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    });
    expect(outcome.behaviour).toBe("ask");
    expect(outcome.source).toBe("default");
  });

  test("ignores expired session grants", async () => {
    const expiredGrant: ApprovalSessionGrant = {
      ...activeGrant,
      expiresAt: new Date(Date.now() - 1000),
    };
    const outcome = await decideAction({
      candidate: makeCandidate("u-1", "thread-a", "tc-3"),
      team: [],
      personal: [],
      sessionGrants: [expiredGrant],
      threadId: "thread-a",
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    });
    expect(outcome.behaviour).toBe("ask");
    expect(outcome.source).toBe("default");
  });

  test("never overrides safety hand-offs, team_rule restrictions, or auto_review rejections", async () => {
    const paymentCandidate = makeCandidate("u-1", "thread-a", "tc-pay", {
      toolRef: "browser_click",
      scope: "checkout.example.com",
      args: { text: "Pay now $99" },
    });
    const paymentGrant: ApprovalSessionGrant = {
      ...activeGrant,
      toolRef: "browser_click",
      scope: "checkout.example.com",
    };
    const safetyOutcome = await decideAction({
      candidate: paymentCandidate,
      team: [],
      personal: [],
      sessionGrants: [paymentGrant],
      threadId: "thread-a",
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    });
    expect(safetyOutcome.behaviour).toBe("hand_off");
    expect(safetyOutcome.source).toBe("safety");

    const teamAskOutcome = await decideAction({
      candidate: makeCandidate("u-1", "thread-a", "tc-team"),
      team: [
        {
          id: "tr-1",
          botId: "*",
          toolRef: "computer_write_file",
          effect: "*",
          scope: "*",
          behaviour: "ask",
          createdBy: "admin-1",
          revokedAt: null,
          createdAt: new Date(),
        },
      ],
      personal: [],
      sessionGrants: [activeGrant],
      threadId: "thread-a",
      customRulesEnabled: true,
      autoReview: false,
      askBeforeChanges: true,
    });
    expect(teamAskOutcome.behaviour).toBe("ask");
    expect(teamAskOutcome.source).toBe("team_rule");

    const autoReviewOutcome = await decideAction({
      candidate: makeCandidate("u-1", "thread-a", "tc-review"),
      team: [],
      personal: [],
      sessionGrants: [activeGrant],
      threadId: "thread-a",
      customRulesEnabled: true,
      autoReview: true,
      askBeforeChanges: true,
      model: async () =>
        JSON.stringify({
          verdict: "needs_approval",
          preApproved: false,
          safety: "none",
          reason: "Risky config change.",
        }),
    });
    expect(autoReviewOutcome.behaviour).toBe("ask");
    expect(autoReviewOutcome.source).toBe("auto_review");
  });
});

describe("session grants and bulk decision endpoints (PGlite integration)", () => {
  let handle: PgliteDatabaseHandle;
  const userId = "user-session-bulk";

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    const compat = handle.db.$client as unknown as PgliteCompatClient;
    await ensureAllRuntimeTables(compat);
    await handle.db.insert(users).values({
      id: userId,
      email: "session-bulk@example.com",
      name: "Session Tester",
    });
  });

  afterAll(async () => {
    await handle.close();
  });

  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    c,
    next,
  ) => {
    c.set("actor", {
      id: userId,
      email: "session-bulk@example.com",
      name: "Session Tester",
      role: "user",
    });
    await next();
  };

  test("allow_session persists grant, allows same thread, isolates new threads, and withdraws matching pending items", async () => {
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const routes = createApprovalRoutes(service, requireUser);
    await service.setPreferences(userId, { enabled: true });

    // Open two pending requests in thread-1 (same tool/scope, different args so not equivalent) and one in thread-2
    const req1 = await store.open({
      ...makeCandidate(userId, "thread-1", "tc-1a", {
        args: { path: "/workspace/app.yaml", step: 1 },
      }),
      runId: "run-1a",
      threadId: "thread-1",
      toolCallId: "tc-1a",
      actionDigest: "digest-1a",
      policy: {
        behaviour: "ask",
        source: "default",
        reason: "Ask before changes.",
      },
    });
    const req1Sibling = await store.open({
      ...makeCandidate(userId, "thread-1", "tc-1b", {
        args: { path: "/workspace/app.yaml", step: 2 },
      }),
      runId: "run-1b",
      threadId: "thread-1",
      toolCallId: "tc-1b",
      actionDigest: "digest-1b",
      policy: {
        behaviour: "ask",
        source: "default",
        reason: "Ask before changes.",
      },
    });
    const reqOtherThread = await store.open({
      ...makeCandidate(userId, "thread-2", "tc-2a", {
        args: { path: "/workspace/app.yaml", step: 3 },
      }),
      runId: "run-2a",
      threadId: "thread-2",
      toolCallId: "tc-2a",
      actionDigest: "digest-2a",
      policy: {
        behaviour: "ask",
        source: "default",
        reason: "Ask before changes.",
      },
    });

    const response = await routes.request(`/${req1.id}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "allow_session" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: req1.id, status: "approved" });

    // Grant is persisted for thread-1
    const grants = await handle.db
      .select()
      .from(approvalSessionGrants)
      .where(eq(approvalSessionGrants.ownerUserId, userId));
    expect(grants.length).toBe(1);
    expect(grants[0]?.threadId).toBe("thread-1");
    expect(grants[0]?.scope).toBe("/workspace/app.yaml");

    // Matching pending sibling in same thread was automatically withdrawn
    const siblingAfter = await store.get(userId, req1Sibling.id);
    expect(siblingAfter.status).toBe("denied");
    expect(siblingAfter.result?.content).toBe(WITHDRAWN_SESSION_ALLOWS);

    // Other thread's pending request remains pending
    const otherAfter = await store.get(userId, reqOtherThread.id);
    expect(otherAfter.status).toBe("pending");

    // New call in thread-1 passes gate without suspension
    const permit = await service.gate(
      makeCandidate(userId, "thread-1", "tc-1c", {
        args: { path: "/workspace/app.yaml", step: 4 },
      }),
    );
    expect(permit).toBeUndefined();

    // New call in thread-3 still suspends for approval
    await expect(
      service.gate(
        makeCandidate(userId, "thread-3", "tc-3a", {
          args: { path: "/workspace/app.yaml", step: 5 },
        }),
      ),
    ).rejects.toThrow("This action is waiting for your approval.");
  });

  test("POST /bulk-decision writes per-item audit and work items, refuses hand_off without blocking valid items, and enforces 50-item cap", async () => {
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const routes = createApprovalRoutes(service, requireUser);

    const valid1 = await store.open({
      ...makeCandidate(userId, "thread-bulk", "tc-b1", {
        scope: "/workspace/a.txt",
      }),
      runId: "run-b1",
      threadId: "thread-bulk",
      toolCallId: "tc-b1",
      actionDigest: "digest-b1",
      policy: { behaviour: "ask", source: "default", reason: "Ask" },
    });
    const valid2 = await store.open({
      ...makeCandidate(userId, "thread-bulk", "tc-b2", {
        scope: "/workspace/b.txt",
      }),
      runId: "run-b2",
      threadId: "thread-bulk",
      toolCallId: "tc-b2",
      actionDigest: "digest-b2",
      policy: { behaviour: "ask", source: "default", reason: "Ask" },
    });
    const handOff = await store.open({
      ...makeCandidate(userId, "thread-bulk", "tc-b3", {
        toolRef: "browser_click",
        scope: "bank.example.com",
      }),
      runId: "run-b3",
      threadId: "thread-bulk",
      toolCallId: "tc-b3",
      actionDigest: "digest-b3",
      policy: {
        behaviour: "hand_off",
        source: "safety",
        reason: "Paying is always done by the person.",
      },
    });

    const bulkRes = await routes.request("/bulk-decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ids: [valid1.id, handOff.id, valid2.id],
        decision: "allow_session",
      }),
    });
    expect(bulkRes.status).toBe(200);
    const bulkBody = (await bulkRes.json()) as {
      succeeded: number;
      failed: number;
      results: { id: string; ok: boolean; status?: string; error?: string }[];
    };
    expect(bulkBody.succeeded).toBe(2);
    expect(bulkBody.failed).toBe(1);
    expect(bulkBody.results).toEqual([
      { id: valid1.id, ok: true, status: "approved" },
      {
        id: handOff.id,
        ok: false,
        error:
          "This action is handed to you. Do it yourself and mark it done, or decline it.",
      },
      { id: valid2.id, ok: true, status: "approved" },
    ]);

    // Hand-off request stays pending
    const [handOffRow] = await handle.db
      .select()
      .from(approvalRequests)
      .where(eq(approvalRequests.id, handOff.id));
    expect(handOffRow?.status).toBe("pending");

    // Each succeeded item has its own audit row and approval.resume work item
    const audits = await handle.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.eventType, "approval.person_decided"));
    const auditedIds = new Set(audits.map((row) => row.targetId));
    expect(auditedIds.has(valid1.id)).toBe(true);
    expect(auditedIds.has(valid2.id)).toBe(true);
    expect(auditedIds.has(handOff.id)).toBe(false);

    const items = await handle.db
      .select()
      .from(workItems)
      .where(eq(workItems.kind, "approval.resume"));
    const queuedKeys = new Set(items.map((row) => row.key));
    expect(queuedKeys.has(valid1.id)).toBe(true);
    expect(queuedKeys.has(valid2.id)).toBe(true);
    expect(queuedKeys.has(handOff.id)).toBe(false);

    // > 50 items is rejected with 400
    const overLimit = await routes.request("/bulk-decision", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ids: Array.from({ length: 51 }, (_, i) => `id-${i}`),
        decision: "allow_once",
      }),
    });
    expect(overLimit.status).toBe(400);
  });

  test("pending and history use independent windows and stable owner-scoped cursors", async () => {
    const owner = "pagination";
    await handle.db.insert(users).values({ id: owner, email: "pages@example.com", name: "Page Tester" });
    const store = createApprovalStore(handle.db);
    const service = createApprovalService(store);
    const add = async (start: number, length: number, pending: boolean) => {
      await handle.db.insert(approvalRequests).values(Array.from({ length }, (_, i) => {
        const id = `page-${pending ? "p" : "h"}-${start+i}`;
        return {
          id, ownerUserId: owner, runId: id, toolCallId: id, actionDigest: id,
          status: pending ? "pending" as const : "completed" as const,
          createdAt: new Date(pending ? "2026-01-01" : "2026-02-01"),
          action: { ...makeCandidate(owner, "thread", id), runId: id, threadId: "thread", toolCallId: id, actionDigest: id },
        };
      }));
    };
    await add(0, 1, true);
    await add(0, 99, false);
    for (const histories of [99, 100, 101]) {
      if (histories > 99) await add(histories - 1, 1, false);
      const inbox = await service.inbox(owner);
      expect(inbox.requests.filter((r) => r.status === "pending").map((r) => r.id)).toEqual(["page-p-0"]);
      expect(inbox.requests).toHaveLength(Math.min(histories, 100) + 1);
    }
    await add(1, 101, true);
    const first = await store.listPage(owner, { view: "pending", limit: 50 });
    expect(first.total).toBe(102);
    if (!first.nextCursor) throw new Error("Expected a second page of pending approvals");
    await store.decide(owner, first.nextCursor, "deny");
    const second = await store.listPage(owner, { view: "pending", limit: 50, cursor: first.nextCursor });
    if (!second.nextCursor) throw new Error("Expected a third page after deciding the cursor");
    const last = await store.listPage(owner, { view: "pending", limit: 50, cursor: second.nextCursor });
    expect(second.total).toBe(101);
    expect(last.requests).toHaveLength(2);
    expect(last.nextCursor).toBeNull();
    expect(new Set([...first.requests, ...second.requests, ...last.requests].map((r) => r.id)).size).toBe(102);
    expect((await store.listPage(owner, { view: "history", limit: 100 })).total).toBe(102);
    expect((await store.listPage(userId, { view: "pending", limit: 50, cursor: first.nextCursor })).requests).toHaveLength(0);
  });

  test("the unified schema alone supports confirmation preferences, rules and origin fields on upgrade", async () => {
    const sql = handle.db.$client;
    await sql.unsafe("INSERT INTO chisabot_confirm_prefs(owner_user_id,category,mode) VALUES ('migrate','device','ask')");
    await sql.unsafe("ALTER TABLE chisabot_confirm_requests DROP COLUMN reply_to_excerpt");
    await ensureAllRuntimeTables(sql);
    expect(await sql.unsafe("SELECT mode FROM chisabot_confirm_prefs WHERE owner_user_id='migrate'")).toEqual([{ mode: "ask" }]);
    expect(await sql.unsafe("SELECT * FROM chisabot_confirm_rules WHERE owner_user_id='migrate'")).toHaveLength(0);
    expect(await sql.unsafe("SELECT reply_to_excerpt FROM chisabot_confirm_requests WHERE owner_user_id='migrate'")).toHaveLength(0);
  });

  test("POST /requests/bulk on confirmations refuses locked purchase category without blocking valid items and caps at 50", async () => {
    const compat = handle.db.$client as unknown as PgliteCompatClient;
    const confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
    const routes = confirmations.routes(requireUser);

    const insertConfirm = async (
      id: string,
      category: "message" | "delete" | "purchase" | "device" | "admin",
      title: string,
    ) => {
      await compat.unsafe(
        `INSERT INTO chisabot_confirm_requests
          (id, owner_user_id, agent_id, thread_id, category, tool, title, target, details, status, expires_at)
         VALUES ($1, $2, 'bot-1', 'thread-c1', $3, 'test_tool', $4, 'target', '[]'::jsonb, 'pending', now() + interval '10 minutes')`,
        [id, userId, category, title],
      );
    };

    await insertConfirm("cf-msg-1", "message", "发送邮件给产品团队");
    await insertConfirm("cf-dev-1", "device", "修改配置文件 app.yaml");
    await insertConfirm("cf-pay-1", "purchase", "支付订单 ¥199");

    const res = await routes.request("/requests/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ids: ["cf-msg-1", "cf-pay-1", "cf-dev-1"],
        decision: "approve",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      succeeded: number;
      failed: number;
      results: { id: string; ok: boolean; status?: string; error?: string }[];
    };
    expect(body.succeeded).toBe(2);
    expect(body.failed).toBe(1);
    expect(body.results[0]).toEqual({
      id: "cf-msg-1",
      ok: true,
      status: "approved",
    });
    expect(body.results[1]?.id).toBe("cf-pay-1");
    expect(body.results[1]?.ok).toBe(false);
    expect(body.results[1]?.error).toContain("付款购买");
    expect(body.results[2]).toEqual({
      id: "cf-dev-1",
      ok: true,
      status: "approved",
    });

    // Purchase row remains pending
    const payRows = await compat.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_confirm_requests WHERE id = $1",
      ["cf-pay-1"],
    );
    expect(payRows[0]?.status).toBe("pending");

    // > 50 items is rejected with 400
    const overLimit = await routes.request("/requests/bulk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ids: Array.from({ length: 51 }, (_, i) => `cf-${i}`),
        decision: "approve",
      }),
    });
    expect(overLimit.status).toBe(400);
  });
});
