import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CliIo, runCli } from "../../scripts/chisabot";

const TOKEN = "cbt_1a2b3c4d_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";
const ME = {
  apiVersion: 1,
  user: {
    id: "user-1",
    email: "owner@example.com",
    name: "Owner",
    role: "admin",
  },
  token: {
    id: "tok-1",
    name: "CLI",
    prefix: "cbt_1a2b3c4d",
    scopes: [
      "conversations:read",
      "conversations:write",
      "events:read",
      "bots:read",
    ],
    status: "active",
    createdAt: "2026-12-24T00:00:00.000Z",
    expiresAt: null,
    lastUsedAt: null,
    revokedAt: null,
  },
  endpoints: { rest: "/api/v1", mcp: "/api/mcp" },
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseResponse(events: unknown[]): Response {
  const encoder = new TextEncoder();
  const text = events
    .map(
      (event, index) => `id: ${index + 1}\ndata: ${JSON.stringify(event)}\n\n`,
    )
    .join("");
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(text));
        controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "text/event-stream" } },
  );
}

type RecordedRequest = {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
};

function makeFetch(options: { tokenValid?: boolean } = {}) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    requests.push({
      url: url.toString(),
      method: init?.method ?? "GET",
      headers,
      body,
    });
    if (url.pathname === "/health") return jsonResponse({ status: "ok" });
    if (url.pathname === "/api/v1/me") {
      if (options.tokenValid === false) {
        return jsonResponse(
          { error: "Invalid API token.", code: "invalid_token" },
          401,
        );
      }
      return jsonResponse(ME);
    }
    if (url.pathname === "/api/v1/bots") {
      return jsonResponse({
        bots: [{ id: "bot-1", name: "Echo", title: "Echo Bot" }],
      });
    }
    if (url.pathname === "/api/v1/conversations" && init?.method === "POST") {
      return jsonResponse(
        { conversation: { id: "ext-created", agentId: "bot-1" } },
        201,
      );
    }
    if (url.pathname === "/api/v1/conversations") {
      return jsonResponse({
        conversations: [
          {
            id: "ext-1",
            name: "Demo",
            agentId: "bot-1",
            createdById: "user-1",
            organizationId: "",
            archived: false,
            createdAt: "2026-12-24T00:00:00.000Z",
            updatedAt: "2026-12-24T00:01:00.000Z",
          },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === "/api/v1/conversations/ext-1") {
      return jsonResponse({
        conversation: {
          id: "ext-1",
          name: "Demo",
          agentId: "bot-1",
          createdById: "user-1",
          organizationId: "",
          archived: false,
          createdAt: "2026-12-24T00:00:00.000Z",
          updatedAt: "2026-12-24T00:01:00.000Z",
        },
        messages: [
          { id: "m1", role: "user", content: "hello" },
          { id: "m2", role: "assistant", content: "pong" },
        ],
      });
    }
    if (
      url.pathname === "/api/v1/conversations/ext-1/messages" &&
      init?.method === "POST"
    ) {
      return jsonResponse(
        {
          accepted: true,
          threadId: "ext-1",
          commandId: "cmd-1",
          runId: "run-1",
          status: "accepted",
        },
        202,
      );
    }
    if (
      url.pathname === "/api/v1/conversations/ext-created/messages" &&
      init?.method === "POST"
    ) {
      return jsonResponse(
        {
          accepted: true,
          threadId: "ext-created",
          commandId: "cmd-2",
          runId: "run-2",
          status: "accepted",
        },
        202,
      );
    }
    if (url.pathname === "/api/v1/conversations/ext-1/events") {
      return sseResponse([
        { type: "RUN_STARTED", threadId: "ext-1", runId: "run-1" },
        {
          type: "TEXT_MESSAGE_CONTENT",
          messageId: "m2",
          delta: "pong",
        },
        { type: "RUN_FINISHED", threadId: "ext-1", runId: "run-1" },
      ]);
    }
    return jsonResponse({ error: "Not found", code: "not_found" }, 404);
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe("chisabot CLI", () => {
  let dir = "";
  let configPath = "";

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "chisabot-cli-"));
    configPath = join(dir, "cli.json");
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  function makeIo(fetchImpl: typeof fetch): {
    io: CliIo;
    out: () => string;
    err: () => string;
  } {
    let out = "";
    let err = "";
    return {
      io: {
        stdout: (text) => {
          out += text;
        },
        stderr: (text) => {
          err += text;
        },
        fetch: fetchImpl,
        env: {},
        configPath,
      },
      out: () => out,
      err: () => err,
    };
  }

  test("login validates the token, stores config with 0600 and token show works", async () => {
    const { fetchImpl, requests } = makeFetch();
    const { io, out } = makeIo(fetchImpl);
    const code = await runCli(
      ["login", "--url", "http://localhost:3001/", "--token", TOKEN],
      io,
    );
    expect(code).toBe(0);
    expect(out()).toContain("Logged in to http://localhost:3001");
    expect(out()).toContain("owner@example.com");
    expect(requests[0]?.url).toBe("http://localhost:3001/api/v1/me");
    expect(requests[0]?.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    const mode = (await stat(configPath)).mode & 0o777;
    expect(mode).toBe(0o600);

    const show = makeIo(fetchImpl);
    expect(await runCli(["token", "show"], show.io)).toBe(0);
    expect(show.out()).toContain("cbt_1a2b3c4d");
    expect(show.out()).toContain("conversations:read");
    expect(show.out()).not.toContain(TOKEN);
  });

  test("login refuses an invalid token without saving", async () => {
    const { fetchImpl } = makeFetch({ tokenValid: false });
    const { io, err } = makeIo(fetchImpl);
    const code = await runCli(
      ["login", "--url", "http://localhost:3001", "--token", TOKEN],
      io,
    );
    expect(code).toBe(1);
    expect(err()).toContain("Invalid API token");
  });

  test("doctor reports health, API and scopes", async () => {
    const { fetchImpl } = makeFetch();
    const ok = makeIo(fetchImpl);
    expect(await runCli(["doctor"], ok.io)).toBe(0);
    expect(ok.out()).toContain("ok   config");
    expect(ok.out()).toContain("ok   server health");
    expect(ok.out()).toContain("ok   external API");
    expect(ok.out()).toContain("ok   token scopes");

    const bad = makeIo(makeFetch({ tokenValid: false }).fetchImpl);
    expect(await runCli(["doctor"], bad.io)).toBe(1);
    expect(bad.out()).toContain("fail external API");
  });

  test("bots list and conversations list/get print results", async () => {
    const { fetchImpl } = makeFetch();
    const bots = makeIo(fetchImpl);
    expect(await runCli(["bots", "list"], bots.io)).toBe(0);
    expect(bots.out()).toContain("bot-1");
    expect(bots.out()).toContain("Echo");

    const list = makeIo(fetchImpl);
    expect(
      await runCli(["conversations", "list", "--limit", "5"], list.io),
    ).toBe(0);
    expect(list.out()).toContain("ext-1");
    expect(list.out()).toContain("Demo");

    const get = makeIo(fetchImpl);
    expect(await runCli(["conversations", "get", "ext-1"], get.io)).toBe(0);
    expect(get.out()).toContain("assistant: pong");

    const json = makeIo(fetchImpl);
    expect(await runCli(["conversations", "list", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out())).toMatchObject({
      conversations: [{ id: "ext-1" }],
    });
  });

  test("chat send creates a conversation when --thread is omitted", async () => {
    const { fetchImpl, requests } = makeFetch();
    const { io, out } = makeIo(fetchImpl);
    const code = await runCli(
      ["chat", "send", "--agent", "bot-1", "hello", "world"],
      io,
    );
    expect(code).toBe(0);
    expect(out()).toContain("accepted thread=ext-created");
    const create = requests.find(
      (request) =>
        request.url.endsWith("/api/v1/conversations") &&
        request.method === "POST",
    );
    expect(create?.body).toEqual({ agentId: "bot-1" });
    const send = requests.find((request) =>
      request.url.endsWith("/api/v1/conversations/ext-created/messages"),
    );
    expect(send?.body).toEqual({ text: "hello world", agentId: "bot-1" });

    const threaded = makeIo(fetchImpl);
    expect(
      await runCli(
        ["chat", "send", "--thread", "ext-1", "--message", "again"],
        threaded.io,
      ),
    ).toBe(0);
    expect(threaded.out()).toContain("accepted thread=ext-1");
  });

  test("events tail streams text deltas and stops at RUN_FINISHED", async () => {
    const { fetchImpl, requests } = makeFetch();
    const { io, out } = makeIo(fetchImpl);
    const code = await runCli(
      ["events", "tail", "--thread", "ext-1", "--command", "cmd-1"],
      io,
    );
    expect(code).toBe(0);
    expect(out()).toContain("pong");
    expect(out()).toContain("finished");
    const request = requests.find((item) => item.url.includes("/events"));
    expect(request?.url).toContain("commandId=cmd-1");
    expect(request?.headers.get("accept")).toBe("text/event-stream");

    const json = makeIo(fetchImpl);
    expect(
      await runCli(["events", "tail", "--thread", "ext-1", "--json"], json.io),
    ).toBe(0);
    expect(json.out()).toContain('"type":"RUN_FINISHED"');
  });

  test("logout removes the stored config and unknown commands exit 2", async () => {
    const { fetchImpl } = makeFetch();
    const { io, out } = makeIo(fetchImpl);
    expect(await runCli(["logout"], io)).toBe(0);
    expect(out()).toContain("Logged out.");
    const missing = makeIo(fetchImpl);
    expect(await runCli(["conversations", "list"], missing.io)).toBe(1);
    expect(missing.err()).toContain("No server URL configured");

    const unknown = makeIo(fetchImpl);
    expect(await runCli(["nope"], unknown.io)).toBe(2);
    expect(unknown.err()).toContain("Unknown command");
  });
});
