import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import type {
  ChannelShareSummaryResponse,
  ChannelShareView,
  TranscriptExportJson,
} from "../../shared/channel-export";
import type { AgentActor } from "../src/agents/profile-types";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import {
  createPublicShareRoutes,
  scanTranscriptSecrets,
  SNAPSHOT_CSP,
} from "../src/channels/export-service";
import {
  type ChannelStore,
  createChannelRoutes,
} from "../src/channels/routes";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = resolve(import.meta.dir, "..", "drizzle");

function toPgliteUrl(dirPath: string): string {
  const norm = dirPath.replace(/\\/g, "/");
  return norm.startsWith("/") ? `pglite://${norm}` : `pglite:///${norm}`;
}

const OWNER: AuthenticatedActor = {
  id: "user-owner",
  email: "owner@example.com",
  name: "Owner",
  role: "admin",
  image: null,
};

const OTHER_USER: AuthenticatedActor = {
  id: "user-other",
  email: "other@example.com",
  name: "Other",
  role: "user",
  image: null,
};

describe("1:1 channel transcript export & read-only snapshot links", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  let authedApp: Hono<{ Variables: AppVariables }>;
  let publicApp: Hono;
  let currentActor: AuthenticatedActor = OWNER;

  const CHANNEL_ID = "ch-1on1-main";
  const THREAD_ID = "th-1on1-main";
  const EMPTY_CHANNEL_ID = "ch-1on1-empty";
  const EMPTY_THREAD_ID = "th-1on1-empty";
  const BOT_ID = "bot-chisa";

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-export-shares-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    const sql = handle.db.$client;
    await ensureAllRuntimeTables(sql);

    // Ensure local threads/events tables exist (created lazily by local-conversations in prod).
    await sql.unsafe(`
      CREATE TABLE IF NOT EXISTS chisabot_local_threads (
        id text PRIMARY KEY,
        owner_user_id text NOT NULL,
        agent_id text NOT NULL,
        messages jsonb NOT NULL DEFAULT '[]'::jsonb,
        state jsonb NOT NULL DEFAULT '{}'::jsonb,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS chisabot_local_events (
        id bigserial PRIMARY KEY,
        thread_id text NOT NULL,
        sequence bigint NOT NULL DEFAULT 0,
        event jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS chisabot_thread_inbox (
        id text PRIMARY KEY,
        thread_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS chisabot_conversation_commands (
        command_id text PRIMARY KEY,
        thread_id text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
    `);

    await sql.unsafe(
      `INSERT INTO agents (id, name, type, configuration)
       VALUES ($1, $2, 'built_in', '{}'::jsonb)`,
      [BOT_ID, "Chisa 助手"],
    );

    await sql.unsafe(
      `INSERT INTO channels (id, name, description, summary, last_message_at)
       VALUES ($1, $2, '', $3, now()), ($4, $5, '', NULL, NULL)`,
      [
        CHANNEL_ID,
        "Chisa 助手",
        "产品发布检查清单",
        EMPTY_CHANNEL_ID,
        "Chisa 助手",
      ],
    );

    const longMessages: unknown[] = [
      {
        id: "sys-1",
        role: "system",
        content: "INTERNAL SYSTEM PROMPT SHOULD NEVER LEAK",
      },
      {
        id: "u-1",
        role: "user",
        content: "⟦chisabot:meta=1⟧\n帮我整理一份 SaaS 发布检查清单。",
      },
      {
        id: "r-1",
        role: "reasoning",
        content: "INTERNAL REASONING SHOULD NEVER LEAK",
      },
      {
        id: "a-1",
        role: "assistant",
        content: "好的，先看 **稳定性** 与 <script>alert('xss')</script> 校验。",
        toolCalls: [
          {
            id: "tc-1",
            type: "function",
            function: { name: "web_search", arguments: '{"q":"checklist"}' },
          },
        ],
      },
      {
        id: "t-1",
        role: "tool",
        content: "RAW TOOL PAYLOAD SHOULD NEVER LEAK",
      },
    ];

    // Append 115 more messages to verify full history export (no client tail truncation).
    for (let i = 2; i <= 60; i += 1) {
      longMessages.push({
        id: `u-${i}`,
        role: "user",
        content: `第 ${i} 轮提问`,
        metadata: { createdAt: `2026-10-01T10:${String(i % 60).padStart(2, "0")}:00.000Z` },
      });
      longMessages.push({
        id: `a-${i}`,
        role: "assistant",
        content: `第 ${i} 轮回答`,
        metadata: { createdAt: `2026-10-01T10:${String(i % 60).padStart(2, "0")}:30.000Z` },
      });
    }

    await sql.unsafe(
      `INSERT INTO chisabot_local_threads (id, owner_user_id, agent_id, messages)
       VALUES ($1, $2, $3, $4::text::jsonb), ($5, $2, $3, '[]'::jsonb)`,
      [
        THREAD_ID,
        OWNER.id,
        BOT_ID,
        JSON.stringify(longMessages),
        EMPTY_THREAD_ID,
      ],
    );

    // Authoritative timestamps for legacy messages missing metadata.createdAt (u-1, a-1)
    await sql.unsafe(
      `INSERT INTO chisabot_local_events (thread_id, run_id, sequence, event, created_at)
       VALUES
         ($1, 'run-1', 1, $2::text::jsonb, '2026-10-01T09:00:00.000Z'::timestamptz),
         ($1, 'run-1', 2, $3::text::jsonb, '2026-10-01T09:00:05.000Z'::timestamptz)`,
      [
        THREAD_ID,
        JSON.stringify({
          type: "RUN_STARTED",
          input: { messages: [{ id: "u-1", role: "user" }] },
        }),
        JSON.stringify({
          type: "TEXT_MESSAGE_START",
          messageId: "a-1",
        }),
      ],
    );

    const fakeChannelStore = {
      get: async (actor: AgentActor, channelId: string) => {
        if (actor.id !== OWNER.id) return null;
        if (channelId === CHANNEL_ID) {
          return {
            id: CHANNEL_ID,
            name: "Chisa 助手",
            agentIds: [BOT_ID],
            threadId: THREAD_ID,
            active: true,
            lastMessageAt: new Date("2026-10-01T10:59:30.000Z"),
          };
        }
        if (channelId === EMPTY_CHANNEL_ID) {
          return {
            id: EMPTY_CHANNEL_ID,
            name: "Chisa 助手",
            agentIds: [BOT_ID],
            threadId: EMPTY_THREAD_ID,
            active: true,
            lastMessageAt: null,
          };
        }
        return null;
      },
    } as unknown as ChannelStore;

    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      c.set("actor", currentActor);
      await next();
    };

    authedApp = new Hono<{ Variables: AppVariables }>();
    authedApp.route(
      "/api/channels",
      createChannelRoutes(
        fakeChannelStore,
        requireUser,
        undefined,
        undefined,
        handle.db,
      ),
    );

    publicApp = new Hono();
    publicApp.route("/s", createPublicShareRoutes(handle.db));
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  }, 15_000);

  test("exports full Markdown history with authoritative timestamps, prefix stripping, and role filtering", async () => {
    currentActor = OWNER;
    const res = await authedApp.request(
      `/api/channels/${CHANNEL_ID}/export?format=md&download=1`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("content-disposition")).toContain("attachment");

    const md = await res.text();
    expect(md).toContain("# 产品发布检查清单");
    expect(md).toContain("## 你 · 2026-10-01T09:00:00.000Z");
    expect(md).toContain("## Chisa 助手 · 2026-10-01T09:00:05.000Z");
    expect(md).toContain("帮我整理一份 SaaS 发布检查清单。");
    expect(md).toContain("第 60 轮回答");
    // Stripped prefix & excluded internal roles
    expect(md).not.toContain("⟦chisabot:");
    expect(md).not.toContain("INTERNAL SYSTEM PROMPT");
    expect(md).not.toContain("INTERNAL REASONING");
    expect(md).not.toContain("RAW TOOL PAYLOAD");
    // Tool summary excluded by default
    expect(md).not.toContain("工具调用：web_search");
  });

  test("exports JSON with optional tool summaries and optional timestamp omission", async () => {
    currentActor = OWNER;
    const res = await authedApp.request(
      `/api/channels/${CHANNEL_ID}/export?format=json&timestamps=0&tools=1`,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as TranscriptExportJson;
    expect(data.version).toBe(1);
    expect(data.title).toBe("产品发布检查清单");
    expect(data.botName).toBe("Chisa 助手");
    expect(data.messageCount).toBe(120);
    expect(data.includeTimestamps).toBe(false);
    expect(data.includeToolSummaries).toBe(true);
    expect(data.messages[0]?.createdAt).toBeNull();
    expect(data.messages[1]?.toolCalls).toEqual([{ name: "web_search" }]);
  });

  test("rejects empty / zero-message channel for export and share creation", async () => {
    currentActor = OWNER;
    const exportRes = await authedApp.request(
      `/api/channels/${EMPTY_CHANNEL_ID}/export?format=md`,
    );
    expect(exportRes.status).toBe(400);

    const shareRes = await authedApp.request(
      `/api/channels/${EMPTY_CHANNEL_ID}/shares`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: "7d" }),
      },
    );
    expect(shareRes.status).toBe(400);
  });

  test("blocks cross-user access to export and shares endpoints with 404", async () => {
    currentActor = OTHER_USER;
    expect(
      (await authedApp.request(`/api/channels/${CHANNEL_ID}/export?format=md`))
        .status,
    ).toBe(404);
    expect(
      (await authedApp.request(`/api/channels/${CHANNEL_ID}/shares`)).status,
    ).toBe(404);
    expect(
      (
        await authedApp.request(`/api/channels/${CHANNEL_ID}/shares`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expiresIn: "7d" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await authedApp.request(`/api/channels/${CHANNEL_ID}/shares/fake-id`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);
  });

  test("creates immutable sandboxed snapshot link, redirects /s/:slug to /s/:slug/, and revokes immediately", async () => {
    if (!handle) throw new Error("DB not ready");
    currentActor = OWNER;

    // 1. Summary before creating share
    const summaryRes = await authedApp.request(
      `/api/channels/${CHANNEL_ID}/shares`,
    );
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as ChannelShareSummaryResponse;
    expect(summary.messageCount).toBe(120);
    expect(summary.secretFindings).toEqual([]);
    expect(summary.shares).toEqual([]);

    // 2. Create share link
    const createRes = await authedApp.request(
      `/api/channels/${CHANNEL_ID}/shares`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expiresIn: "7d" }),
      },
    );
    expect(createRes.status).toBe(201);
    const { share } = (await createRes.json()) as { share: ChannelShareView };
    expect(share.slug).toMatch(/^[a-z0-9]{16}$/);
    expect(share.path).toBe(`/s/${share.slug}/`);
    expect(share.expiresAt).not.toBeNull();

    // 3. Append a new message AFTER snapshot creation — must NOT leak into snapshot
    await handle.db.$client.unsafe(
      `UPDATE chisabot_local_threads
       SET messages = messages || $2::text::jsonb
       WHERE id = $1`,
      [
        THREAD_ID,
        JSON.stringify([
          {
            id: "u-after-snapshot",
            role: "user",
            content: "SNAPSHOT_AFTER_SECRET_MESSAGE",
          },
        ]),
      ],
    );

    // 4. Redirect without trailing slash
    const redirectRes = await publicApp.request(`/s/${share.slug}`);
    expect(redirectRes.status).toBe(301);
    expect(redirectRes.headers.get("location")).toBe(`/s/${share.slug}/`);

    // 5. Public snapshot response headers & HTML content
    const snapRes = await publicApp.request(`/s/${share.slug}/`);
    expect(snapRes.status).toBe(200);
    const csp = snapRes.headers.get("content-security-policy") ?? "";
    expect(csp).toBe(SNAPSHOT_CSP);
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).not.toContain("allow-scripts");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("form-action 'none'");

    const html = await snapRes.text();
    expect(html).toContain("产品发布检查清单");
    expect(html).toContain("帮我整理一份 SaaS 发布检查清单。");
    // Escaped XSS payload, zero script tags
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&#39;xss&#39;)&lt;/script&gt;");
    // Immutable: later message must not appear
    expect(html).not.toContain("SNAPSHOT_AFTER_SECRET_MESSAGE");
    // Internal payloads must not appear
    expect(html).not.toContain("INTERNAL SYSTEM PROMPT");
    expect(html).not.toContain("RAW TOOL PAYLOAD");

    // 6. Revoke share link -> immediate 404
    const delRes = await authedApp.request(
      `/api/channels/${CHANNEL_ID}/shares/${share.id}`,
      { method: "DELETE" },
    );
    expect(delRes.status).toBe(204);

    const afterRevokeRes = await publicApp.request(`/s/${share.slug}/`);
    expect(afterRevokeRes.status).toBe(404);
    expect(afterRevokeRes.headers.get("content-security-policy")).toBe(
      SNAPSHOT_CSP,
    );
  });

  test("scanTranscriptSecrets detects common secret patterns without false positives on placeholders", () => {
    const clean = scanTranscriptSecrets([
      { text: "请设置 api_key=your_api_key 或 token=placeholder" },
    ]);
    expect(clean).toEqual([]);

    const dirty = scanTranscriptSecrets([
      {
        text: "我的 key 是 sk-proj-1234567890abcdefghijklmnop 和 ghp_1234567890abcdefghijklmno",
      },
    ]);
    expect(dirty.map((d) => d.rule).sort()).toEqual([
      "api-key",
      "github-token",
    ]);
  });
});
