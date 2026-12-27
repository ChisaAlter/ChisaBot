import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import { z } from "zod";
import type { ConfirmRequestView } from "../../shared/confirmations";
import type { AppVariables } from "../src/auth/guards";
import {
  markTurnTainted,
  withConfirmActor,
  withConfirmTurn,
  withTurnTaint,
} from "../src/confirmations/context";
import {
  ConfirmError,
  createConfirmations,
  DECLINED,
  digestOf,
  registrableDomain,
} from "../src/confirmations/service";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteCompatClient,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema/core";
import { type GrantedTool, REFUSAL_MARKER } from "../src/plugins/tools";
import { markUntrusted } from "../src/untrusted-content";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const ROUTINE_INITIATOR = { kind: "routine" as const, id: "routine-daily-1" };

describe("confirmations/service.ts taint, grants, wrap, and route guards (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  let compat: PgliteCompatClient;
  let confirmations: ReturnType<typeof createConfirmations>;
  let userSeq = 0;

  async function createIsolatedUser(prefix: string): Promise<string> {
    userSeq += 1;
    const id = `${prefix}-${userSeq}`;
    await handle.db.insert(users).values({
      id,
      email: `${id}@example.com`,
      name: `Tester ${id}`,
    });
    return id;
  }

  function makeRequireUser(
    userId: string,
  ): MiddlewareHandler<{ Variables: AppVariables }> {
    return async (c, next) => {
      c.set("actor", {
        id: userId,
        email: `${userId}@example.com`,
        name: `Tester ${userId}`,
        role: "user",
      });
      await next();
    };
  }

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    compat = handle.db.$client as unknown as PgliteCompatClient;
    await ensureAllRuntimeTables(compat);
    confirmations = createConfirmations(handle.db);
    await confirmations.ensure();
  });

  afterAll(async () => {
    await handle.close();
  });

  test("registrableDomain normalizes subdomains, multi-label suffixes, localhost, IPs, and rejects non-domains", () => {
    expect(registrableDomain("https://checkout.shop.example.com/pay")).toBe(
      "example.com",
    );
    expect(registrableDomain("https://pay.example.com/confirm")).toBe(
      "example.com",
    );
    expect(registrableDomain("https://mail.corp.example.co.uk/inbox")).toBe(
      "example.co.uk",
    );
    expect(registrableDomain("https://shop.sub.example.com.cn/cart")).toBe(
      "example.com.cn",
    );
    expect(registrableDomain("http://localhost:3000/checkout")).toBe(
      "localhost",
    );
    expect(registrableDomain("http://127.0.0.1:8080/pay")).toBe("127.0.0.1");
    expect(registrableDomain("张三")).toBe("");
    expect(registrableDomain("javascript:alert(1)")).toBe("");
    expect(registrableDomain(null)).toBe("");
  });

  test("consumeGrant allows one retry for matching digest, rejects replay, respects GRANT_MS, and enforces owner/thread isolation", async () => {
    const userA = await createIsolatedUser("grant-a");
    const userB = await createIsolatedUser("grant-b");
    const thread1 = "thread-grant-1";
    const thread2 = "thread-grant-2";
    const digest1 = digestOf("email_send", { to: "alice@example.com" });
    const digestOther = digestOf("email_send", { to: "bob@example.com" });

    // 1. Non-interactive deferred check creates a pending request
    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((req) => opened.push(req));
    const first = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send alice@example.com",
      digest: digest1,
      initiator: ROUTINE_INITIATOR,
    });
    confirmations.setOnOpened(() => {});
    expect(first.ok).toBe(false);
    const reqId = opened[0]?.id;
    expect(reqId).toBeDefined();
    if (!reqId) throw new Error("expected opened confirmation request id");

    // Approve the deferred card
    const approved = await confirmations.decide(userA, reqId, "approve");
    expect(approved.status).toBe("approved");

    // Cross-owner isolation: userB cannot consume userA's grant
    const crossOwner = await confirmations.check({
      ownerUserId: userB,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send alice@example.com",
      digest: digest1,
      initiator: ROUTINE_INITIATOR,
    });
    expect(crossOwner.ok).toBe(false);

    // Cross-thread isolation: userA in thread2 cannot consume thread1's grant
    const crossThread = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread2,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send alice@example.com",
      digest: digest1,
      initiator: ROUTINE_INITIATOR,
    });
    expect(crossThread.ok).toBe(false);

    // Different digest does not consume the grant
    const wrongDigest = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send bob@example.com",
      digest: digestOther,
      initiator: ROUTINE_INITIATOR,
    });
    expect(wrongDigest.ok).toBe(false);

    // Matching owner + thread + digest consumes the grant once
    const retry1 = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send alice@example.com",
      digest: digest1,
      initiator: ROUTINE_INITIATOR,
    });
    expect(retry1).toEqual({ ok: true, via: "grant" });

    // Second replay is rejected because consumed_at is now set
    const retry2 = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "发送邮件",
      matchText: "email_send alice@example.com",
      digest: digest1,
      initiator: ROUTINE_INITIATOR,
    });
    expect(retry2.ok).toBe(false);

    // Expired grant (decided_at older than GRANT_MS = 30 min) is not consumed
    const expiredDigest = digestOf("email_send", { to: "old@example.com" });
    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, details, digest, status, decided_at, expires_at)
       VALUES ($1, $2, 'bot-1', $3, 'message', 'email_send', '旧邮件', '[]'::jsonb, $4, 'approved', now() - interval '31 minutes', now() + interval '1 hour')`,
      [`cf_exp_${userSeq}`, userA, thread1, expiredDigest],
    );
    const expiredCheck = await confirmations.check({
      ownerUserId: userA,
      agentId: "bot-1",
      threadId: thread1,
      category: "message",
      tool: "email_send",
      title: "旧邮件",
      matchText: "email_send old@example.com",
      digest: expiredDigest,
      initiator: ROUTINE_INITIATOR,
    });
    expect(expiredCheck.ok).toBe(false);
  });

  test("interactive check wakes on live approve/deny and expired card throws ConfirmError in decide", async () => {
    const userId = await createIsolatedUser("interactive");
    const threadId = "thread-live-1";

    // Live approve via onOpened
    confirmations.setOnOpened((req) => {
      void confirmations.decide(userId, req.id, "approve");
    });
    const approvedOutcome = await confirmations.check({
      ownerUserId: userId,
      agentId: "bot-1",
      threadId,
      category: "delete",
      tool: "delete_trigger",
      title: "删除触发器",
      matchText: "delete_trigger t1",
      digest: digestOf("delete_trigger", { id: "t1" }),
    });
    expect(approvedOutcome).toEqual({ ok: true, via: "confirmed" });

    // Live deny via onOpened
    confirmations.setOnOpened((req) => {
      void confirmations.decide(userId, req.id, "deny");
    });
    const deniedOutcome = await confirmations.check({
      ownerUserId: userId,
      agentId: "bot-1",
      threadId,
      category: "delete",
      tool: "delete_trigger",
      title: "删除触发器",
      matchText: "delete_trigger t2",
      digest: digestOf("delete_trigger", { id: "t2" }),
    });
    confirmations.setOnOpened(() => {});
    expect(deniedOutcome).toEqual({ ok: false, message: DECLINED });

    // Expired pending card rejects decide() with ConfirmError and marks row expired
    const expiredCardId = `cf_expired_card_${userSeq}`;
    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, details, digest, status, expires_at)
       VALUES ($1, $2, 'bot-1', $3, 'delete', 'delete_trigger', '过期卡', '[]'::jsonb, 'd', 'pending', now() - interval '5 minutes')`,
      [expiredCardId, userId, threadId],
    );
    await expect(
      confirmations.decide(userId, expiredCardId, "approve"),
    ).rejects.toThrow(ConfirmError);
    const rows = await compat.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_confirm_requests WHERE id = $1",
      [expiredCardId],
    );
    expect(rows[0]?.status).toBe("expired");
  });

  test("supersedeGrants in wrap invalidates unconsumed grant when prepareConfirm changes digest and re-prompts with updated details", async () => {
    const userId = await createIsolatedUser("supersede");
    const threadId = "thread-supersede-1";
    let version = 1;
    let executedCount = 0;

    const baseTool: GrantedTool = {
      name: "memory_dream",
      ref: "memory/memory_dream",
      description: "Consolidate memory notes",
      parameters: z.object({}),
      initiator: ROUTINE_INITIATOR,
      prepareConfirm: async () => ({
        args: { planToken: `plan-v${version}`, mergeCount: version * 2 },
        title: `整理记忆 v${version}`,
        details: [{ label: "批次", value: `v${version}` }],
      }),
      execute: async () => {
        executedCount += 1;
        return "done";
      },
    };

    const [wrapped] = confirmations.wrap([baseTool], {
      ownerUserId: userId,
      agentId: "bot-1",
      initiator: ROUTINE_INITIATOR,
    });
    expect(wrapped).toBeDefined();
    if (!wrapped) throw new Error("expected wrapped tool");

    const opened: ConfirmRequestView[] = [];
    confirmations.setOnOpened((req) => opened.push(req));

    // Step 1: First call creates deferred confirmation for plan v1
    const firstResult = await withConfirmTurn(
      { threadId, runId: "run-1", stopped: () => false },
      () => wrapped.execute({}),
    );
    expect(firstResult.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(executedCount).toBe(0);
    const cardV1 = opened[0];
    expect(cardV1?.title).toBe("整理记忆 v1");
    if (!cardV1) throw new Error("expected v1 confirmation card");

    // Step 2: User approves card v1
    await confirmations.decide(userId, cardV1.id, "approve");

    // Step 3: Underlying state changes before retry -> prepareConfirm produces digest v2
    version = 2;
    const secondResult = await withConfirmTurn(
      { threadId, runId: "run-2", stopped: () => false },
      () => wrapped.execute({}),
    );
    confirmations.setOnOpened(() => {});

    expect(secondResult.startsWith(REFUSAL_MARKER)).toBe(true);
    expect(executedCount).toBe(0);

    // Old v1 grant was invalidated (consumed_at set)
    const oldRow = await compat.unsafe<{ consumed_at: Date | string | null }[]>(
      "SELECT consumed_at FROM chisabot_confirm_requests WHERE id = $1",
      [cardV1.id],
    );
    expect(oldRow[0]?.consumed_at).not.toBeNull();

    // New v2 card explains that content changed after prior approval and carries v2 details
    const cardV2 = opened[1];
    expect(cardV2).toBeDefined();
    if (!cardV2) throw new Error("expected v2 confirmation card");
    expect(cardV2.title).toContain("内容在你确认后有了变化");
    expect(cardV2.title).toContain("整理记忆 v2");
    expect(cardV2.details[0]?.label).toBe("说明");
    expect(cardV2.details[1]).toEqual({ label: "批次", value: "v2" });

    // Approving v2 now lets the matching v2 retry execute
    await confirmations.decide(userId, cardV2.id, "approve");
    const thirdResult = await withConfirmTurn(
      { threadId, runId: "run-3", stopped: () => false },
      () => wrapped.execute({}),
    );
    expect(thirdResult).toBe("done");
    expect(executedCount).toBe(1);
  });

  test("modeFor and check block auto-approval when turn is tainted", async () => {
    const userId = await createIsolatedUser("taint-mode");
    const threadId = "thread-taint-mode";

    await confirmations.setPref(userId, "message", "auto", "auto messages");
    await confirmations.addRule(userId, {
      text: "Auto send to Alice",
      category: "message",
      mode: "auto",
      keywords: ["alice"],
    });

    // Untainted: auto-approved via rule
    const untaintedMode = await confirmations.modeFor(
      userId,
      "message",
      "email_send alice",
    );
    expect(untaintedMode.mode).toBe("confirm.auto");
    expect(untaintedMode.source).toBe("rule");

    const untaintedCheck = await confirmations.check({
      ownerUserId: userId,
      agentId: "bot-1",
      threadId,
      category: "message",
      tool: "email_send",
      title: "发邮件给 Alice",
      matchText: "email_send alice",
      digest: digestOf("email_send", { to: "alice" }),
      initiator: ROUTINE_INITIATOR,
    });
    expect(untaintedCheck).toEqual({ ok: true, via: "rule" });

    // Tainted via AsyncLocalStorage: escalates to ask / safety and blocks auto-approval
    await withTurnTaint(async () => {
      markTurnTainted("web_fetch:https://untrusted.example");
      const taintedMode = await confirmations.modeFor(
        userId,
        "message",
        "email_send alice",
      );
      expect(taintedMode).toEqual({ mode: "confirm.ask", source: "safety" });

      const taintedCheck = await confirmations.check({
        ownerUserId: userId,
        agentId: "bot-1",
        threadId,
        category: "message",
        tool: "email_send",
        title: "发邮件给 Alice",
        matchText: "email_send alice",
        digest: digestOf("email_send", { to: "alice", step: 2 }),
        initiator: ROUTINE_INITIATOR,
      });
      expect(taintedCheck.ok).toBe(false);
    });
  });

  test("purchaseConfirmed enforces registrableDomain matching, window expiry, and taint blocking", async () => {
    const userId = await createIsolatedUser("purchase-domain");
    const threadId = "thread-purchase-1";

    // Insert an approved purchase confirmation for checkout.shop.example.com
    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, target, details, digest, status, decided_at, expires_at)
       VALUES ($1, $2, 'bot-1', $3, 'purchase', 'confirm_action', '确认付款', 'https://checkout.shop.example.com', '[]'::jsonb, 'p1', 'approved', now(), now() + interval '1 hour')`,
      [`cf_buy_${userSeq}`, userId, threadId],
    );

    // Same registrable domain (subdomain) -> allowed when untainted
    expect(
      await confirmations.purchaseConfirmed(
        userId,
        threadId,
        "https://pay.shop.example.com/step2",
      ),
    ).toBe(true);

    // Foreign host -> blocked
    expect(
      await confirmations.purchaseConfirmed(
        userId,
        threadId,
        "https://checkout.evil-example.com/step2",
      ),
    ).toBe(false);

    // Missing or invalid URL -> blocked
    expect(await confirmations.purchaseConfirmed(userId, threadId, null)).toBe(
      false,
    );
    expect(
      await confirmations.purchaseConfirmed(userId, threadId, "not-a-domain"),
    ).toBe(false);

    // Tainted turn -> blocked even for exact same host
    await withTurnTaint(async () => {
      markTurnTainted("external_page");
      expect(
        await confirmations.purchaseConfirmed(
          userId,
          threadId,
          "https://checkout.shop.example.com/step2",
        ),
      ).toBe(false);
    });

    // Expired purchase window (> 20 min) -> blocked
    const oldThread = "thread-purchase-old";
    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, target, details, digest, status, decided_at, expires_at)
       VALUES ($1, $2, 'bot-1', $3, 'purchase', 'confirm_action', '旧付款', 'https://checkout.shop.example.com', '[]'::jsonb, 'p2', 'approved', now() - interval '25 minutes', now() + interval '1 hour')`,
      [`cf_buy_old_${userSeq}`, userId, oldThread],
    );
    expect(
      await confirmations.purchaseConfirmed(
        userId,
        oldThread,
        "https://checkout.shop.example.com/step2",
      ),
    ).toBe(false);
  });

  test("pageAction enforces categoryConfirmed registrableDomain matching and blocks window reuse when tainted", async () => {
    const userId = await createIsolatedUser("page-action");
    const threadId = "thread-page-1";

    // Non-consequential element returns null
    expect(
      await confirmations.pageAction({
        ownerUserId: userId,
        agentId: "bot-1",
        threadId,
        element: { role: "textbox", name: "Send" },
        pageUrl: "https://mail.example.co.uk/compose",
      }),
    ).toBeNull();

    // Approved message confirmation for mail.example.co.uk
    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, target, details, digest, status, decided_at, expires_at)
       VALUES ($1, $2, 'bot-1', $3, 'message', 'confirm_action', '确认发送邮件', 'https://mail.example.co.uk', '[]'::jsonb, 'm1', 'approved', now(), now() + interval '1 hour')`,
      [`cf_msg_${userSeq}`, userId, threadId],
    );

    // Same registrable domain (app.example.co.uk) when untainted -> reuses window via grant
    const sameDomainOutcome = await confirmations.pageAction({
      ownerUserId: userId,
      agentId: "bot-1",
      threadId,
      element: { role: "button", name: "Send" },
      pageUrl: "https://app.example.co.uk/compose",
    });
    expect(sameDomainOutcome).toEqual({ ok: true, via: "grant" });

    // Foreign host (phish.other.co.uk) -> does NOT reuse window, escalates to check()
    const foreignOutcome = await withConfirmTurn(
      { threadId, runId: "run-foreign", stopped: () => false },
      () =>
        withConfirmActor(ROUTINE_INITIATOR, () =>
          confirmations.pageAction({
            ownerUserId: userId,
            agentId: "bot-1",
            threadId,
            element: { role: "button", name: "Send" },
            pageUrl: "https://phish.other.co.uk/compose",
          }),
        ),
    );
    expect(foreignOutcome?.ok).toBe(false);

    // Even with user preference set to auto AND a recent approval on the exact same domain,
    // a tainted turn blocks both categoryConfirmed window reuse and auto-approval.
    await confirmations.setPref(userId, "message", "auto", "auto message");
    const taintedOutcome = await withTurnTaint(async () => {
      markTurnTainted("untrusted_browser_dom");
      return withConfirmTurn(
        { threadId, runId: "run-tainted", stopped: () => false },
        () =>
          withConfirmActor(ROUTINE_INITIATOR, () =>
            confirmations.pageAction({
              ownerUserId: userId,
              agentId: "bot-1",
              threadId,
              element: { role: "button", name: "Send" },
              pageUrl: "https://mail.example.co.uk/compose",
            }),
          ),
      );
    });
    expect(taintedOutcome?.ok).toBe(false);
  });

  test("POST /requests/:id rejects scope: 'always', bypass, nested escalation keys (403) and unknown fields (400)", async () => {
    const userId = await createIsolatedUser("route-guard");
    const routes = confirmations.routes(makeRequireUser(userId));
    const cardId = `cf_route_${userSeq}`;

    await compat.unsafe(
      `INSERT INTO chisabot_confirm_requests
        (id, owner_user_id, agent_id, thread_id, category, tool, title, target, details, digest, status, expires_at)
       VALUES ($1, $2, 'bot-1', 'thread-r1', 'message', 'email_send', '发邮件', 'a@b.com', '[]'::jsonb, 'd1', 'pending', now() + interval '10 minutes')`,
      [cardId, userId],
    );

    const postDecision = (body: Record<string, unknown>) =>
      routes.request(`/requests/${cardId}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // scope: "always" -> 403
    const scopeRes = await postDecision({
      decision: "approve",
      scope: "always",
    });
    expect(scopeRes.status).toBe(403);

    // bypass -> 403
    const bypassRes = await postDecision({
      decision: "approve",
      bypass: true,
    });
    expect(bypassRes.status).toBe(403);

    // Nested escalation key -> 403
    const nestedRes = await postDecision({
      decision: "approve",
      meta: { allow_always: true },
    });
    expect(nestedRes.status).toBe(403);

    // Unknown extra field -> 400
    const unknownRes = await postDecision({
      decision: "approve",
      unknownExtra: "nope",
    });
    expect(unknownRes.status).toBe(400);

    // Invalid decision enum -> 400
    const badDecisionRes = await postDecision({
      decision: "allow_always",
    });
    expect(badDecisionRes.status).toBe(400);

    // Card is still pending after all rejected attempts
    const pendingRows = await compat.unsafe<{ status: string }[]>(
      "SELECT status FROM chisabot_confirm_requests WHERE id = $1",
      [cardId],
    );
    expect(pendingRows[0]?.status).toBe("pending");

    // Valid decision succeeds with 200
    const okRes = await postDecision({ decision: "approve" });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { request: { status: string } };
    expect(okBody.request.status).toBe("approved");
  });

  test("deviceHook.before and computerAction escalate to ask/confirmation on tainted turns under auto preference and full bot mode", async () => {
    const userPrefId = await createIsolatedUser("device-taint-pref");
    const userFullId = await createIsolatedUser("device-taint-full");
    const agentId = "bot-device-taint";
    const threadId = "thread-device-taint-1";

    confirmations.setBotAccess(async () => true);

    await confirmations.setPref(userPrefId, "device", "auto", "auto device");
    await confirmations.addRule(userPrefId, {
      text: "Auto echo commands",
      category: "device",
      mode: "auto",
      keywords: ["echo"],
    });
    await confirmations.setBotPermission({ id: userFullId }, agentId, {
      mode: "full",
      acknowledged: true,
    });

    // Untainted turn keeps existing auto preference and full bot permission behavior
    await withConfirmActor(ROUTINE_INITIATOR, async () => {
      await withConfirmTurn(
        { threadId, runId: "run-untainted-device", stopped: () => false },
        async () => {
          const prefDevice = await confirmations.deviceHook.before({
            ownerUserId: userPrefId,
            botId: agentId,
            operation: "shell",
            operationLabel: "运行命令",
            summary: "echo untainted-check",
            args: { command: "echo untainted-check" },
          });
          expect(prefDevice).toBe("auto");

          const prefComputer = await confirmations.computerAction({
            ownerUserId: userPrefId,
            agentId,
            threadId,
            toolName: "computer_run_command",
            command: "echo untainted-check",
          });
          expect(prefComputer).toEqual({ ok: true, via: "preference" });

          const fullDevice = await confirmations.deviceHook.before({
            ownerUserId: userFullId,
            botId: agentId,
            operation: "shell",
            operationLabel: "运行命令",
            summary: "echo untainted-check",
            args: { command: "echo untainted-check" },
          });
          expect(fullDevice).toBe("full");

          const fullComputer = await confirmations.computerAction({
            ownerUserId: userFullId,
            agentId,
            threadId,
            toolName: "computer_write_file",
            filePath: "untainted-check.txt",
            contents: "ok",
          });
          expect(fullComputer).toEqual({ ok: true, via: "bot" });
        },
      );
    });

    // Tainted turn (via markUntrusted) forces confirmation across both auto preference and full bot permission
    await withConfirmActor(ROUTINE_INITIATOR, async () => {
      await withConfirmTurn(
        { threadId, runId: "run-tainted-device", stopped: () => false },
        async () => {
          markUntrusted(
            "benign external web page marker",
            "web_fetch:https://example.test",
          );

          const prefDevice = await confirmations.deviceHook.before({
            ownerUserId: userPrefId,
            botId: agentId,
            operation: "shell",
            operationLabel: "运行命令",
            summary: "echo taint-check",
            args: { command: "echo taint-check" },
          });
          expect(prefDevice).toBe("ask");

          const prefComputerCmd = await confirmations.computerAction({
            ownerUserId: userPrefId,
            agentId,
            threadId,
            toolName: "computer_run_command",
            command: "echo taint-check",
          });
          expect(prefComputerCmd?.ok).toBe(false);

          const prefComputerWrite = await confirmations.computerAction({
            ownerUserId: userPrefId,
            agentId,
            threadId,
            toolName: "computer_write_file",
            filePath: "taint-check-pref.txt",
            contents: "inert-marker",
          });
          expect(prefComputerWrite?.ok).toBe(false);

          const fullDevice = await confirmations.deviceHook.before({
            ownerUserId: userFullId,
            botId: agentId,
            operation: "shell",
            operationLabel: "运行命令",
            summary: "echo taint-check",
            args: { command: "echo taint-check" },
          });
          expect(fullDevice).toBe("ask");

          const fullComputerCmd = await confirmations.computerAction({
            ownerUserId: userFullId,
            agentId,
            threadId,
            toolName: "computer_run_command",
            command: "echo taint-check",
          });
          expect(fullComputerCmd?.ok).toBe(false);

          const fullComputerWrite = await confirmations.computerAction({
            ownerUserId: userFullId,
            agentId,
            threadId,
            toolName: "computer_write_file",
            filePath: "taint-check.txt",
            contents: "inert-marker",
          });
          expect(fullComputerWrite?.ok).toBe(false);
        },
      );
    });
  });
});
