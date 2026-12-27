import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  encodeNotificationDescriptor,
  parseNotificationDescriptor,
} from "../../shared/notifications";
import {
  fallbackReplyNotificationBody,
  formatReplyNotificationBody,
  formatStructuredNotificationBody,
} from "../src/hooks/use-reply-notifications";
import { resetLocaleForTests, setLocale } from "../src/lib/i18n";

beforeEach(() => {
  resetLocaleForTests("zh-CN");
});

afterEach(() => {
  resetLocaleForTests("zh-CN");
});

describe("structured notification body i18n", () => {
  const approvalPayload = encodeNotificationDescriptor({
    type: "approval-request",
    botName: "研究助理",
    toolRef: "bot/create_bot",
  });

  test("approval request renders Chinese body under zh-CN locale", () => {
    setLocale("zh-CN");
    const body = formatStructuredNotificationBody(approvalPayload);
    expect(body).toBe(
      "研究助理 请求批准使用 bot/create_bot。打开 ChisaBot 审批收件箱审查这项操作。",
    );
  });

  test("approval request renders English body under en locale", () => {
    setLocale("en");
    const body = formatStructuredNotificationBody(approvalPayload);
    expect(body).toBe(
      "研究助理 asks for approval to use bot/create_bot. Open your ChisaBot approval inbox to review this action.",
    );
  });

  test("sign-in request localizes origin, reason and link", () => {
    const payload = encodeNotificationDescriptor({
      type: "sign-in-required",
      origin: "https://example.com",
      reason: "需要重新授权",
      link: "https://app.example.com/sign-in/req-1",
    });
    setLocale("zh-CN");
    expect(formatStructuredNotificationBody(payload)).toBe(
      "你的 Bot 需要你登录 https://example.com（需要重新授权）。打开私密登录表单：https://app.example.com/sign-in/req-1。请勿在此回复密码。",
    );
    setLocale("en");
    expect(formatStructuredNotificationBody(payload)).toBe(
      "Your Bot needs you to sign in to https://example.com (需要重新授权). Open the private sign-in form: https://app.example.com/sign-in/req-1. Do not reply with a password here.",
    );
  });

  test("sign-in request without reason omits the parenthetical cleanly", () => {
    const payload = encodeNotificationDescriptor({
      type: "sign-in-required",
      origin: "https://example.com",
      link: "/sign-in/req-2",
    });
    setLocale("zh-CN");
    const body = formatStructuredNotificationBody(payload);
    expect(body).toContain("登录 https://example.com。");
    expect(body).not.toContain("（）");
  });

  test("formatReplyNotificationBody prefers the localized structured body over raw JSON", () => {
    setLocale("zh-CN");
    const body = formatReplyNotificationBody(
      { kind: "needs-input", preview: approvalPayload },
      true,
    );
    expect(body).toContain("请求批准使用");
    expect(body).not.toContain("asks for approval");
    expect(body).not.toContain(approvalPayload);
    expect(body).not.toContain("{");
  });

  test("unknown payloads fall through to the sanitized raw excerpt", () => {
    const body = formatReplyNotificationBody(
      { kind: "reply", preview: "plain reply text" },
      true,
    );
    expect(body).toBe("plain reply text");
  });

  test("excerpt-disabled path keeps the locale-aware safe fallback", () => {
    setLocale("zh-CN");
    expect(
      formatReplyNotificationBody(
        { kind: "needs-input", preview: approvalPayload },
        false,
      ),
    ).toBe("有待处理的确认请求，点击查看");
    setLocale("en");
    expect(
      formatReplyNotificationBody(
        { kind: "needs-input", preview: approvalPayload },
        false,
      ),
    ).toBe("A confirmation is waiting for you. Tap to review.");
    expect(fallbackReplyNotificationBody("reply")).toBe("You have a new reply.");
    expect(fallbackReplyNotificationBody("task-complete")).toBe(
      "A background task has finished. Tap to view.",
    );
  });
});

describe("notification descriptor wire format", () => {
  test("round-trips approval and sign-in descriptors", () => {
    expect(
      parseNotificationDescriptor(
        encodeNotificationDescriptor({
          type: "approval-request",
          botName: "研究助理",
          toolRef: "bot/create_bot",
        }),
      ),
    ).toEqual({
      type: "approval-request",
      botName: "研究助理",
      toolRef: "bot/create_bot",
    });
    expect(
      parseNotificationDescriptor(
        encodeNotificationDescriptor({
          type: "sign-in-required",
          origin: "https://example.com",
          link: "/sign-in/x",
        }),
      ),
    ).toEqual({
      type: "sign-in-required",
      origin: "https://example.com",
      link: "/sign-in/x",
    });
  });

  test("rejects non-descriptor payloads without throwing", () => {
    expect(parseNotificationDescriptor("plain text")).toBeNull();
    expect(parseNotificationDescriptor("{}")).toBeNull();
    expect(parseNotificationDescriptor('{"v":1,"type":"unknown"}')).toBeNull();
    expect(
      parseNotificationDescriptor('{"v":1,"type":"approval-request"}'),
    ).toBeNull();
    expect(parseNotificationDescriptor('{"broken json')).toBeNull();
  });
});

describe("question-asked structured notification i18n", () => {
  const questionPayload = encodeNotificationDescriptor({
    type: "question-asked",
    botName: "研究助理",
    question: "周末团建你更想去哪里？",
  });

  test("question renders Chinese body under zh-CN locale", () => {
    setLocale("zh-CN");
    expect(formatStructuredNotificationBody(questionPayload)).toBe(
      "研究助理 问你：周末团建你更想去哪里？",
    );
  });

  test("question renders English body under en locale", () => {
    setLocale("en");
    expect(formatStructuredNotificationBody(questionPayload)).toBe(
      "研究助理 asks: 周末团建你更想去哪里？",
    );
  });

  test("question-asked descriptor round-trips the wire format", () => {
    expect(parseNotificationDescriptor(questionPayload)).toEqual({
      type: "question-asked",
      botName: "研究助理",
      question: "周末团建你更想去哪里？",
    });
  });
});

describe("attention toast title/action follow the locale", () => {
  test("zh-CN and en produce the matching title, separator and view label", async () => {
    const { t } = await import("../src/lib/i18n");
    setLocale("zh-CN");
    expect(
      t("botProfile.attention.notificationTitle", { name: "研究助理" }),
    ).toBe("研究助理 需要你处理");
    expect(t("notify.action.view")).toBe("查看");
    expect(t("notify.titleSeparator")).toBe("：");
    setLocale("en");
    expect(
      t("botProfile.attention.notificationTitle", { name: "Research Bot" }),
    ).toBe("Research Bot needs your attention");
    expect(t("notify.action.view")).toBe("View");
    expect(t("notify.titleSeparator")).toBe(": ");
  });
});
