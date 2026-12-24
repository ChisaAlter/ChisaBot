import { describe, expect, test } from "bun:test";
import {
  localizeMessageForRequest,
  normalizeServerLocale,
  resolveRequestLocale,
  translateServerMessage,
} from "../src/i18n";

describe("server locale resolution", () => {
  test("normalizes supported locale tags and ignores unsupported ones", () => {
    expect(normalizeServerLocale("en")).toBe("en");
    expect(normalizeServerLocale("en-US")).toBe("en");
    expect(normalizeServerLocale("zh-CN")).toBe("zh-CN");
    expect(normalizeServerLocale("zh-Hans")).toBe("zh-CN");
    expect(normalizeServerLocale("fr-FR")).toBeNull();
    expect(normalizeServerLocale(null)).toBeNull();
  });

  test("resolves locale from header, query, then Accept-Language", () => {
    expect(
      resolveRequestLocale(
        new Request("http://localhost/api/models", {
          headers: { "x-chisabot-locale": "en" },
        }),
      ),
    ).toBe("en");
    expect(
      resolveRequestLocale(
        new Request("http://localhost/api/models?locale=en"),
      ),
    ).toBe("en");
    expect(
      resolveRequestLocale(
        new Request("http://localhost/api/models", {
          headers: { "accept-language": "fr-FR, en-US;q=0.8, zh-CN;q=0.5" },
        }),
      ),
    ).toBe("en");
    expect(
      resolveRequestLocale(
        new Request("http://localhost/api/models", {
          headers: { "accept-language": "zh-CN, en;q=0.5" },
        }),
      ),
    ).toBe("zh-CN");
    expect(resolveRequestLocale(new Request("http://localhost/api/models"))).toBe(
      "zh-CN",
    );
  });
});

describe("server error message translation", () => {
  test("returns English for known user-visible errors and keeps Chinese by default", () => {
    expect(translateServerMessage("找不到此机器人。", "zh-CN")).toBe(
      "找不到此机器人。",
    );
    expect(translateServerMessage("找不到此机器人。", "en")).toBe(
      "Bot not found.",
    );
    expect(
      translateServerMessage("机器人模型设置暂时不可用。", "en"),
    ).toBe("Bot model settings are temporarily unavailable.");
    expect(
      translateServerMessage(
        "接口地址不能使用该地址：内网地址",
        "en",
      ),
    ).toBe("This endpoint can't be used: 内网地址");
    expect(translateServerMessage("未知错误", "en")).toBe("未知错误");
  });

  test("localizes per request without mutating the source message", () => {
    const request = new Request("http://localhost/api/agents/a/model", {
      headers: { "x-chisabot-locale": "en" },
    });
    expect(localizeMessageForRequest(request, "您无权修改此机器人的模型。")).toBe(
      "You don't have permission to change this bot's model.",
    );
    expect(
      localizeMessageForRequest(
        new Request("http://localhost/api/agents/a/model"),
        "您无权修改此机器人的模型。",
      ),
    ).toBe("您无权修改此机器人的模型。");
  });
});
