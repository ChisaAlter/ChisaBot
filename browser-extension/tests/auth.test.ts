import { describe, expect, test } from "bun:test";
import {
  createExtensionAuth,
  isTailscaleOrLanHost,
  normalizeServerUrl,
  parsePairingInput,
} from "../src/background/auth";
import type { ChromeApi } from "../src/types/chrome";

describe("isTailscaleOrLanHost", () => {
  test("recognizes localhost, mDNS, Tailscale, RFC1918, CGNAT, and private IPv6 hosts", () => {
    expect(isTailscaleOrLanHost("localhost")).toBe(true);
    expect(isTailscaleOrLanHost("my-mac.local")).toBe(true);
    expect(isTailscaleOrLanHost("box.tailnet.ts.net")).toBe(true);
    expect(isTailscaleOrLanHost("127.0.0.1")).toBe(true);
    expect(isTailscaleOrLanHost("10.0.0.5")).toBe(true);
    expect(isTailscaleOrLanHost("172.16.0.1")).toBe(true);
    expect(isTailscaleOrLanHost("172.31.255.254")).toBe(true);
    expect(isTailscaleOrLanHost("192.168.1.20")).toBe(true);
    expect(isTailscaleOrLanHost("169.254.10.2")).toBe(true);
    expect(isTailscaleOrLanHost("100.64.0.1")).toBe(true);
    expect(isTailscaleOrLanHost("100.127.255.254")).toBe(true);
    expect(isTailscaleOrLanHost("[::1]")).toBe(true);
    expect(isTailscaleOrLanHost("fd7a:115c:a1e0::1")).toBe(true);
  });

  test("rejects public domains, public IPv4, bare .ts.net, and malformed octets", () => {
    expect(isTailscaleOrLanHost("")).toBe(false);
    expect(isTailscaleOrLanHost(".ts.net")).toBe(false);
    expect(isTailscaleOrLanHost("chisabot.example.com")).toBe(false);
    expect(isTailscaleOrLanHost("8.8.8.8")).toBe(false);
    expect(isTailscaleOrLanHost("172.32.0.1")).toBe(false);
    expect(isTailscaleOrLanHost("100.128.0.1")).toBe(false);
    expect(isTailscaleOrLanHost("192.168.1.999")).toBe(false);
  });
});

describe("normalizeServerUrl", () => {
  test("defaults public hosts to https and LAN/Tailscale hosts to http", () => {
    expect(normalizeServerUrl("bot.example.com:8443/chat/")).toBe(
      "https://bot.example.com:8443",
    );
    expect(normalizeServerUrl("192.168.1.8:3000/")).toBe(
      "http://192.168.1.8:3000",
    );
    expect(normalizeServerUrl("http://box.tail.ts.net:8080")).toBe(
      "http://box.tail.ts.net:8080",
    );
  });

  test("rejects public plain http, embedded credentials, and empty inputs", () => {
    expect(() => normalizeServerUrl("   ")).toThrow("请填写服务器地址");
    expect(() => normalizeServerUrl("http://bot.example.com")).toThrow(
      "公网服务器地址必须使用 https",
    );
    expect(() =>
      normalizeServerUrl("https://user:pass@bot.example.com"),
    ).toThrow("不能包含账号密码");
  });
});

describe("parsePairingInput", () => {
  const VALID_CODE = "cbp_1234567890abcdefghij";

  test("parses chisabot://pair URIs and raw pairing codes", () => {
    expect(
      parsePairingInput(
        "",
        `chisabot://pair?server=${encodeURIComponent("https://bot.example.com")}&code=${VALID_CODE}`,
      ),
    ).toEqual({
      serverUrl: "https://bot.example.com",
      code: VALID_CODE,
    });

    expect(parsePairingInput("localhost:3000", VALID_CODE)).toEqual({
      serverUrl: "http://localhost:3000",
      code: VALID_CODE,
    });
  });

  test("rejects invalid pairing URIs, missing codes, and malformed codes", () => {
    expect(() =>
      parsePairingInput("https://bot.example.com", "chisabot://pair?server=https://bot.example.com"),
    ).toThrow("缺少配对码");
    expect(() => parsePairingInput("https://bot.example.com", "")).toThrow(
      "请填写一次性配对码",
    );
    expect(() =>
      parsePairingInput("https://bot.example.com", "cbp_short"),
    ).toThrow("配对码格式不正确");
  });
});

describe("createExtensionAuth", () => {
  function makeChromeApi(overrides?: {
    tabs?: Array<{
      id?: number;
      url?: string;
      title?: string;
      active?: boolean;
    }>;
    executeScript?: (opts: {
      target: { tabId: number };
      args?: unknown[];
    }) => Promise<Array<{ result?: unknown }>>;
  }): ChromeApi {
    return {
      runtime: {
        getManifest: () => ({ version: "0.1.222" }),
      },
      tabs: {
        query: async () => overrides?.tabs ?? [],
      },
      scripting: {
        executeScript:
          overrides?.executeScript ??
          (async () => [{ result: { isChisaBot: false, authenticated: false } }]),
      },
    } as unknown as ChromeApi;
  }

  test("detectSignedInChisaBotTabs filters candidate tabs, deduplicates origins, and returns authenticated ones", async () => {
    const probedTabIds: number[] = [];
    const chromeApi = makeChromeApi({
      tabs: [
        { id: 1, url: "chrome://extensions", title: "Extensions", active: false },
        {
          id: 2,
          url: "https://bot.example.com/c/1",
          title: "ChisaBot Workspace",
          active: false,
        },
        {
          id: 3,
          url: "https://bot.example.com/c/2",
          title: "ChisaBot Duplicate Origin",
          active: false,
        },
        {
          id: 4,
          url: "http://127.0.0.1:3000/",
          title: "Local Dev",
          active: false,
        },
        {
          id: 5,
          url: "https://unrelated.example.org",
          title: "Unrelated",
          active: false,
        },
      ],
      executeScript: async ({ target }) => {
        probedTabIds.push(target.tabId);
        if (target.tabId === 2) {
          return [
            {
              result: {
                isChisaBot: true,
                authenticated: true,
                userName: "alice",
              },
            },
          ];
        }
        return [{ result: { isChisaBot: true, authenticated: false } }];
      },
    });

    const auth = createExtensionAuth({ chromeApi });
    const detected = await auth.detectSignedInChisaBotTabs();

    expect(probedTabIds).toEqual([2, 4]);
    expect(detected).toEqual([
      {
        tabId: 2,
        origin: "https://bot.example.com",
        title: "ChisaBot Workspace",
        authenticated: true,
        userName: "alice",
      },
    ]);
  });

  test("loginWithPassword falls back to Better Auth on 404 and enrolls device", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(url);
      if (url.endsWith("/auth/login")) {
        return new Response(null, { status: 404 });
      }
      if (url.endsWith("/api/auth/sign-in/email")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.endsWith("/api/devices/enroll")) {
        return new Response(
          JSON.stringify({
            token: "cbd_enrolled_1234567890",
            device: { id: "dev_1", name: "My Browser", ownerUserId: "u_1" },
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 500 });
    }) as unknown as typeof fetch;

    const auth = createExtensionAuth({
      chromeApi: makeChromeApi(),
      fetchImpl,
    });
    const record = await auth.loginWithPassword({
      serverUrl: "https://bot.example.com",
      username: "alice@example.com",
      password: "secret",
    });

    expect(calls).toEqual([
      "https://bot.example.com/auth/login",
      "https://bot.example.com/api/auth/sign-in/email",
      "https://bot.example.com/api/devices/enroll",
    ]);
    expect(record.deviceToken).toBe("cbd_enrolled_1234567890");
    expect(record.deviceId).toBe("dev_1");
    expect(record.userId).toBe("u_1");
  });

  test("loginWithPairingCode and checkToken handle success and 401 revocation", async () => {
    const fetchImpl = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/api/devices/agent/pair")) {
        return new Response(
          JSON.stringify({
            token: "cbd_paired_1234567890",
            device: { id: "dev_pair", name: "Paired Chrome" },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith("/api/devices/agent/self")) {
        return new Response(JSON.stringify({ revoked: true }), { status: 401 });
      }
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;

    const auth = createExtensionAuth({
      chromeApi: makeChromeApi(),
      fetchImpl,
    });
    const record = await auth.loginWithPairingCode({
      serverUrl: "localhost:3000",
      code: "cbp_1234567890abcdefghij",
    });
    expect(record.serverUrl).toBe("http://localhost:3000");
    expect(record.deviceId).toBe("dev_pair");

    const status = await auth.checkToken(record);
    expect(status).toEqual({ ok: false, revoked: true });
  });
});
