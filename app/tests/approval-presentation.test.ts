import { describe, expect, test } from "bun:test";
import { approvalReview } from "../src/lib/approvals";

describe("approvalReview shared presentation and policy guards", () => {
  test("produces Chinese tool labels, structured arg rows, and scopeHint for connector approvals", () => {
    const review = approvalReview({
      id: "req-1",
      status: "pending",
      createdAt: "2026-12-13T00:00:00Z",
      action: {
        botId: "bot-1",
        toolRef: "mcp/github/create_issue",
        effect: "write",
        scope: "ChisaAlter/ChisaBot",
        threadId: "thread-1",
        args: {
          title: "修复审批文案",
          body: "把英文 slug 替换成简体中文",
          api_key: "must-not-show",
        },
        target: "ChisaAlter/ChisaBot",
        policy: {
          behaviour: "ask",
          source: "default",
          reason: "写操作需要确认",
        },
      },
    });

    expect(review.what).toContain("连接器");
    expect(review.what).not.toBe("mcp/github/create issue");
    expect(review.canAllowAlways).toBe(true);
    expect(review.canAllowSession).toBe(true);
    expect(review.scopeHint).toContain("仓库范围「ChisaAlter/ChisaBot」");
    expect(review.details).toContainEqual({
      label: "标题",
      value: "修复审批文案",
    });
    expect(
      review.details.some((d) => d.value.includes("must-not-show")),
    ).toBe(false);
  });

  test("disables permanent and session grants on payment and team_rule requests", () => {
    const paymentReview = approvalReview({
      id: "req-pay",
      status: "pending",
      createdAt: "2026-12-13T00:00:00Z",
      action: {
        botId: "bot-1",
        toolRef: "mcp/stripe/checkout_pay",
        effect: "write",
        scope: "checkout.stripe.com",
        threadId: "thread-1",
        args: { amount: 99 },
        target: "checkout.stripe.com",
        policy: {
          behaviour: "ask",
          source: "default",
          reason: "Payment action",
        },
      },
    });
    expect(paymentReview.payment).toBe(true);
    expect(paymentReview.canAllowAlways).toBe(false);
    expect(paymentReview.canAllowSession).toBe(false);
    expect(paymentReview.scopeHint).toBe("");

    const teamRuleReview = approvalReview({
      id: "req-team",
      status: "pending",
      createdAt: "2026-12-13T00:00:00Z",
      action: {
        botId: "bot-1",
        toolRef: "computer_run_command",
        effect: "write",
        scope: "git status",
        threadId: "thread-1",
        args: { command: "git status" },
        target: "git status",
        policy: {
          behaviour: "ask",
          source: "team_rule",
          reason: "团队锁定规则",
        },
      },
    });
    expect(teamRuleReview.what).toBe("在云端工作区运行命令");
    expect(teamRuleReview.canAllowAlways).toBe(false);
    expect(teamRuleReview.canAllowSession).toBe(false);
    expect(teamRuleReview.scopeHint).toBe("");
  });
});
