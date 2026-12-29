import { describe, expect, test } from "bun:test";
import { resolveTurnContext } from "../../shared/turn-context";
import { compileTurnPrompt } from "../src/agents/prompt-compiler";

const webContext = resolveTurnContext({ conversationId: "web-direct" });
const at = (iso: string) => new Date(iso);

describe("prompt-compiler per-turn local time injection (OpenBot #30391)", () => {
  test("every turn includes the current local time in the dynamic tail with a stable format", () => {
    const first = compileTurnPrompt({
      targetCore: "native",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
      timeZone: "Asia/Shanghai",
    });
    const second = compileTurnPrompt({
      targetCore: "native",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:35:00Z"),
      timeZone: "Asia/Shanghai",
    });

    const firstTime = first.dynamicSystemMessages.find((message) =>
      message.includes("【当前时间】"),
    );
    const secondTime = second.dynamicSystemMessages.find((message) =>
      message.includes("【当前时间】"),
    );
    expect(firstTime).toBeDefined();
    expect(secondTime).toBeDefined();
    expect(firstTime).toContain("2026年12月29日星期二 08:34");
    expect(firstTime).toContain("Asia/Shanghai");
    expect(firstTime).toContain("UTC+08:00");
    expect(firstTime).toContain("2026-12-29T08:34+08:00");
    expect(secondTime).toContain("2026年12月29日星期二 08:35");
    expect(secondTime).toContain("2026-12-29T08:35+08:00");
    expect(firstTime).not.toBe(secondTime);

    // Static prefix and its digest stay byte-identical across minutes.
    expect(first.systemPrompt).toBe(second.systemPrompt);
    expect(first.sha256).toBe(second.sha256);
    expect(first.systemPrompt).not.toContain("08:34");
    expect(first.sections.some((section) => section.id === "dynamic:time")).toBe(
      true,
    );
  });

  test("uses the deployment timezone by default and honors an explicit timezone", () => {
    const shanghai = compileTurnPrompt({
      targetCore: "native",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
    });
    expect(
      shanghai.dynamicSystemMessages.some(
        (message) =>
          message.includes("Asia/Shanghai") &&
          message.includes("2026-12-29T08:34+08:00"),
      ),
    ).toBe(true);

    const newYork = compileTurnPrompt({
      targetCore: "native",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
      timeZone: "America/New_York",
    });
    expect(
      newYork.dynamicSystemMessages.some(
        (message) =>
          message.includes("America/New_York") &&
          message.includes("UTC-05:00") &&
          message.includes("2026-12-28T19:34-05:00"),
      ),
    ).toBe(true);
  });

  test("provider_core gets the time too, desktop_job keeps no dynamic tail, and explicit overrides win", () => {
    const providerCore = compileTurnPrompt({
      targetCore: "provider_core",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
      timeZone: "Asia/Shanghai",
    });
    expect(
      providerCore.dynamicSystemMessages.some((message) =>
        message.includes("2026-12-29T08:34+08:00"),
      ),
    ).toBe(true);

    const desktopJob = compileTurnPrompt({
      targetCore: "desktop_job",
      turnContext: resolveTurnContext({ kind: "internal", trigger: "worker" }),
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
      timeZone: "Asia/Shanghai",
      desktopJob: { workdir: "/tmp/repo", platform: "linux" },
    });
    expect(desktopJob.dynamicSystemMessages).toEqual([]);

    const overridden = compileTurnPrompt({
      targetCore: "native",
      turnContext: webContext,
      bot: { id: "bot-1", name: "星灵" },
      now: at("2026-12-29T00:34:00Z"),
      dynamic: {
        currentTimeContext: "【当前时间】固定注入",
        currentDateContext: "【当前日期】2026-12-29",
      },
    });
    expect(overridden.dynamicSystemMessages).toContain("【当前时间】固定注入");
    expect(overridden.dynamicSystemMessages).toContain(
      "【当前日期】2026-12-29",
    );
  });
});
