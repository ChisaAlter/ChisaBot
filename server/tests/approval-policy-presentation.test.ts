import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  canApprovalAllowAlways,
  canApprovalAllowSession,
  formatApprovalArgRows,
  formatApprovalScopeHint,
  formatApprovalToolLabel,
  isApprovalBatchEligible,
  isApprovalPaymentLike,
} from "../../shared/approval-presentation";
import { createApprovalStore } from "../src/approvals/store";
import {
  type ApprovalAction,
  ApprovalRefusedError,
} from "../src/approvals/types";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { approvalRules } from "../src/db/schema/approvals";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");

describe("shared approval-presentation guards and store.decide enforcement (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  let store: ReturnType<typeof createApprovalStore>;
  let seq = 0;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db.$client.unsafe(
      `INSERT INTO users (id, email, name) VALUES ('u-appr', 'appr@example.com', 'Approver')`,
    );
    store = createApprovalStore(handle.db);
  });

  afterAll(async () => {
    await handle.close();
  });

  function makeAction(overrides: Partial<ApprovalAction> = {}): ApprovalAction {
    seq += 1;
    return {
      actorId: "u-appr",
      botId: "bot-1",
      runId: `run-${seq}`,
      threadId: "thread-1",
      toolCallId: `tc-${seq}`,
      toolRef: "mcp/github/create_issue",
      effect: "write",
      scope: "ChisaAlter/ChisaBot",
      args: { title: "Bug fix", body: "details" },
      target: "ChisaAlter/ChisaBot",
      actionDigest: `digest-${seq}`,
      equivalence: `eq-${seq}`,
      policy: {
        behaviour: "ask",
        source: "default",
        reason: "写操作需要确认",
      },
      ...overrides,
    };
  }

  test("pure helpers classify payment, team_rule, empty scope, Chinese tool labels, arg rows, and scope hints", () => {
    const paymentAction = {
      toolRef: "mcp/stripe/create_payment",
      scope: "stripe.com",
      threadId: "t1",
      policy: { behaviour: "ask", source: "default", reason: "付款需要确认" },
    };
    expect(isApprovalPaymentLike(paymentAction)).toBe(true);
    expect(isApprovalBatchEligible(paymentAction)).toBe(false);
    expect(canApprovalAllowAlways(paymentAction)).toBe(false);
    expect(canApprovalAllowSession(paymentAction)).toBe(false);

    const teamLocked = {
      toolRef: "mcp/github/create_issue",
      scope: "ChisaAlter/ChisaBot",
      threadId: "t1",
      policy: { behaviour: "ask", source: "team_rule", reason: "团队规则" },
    };
    expect(isApprovalBatchEligible(teamLocked)).toBe(true);
    expect(canApprovalAllowAlways(teamLocked)).toBe(false);
    expect(canApprovalAllowSession(teamLocked)).toBe(false);

    const emptyScope = {
      toolRef: "mcp/github/create_issue",
      scope: "   ",
      threadId: "t1",
      policy: { behaviour: "ask", source: "default", reason: "确认" },
    };
    expect(canApprovalAllowAlways(emptyScope)).toBe(false);
    expect(canApprovalAllowSession(emptyScope)).toBe(true);

    expect(formatApprovalToolLabel("computer_run_command")).toBe(
      "在云端工作区运行命令",
    );
    expect(formatApprovalToolLabel("host/shell")).toBe("在你的电脑上运行命令");
    expect(formatApprovalToolLabel("mcp/github/create_issue")).toContain(
      "github",
    );
    expect(formatApprovalToolLabel("composio/gmail/send_email")).toContain(
      "对外发送消息",
    );

    const rows = formatApprovalArgRows({
      command: "echo hi",
      api_key: "secret-should-hide",
      path: "/tmp/a.txt",
    });
    expect(rows).toEqual([
      { label: "命令", value: "echo hi", code: true },
      { label: "路径", value: "/tmp/a.txt", code: true },
    ]);

    expect(formatApprovalScopeHint("ChisaAlter/ChisaBot")).toContain(
      "仓库范围「ChisaAlter/ChisaBot」",
    );
  });

  test("store.decide rejects allow_always and allow_session on payment, team_rule, and empty scope without writing approvalRules", async () => {
    const paymentReq = await store.open(
      makeAction({
        toolRef: "mcp/stripe/checkout_pay",
        scope: "checkout.stripe.com",
        policy: { behaviour: "ask", source: "default", reason: "Payment" },
      }),
    );
    await expect(
      store.decide("u-appr", paymentReq.id, "allow_always"),
    ).rejects.toThrow(ApprovalRefusedError);
    await expect(
      store.decide("u-appr", paymentReq.id, "allow_session"),
    ).rejects.toThrow(ApprovalRefusedError);

    const teamReq = await store.open(
      makeAction({
        toolRef: "mcp/github/create_issue",
        scope: "ChisaAlter/ChisaBot",
        policy: { behaviour: "ask", source: "team_rule", reason: "团队审批策略" },
      }),
    );
    await expect(
      store.decide("u-appr", teamReq.id, "allow_always"),
    ).rejects.toThrow(ApprovalRefusedError);
    await expect(
      store.decide("u-appr", teamReq.id, "allow_session"),
    ).rejects.toThrow(ApprovalRefusedError);

    const emptyScopeReq = await store.open(
      makeAction({
        toolRef: "mcp/github/create_issue",
        scope: "   ",
      }),
    );
    await expect(
      store.decide("u-appr", emptyScopeReq.id, "allow_always"),
    ).rejects.toThrow(ApprovalRefusedError);

    // No permanent rules were written
    const rules = await handle.db.select().from(approvalRules);
    expect(rules).toHaveLength(0);

    // Valid allow_once still succeeds on payment request
    const decided = await store.decide("u-appr", paymentReq.id, "allow_once");
    expect(decided.status).toBe("approved");
  });
});
