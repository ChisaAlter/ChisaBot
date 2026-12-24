import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  AbstractAgent,
  type BaseEvent,
  EventType,
  type RunAgentInput,
} from "@ag-ui/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Hono } from "hono";
import { Observable } from "rxjs";
import type { AgentProfileStore } from "../src/agents/profile-store";
import type { AgentActor } from "../src/agents/profile-types";
import { createApp } from "../src/app";
import { createAuditStore } from "../src/audit";
import type { AppVariables, RoleRepository } from "../src/auth/guards";
import { loadConfig } from "../src/config";
import { createConversationRoutes } from "../src/conversations/routes";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import { createExternalMcpRoutes } from "../src/external-api/mcp";
import {
  createApiTokenRoutes,
  createExternalApiRoutes,
} from "../src/external-api/routes";
import { createLocalConversations } from "../src/local-conversations";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");
const OWNER_ID = "user-ext-owner";
const OTHER_ID = "user-ext-other";
const BOT_ID = "bot-ext-echo";

const baseEnv = {
  NODE_ENV: "test",
  DATABASE_URL: "pglite://memory",
  KEY_ENCRYPTION_KEY: Buffer.alloc(32, 21).toString("base64"),
  CHISABOT_SINGLE_USER: "true",
  CHISABOT_EXTERNAL_API: "1",
};

class EchoAgent extends AbstractAgent {
  constructor() {
    super({ agentId: BOT_ID });
  }

  run(input: RunAgentInput): Observable<BaseEvent> {
    return new Observable((subscriber) => {
      const messageId = `asst-${randomUUID()}`;
      subscriber.next({
        type: EventType.RUN_STARTED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_START,
        messageId,
        role: "assistant",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_CONTENT,
        messageId,
        delta: "pong",
      } as BaseEvent);
      subscriber.next({
        type: EventType.TEXT_MESSAGE_END,
        messageId,
      } as BaseEvent);
      subscriber.next({
        type: EventType.RUN_FINISHED,
        threadId: input.threadId,
        runId: input.runId,
      } as BaseEvent);
      subscriber.complete();
    });
  }

  override clone(): EchoAgent {
    return new EchoAgent();
  }
}

const fakeBotProfile = {
  id: BOT_ID,
  name: "Echo",
  title: "Echo Bot",
  roleDescription: "Replies pong",
  visibility: "private",
  systemOwned: false,
  hidden: false,
  pinned: false,
  endpoint: null,
  hasAuth: false,
};

const fakeAgentProfileStore = {
  list: async () => [fakeBotProfile],
  get: async (_actor: AgentActor, id: string) =>
    id === BOT_ID ? fakeBotProfile : null,
} as unknown as AgentProfileStore;

const roleRepository: RoleRepository = {
  rolesForUser: async (userId) => {
    if (userId === OWNER_ID) return ["admin"];
    if (userId === OTHER_ID) return ["user"];
    return [];
  },
};

const testGuard = async (
  context: {
    req: { header: (name: string) => string | undefined };
    set: (key: "actor", value: AppVariables["actor"]) => void;
  },
  next: () => Promise<void>,
) => {
  const userId = context.req.header("x-test-user") ?? OWNER_ID;
  context.set("actor", {
    id: userId,
    email: `${userId}@example.com`,
    name: userId,
    role: userId === OWNER_ID ? "admin" : "user",
  });
  await next();
};

function authHeader(token: string) {
  return { authorization: `Bearer ${token}` };
}

async function waitForRun(
  backend: Awaited<ReturnType<typeof createLocalConversations>>,
  threadId: string,
) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!(await backend.runner.isRunning({ threadId }))) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("run did not finish");
}

describe("external API, MCP and token management", () => {
  let handle: PgliteDatabaseHandle | null = null;
  let backend: Awaited<ReturnType<typeof createLocalConversations>>;
  let app: Hono<{ Variables: AppVariables }>;
  let nowMs = Date.parse("2026-12-24T00:00:00.000Z");
  let auditStore: ReturnType<typeof createAuditStore>;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await handle.db.insert(users).values([
      { id: OWNER_ID, email: "owner@example.com", name: "Owner" },
      { id: OTHER_ID, email: "other@example.com", name: "Other" },
    ]);
    backend = await createLocalConversations(handle.db, {
      releaseLocksOnStart: false,
    });
    auditStore = createAuditStore(handle.db);
    const conversationHandler = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => new EchoAgent(),
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => ({ id: OWNER_ID, role: "admin" }),
    });
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE: "50",
    });
    app = new Hono<{ Variables: AppVariables }>();
    app.route(
      "/api/settings/api-tokens",
      createApiTokenRoutes({
        config,
        database: handle.db,
        requireUser: testGuard as never,
        auditStore,
        now: () => nowMs,
      }),
    );
    const deps = {
      config,
      database: handle.db,
      auditStore,
      roleRepository,
      conversationHandler,
      localBackend: backend,
      agentProfileStore: fakeAgentProfileStore,
      now: () => nowMs,
    };
    app.route("/api/v1", createExternalApiRoutes(deps));
    app.route("/api/mcp", createExternalMcpRoutes(deps));
  }, 30_000);

  afterAll(async () => {
    await handle?.close();
    handle = null;
  });

  function requireHandle(): PgliteDatabaseHandle {
    if (!handle) throw new Error("PGlite handle unavailable");
    return handle;
  }

  async function createToken(
    scopes: string[],
    options: { expiresInDays?: number | null; user?: string } = {},
  ): Promise<{ id: string; secret: string; prefix: string }> {
    const response = await app.request(
      "http://localhost/api/settings/api-tokens",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": options.user ?? OWNER_ID,
        },
        body: JSON.stringify({
          name: `token-${randomUUID().slice(0, 8)}`,
          scopes,
          ...(options.expiresInDays !== undefined
            ? { expiresInDays: options.expiresInDays }
            : {}),
        }),
      },
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as {
      token: { id: string; prefix: string };
      secret: string;
    };
    return {
      id: body.token.id,
      secret: body.secret,
      prefix: body.token.prefix,
    };
  }

  test("external API is off by default and answers 404", async () => {
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_EXTERNAL_API: undefined,
    });
    const defaultApp = createApp(config);
    const rest = await defaultApp.request("http://localhost/api/v1/me", {
      headers: authHeader(
        "cbt_00000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ),
    });
    expect(rest.status).toBe(404);
    expect(await rest.json()).toMatchObject({ code: "external_api_disabled" });
    const mcp = await defaultApp.request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    expect(mcp.status).toBe(404);
    expect(await mcp.json()).toMatchObject({ code: "external_api_disabled" });
  });

  test("token lifecycle stores only hashes, enforces scopes and audits", async () => {
    const created = await createToken(["conversations:read"], {
      expiresInDays: 30,
    });
    expect(created.secret.startsWith("cbt_")).toBe(true);
    expect(created.prefix).toBe(created.secret.slice(0, 12));

    const rawRows = await requireHandle().db.$client.unsafe<
      { token_hash: string; token_prefix: string; scopes: unknown }[]
    >(
      "SELECT token_hash, token_prefix, scopes FROM chisabot_api_tokens WHERE id = $1",
      [created.id],
    );
    expect(rawRows[0]?.token_hash).toBe(
      createHash("sha256").update(created.secret).digest("hex"),
    );
    expect(rawRows[0]?.token_hash).not.toContain(created.secret);
    expect(rawRows[0]?.token_prefix).toBe(created.prefix);

    const list = await app.request("http://localhost/api/settings/api-tokens", {
      headers: { "x-test-user": OWNER_ID },
    });
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      enabled: boolean;
      tokens: Array<Record<string, unknown>>;
    };
    expect(listBody.enabled).toBe(true);
    const listed = listBody.tokens.find((token) => token.id === created.id);
    expect(listed).toMatchObject({
      prefix: created.prefix,
      scopes: ["conversations:read"],
      status: "active",
    });
    expect(JSON.stringify(listBody)).not.toContain(created.secret);

    const me = await app.request("http://localhost/api/v1/me", {
      headers: authHeader(created.secret),
    });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({
      apiVersion: 1,
      user: { id: OWNER_ID, email: "owner@example.com", role: "admin" },
      token: { id: created.id, scopes: ["conversations:read"] },
    });

    const denied = await app.request("http://localhost/api/v1/bots", {
      headers: authHeader(created.secret),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      code: "insufficient_scope",
      requiredScope: "bots:read",
    });

    const otherRevoke = await app.request(
      `http://localhost/api/settings/api-tokens/${created.id}`,
      { method: "DELETE", headers: { "x-test-user": OTHER_ID } },
    );
    expect(otherRevoke.status).toBe(404);

    const revoke = await app.request(
      `http://localhost/api/settings/api-tokens/${created.id}`,
      { method: "DELETE", headers: { "x-test-user": OWNER_ID } },
    );
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toMatchObject({ revoked: true });

    const afterRevoke = await app.request("http://localhost/api/v1/me", {
      headers: authHeader(created.secret),
    });
    expect(afterRevoke.status).toBe(401);
    expect(await afterRevoke.json()).toMatchObject({ code: "revoked_token" });

    const auditRows = await requireHandle().db.$client.unsafe<
      { event_type: string; payload: Record<string, unknown> }[]
    >(
      "SELECT event_type, payload FROM audit_events WHERE event_type IN ('api_token.created','api_token.revoked','external_api.request','external_api.auth_failed') ORDER BY created_at",
    );
    const types = auditRows.map((row) => row.event_type);
    expect(types).toContain("api_token.created");
    expect(types).toContain("api_token.revoked");
    expect(types).toContain("external_api.request");
    expect(types).toContain("external_api.auth_failed");
    expect(JSON.stringify(auditRows)).not.toContain(created.secret);
  });

  test("token validation rejects bad input and expiry is enforced", async () => {
    const badScopes = await app.request(
      "http://localhost/api/settings/api-tokens",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": OWNER_ID,
        },
        body: JSON.stringify({ name: "bad", scopes: ["admin:all"] }),
      },
    );
    expect(badScopes.status).toBe(400);
    const badExpiry = await app.request(
      "http://localhost/api/settings/api-tokens",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": OWNER_ID,
        },
        body: JSON.stringify({
          name: "bad",
          scopes: ["bots:read"],
          expiresInDays: 99999,
        }),
      },
    );
    expect(badExpiry.status).toBe(400);

    const expiring = await createToken(["bots:read"], { expiresInDays: 1 });
    const valid = await app.request("http://localhost/api/v1/bots", {
      headers: authHeader(expiring.secret),
    });
    expect(valid.status).toBe(200);
    const validBody = (await valid.json()) as { bots: Array<{ id: string }> };
    expect(validBody.bots[0]?.id).toBe(BOT_ID);

    const original = nowMs;
    nowMs = original + 2 * 86_400_000;
    try {
      const expired = await app.request("http://localhost/api/v1/me", {
        headers: authHeader(expiring.secret),
      });
      expect(expired.status).toBe(401);
      expect(await expired.json()).toMatchObject({ code: "expired_token" });
    } finally {
      nowMs = original;
    }

    const missing = await app.request("http://localhost/api/v1/me");
    expect(missing.status).toBe(401);
    expect(await missing.json()).toMatchObject({ code: "missing_token" });
    const invalid = await app.request("http://localhost/api/v1/me", {
      headers: authHeader("not-a-token"),
    });
    expect(invalid.status).toBe(401);
    expect(await invalid.json()).toMatchObject({ code: "invalid_token" });
  });

  test("per-token rate limit returns 429 with Retry-After and audits", async () => {
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE: "2",
    });
    const limitedApp = new Hono<{ Variables: AppVariables }>();
    limitedApp.route(
      "/api/v1",
      createExternalApiRoutes({
        config,
        database: requireHandle().db,
        auditStore,
        roleRepository,
        localBackend: backend,
        agentProfileStore: fakeAgentProfileStore,
        now: () => nowMs,
      }),
    );
    const token = await createToken(["bots:read"]);
    const first = await limitedApp.request("http://localhost/api/v1/bots", {
      headers: authHeader(token.secret),
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ratelimit-limit")).toBe("2");
    const second = await limitedApp.request("http://localhost/api/v1/bots", {
      headers: authHeader(token.secret),
    });
    expect(second.status).toBe(200);
    const third = await limitedApp.request("http://localhost/api/v1/bots", {
      headers: authHeader(token.secret),
    });
    expect(third.status).toBe(429);
    expect(third.headers.get("retry-after")).toBeTruthy();
    expect(await third.json()).toMatchObject({ code: "rate_limited" });
    const rows = await requireHandle().db.$client.unsafe<
      { event_type: string }[]
    >(
      "SELECT event_type FROM audit_events WHERE event_type = 'external_api.rate_limited'",
    );
    expect(rows.length).toBeGreaterThan(0);
  });

  test("REST endpoints create, list, send, read, export and stream events", async () => {
    const token = await createToken([
      "conversations:read",
      "conversations:write",
      "events:read",
      "bots:read",
    ]);
    const headers = {
      ...authHeader(token.secret),
      "content-type": "application/json",
    };

    const created = await app.request("http://localhost/api/v1/conversations", {
      method: "POST",
      headers,
      body: JSON.stringify({ agentId: BOT_ID, name: "External test" }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      conversation: { id: string; agentId: string; name: string };
    };
    expect(createdBody.conversation.agentId).toBe(BOT_ID);
    expect(createdBody.conversation.name).toBe("External test");
    const threadId = createdBody.conversation.id;

    const list = await app.request(
      "http://localhost/api/v1/conversations?limit=10",
      { headers: authHeader(token.secret) },
    );
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as {
      conversations: Array<{ id: string }>;
    };
    expect(listBody.conversations.some((item) => item.id === threadId)).toBe(
      true,
    );

    const sent = await app.request(
      `http://localhost/api/v1/conversations/${threadId}/messages`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "hello" }),
      },
    );
    expect(sent.status).toBe(202);
    const receipt = (await sent.json()) as {
      accepted: boolean;
      threadId: string;
      commandId: string;
      runId: string;
    };
    expect(receipt).toMatchObject({ accepted: true, threadId });
    await waitForRun(backend, threadId);

    const conversation = await app.request(
      `http://localhost/api/v1/conversations/${threadId}`,
      { headers: authHeader(token.secret) },
    );
    expect(conversation.status).toBe(200);
    const conversationBody = (await conversation.json()) as {
      conversation: { id: string };
      messages: Array<{ role?: string; content?: unknown }>;
    };
    expect(conversationBody.conversation.id).toBe(threadId);
    expect(
      conversationBody.messages.some(
        (message) => message.role === "user" && message.content === "hello",
      ),
    ).toBe(true);
    expect(
      conversationBody.messages.some((message) => message.role === "assistant"),
    ).toBe(true);

    const exported = await app.request(
      `http://localhost/api/v1/conversations/${threadId}/export`,
      { headers: authHeader(token.secret) },
    );
    expect(exported.status).toBe(200);
    expect(exported.headers.get("content-disposition")).toContain(
      "attachment;",
    );
    expect(await exported.json()).toMatchObject({
      format: "chisabot-conversation-export",
      version: 1,
      conversation: { id: threadId },
    });

    const events = await app.request(
      `http://localhost/api/v1/conversations/${threadId}/events?commandId=${encodeURIComponent(receipt.commandId)}`,
      { headers: authHeader(token.secret) },
    );
    expect(events.status).toBe(200);
    expect(events.headers.get("content-type")).toContain("text/event-stream");
    const eventText = await events.text();
    expect(eventText).toContain("pong");
    expect(eventText).toContain("RUN_FINISHED");

    const crossUserToken = await createToken(
      ["conversations:read", "conversations:write", "events:read"],
      { user: OTHER_ID },
    );
    const crossRead = await app.request(
      `http://localhost/api/v1/conversations/${threadId}`,
      { headers: authHeader(crossUserToken.secret) },
    );
    expect(crossRead.status).toBe(404);
    const crossSend = await app.request(
      `http://localhost/api/v1/conversations/${threadId}/messages`,
      {
        method: "POST",
        headers: {
          ...authHeader(crossUserToken.secret),
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "intrude" }),
      },
    );
    expect(crossSend.status).toBe(404);
  });

  test("createApp mounts token management, REST and MCP when enabled", async () => {
    const config = loadConfig({
      ...baseEnv,
      CHISABOT_EXTERNAL_API_RATE_LIMIT_PER_MINUTE: "50",
    });
    const conversationHandler = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => new EchoAgent(),
        resolveAgentsForActor: async () => ({}),
      },
      identifyActor: async () => ({ id: OWNER_ID, role: "admin" }),
    });
    const mounted = createApp(
      config,
      undefined,
      roleRepository,
      undefined,
      undefined,
      undefined,
      conversationHandler,
      undefined,
      undefined,
      fakeAgentProfileStore,
      undefined,
      undefined,
      auditStore,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      requireHandle().db,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      backend,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { singleUserGuard: testGuard as never },
    );
    const created = await mounted.request(
      "http://localhost/api/settings/api-tokens",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": OWNER_ID,
        },
        body: JSON.stringify({
          name: "mounted",
          scopes: ["conversations:read", "bots:read"],
        }),
      },
    );
    expect(created.status).toBe(201);
    const { secret } = (await created.json()) as { secret: string };
    const me = await mounted.request("http://localhost/api/v1/me", {
      headers: authHeader(secret),
    });
    expect(me.status).toBe(200);
    const bots = await mounted.request("http://localhost/api/v1/bots", {
      headers: authHeader(secret),
    });
    expect(bots.status).toBe(200);
    const conversations = await mounted.request(
      "http://localhost/api/v1/conversations",
      { headers: authHeader(secret) },
    );
    expect(conversations.status).toBe(200);
    const mcp = await mounted.request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        ...authHeader(secret),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      }),
    });
    expect(mcp.status).toBe(200);
  });

  test("MCP Streamable HTTP exposes scoped tools over JSON-RPC", async () => {
    const token = await createToken([
      "bots:read",
      "conversations:read",
      "conversations:write",
      "events:read",
    ]);
    const mcpHeaders = {
      ...authHeader(token.secret),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    const rpc = async (method: string, params?: unknown, id = 1) => {
      const response = await app.request("http://localhost/api/mcp", {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as {
        result?: Record<string, unknown>;
        error?: unknown;
      };
    };

    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    expect(init.result).toMatchObject({
      serverInfo: { name: "chisabot" },
      capabilities: { tools: {} },
    });

    const listed = await rpc("tools/list", {}, 2);
    const tools = (listed.result?.tools ?? []) as Array<{ name: string }>;
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "list_bots",
        "list_conversations",
        "get_conversation",
        "get_conversation_events",
        "create_conversation",
        "send_message",
      ]),
    );

    const bots = await rpc(
      "tools/call",
      { name: "list_bots", arguments: {} },
      3,
    );
    const botsContent = bots.result?.content as Array<{ text: string }>;
    expect(botsContent[0]?.text).toContain(BOT_ID);

    const readOnlyToken = await createToken(["conversations:read"]);
    const denied = await app.request("http://localhost/api/mcp", {
      method: "POST",
      headers: {
        ...authHeader(readOnlyToken.secret),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: { name: "list_bots", arguments: {} },
      }),
    });
    expect(denied.status).toBe(200);
    const deniedBody = (await denied.json()) as {
      result?: { isError?: boolean; content?: Array<{ text: string }> };
    };
    expect(deniedBody.result?.isError).toBe(true);
    expect(deniedBody.result?.content?.[0]?.text).toContain(
      "insufficient_scope",
    );

    const unauthenticated = await app.request("http://localhost/api/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
  });

  test("MCP SDK client connects over Streamable HTTP and calls a tool", async () => {
    const token = await createToken(["bots:read", "conversations:read"]);
    const transport = new StreamableHTTPClientTransport(
      new URL("http://localhost/api/mcp"),
      {
        requestInit: { headers: authHeader(token.secret) },
        fetch: async (input, init) =>
          app.request(input instanceof URL ? input.toString() : input, init),
      },
    );
    const client = new Client({ name: "chisabot-test", version: "1.0.0" });
    await client.connect(transport);
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain("list_bots");
      const result = await client.callTool({
        name: "list_bots",
        arguments: {},
      });
      const content = result.content as Array<{ type: string; text?: string }>;
      expect(content[0]?.text).toContain(BOT_ID);
    } finally {
      await client.close();
    }
  });
});
