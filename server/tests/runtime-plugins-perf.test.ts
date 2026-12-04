import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { EventType, type Message } from "@ag-ui/client";
import { Hono } from "hono";
import { of } from "rxjs";
import { createAuthApp } from "../../deploy/public/auth/server";
import { startMockServer } from "../../perf/mock-server.mjs";
import {
  computeEventTimingBreakdown,
  isValidSummary,
  parseRawOutArg,
  selectWinningInteractionEvent,
  summarizeRuns,
} from "../../perf/summary.mjs";
import { canUseServerHost } from "../../shared/agent-providers";
import { exploreModel } from "../../shared/verification/model-checker";
import {
  createGatewayRequireUser,
  GATEWAY_IDENTITY_HEADER,
  signGatewayIdentity,
} from "../src/auth/gateway-identity";
import {
  createGatewayRoleSyncRoutes,
  createGatewayRoleVersionCoordinator,
  type GatewayRoleVersionEntry,
  type GatewayRoleVersionStore,
} from "../src/auth/gateway-role-sync";
import type { AuthenticatedActor } from "../src/auth/guards";
import type { ChisaBotRole } from "../src/auth/roles";
import {
  CHANNEL_ACTIVITY_TOPIC,
  createChannelEventHub,
  dispatchChannelActivityPayload,
  publishChannelAccountSignal,
} from "../src/channels/events";
import {
  createMediaModels,
  MediaModelsError,
} from "../src/chat-files/media-models";
import { createModelKeyPool } from "../src/conversations/key-pool";
import {
  assertConversationAdmissionOpenAsync,
  clearMaintenanceProbeCache,
  ConversationMaintenanceError,
  conversationAdmissionClosedAsync,
  MAINTENANCE_PROBE_CACHE_TTL_MS,
} from "../src/conversations/maintenance";
import { createModelConnectionProxy } from "../src/conversations/model-connection-proxy";
import { createPlanModelProxy } from "../src/conversations/plan-model-proxy";
import { setVerifiedConversationContext } from "../src/conversations/request-context";
import { createConversationRoutes } from "../src/conversations/routes";
import { encryptSecret } from "../src/credentials";
import type { Database } from "../src/db/client";
import { createLocalAgentService } from "../src/local-agents/service";
import {
  createIncrementalMessageCapture,
  createLocalConversations,
  type LocalConversationBackend,
  prepareConversationMessages,
  SNAPSHOT_CHECKPOINT_MS,
} from "../src/local-conversations";
import { createMemoryNotes } from "../src/memory-notes/service";
import * as modelConnectionContext from "../src/model-connection-context";
import {
  createModelSettingsService,
  type ModelSettingsSnapshot,
  type ModelSettingsStore,
} from "../src/model-settings";
import {
  createMcpEnhancementStore,
  createMemoryMcpEnhancementStorage,
  type McpEnhancementStorage,
} from "../src/plugins/mcp-enhancements";
import {
  createMemoryQuotaStorage,
  createQuotaService,
  QuotaExceededError,
} from "../src/quotas/service";
import { createInternalQuiesceRoutes } from "../src/runtime/quiesce";
import {
  THREAD_MESSAGES_DELTA_HANDLED_HEADER,
  threadMessagesDelta,
} from "../src/thread-messages-delta";

const { resolveScopedAgentModel, withModelConnectionScope } =
  modelConnectionContext;
const ENCRYPTION_KEY = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

describe("local-conversations streaming hot path & metadata projection", () => {
  test("SNAPSHOT_CHECKPOINT_MS is raised to 1000ms to cut PG WAL write amplification", () => {
    expect(SNAPSHOT_CHECKPOINT_MS).toBe(1_000);
  });

  test("prepareConversationMessages short-circuits sanitize and event when privateIds is empty", () => {
    const stored: Message[] = [
      { id: "u1", role: "user", content: "hello" },
      { id: "a1", role: "assistant", content: "hi" },
    ];
    const input: Message[] = [
      ...stored,
      { id: "u2", role: "user", content: "follow up" },
    ];
    const prepared = prepareConversationMessages(stored, input);
    const stateObj = { nested: { count: 42 }, items: [1, 2, 3] };
    expect(prepared.sanitize(stateObj)).toBe(stateObj);

    const deltaEvent = {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "a2",
      delta: "chunk",
    };
    expect(prepared.event(deltaEvent)).toBe(deltaEvent);
  });

  test("createIncrementalMessageCapture reuses finalized prefix references and freezes prior snapshots against mutation", () => {
    const capturer = createIncrementalMessageCapture();
    const history: Message[] = Array.from({ length: 50 }, (_, index) => ({
      id: `m-${index}`,
      role: index % 2 === 0 ? "user" : "assistant",
      content: `history-${index}`,
    }));
    const liveTail: Message = {
      id: "live-1",
      role: "assistant",
      content: "A",
    };
    const source: Message[] = [...history, liveTail];

    const snap1 = capturer.capture(source, {
      type: EventType.TEXT_MESSAGE_START,
      messageId: "live-1",
    });
    expect(snap1).toHaveLength(51);
    expect(snap1[50]?.content).toBe("A");

    // Mutate the live tail in-place (simulating @ag-ui/client delta accumulation).
    liveTail.content = "AB";
    const snap2 = capturer.capture(source, {
      type: EventType.TEXT_MESSAGE_CONTENT,
      messageId: "live-1",
    });

    // Stop freeze / watermark invariant: snap1 MUST remain completely unaffected.
    expect(snap1[50]?.content).toBe("A");
    expect(snap2[50]?.content).toBe("AB");
    expect(snap2).not.toBe(snap1);

    // Prefix 0..49 MUST reuse immutable frozen references (O(1) tail clone).
    for (let i = 0; i < 50; i++) {
      expect(snap2[i]).toBe(snap1[i]);
    }
    expect(snap2[50]).not.toBe(snap1[50]);

    // Appending a new message reuses 0..49 and snapshots both previous tail and new tail.
    const toolResult: Message = {
      id: "tool-res-1",
      role: "tool",
      toolCallId: "tc-1",
      content: "ok",
    };
    source.push(toolResult);
    const snap3 = capturer.capture(source, {
      type: EventType.TOOL_CALL_RESULT,
      messageId: "tool-res-1",
      toolCallId: "tc-1",
    });
    expect(snap3).toHaveLength(52);
    for (let i = 0; i < 50; i++) {
      expect(snap3[i]).toBe(snap2[i]);
    }
    expect(snap3[51]?.content).toBe("ok");

    // Mutating toolResult in-place after capture must not affect snap3.
    toolResult.content = "mutated";
    expect(snap3[51]?.content).toBe("ok");

    // Tool call arguments delta clones nested toolCalls[].function so prior snapshots stay frozen.
    const assistantWithTool: Message = {
      id: "a-tool",
      role: "assistant",
      content: "",
      toolCalls: [
        {
          id: "call-1",
          type: "function",
          function: { name: "search", arguments: '{"q":"a' },
        },
      ],
    };
    source.push(assistantWithTool);
    const snap4 = capturer.capture(source, {
      type: EventType.TOOL_CALL_START,
      messageId: "a-tool",
      toolCallId: "call-1",
    });
    assistantWithTool.toolCalls[0].function.arguments = '{"q":"ab"}';
    const snap5 = capturer.capture(source, {
      type: EventType.TOOL_CALL_ARGS,
      toolCallId: "call-1",
    });
    const snap4Tail = snap4[52];
    const snap5Tail = snap5[52];
    expect(
      snap4Tail && "toolCalls" in snap4Tail
        ? snap4Tail.toolCalls?.[0]?.function.arguments
        : null,
    ).toBe('{"q":"a');
    expect(
      snap5Tail && "toolCalls" in snap5Tail
        ? snap5Tail.toolCalls?.[0]?.function.arguments
        : null,
    ).toBe('{"q":"ab"}');
    expect(snap5[0]).toBe(snap4[0]);

    // MESSAGES_SNAPSHOT falls back to full clone cleanly.
    const replaced: Message[] = [
      { id: "m-0", role: "user", content: "edited" },
    ];
    const snap6 = capturer.capture(replaced, {
      type: EventType.MESSAGES_SNAPSHOT,
    });
    expect(snap6).toHaveLength(1);
    expect(snap6[0]?.content).toBe("edited");
    expect(snap6[0]).not.toBe(snap5[0]);
  });

  test("metadata projection avoids SELECT * and lazily loads messages only when needed; native tail skips double-slicing", async () => {
    const queries: string[] = [];
    const sampleMessages: Message[] = Array.from({ length: 50 }, (_, i) => ({
      id: `msg-${i}`,
      role: i % 2 === 0 ? "user" : "assistant",
      content: `content-${i}`,
    }));
    const metaRow = {
      id: "t-1",
      owner_user_id: "user-1",
      agent_id: "bot-1",
      name: "Demo",
      archived: false,
      run_id: null,
      lock_expires_at: null,
      created_at: new Date("2026-01-01T00:00:00.000Z"),
      updated_at: new Date("2026-01-02T00:00:00.000Z"),
      snapshot_sequence: 10,
    };

    let hasMeasuredUsage = true;
    const unsafe = async (sqlText: string, params?: unknown[]) => {
      const normalized = sqlText.replace(/\s+/g, " ").trim();
      queries.push(normalized);
      if (normalized.startsWith("CREATE TABLE") || normalized.startsWith("CREATE INDEX") || normalized.startsWith("ALTER TABLE")) {
        return [];
      }
      if (normalized.startsWith("UPDATE chisabot_local_threads SET run_id = NULL")) {
        return [];
      }
      if (normalized.startsWith("SELECT id, owner_user_id, agent_id")) {
        if (params?.[0] === "user-1" || params?.[0] === "t-1") {
          return [metaRow];
        }
        return [];
      }
      if (normalized.startsWith("SELECT messages FROM chisabot_local_threads")) {
        return [{ messages: sampleMessages }];
      }
      if (normalized.includes("event->>'type' = 'RUN_FINISHED'") && normalized.includes("contextUsage")) {
        return hasMeasuredUsage
          ? [
              {
                event: {
                  type: "RUN_FINISHED",
                  metadata: {
                    contextUsage: { inputTokens: 120, outputTokens: 30 },
                  },
                },
                created_at: new Date("2026-01-02T00:00:00.000Z"),
              },
            ]
          : [];
      }
      if (normalized.includes("r.status = 'stopped'")) {
        return [];
      }
      if (normalized.includes("modelFallback")) {
        return [];
      }
      if (normalized.startsWith("UPDATE chisabot_local_threads SET name = $3")) {
        return [{ ...metaRow, name: String(params?.[2] ?? "Demo") }];
      }
      if (normalized.startsWith("SELECT id, run_id, lock_expires_at FROM chisabot_local_threads")) {
        return [];
      }
      return [];
    };

    const fakeDb = {
      $client: {
        unsafe,
        begin: async (fn: (tx: { unsafe: typeof unsafe }) => Promise<unknown>) =>
          fn({ unsafe }),
      },
    };

    const backend = await createLocalConversations(fakeDb as never);
    queries.length = 0;

    // 1. GET /threads list must NOT run SELECT *
    const listRes = await backend.handle(
      new Request("http://local/api/conversations/threads"),
      "user-1",
    );
    expect(listRes?.status).toBe(200);
    expect(queries.some((q) => q.includes("SELECT *"))).toBe(false);
    expect(queries.some((q) => q.includes("SELECT messages"))).toBe(false);

    // 2. GET /context with RUN_FINISHED usage, /stopped (none), /fallbacks (none), /threads/:id, PATCH /:id must NOT fetch messages
    queries.length = 0;
    const ctxRes = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1/context"),
      "user-1",
    );
    expect(ctxRes?.status).toBe(200);
    expect(await ctxRes?.json()).toMatchObject({
      context: { tokens: 150, source: "measured" },
    });

    const stoppedRes = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1/stopped"),
      "user-1",
    );
    expect(stoppedRes?.status).toBe(200);
    expect(await stoppedRes?.json()).toEqual({ userMessageIds: [] });

    const fbRes = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1/fallbacks"),
      "user-1",
    );
    expect(fbRes?.status).toBe(200);
    expect(await fbRes?.json()).toEqual({ turns: [] });

    const patchRes = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Renamed" }),
      }),
      "user-1",
    );
    expect(patchRes?.status).toBe(200);
    expect(queries.some((q) => q.includes("SELECT *"))).toBe(false);
    expect(queries.some((q) => q.includes("RETURNING *"))).toBe(false);
    expect(queries.some((q) => q.includes("SELECT messages"))).toBe(false);

    // 3. When RUN_FINISHED has no usage, /context lazily loads messages for estimation
    hasMeasuredUsage = false;
    queries.length = 0;
    const estRes = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1/context"),
      "user-1",
    );
    expect(estRes?.status).toBe(200);
    expect(await estRes?.json()).toMatchObject({
      context: { source: "estimate" },
    });
    expect(queries.some((q) => q.includes("SELECT messages"))).toBe(true);

    // 4. Non-owned or missing thread keeps 200 empty for EMPTY_THREAD_READS and 404 for others
    const otherCtx = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1/context"),
      "other-user",
    );
    expect(otherCtx?.status).toBe(200);
    expect(await otherCtx?.json()).toEqual({ context: null });

    const otherMeta = await backend.handle(
      new Request("http://local/api/conversations/threads/t-1"),
      "other-user",
    );
    expect(otherMeta?.status).toBe(404);

    // 5. Native ?tail=20 mounted behind threadMessagesDelta middleware:
    // MUST strip internal skip header and MUST NOT double-slice or corrupt total!
    const app = new Hono();
    app.use("/api/conversations/*", threadMessagesDelta);
    app.all("/api/conversations/*", async (context) => {
      const response = await backend.handle(context.req.raw, "user-1");
      return response ?? context.notFound();
    });

    const tailRes = await app.request(
      "/api/conversations/threads/t-1/messages?tail=20",
    );
    expect(tailRes.status).toBe(200);
    expect(tailRes.headers.has(THREAD_MESSAGES_DELTA_HANDLED_HEADER)).toBe(
      false,
    );
    expect(tailRes.headers.get("cache-control")).toBe("no-store");
    const tailBody = (await tailRes.json()) as {
      messages: Message[];
      total: number;
      partial: boolean;
      version?: string;
    };
    expect(tailBody.partial).toBe(true);
    expect(tailBody.total).toBe(50);
    expect(tailBody.messages).toHaveLength(20);
    expect(tailBody.messages[0]?.id).toBe("msg-30");
    expect(tailBody.messages[19]?.id).toBe("msg-49");
    expect(tailBody.version).toBeUndefined();

    // 6. Native ?since= / ?cursor= through middleware returns version, then unchanged
    const firstDeltaRes = await app.request(
      "/api/conversations/threads/t-1/messages?since=",
    );
    expect(firstDeltaRes.status).toBe(200);
    expect(firstDeltaRes.headers.has(THREAD_MESSAGES_DELTA_HANDLED_HEADER)).toBe(
      false,
    );
    const firstDelta = (await firstDeltaRes.json()) as {
      version: string;
      cursor: string;
      start: number;
      messages: Message[];
    };
    expect(firstDelta.start).toBe(0);
    expect(firstDelta.messages).toHaveLength(50);

    const unchangedRes = await app.request(
      `/api/conversations/threads/t-1/messages?since=${encodeURIComponent(firstDelta.version)}&cursor=${encodeURIComponent(firstDelta.cursor)}`,
    );
    expect(unchangedRes.status).toBe(200);
    expect(await unchangedRes.json()).toEqual({
      unchanged: true,
      version: firstDelta.version,
      cursor: firstDelta.cursor,
    });
  });
});

describe("threadMessagesDelta skip guard & tail cache", () => {
  test("strips internal handled header and never double-slices or corrupts total", async () => {
    const app = new Hono();
    app.use("/api/conversations/*", threadMessagesDelta);
    app.get("/api/conversations/threads/:id/messages", () =>
      Response.json(
        {
          messages: Array.from({ length: 25 }, (_, i) => ({
            id: `m-${i}`,
            role: "user",
            content: "hi",
          })),
          total: 200,
          partial: true,
        },
        {
          headers: {
            "cache-control": "no-store",
            [THREAD_MESSAGES_DELTA_HANDLED_HEADER]: "1",
          },
        },
      ),
    );

    const res = await app.request(
      "/api/conversations/threads/t1/messages?tail=20",
    );
    expect(res.status).toBe(200);
    expect(res.headers.has(THREAD_MESSAGES_DELTA_HANDLED_HEADER)).toBe(false);
    const body = (await res.json()) as {
      messages: unknown[];
      total: number;
      partial: boolean;
    };
    expect(body.total).toBe(200);
    expect(body.partial).toBe(true);
    expect(body.messages).toHaveLength(25);
  });
});

describe("mcp-enhancements batch metadata, zero last_good_tools read & never caching credentials", () => {
  test("batches disabledTools/customInstructions in one call, invalidates on write, and never caches decrypted secrets", async () => {
    const memory = createMemoryMcpEnhancementStorage();
    let getCalls = 0;
    let getBatchMetaCalls = 0;
    let getRuntimeCalls = 0;
    const tracked: McpEnhancementStorage = {
      ensure: () => memory.ensure(),
      get: async (id) => {
        getCalls += 1;
        return memory.get(id);
      },
      getBatchMeta: async (ids) => {
        getBatchMetaCalls += 1;
        return memory.getBatchMeta
          ? memory.getBatchMeta(ids)
          : new Map();
      },
      getRuntime: async (id) => {
        getRuntimeCalls += 1;
        return memory.getRuntime ? memory.getRuntime(id) : null;
      },
      list: () => memory.list(),
      upsert: (row) => memory.upsert(row),
      updateOAuthOnly: (id, oauth, at) =>
        memory.updateOAuthOnly(id, oauth, at),
      delete: (id) => memory.delete(id),
    };

    let now = 1_000;
    const store = createMcpEnhancementStore({
      storage: tracked,
      encryptionKey: ENCRYPTION_KEY,
      now: () => now,
      metaCacheTtlMs: 5_000,
    });

    await store.update(
      "srv-a",
      {
        disabledTools: ["danger_op"],
        customInstructions: "Use srv-a carefully",
        customHeaders: { "X-Secret": "secret-v1" },
      },
      "admin",
    );
    await store.update(
      "srv-b",
      {
        disabledTools: ["drop_all"],
        customInstructions: "Use srv-b safely",
      },
      "admin",
    );
    getCalls = 0;
    getBatchMetaCalls = 0;
    getRuntimeCalls = 0;

    // Batch metadata read for 3 servers (including one without enhancement row) hits getBatchMeta ONCE, never get()
    const meta = await store.metadataForServers(["srv-a", "srv-b", "srv-c"]);
    expect(getBatchMetaCalls).toBe(1);
    expect(getCalls).toBe(0);
    expect(meta.get("srv-a")?.disabledTools.has("danger_op")).toBe(true);
    expect(meta.get("srv-b")?.customInstructions).toBe("Use srv-b safely");
    expect(meta.get("srv-c")?.disabledTools.size).toBe(0);

    // Subsequent disabledToolsMap / customInstructionsForServers / isToolDisabled hit cache (0 DB reads!)
    const disabled = await store.disabledToolsMap(["srv-a", "srv-b"]);
    const instructions = await store.customInstructionsForServers([
      "srv-a",
      "srv-b",
    ]);
    const isDisabled = await store.isToolDisabled("srv-a", "danger_op");
    expect(getBatchMetaCalls).toBe(1);
    expect(getCalls).toBe(0);
    expect(disabled.get("srv-a")?.has("danger_op")).toBe(true);
    expect(instructions).toHaveLength(2);
    expect(isDisabled).toBe(true);

    // Write immediately invalidates metadata cache
    await store.update("srv-a", { disabledTools: [] }, "admin");
    expect(await store.isToolDisabled("srv-a", "danger_op")).toBe(false);
    expect(getBatchMetaCalls).toBe(2);

    // resolveConnectionOverlay uses getRuntime (skipping last_good_tools) and NEVER caches decrypted credentials
    getCalls = 0;
    getRuntimeCalls = 0;
    const overlay1 = await store.resolveConnectionOverlay("srv-a");
    expect(overlay1.extraHeaders["X-Secret"]).toBe("secret-v1");
    expect(getRuntimeCalls).toBe(1);
    expect(getCalls).toBe(0);

    const overlay2 = await store.resolveConnectionOverlay("srv-a");
    expect(overlay2.extraHeaders["X-Secret"]).toBe("secret-v1");
    // Must re-read & decrypt on every call — never cached!
    expect(getRuntimeCalls).toBe(2);
    expect(getCalls).toBe(0);

    // TTL expiration refreshes metadata cache
    now += 6_000;
    await store.isToolDisabled("srv-b", "drop_all");
    expect(getBatchMetaCalls).toBe(3);
  });
});

describe("model-settings resolve cache, write invalidation & parallel decryption", () => {
  test("caches resolve() within TTL, isolates returned clones, invalidates on save(), and decrypts pooled keys in parallel", async () => {
    let snapshot: ModelSettingsSnapshot | null = null;
    let reads = 0;
    const store: ModelSettingsStore = {
      read: async () => {
        reads += 1;
        return snapshot;
      },
      update: async (change) => {
        snapshot = await change(snapshot);
        return snapshot;
      },
    };
    let now = 10_000;
    const service = createModelSettingsService({
      store,
      encryptionKey: ENCRYPTION_KEY,
      fallback: {
        provider: "openai",
        model: "env-model",
        baseUrl: "https://env.test/v1",
      },
      fallbackApiKey: async () => "env-key",
      now: () => now,
      resolveCacheTtlMs: 5_000,
    });

    await service.save({
      provider: "openai",
      model: "saved-v1",
      baseUrl: "https://api.test/v1",
      apiKey: "primary-key",
      pooledKeys: [
        { id: "k1", label: "Key 1", apiKey: "secret-1" },
        { id: "k2", label: "Key 2", apiKey: "secret-2" },
        { id: "k3", label: "Key 3", apiKey: "secret-3" },
      ],
    });
    reads = 0;

    const r1 = await service.resolve();
    const r2 = await service.resolve();
    expect(reads).toBe(1);
    expect(r1.model).toBe("saved-v1");
    expect(r1.apiKey).toBe("primary-key");
    expect(r1.pooledKeys?.map((k) => k.apiKey)).toEqual([
      "secret-1",
      "secret-2",
      "secret-3",
    ]);

    // Mutating caller's returned object must not pollute cache
    r1.apiKey = "tampered";
    if (r1.pooledKeys?.[0]) r1.pooledKeys[0].apiKey = "tampered";
    const r3 = await service.resolve();
    expect(r3.apiKey).toBe("primary-key");
    expect(r3.pooledKeys?.[0]?.apiKey).toBe("secret-1");
    expect(r2.apiKey).toBe("primary-key");

    // save() invalidates cache immediately
    await service.save({
      provider: "openai",
      model: "saved-v2",
      baseUrl: "https://api.test/v1",
      apiKey: "primary-key-v2",
    });
    const r4 = await service.resolve();
    expect(r4.model).toBe("saved-v2");
    expect(r4.apiKey).toBe("primary-key-v2");

    // Advancing clock beyond TTL triggers a fresh read
    const readsBeforeExpire = reads;
    now += 5_500;
    await service.resolve();
    expect(reads).toBe(readsBeforeExpire + 1);
  });
});

describe("channels/events deliver lazy single serialization", () => {
  test("serializes event at most once across multiple users/connections and zero times when nobody is connected", () => {
    const hub = createChannelEventHub();
    let serializeCount = 0;
    const makeEvent = () =>
      ({
        channelId: "ch-1",
        memberIds: ["u1", "u2", "u3"],
        lastMessage: "hi",
        lastMessageAt: "2026-01-01T00:00:00.000Z",
        lastMessageAgentId: null,
        toJSON() {
          serializeCount += 1;
          return {
            channelId: "ch-1",
            memberIds: ["u1", "u2", "u3"],
            lastMessage: "hi",
            lastMessageAt: "2026-01-01T00:00:00.000Z",
            lastMessageAgentId: null,
          };
        },
      }) as Parameters<typeof hub.deliver>[0];

    // Zero connected members -> zero JSON.stringify calls
    hub.deliver(makeEvent());
    expect(serializeCount).toBe(0);

    const received: string[] = [];
    const detach1 = hub.register("u1", (p) => received.push(p));
    const detach2 = hub.register("u1", (p) => received.push(p));
    const detach3 = hub.register("u2", (p) => received.push(p));

    hub.deliver(makeEvent());
    expect(serializeCount).toBe(1);
    expect(received).toHaveLength(3);
    expect(received[0]).toBe(received[1]);
    expect(received[1]).toBe(received[2]);

    detach1();
    detach2();
    detach3();
  });
});

describe("conversations/maintenance async access() with 500ms cache & fail-closed semantics", () => {
  test("caches ENOENT/exists for 500ms, coalesces concurrent probes, and fails closed on non-ENOENT errors", async () => {
    const oldRoot = process.env.CHISABOT_DSH_ROOT;
    process.env.CHISABOT_DSH_ROOT = "/tmp/chisabot-maint-test";
    clearMaintenanceProbeCache();
    let now = 1_000;
    let probes = 0;
    let mode: "open" | "closed" | "eacces" = "open";

    const accessFn = async () => {
      probes += 1;
      if (mode === "closed") return;
      const err = new Error("fs error") as NodeJS.ErrnoException;
      err.code = mode === "open" ? "ENOENT" : "EACCES";
      throw err;
    };

    try {
      expect(MAINTENANCE_PROBE_CACHE_TTL_MS).toBe(500);

      // Concurrent cold probes coalesce into 1 async access call
      const [a, b] = await Promise.all([
        conversationAdmissionClosedAsync({ now: () => now, accessFn }),
        conversationAdmissionClosedAsync({ now: () => now, accessFn }),
      ]);
      expect(a).toBe(false);
      expect(b).toBe(false);
      expect(probes).toBe(1);

      // Cached within 500ms
      mode = "closed";
      now += 400;
      expect(
        await conversationAdmissionClosedAsync({ now: () => now, accessFn }),
      ).toBe(false);
      expect(probes).toBe(1);

      // Expires at 500ms and observes created .maintenance marker
      now += 150;
      expect(
        await conversationAdmissionClosedAsync({ now: () => now, accessFn }),
      ).toBe(true);
      expect(probes).toBe(2);
      await expect(
        assertConversationAdmissionOpenAsync({ now: () => now, accessFn }),
      ).rejects.toBeInstanceOf(ConversationMaintenanceError);

      // Marker removed -> opens again after TTL
      mode = "open";
      now += 500;
      expect(
        await conversationAdmissionClosedAsync({ now: () => now, accessFn }),
      ).toBe(false);
      expect(probes).toBe(3);

      // Non-ENOENT (EACCES) fails closed by throwing ConversationMaintenanceError
      mode = "eacces";
      now += 500;
      await expect(
        conversationAdmissionClosedAsync({ now: () => now, accessFn }),
      ).rejects.toBeInstanceOf(ConversationMaintenanceError);
      expect(probes).toBe(4);
    } finally {
      clearMaintenanceProbeCache();
      if (oldRoot === undefined) delete process.env.CHISABOT_DSH_ROOT;
      else process.env.CHISABOT_DSH_ROOT = oldRoot;
    }
  });
});

describe("channels/events accountSignal real-time delivery & routing", () => {
  test("delivers confirmationsChanged and workersChanged only to connected target user and routes PG payload", () => {
    const hub = createChannelEventHub();
    const u1Frames: string[] = [];
    const u2Frames: string[] = [];

    hub.deliverAccountSignal?.("u-offline", { confirmationsChanged: true });

    const detach1 = hub.register("u1", (p) => u1Frames.push(p));
    const detach2 = hub.register("u2", (p) => u2Frames.push(p));

    hub.deliverAccountSignal?.("u1", { confirmationsChanged: true });
    hub.deliverAccountSignal?.("u1", { workersChanged: true });

    expect(u1Frames).toEqual([
      JSON.stringify({ confirmationsChanged: true }),
      JSON.stringify({ workersChanged: true }),
    ]);
    expect(u2Frames).toEqual([]);

    dispatchChannelActivityPayload(
      hub,
      JSON.stringify({
        accountSignal: { userId: "u2", kind: "confirmationsChanged" },
      }),
    );
    dispatchChannelActivityPayload(
      hub,
      JSON.stringify({
        accountSignal: { userId: "u2", kind: "workersChanged" },
      }),
    );
    dispatchChannelActivityPayload(
      hub,
      JSON.stringify({
        channelId: "ch-1",
        memberIds: ["u1"],
        lastMessage: "done",
        lastMessageAt: "2026-12-04T00:00:00.000Z",
        lastMessageAgentId: null,
      }),
    );

    expect(u2Frames).toEqual([
      JSON.stringify({ confirmationsChanged: true }),
      JSON.stringify({ workersChanged: true }),
    ]);
    expect(u1Frames).toHaveLength(3);

    detach1();
    detach2();
  });

  test("publishChannelAccountSignal broadcasts via PG NOTIFY and falls back locally only on notify failure", async () => {
    const hub = createChannelEventHub();
    const u1Frames: string[] = [];
    const detach = hub.register("u1", (p) => u1Frames.push(p));

    const notified: Array<{ topic: string; payload: string }> = [];
    await publishChannelAccountSignal(
      async (topic, payload) => {
        notified.push({ topic, payload });
        dispatchChannelActivityPayload(hub, payload);
      },
      hub,
      "u1",
      "workersChanged",
    );

    expect(notified).toEqual([
      {
        topic: CHANNEL_ACTIVITY_TOPIC,
        payload: JSON.stringify({
          accountSignal: { userId: "u1", kind: "workersChanged" },
        }),
      },
    ]);
    expect(u1Frames).toEqual([JSON.stringify({ workersChanged: true })]);

    await publishChannelAccountSignal(
      async () => {
        throw new Error("pg notify failed");
      },
      hub,
      "u1",
      "confirmationsChanged",
    );
    expect(u1Frames).toEqual([
      JSON.stringify({ workersChanged: true }),
      JSON.stringify({ confirmationsChanged: true }),
    ]);

    detach();
  });
});

describe("Wave 1 server hot-path deduplication & request-scope reuse", () => {
  test("createConversationRoutes reuses VerifiedConversationContext when present and falls back standalone", async () => {
    let identifyCalls = 0;
    let getOrCreateCalls = 0;
    let getThreadCalls = 0;
    const stopCalls: Array<{ threadId: string; runId?: string }> = [];
    const seenInfoActors: Array<{ id: string; role: string }> = [];

    const backend = {
      handle: async () => null,
      client: {
        getOrCreateThread: async (input: {
          threadId: string;
          userId: string;
          agentId: string;
        }) => {
          getOrCreateCalls += 1;
          return {
            threadId: input.threadId,
            userId: input.userId,
            agentId: input.agentId,
            title: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            messages: [],
          };
        },
        getThread: async (input: { threadId: string; userId: string }) => {
          getThreadCalls += 1;
          return {
            threadId: input.threadId,
            userId: input.userId,
            agentId: "bot-a",
            title: null,
            createdAt: new Date(0).toISOString(),
            updatedAt: new Date(0).toISOString(),
            messages: [],
          };
        },
      },
      commands: {
        get: async () => undefined,
        accept: async () => {
          throw new Error("unused");
        },
        status: async () => {},
      },
      runner: {
        connect: () => of(),
        run: () => of(),
        stop: async (input: { threadId: string; runId?: string }) => {
          stopCalls.push(input);
          return true;
        },
      },
    } as unknown as LocalConversationBackend;

    const routes = createConversationRoutes({
      backend,
      resolver: {
        resolveAgentForActor: async () => {
          throw new Error("unused");
        },
        resolveAgentsForActor: async (actor) => {
          seenInfoActors.push({ id: actor.id, role: actor.role });
          return {};
        },
      },
      identifyActor: async () => {
        identifyCalls += 1;
        return { id: "u-standalone", role: "user" };
      },
    });

    const gateway = new Hono();
    gateway.use("/api/conversations/*", async (c, next) => {
      if (c.req.header("x-preverified") === "1") {
        setVerifiedConversationContext(c.req.raw, {
          actor: { id: "u-pre", role: "admin" },
          hasParsedBody: true,
          parsedBody: { threadId: "t-pre" },
          ensuredThread: {
            threadId: "t-pre",
            userId: "u-pre",
            agentId: "bot-a",
          },
          verifiedStopThread: {
            threadId: "t-pre",
            userId: "u-pre",
            agentId: "bot-a",
          },
        });
      }
      await next();
    });
    gateway.route("/", routes);

    // Pre-verified request skips identifyActor, body re-parse, getOrCreateThread, and getThread
    const infoPre = await gateway.request("/api/conversations/info", {
      headers: { "x-preverified": "1" },
    });
    expect(infoPre.status).toBe(200);
    const connectPre = await gateway.request(
      "/api/conversations/agent/bot-a/connect",
      {
        method: "POST",
        headers: {
          "x-preverified": "1",
          "content-type": "application/json",
        },
        // Raw body intentionally differs to prove parsedBody is reused from WeakMap
        body: "{invalid-if-reparsed",
      },
    );
    expect(connectPre.status).toBe(200);
    const stopPre = await gateway.request(
      "/api/conversations/agent/bot-a/stop/t-pre",
      {
        method: "POST",
        headers: {
          "x-preverified": "1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ runId: "run-1" }),
      },
    );
    expect(stopPre.status).toBe(200);
    expect(identifyCalls).toBe(0);
    expect(getOrCreateCalls).toBe(0);
    expect(getThreadCalls).toBe(0);
    expect(stopCalls).toEqual([{ threadId: "t-pre", runId: "run-1" }]);
    expect(seenInfoActors).toEqual([{ id: "u-pre", role: "admin" }]);

    // Standalone request (no WeakMap entry) falls back to full identifyActor + thread checks
    const infoRaw = await gateway.request("/api/conversations/info");
    expect(infoRaw.status).toBe(200);
    const connectRaw = await gateway.request(
      "/api/conversations/agent/bot-a/connect",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ threadId: "t-standalone" }),
      },
    );
    expect(connectRaw.status).toBe(200);
    const stopRaw = await gateway.request(
      "/api/conversations/agent/bot-a/stop/t-standalone",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: "run-2" }),
      },
    );
    expect(stopRaw.status).toBe(200);
    expect(identifyCalls).toBe(3);
    expect(getOrCreateCalls).toBe(1);
    expect(getThreadCalls).toBe(1);
    expect(stopCalls).toEqual([
      { threadId: "t-pre", runId: "run-1" },
      { threadId: "t-standalone", runId: "run-2" },
    ]);
    expect(seenInfoActors).toEqual([
      { id: "u-pre", role: "admin" },
      { id: "u-standalone", role: "user" },
    ]);
  });

  test("memoryNotes context() and search() build viewer once and drop extra isBotDeleted round-trip", async () => {
    const queries: string[] = [];
    const fakeDb = {
      $client: {
        unsafe: async (query: string) => {
          queries.push(query);
          if (query.includes("to_regclass('public.agent_profiles')")) {
            return [{ present: true }];
          }
          if (query.includes("FROM chisabot_memory_bots")) {
            return [{ enabled: true }];
          }
          if (query.includes("FROM agent_profiles WHERE deleted_at IS NOT NULL")) {
            return [];
          }
          return [];
        },
      },
    } as unknown as Database;

    const notes = createMemoryNotes(fakeDb, { timeZone: "Asia/Shanghai" });
    await notes.context("u-1", "bot-a", { question: "hello" });

    expect(
      queries.filter((q) => q.includes("agent_id = $1 LIMIT 1")),
    ).toHaveLength(0);
    expect(
      queries.filter((q) =>
        q.includes("FROM agent_profiles WHERE deleted_at IS NOT NULL"),
      ),
    ).toHaveLength(1);
    expect(
      queries.filter((q) => q.includes("to_regclass('public.agent_profiles')")),
    ).toHaveLength(1);

    queries.length = 0;
    await notes.search("u-1", "hello", undefined, 10, { agentId: "bot-a" });
    expect(
      queries.filter((q) =>
        q.includes("FROM agent_profiles WHERE deleted_at IS NOT NULL"),
      ),
    ).toHaveLength(1);
    expect(
      queries.filter((q) => q.includes("to_regclass('public.agent_profiles')")),
    ).toHaveLength(0);
  });

  test("request-scoped selected-model lookup deduplicates within one scope and stays isolated across requests", async () => {
    let modelLookups = 0;

    const first = await withModelConnectionScope(async () => {
      const [m1, m2] = await Promise.all([
        resolveScopedAgentModel("bot-a", async () => {
          modelLookups += 1;
          return "model-1";
        }),
        resolveScopedAgentModel("bot-a", async () => {
          modelLookups += 1;
          return "model-2";
        }),
      ]);
      const m3 = await resolveScopedAgentModel("bot-a", async () => {
        modelLookups += 1;
        return "model-3";
      });
      return { m1, m2, m3 };
    });

    expect(modelLookups).toBe(1);
    expect(first.m1).toBe("model-1");
    expect(first.m2).toBe("model-1");
    expect(first.m3).toBe("model-1");

    const second = await withModelConnectionScope(async () =>
      resolveScopedAgentModel("bot-a", async () => {
        modelLookups += 1;
        return "model-updated";
      }),
    );

    expect(modelLookups).toBe(2);
    expect(second).toBe("model-updated");
  });

  test("fresh role checks observe mid-turn admin downgrade across quota, egress media SSRF, and server-host gates", async () => {
    expect(Object.hasOwn(modelConnectionContext, "resolveScopedActor")).toBe(
      false,
    );

    const indexSource = await Bun.file(
      new URL("../src/index.ts", import.meta.url),
    ).text();
    expect(indexSource).not.toContain("resolveScopedActor");
    expect(indexSource).toMatch(
      /const actorFor = async \(ownerUserId: string\): Promise<AgentActor> =>[\s\S]*?roleRepository\.rolesForUser\(ownerUserId\)/,
    );
    expect(indexSource).toMatch(
      /createActorAgentResolver\(\{[\s\S]*?quota:\s*\{[\s\S]*?resolveIsAdmin:\s*async\s*\(userId\)\s*=>[\s\S]*?actorFor\(userId\)/,
    );
    expect(indexSource).toMatch(
      /mountConversationRuntime\([\s\S]*?checkQuota:\s*\(\{\s*id\s*\}\)\s*=>\s*checkTurnQuota\(id\)/,
    );

    let currentRole: "admin" | "user" = "admin";
    const quota = createQuotaService(createMemoryQuotaStorage());
    await quota.setQuota({
      userId: "u-1",
      dailyRequestLimit: 1,
      bypassAdmin: true,
    });
    await quota.recordUsage({
      userId: "u-1",
      model: "gpt-test",
      inputTokens: 1,
      outputTokens: 1,
      requests: 1,
    });

    const sealedMediaKey = await encryptSecret(ENCRYPTION_KEY, "sk-media-test");
    const mediaModels = createMediaModels(
      {
        $client: {
          unsafe: async (query: string, params: unknown[] = []) => {
            if (
              query.includes("chisabot_media_models") &&
              params[0] === "u-1" &&
              (params[1] === "image" || params[1] === "vision")
            ) {
              return [
                {
                  owner_user_id: "u-1",
                  kind: params[1],
                  mode: "custom",
                  provider: "openai",
                  base_url: "http://127.0.0.1:8080/v1",
                  model: "private-media-model",
                  edit_model: "",
                  api_key: sealedMediaKey,
                  key_hint: "test",
                  updated_at: null,
                },
              ];
            }
            return [];
          },
        },
      } as unknown as Database,
      {
        encryptionKey: ENCRYPTION_KEY,
        isAdmin: async () => currentRole === "admin",
        mainModelSupportsImages: async () => false,
        assertPublic: async (url: string) => {
          if (url.includes("127.0.0.1")) {
            throw new Error("private host");
          }
        },
      },
    );

    const localAgents = createLocalAgentService({
      database: {
        $client: {
          unsafe: async (query: string) => {
            if (query.includes("chisabot_device_agent_settings")) {
              return [
                {
                  profile: "ask",
                  workspace_roots: [],
                  network: true,
                  isolation: "none",
                  default_agent: "claude",
                  builtin_model: null,
                  container_image: "",
                  detected: null,
                  member_access: false,
                },
              ];
            }
            return [];
          },
        },
      } as unknown as Database,
      hub: {
        isOnline: () => false,
        sendRaw: () => true,
        requestUserApproval: async () => ({ approved: false, by: "web" }),
        decide: () => true,
      } as never,
      deviceStore: {
        get: async () => null,
        forOwner: async () => [],
        audit: async () => "a",
      } as never,
      serverHost: {
        sendRaw: () => true,
        detect: async () => ({
          agents: [],
          sandboxes: {},
          platform: "linux",
          root: false,
          checkedAt: new Date().toISOString(),
        }),
      } as never,
      roleForUser: async () => currentRole,
    });

    await withModelConnectionScope(async () => {
      await expect(
        quota.checkAdmission("u-1", currentRole === "admin"),
      ).resolves.toBeUndefined();
      expect((await mediaModels.imageFor("u-1"))?.source).toBe("personal");
      expect((await mediaModels.visionFor("u-1", "bot-a")).kind).toBe("model");
      expect(await localAgents.serverHostAllowedFor("u-1")).toBe(true);
      expect(canUseServerHost({ role: currentRole }, false)).toBe(true);

      currentRole = "user";

      await expect(
        quota.checkAdmission("u-1", currentRole === "admin"),
      ).rejects.toBeInstanceOf(QuotaExceededError);
      await expect(mediaModels.imageFor("u-1")).rejects.toBeInstanceOf(
        MediaModelsError,
      );
      expect(await mediaModels.visionFor("u-1", "bot-a")).toEqual({
        kind: "none",
      });
      expect(await localAgents.serverHostAllowedFor("u-1")).toBe(false);
      expect(canUseServerHost({ role: currentRole }, false)).toBe(false);
    });
  });

  test("both model proxies resolve live admin role on quota.admit and VerifiedConversationContext checkQuota observes mid-turn demotion", async () => {
    let openaiHits = 0;
    let planHits = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/openai/")) {
          openaiHits += 1;
          return Response.json({
            id: "chatcmpl-live",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 5, completion_tokens: 2 },
          });
        }
        planHits += 1;
        const body = (await request.json()) as {
          threadId?: string;
          runId?: string;
        };
        const events = [
          { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
          {
            type: "TEXT_MESSAGE_START",
            messageId: "answer",
            role: "assistant",
          },
          {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "answer",
            delta: "Plan reply",
          },
          { type: "TEXT_MESSAGE_END", messageId: "answer" },
          { type: "RUN_FINISHED", threadId: body.threadId, runId: body.runId },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const now = Date.UTC(2026, 4, 15, 1, 0, 0);
      const quotaService = createQuotaService(createMemoryQuotaStorage());
      await quotaService.setQuota({
        userId: "u-live",
        dailyRequestLimit: 1,
        bypassAdmin: true,
        updatedBy: "admin",
      });
      await quotaService.recordUsage({
        userId: "u-live",
        model: "gpt-4o",
        inputTokens: 10,
        outputTokens: 10,
        requests: 1,
        now,
      });

      let currentRole: "admin" | "user" = "admin";
      const resolveIsAdmin = async () => currentRole === "admin";

      const modelProxy = createModelConnectionProxy(
        {
          provider: "openai",
          baseUrl: `${upstream.url}openai/v1`,
          apiKey: "sk-live",
        },
        ["gpt-4o"],
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-live",
            isAdmin: true,
            resolveIsAdmin,
            admit: quotaService.admit,
            recordUsage: quotaService.recordUsage,
          },
        },
      );

      const firstModelRes = await modelProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "turn-1" }] },
        new AbortController().signal,
      );
      expect(firstModelRes.status).toBe(200);
      expect(openaiHits).toBe(1);

      currentRole = "user";
      const demotedModelRes = await modelProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "turn-2" }] },
        new AbortController().signal,
      );
      expect(demotedModelRes.status).toBe(429);
      expect(openaiHits).toBe(1);
      expect(
        ((await demotedModelRes.json()) as { code?: string }).code,
      ).toBe("quota_exceeded");

      currentRole = "admin";
      const planProxy = createPlanModelProxy(
        {
          provider: "chatgpt",
          endpoint: new URL(`${upstream.url}plan`),
          token: "plan-token",
        },
        "bot-1",
        {
          threadId: "t-plan",
          runId: "r-plan",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        },
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-live",
            isAdmin: true,
            resolveIsAdmin,
            admit: quotaService.admit,
            recordUsage: quotaService.recordUsage,
          },
        },
      );

      const firstPlanRes = await planProxy(
        {
          model: "claude",
          messages: [{ role: "user", content: "plan-1" }],
          tools: [],
        },
        new AbortController().signal,
      );
      expect(firstPlanRes.status).toBe(200);
      await firstPlanRes.text();
      expect(planHits).toBe(1);

      currentRole = "user";
      const demotedPlanRes = await planProxy(
        {
          model: "claude",
          messages: [{ role: "user", content: "plan-2" }],
          tools: [],
        },
        new AbortController().signal,
      );
      expect(demotedPlanRes.status).toBe(429);
      expect(planHits).toBe(1);
      expect(
        ((await demotedPlanRes.json()) as { code?: string }).code,
      ).toBe("quota_exceeded");

      let identifyCalls = 0;
      const runInput = {
        threadId: "t-pre",
        runId: "r-1",
        state: {},
        messages: [],
        tools: [],
        context: [],
        forwardedProps: {},
      };
      const routes = createConversationRoutes({
        backend: {
          commands: {
            accept: async (ownerUserId: string, botId: string) => ({
              alreadyAccepted: false,
              record: {
                owner_user_id: ownerUserId,
                bot_id: botId,
                thread_id: "t-pre",
                command_id: "cmd-1",
                run_id: "r-1",
                status: "running",
                input: runInput,
              },
            }),
            get: async () => undefined,
            status: async () => {},
          },
          client: {
            getThread: async () => null,
            getOrCreateThread: async () => ({
              threadId: "t-pre",
              userId: "u-live",
              agentId: "bot-a",
              title: null,
              createdAt: new Date(0).toISOString(),
              updatedAt: new Date(0).toISOString(),
              messages: [],
            }),
          },
          runner: {
            connect: () => of(),
            run: () => of(),
            stop: async () => true,
          },
        } as unknown as LocalConversationBackend,
        resolver: {
          resolveAgentForActor: async () =>
            ({ use: () => {} }) as unknown as never,
          resolveAgentsForActor: async () => ({}),
        },
        identifyActor: async () => {
          identifyCalls += 1;
          return { id: "u-live", role: "user" };
        },
        checkQuota: async ({ id }) =>
          quotaService.checkAdmission(id, await resolveIsAdmin(), now),
      });

      const gateway = new Hono();
      gateway.use("/api/conversations/*", async (c, next) => {
        setVerifiedConversationContext(c.req.raw, {
          actor: { id: "u-live", role: "admin" },
          hasParsedBody: true,
          parsedBody: runInput,
          ensuredThread: {
            threadId: "t-pre",
            userId: "u-live",
            agentId: "bot-a",
          },
        });
        await next();
      });
      gateway.route("/", routes);

      currentRole = "admin";
      const runAdmin = await gateway.request(
        "/api/conversations/agent/bot-a/run",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{invalid-if-reparsed",
        },
      );
      expect(runAdmin.status).toBe(200);
      await runAdmin.text();

      currentRole = "user";
      const runDemoted = await gateway.request(
        "/api/conversations/agent/bot-a/run",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{invalid-if-reparsed",
        },
      );
      expect(runDemoted.status).toBe(429);
      expect(
        ((await runDemoted.json()) as { code?: string }).code,
      ).toBe("quota_exceeded");
      expect(identifyCalls).toBe(0);
    } finally {
      await upstream.stop(true);
    }
  });

  test("gateway account role change or disable syncs to app immediately so active proxies reject demoted admin without another app request", async () => {
    const origin = "https://chisabot.example.com:8443";
    const gatewaySecret = "gateway-sync-secret-0123456789abcdef";
    const adminPassword = "admin-password-only-for-tests";
    const passwordHash = await Bun.password.hash(adminPassword, {
      algorithm: "argon2id",
      memoryCost: 4096,
      timeCost: 1,
    });

    const roleTable = new Map<string, ChisaBotRole[]>();
    const appRouter = new Hono();
    appRouter.route(
      "/api/internal/gateway",
      createGatewayRoleSyncRoutes({
        gatewaySecret,
        syncAccountRole: async (userId, role, version) => {
          if (role === null) roleTable.delete(userId);
          else roleTable.set(userId, [role]);
          return { applied: true, currentVersion: version ?? 1 };
        },
      }),
    );
    appRouter.route(
      "/api/internal",
      createInternalQuiesceRoutes({ internalToken: gatewaySecret }),
    );

    const authService = createAuthApp({
      databasePath: ":memory:",
      username: "Ayase",
      passwordHash,
      publicOrigin: origin,
      hashOptions: { memoryCost: 4096, timeCost: 1 },
      skipAppIdentityCheck: true,
      invites: true,
      identitySecret: gatewaySecret,
      appUrl: "http://app.internal",
      appFetch: (input, init) => {
        const url = new URL(input);
        return Promise.resolve(
          appRouter.request(`${url.pathname}${url.search}`, init),
        );
      },
    });

    let openaiHits = 0;
    let planHits = 0;
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname.startsWith("/openai/")) {
          openaiHits += 1;
          return Response.json({
            id: "chatcmpl-gw",
            choices: [{ message: { role: "assistant", content: "ok" } }],
            usage: { prompt_tokens: 4, completion_tokens: 2 },
          });
        }
        planHits += 1;
        const body = (await request.json()) as {
          threadId?: string;
          runId?: string;
        };
        const events = [
          { type: "RUN_STARTED", threadId: body.threadId, runId: body.runId },
          {
            type: "TEXT_MESSAGE_START",
            messageId: "answer",
            role: "assistant",
          },
          {
            type: "TEXT_MESSAGE_CONTENT",
            messageId: "answer",
            delta: "Plan ok",
          },
          { type: "TEXT_MESSAGE_END", messageId: "answer" },
          { type: "RUN_FINISHED", threadId: body.threadId, runId: body.runId },
        ];
        return new Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      const loginRes = await authService.fetch(
        new Request(`${origin}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ username: "Ayase", password: adminPassword }),
        }),
      );
      expect(loginRes.status).toBe(200);
      const adminCookie =
        loginRes.headers.get("Set-Cookie")?.split(";")[0] ?? "";

      const inviteRes = await authService.fetch(
        new Request(`${origin}/auth/admin/invites`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({
            note: "gateway-admin",
            hours: 24,
            role: "admin",
          }),
        }),
      );
      expect(inviteRes.status).toBe(201);
      const inviteJson = (await inviteRes.json()) as {
        invite: { url: string };
      };
      const token =
        new URL(inviteJson.invite.url).searchParams.get("invite") ?? "";

      const acceptRes = await authService.fetch(
        new Request(`${origin}/auth/invite`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({
            token,
            username: "gwfriend",
            displayName: "GW",
            password: "friend-password-1",
          }),
        }),
      );
      expect(acceptRes.status).toBe(200);

      const listRes = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts`, {
          headers: { Cookie: adminCookie },
        }),
      );
      const listJson = (await listRes.json()) as {
        accounts: Array<{ id: string; username: string; role: ChisaBotRole }>;
      };
      const accountRow = listJson.accounts.find(
        (item) => item.username === "gwfriend",
      );
      expect(accountRow?.role).toBe("admin");
      const userId = accountRow?.id ?? "";
      roleTable.set(userId, ["admin"]);

      const now = Date.UTC(2026, 4, 15, 2, 0, 0);
      const quotaService = createQuotaService(createMemoryQuotaStorage());
      await quotaService.setQuota({
        userId,
        dailyRequestLimit: 1,
        bypassAdmin: true,
        updatedBy: "admin",
      });
      await quotaService.recordUsage({
        userId,
        model: "gpt-4o",
        inputTokens: 10,
        outputTokens: 10,
        requests: 1,
        now,
      });

      const resolveIsAdmin = async (id: string) =>
        (roleTable.get(id) ?? []).includes("admin");

      const modelProxy = createModelConnectionProxy(
        {
          provider: "openai",
          baseUrl: `${upstream.url}openai/v1`,
          apiKey: "sk-gw",
        },
        ["gpt-4o"],
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId,
            isAdmin: true,
            resolveIsAdmin,
            admit: quotaService.admit,
            recordUsage: quotaService.recordUsage,
          },
        },
      );
      const planProxy = createPlanModelProxy(
        {
          provider: "chatgpt",
          endpoint: new URL(`${upstream.url}plan`),
          token: "plan-token",
        },
        "bot-gw",
        {
          threadId: "t-gw",
          runId: "r-gw",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        },
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId,
            isAdmin: true,
            resolveIsAdmin,
            admit: quotaService.admit,
            recordUsage: quotaService.recordUsage,
          },
        },
      );

      const okModel = await modelProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
        new AbortController().signal,
      );
      expect(okModel.status).toBe(200);
      expect(openaiHits).toBe(1);

      const okPlan = await planProxy(
        { model: "claude", messages: [{ role: "user", content: "hi" }], tools: [] },
        new AbortController().signal,
      );
      expect(okPlan.status).toBe(200);
      await okPlan.text();
      expect(planHits).toBe(1);

      // Admin demotes account in gateway; no new user HTTP request hits app.
      const demoteRes = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({ role: "user" }),
        }),
      );
      expect(demoteRes.status).toBe(200);
      expect(roleTable.get(userId)).toEqual(["user"]);

      const demotedModel = await modelProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "next" }] },
        new AbortController().signal,
      );
      expect(demotedModel.status).toBe(429);
      expect(openaiHits).toBe(1);

      const demotedPlan = await planProxy(
        { model: "claude", messages: [{ role: "user", content: "next" }], tools: [] },
        new AbortController().signal,
      );
      expect(demotedPlan.status).toBe(429);
      expect(planHits).toBe(1);

      // Disabling the gateway account clears mirrored roles; spoofed forwarded or unauthenticated callers are 404.
      const disableRes = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({ disabled: true }),
        }),
      );
      expect(disableRes.status).toBe(200);
      expect(roleTable.has(userId)).toBe(false);

      const spoofedForwarded = await appRouter.request(
        "/api/internal/gateway/account-role",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Forwarded-For": "1.2.3.4",
            "X-ChisaBot-Local-Caller": gatewaySecret,
          },
          body: JSON.stringify({ userId, role: "admin" }),
        },
      );
      expect(spoofedForwarded.status).toBe(404);
    } finally {
      authService.close();
      await upstream.stop(true);
    }
  });

  test("gateway commits SQLite role_version + outbox before pushing, stays consistent on lost replies/timeouts, rejects stale pushes with 409, and resists anti-rollback after app restart", async () => {
    const origin = "https://chisabot.example.com:8443";
    const gatewaySecret = "gateway-sync-secret-0123456789abcdef";
    const adminPassword = "admin-password-only-for-tests";
    const passwordHash = await Bun.password.hash(adminPassword, {
      algorithm: "argon2id",
      memoryCost: 4096,
      timeCost: 1,
    });

    let appFailureMode: "ok" | "503" | "throw" | "dropAfterCommit" = "ok";
    const appRoles = new Map<string, ChisaBotRole[]>();
    const provisionedUsers = new Set<string>();
    const durableState = new Map<string, GatewayRoleVersionEntry>();
    const durableStore: GatewayRoleVersionStore = {
      async withTransaction(userId, run) {
        return run({
          readState: async () => durableState.get(userId) ?? null,
          writeState: async (entry) => {
            durableState.set(userId, entry);
          },
          syncRole: async (role) => {
            if (role === null) appRoles.delete(userId);
            else if (provisionedUsers.has(userId)) appRoles.set(userId, [role]);
          },
          provisionUser: async (actor) => {
            provisionedUsers.add(actor.id);
            appRoles.set(actor.id, [actor.role]);
          },
        });
      },
    };
    let coordinator = createGatewayRoleVersionCoordinator({ store: durableStore });
    const buildAppRouter = () => {
      const router = new Hono();
      router.route(
        "/api/internal/gateway",
        createGatewayRoleSyncRoutes({
          gatewaySecret,
          syncAccountRole: (userId, role, version) =>
            coordinator.applyAuthoritativeSync(userId, role, version),
        }),
      );
      return router;
    };
    let appRouter = buildAppRouter();

    const authService = createAuthApp({
      databasePath: ":memory:",
      username: "Ayase",
      passwordHash,
      publicOrigin: origin,
      hashOptions: { memoryCost: 4096, timeCost: 1 },
      skipAppIdentityCheck: true,
      invites: true,
      identitySecret: gatewaySecret,
      appUrl: "http://app.internal",
      appFetch: async (input, init) => {
        if (appFailureMode === "503") {
          return Response.json({ ok: false }, { status: 503 });
        }
        if (appFailureMode === "throw") {
          throw new Error("ECONNREFUSED");
        }
        const url = new URL(input);
        const res = await appRouter.request(`${url.pathname}${url.search}`, init);
        if (appFailureMode === "dropAfterCommit") {
          throw new Error("gateway read timeout after app commit");
        }
        return res;
      },
    });

    try {
      const loginRes = await authService.fetch(
        new Request(`${origin}/auth/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: origin },
          body: JSON.stringify({ username: "Ayase", password: adminPassword }),
        }),
      );
      const adminCookie =
        loginRes.headers.get("Set-Cookie")?.split(";")[0] ?? "";

      const createUserRes = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({
            username: "strictadmin",
            displayName: "Strict",
            password: "friend-password-1",
            role: "user",
          }),
        }),
      );
      expect(createUserRes.status).toBe(201);
      const { account } = (await createUserRes.json()) as {
        account: { id: string; role: ChisaBotRole };
      };
      const userId = account.id;

      // Also create a never-provisioned account whose disable happens before first app visit.
      const createNeverVisited = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({
            username: "nevervisited",
            displayName: "Never",
            password: "friend-password-2",
            role: "admin",
          }),
        }),
      );
      expect(createNeverVisited.status).toBe(201);
      const { account: neverAccount } = (await createNeverVisited.json()) as {
        account: { id: string };
      };
      const neverId = neverAccount.id;
      const neverStaleV1 = signGatewayIdentity(gatewaySecret, {
        id: neverId,
        name: "Never",
        role: "admin",
        version: 1,
      });

      const buildGuardApp = () => {
        const g = new Hono<{ Variables: { actor: AuthenticatedActor } }>();
        g.use(
          "/api/*",
          createGatewayRequireUser(gatewaySecret, (actor, meta) =>
            coordinator.applySignedRequest(actor, meta),
          ),
        );
        g.get("/api/role", (c) => c.json({ role: c.var.actor.role }));
        return g;
      };
      let guardApp = buildGuardApp();

      // Capture v=1 header while userId is still role=user, then visit app once.
      const userV1Header = signGatewayIdentity(gatewaySecret, {
        id: userId,
        name: "Strict",
        role: "user",
        version: 1,
      });
      const initialReq = await guardApp.request("/api/role", {
        headers: {
          [GATEWAY_IDENTITY_HEADER]: userV1Header,
          "X-Forwarded-For": "1.2.3.4",
        },
      });
      expect(initialReq.status).toBe(200);
      expect(appRoles.get(userId)).toEqual(["user"]);

      // Promote userId to admin while App commits and then drops reply -> Gateway commits SQLite FIRST (no 503 split-brain!),
      // returns 202 synced:false, and subsequent idempotent outbox flush receives 200 and clears outbox.
      appFailureMode = "dropAfterCommit";
      const lostReplyPromote = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({ role: "admin" }),
        }),
      );
      expect(lostReplyPromote.status).toBe(202);
      expect(await lostReplyPromote.json()).toMatchObject({
        ok: true,
        synced: false,
        account: { id: userId, role: "admin" },
      });
      expect(appRoles.get(userId)).toEqual(["admin"]);
      const listAfterPromote = await (
        await authService.fetch(
          new Request(`${origin}/auth/admin/accounts`, {
            headers: { Cookie: adminCookie },
          }),
        )
      ).json();
      expect(
        (listAfterPromote as { accounts: Array<{ id: string; role: string }> }).accounts.find(
          (a) => a.id === userId,
        )?.role,
      ).toBe("admin");

      appFailureMode = "ok";
      const flushedPromote = await authService.flushRoleSyncOutbox(userId);
      expect(flushedPromote).toEqual({ flushed: 1, remaining: 0 });

      // Stale or conflicting push returns HTTP 409, never 200.
      const stalePush = await appRouter.request("/api/internal/gateway/account-role", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-ChisaBot-Local-Caller": gatewaySecret,
        },
        body: JSON.stringify({ userId, role: "user", version: 1 }),
      });
      expect(stalePush.status).toBe(409);
      const conflictSameVersion = await appRouter.request(
        "/api/internal/gateway/account-role",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-ChisaBot-Local-Caller": gatewaySecret,
          },
          body: JSON.stringify({ userId, role: "user", version: 2 }),
        },
      );
      expect(conflictSameVersion.status).toBe(409);

      // 503 or transport throw during demote/disable commits gateway SQLite first (202 synced:false) and converges via outbox flush.
      appFailureMode = "503";
      const demoteQueued = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${userId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({ role: "user" }),
        }),
      );
      expect(demoteQueued.status).toBe(202);
      expect(await demoteQueued.json()).toMatchObject({ ok: true, synced: false });

      appFailureMode = "throw";
      const disableNeverQueued = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${neverId}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
            Cookie: adminCookie,
          },
          body: JSON.stringify({ disabled: true }),
        }),
      );
      expect(disableNeverQueued.status).toBe(202);
      expect(await disableNeverQueued.json()).toMatchObject({
        ok: true,
        synced: false,
      });

      appFailureMode = "ok";
      const converged = await authService.flushRoleSyncOutbox();
      expect(converged).toEqual({ flushed: 2, remaining: 0 });
      expect(appRoles.get(userId)).toEqual(["user"]);
      expect(provisionedUsers.has(neverId)).toBe(false);

      // Simulate App restart: fresh coordinator & guardApp with empty in-memory Map, backed only by durableStore.
      coordinator = createGatewayRoleVersionCoordinator({ store: durableStore });
      appRouter = buildAppRouter();
      guardApp = buildGuardApp();

      const adminV2Stale = signGatewayIdentity(gatewaySecret, {
        id: userId,
        name: "Strict",
        role: "admin",
        version: 2,
      });
      const demotedPostRestart = await guardApp.request("/api/role", {
        headers: {
          [GATEWAY_IDENTITY_HEADER]: adminV2Stale,
          "X-Forwarded-For": "1.2.3.4",
        },
      });
      expect(demotedPostRestart.status).toBe(200);
      expect(((await demotedPostRestart.json()) as { role: string }).role).toBe(
        "user",
      );
      expect(appRoles.get(userId)).toEqual(["user"]);

      // Disabled never-provisioned account resists stale v=1 admin assertion after restart and creates no orphan row.
      const neverPostRestart = await guardApp.request("/api/role", {
        headers: {
          [GATEWAY_IDENTITY_HEADER]: neverStaleV1,
          "X-Forwarded-For": "1.2.3.4",
        },
      });
      expect(neverPostRestart.status).toBe(401);
      expect(provisionedUsers.has(neverId)).toBe(false);

      // Delete succeeds with outbox fallback when app momentarily returns 503.
      appFailureMode = "503";
      const deleteQueued = await authService.fetch(
        new Request(`${origin}/auth/admin/accounts/${userId}`, {
          method: "DELETE",
          headers: { Origin: origin, Cookie: adminCookie },
        }),
      );
      expect(deleteQueued.status).toBe(202);
      appFailureMode = "ok";
      expect(await authService.flushRoleSyncOutbox(userId)).toEqual({
        flushed: 1,
        remaining: 0,
      });
      expect(appRoles.has(userId)).toBe(false);
    } finally {
      authService.close();
    }
  });

  test("multi-process gateway role sync observes cross-process DB revocation/demotion instead of trusting warm memory", async () => {
    const sharedState = new Map<string, GatewayRoleVersionEntry>();
    const sharedRoles = new Map<string, ChisaBotRole>();
    const warmSeenA = new Map<string, { role: ChisaBotRole; version: number | null }>();
    const makeStore = (warmSeen?: Map<string, { role: ChisaBotRole; version: number | null }>): GatewayRoleVersionStore => ({
      withTransaction: async (userId, run) => {
        let currentVersion: number | null = null;
        return run({
          readState: async () => {
            const state = sharedState.get(userId) ?? null;
            currentVersion = state?.version ?? null;
            return state;
          },
          writeState: async (entry) => {
            currentVersion = entry.version;
            sharedState.set(userId, entry);
          },
          syncRole: async (role) => {
            if (role === null) {
              sharedRoles.delete(userId);
              warmSeen?.delete(userId);
              return;
            }
            sharedRoles.set(userId, role);
            warmSeen?.delete(userId);
          },
          provisionUser: async (actor, provisionOptions) => {
            const seen = warmSeen?.get(actor.id);
            if (
              !provisionOptions?.force &&
              seen &&
              seen.role === actor.role &&
              seen.version === currentVersion &&
              currentVersion !== null
            ) {
              return;
            }
            sharedRoles.set(actor.id, actor.role);
            warmSeen?.set(actor.id, { role: actor.role, version: currentVersion });
          },
        });
      },
    });

    const forceCallsA: Array<{ version?: number; role: ChisaBotRole; force: boolean }> = [];
    const storeA = makeStore(warmSeenA);
    const wrappedStoreA: GatewayRoleVersionStore = {
      withTransaction: (userId, run) =>
        storeA.withTransaction(userId, (tx) =>
          run({
            ...tx,
            provisionUser: async (actor, opts) => {
              forceCallsA.push({
                role: actor.role,
                force: Boolean(opts?.force),
              });
              return tx.provisionUser(actor, opts);
            },
          }),
        ),
    };

    const instanceA = createGatewayRoleVersionCoordinator({
      store: wrappedStoreA,
      now: () => 50_000,
    });
    const instanceB = createGatewayRoleVersionCoordinator({
      store: makeStore(),
      now: () => 51_000,
    });
    const staleAdminActor: AuthenticatedActor = {
      id: "u-cross-proc",
      email: "cross@example.test",
      name: "Cross",
      role: "admin",
    };

    const first = await instanceA.applySignedRequest(staleAdminActor, {
      version: 1,
      issuedAt: 1000,
    });
    expect(first?.role).toBe("admin");
    expect(sharedRoles.get("u-cross-proc")).toBe("admin");

    const demoted = await instanceB.applyAuthoritativeSync(
      "u-cross-proc",
      "user",
      2,
    );
    expect(demoted).toEqual({ applied: true, currentVersion: 2 });

    // Stale token v=1 hitting instanceA MUST observe DB v=2 demotion immediately
    const afterDemotion = await instanceA.applySignedRequest(staleAdminActor, {
      version: 1,
      issuedAt: 1000,
    });
    expect(afterDemotion?.role).toBe("user");
    expect(sharedRoles.get("u-cross-proc")).toBe("user");

    // Flip-flop back to admin on gateway without pushing to B: instanceA receives v=3 admin
    // and MUST pass force=true so warm cache ("admin"@v1) doesn't skip updating DB back from "user"
    await instanceB.applyAuthoritativeSync("u-cross-proc", "user", 2);
    expect(sharedRoles.get("u-cross-proc")).toBe("user");
    const restoredAdmin = await instanceA.applySignedRequest(staleAdminActor, {
      version: 3,
      issuedAt: 2000,
    });
    expect(restoredAdmin?.role).toBe("admin");
    expect(sharedRoles.get("u-cross-proc")).toBe("admin");
    expect(forceCallsA.at(-1)).toEqual({ role: "admin", force: true });

    const revoked = await instanceB.applyAuthoritativeSync(
      "u-cross-proc",
      null,
      4,
    );
    expect(revoked).toEqual({ applied: true, currentVersion: 4 });

    const afterRevoke = await instanceA.applySignedRequest(staleAdminActor, {
      version: 1,
      issuedAt: 1000,
    });
    expect(afterRevoke).toBeNull();
    expect(sharedRoles.has("u-cross-proc")).toBe(false);
  });

  test("gateway role sync persists versioned=true & non-zero syncedAt, heals syncedAt=0, and blocks legacy unversioned overwrites", async () => {
    let clock = 20_000;
    const sharedState = new Map<string, GatewayRoleVersionEntry>();
    const sharedRoles = new Map<string, ChisaBotRole>();
    const coordinator = createGatewayRoleVersionCoordinator({
      now: () => clock,
      store: {
        withTransaction: async (userId, run) =>
          run({
            readState: async () => sharedState.get(userId) ?? null,
            writeState: async (entry) => {
              sharedState.set(userId, entry);
            },
            syncRole: async (role) => {
              if (role === null) sharedRoles.delete(userId);
              else sharedRoles.set(userId, role);
            },
            provisionUser: async (actor) => {
              sharedRoles.set(actor.id, actor.role);
            },
          }),
      },
    });

    const userActor: AuthenticatedActor = {
      id: "u-ver-guard",
      email: "v@example.test",
      name: "V",
      role: "user",
    };
    const elevatedLegacyActor: AuthenticatedActor = {
      ...userActor,
      role: "admin",
    };

    const initial = await coordinator.applySignedRequest(userActor, {
      version: 1,
      issuedAt: 100,
    });
    expect(initial?.role).toBe("user");
    expect(sharedState.get("u-ver-guard")).toEqual({
      version: 1,
      versioned: true,
      role: "user",
      syncedAt: 20_000,
    });

    // Legacy unversioned request with huge skewed issuedAt MUST be rejected once versioned=true
    const delayedUnversioned = await coordinator.applySignedRequest(
      elevatedLegacyActor,
      { issuedAt: 999_999 },
    );
    expect(delayedUnversioned?.role).toBe("user");
    expect(sharedRoles.get("u-ver-guard")).toBe("user");

    // Pre-patch row with syncedAt=0 heals syncedAt cleanly and still blocks unversioned overwrite
    sharedState.set("u-ver-guard", {
      version: 1,
      versioned: true,
      role: "user",
      syncedAt: 0,
    });
    clock = 35_000;
    const blockedBeforeReplay = await coordinator.applySignedRequest(
      elevatedLegacyActor,
      { issuedAt: 999_999 },
    );
    expect(blockedBeforeReplay?.role).toBe("user");
    const healed = await coordinator.applySignedRequest(userActor, {
      version: 1,
      issuedAt: 100,
    });
    expect(healed?.role).toBe("user");
    expect(sharedState.get("u-ver-guard")?.syncedAt).toBe(35_000);

    // Authoritative sync WITHOUT version keeps versioned=false for legacy gateways:
    // stale issuedAt<=syncedAt is blocked, newer issuedAt>syncedAt advances syncedAt,
    // until a versioned push upgrades versioned=true.
    sharedRoles.set("u-unversioned-gw", "admin");
    const unversionedSync = await coordinator.applyAuthoritativeSync(
      "u-unversioned-gw",
      "user",
    );
    expect(unversionedSync).toEqual({ applied: true, currentVersion: 1 });
    expect(sharedState.get("u-unversioned-gw")).toEqual({
      version: 1,
      versioned: false,
      role: "user",
      syncedAt: 35_000,
    });
    const staleLegacyReq = await coordinator.applySignedRequest(
      { id: "u-unversioned-gw", email: "lg@test", name: "LG", role: "admin" },
      { issuedAt: 35_000 },
    );
    expect(staleLegacyReq?.role).toBe("user");
    expect(sharedRoles.get("u-unversioned-gw")).toBe("user");

    clock = 40_000;
    const newerLegacyReq = await coordinator.applySignedRequest(
      { id: "u-unversioned-gw", email: "lg@test", name: "LG", role: "admin" },
      { issuedAt: 36_000 },
    );
    expect(newerLegacyReq?.role).toBe("admin");
    expect(sharedRoles.get("u-unversioned-gw")).toBe("admin");
    expect(sharedState.get("u-unversioned-gw")).toEqual({
      version: 1,
      versioned: false,
      role: "admin",
      syncedAt: 40_000,
    });

    clock = 45_000;
    const upgraded = await coordinator.applyAuthoritativeSync(
      "u-unversioned-gw",
      "user",
      1,
    );
    expect(upgraded).toEqual({ applied: true, currentVersion: 1 });
    expect(sharedState.get("u-unversioned-gw")).toEqual({
      version: 1,
      versioned: true,
      role: "user",
      syncedAt: 45_000,
    });
    const blockedAfterUpgrade = await coordinator.applySignedRequest(
      { id: "u-unversioned-gw", email: "lg@test", name: "LG", role: "admin" },
      { issuedAt: 999_999 },
    );
    expect(blockedAfterUpgrade?.role).toBe("user");
  });

  test("model proxies await async quota reservation release before returning 429 or throwing startup error", async () => {
    const now = Date.UTC(2026, 4, 15, 3, 0, 0);
    const keyPool = createModelKeyPool();
    keyPool.setPool("pool-async", [{ id: "k1", label: "K1", apiKey: "sk-1" }]);
    keyPool.reportResult(
      "pool-async",
      "k1",
      429,
      new Headers({ "retry-after": "60" }),
      now,
    );

    const quotaService = createQuotaService(createMemoryQuotaStorage());
    await quotaService.setQuota({
      userId: "u-async-pool",
      dailyRequestLimit: 1,
      bypassAdmin: false,
      updatedBy: "admin",
    });
    let settledCount = 0;
    const delayedRecordUsage: typeof quotaService.recordUsage = async (
      input,
    ) => {
      await new Promise((resolve) => setTimeout(resolve, 25));
      settledCount += 1;
      return quotaService.recordUsage(input);
    };

    const modelProxy = createModelConnectionProxy(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-1",
        pooledKeys: [{ id: "k1", label: "K1", apiKey: "sk-1" }],
      },
      ["gpt-4o"],
      [],
      new AbortController().signal,
      {
        now: () => now,
        poolId: "pool-async",
        keyPool,
        quota: {
          userId: "u-async-pool",
          isAdmin: false,
          admit: quotaService.admit,
          recordUsage: delayedRecordUsage,
        },
      },
    );

    const exhaustedRes = await modelProxy(
      { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    );
    expect(exhaustedRes.status).toBe(429);
    expect(settledCount).toBe(1);
    const immediateAfterModelExhausted = await quotaService.admit({
      userId: "u-async-pool",
      isAdmin: false,
      model: "gpt-4o",
      now,
    });
    expect(immediateAfterModelExhausted).not.toBeNull();
    await quotaService.recordUsage({
      userId: "u-async-pool",
      model: "gpt-4o",
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
      now,
      reservation: immediateAfterModelExhausted,
    });

    const failingHarness = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response("upstream error", { status: 500 });
      },
    });
    try {
      const planProxy = createPlanModelProxy(
        {
          provider: "chatgpt",
          endpoint: new URL(`${failingHarness.url}plan`),
          token: "plan-token",
        },
        "bot-async",
        {
          threadId: "t-async",
          runId: "r-async",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        },
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-async-pool",
            isAdmin: false,
            admit: quotaService.admit,
            recordUsage: delayedRecordUsage,
          },
        },
      );

      await expect(
        planProxy(
          {
            model: "claude",
            messages: [
              {
                role: "user",
                content: [
                  {
                    type: "image_url",
                    image_url: {
                      url: "data:application/octet-stream;base64,AA==",
                    },
                  },
                ],
              },
            ],
            tools: [],
          },
          new AbortController().signal,
        ),
      ).rejects.toThrow(/cannot receive/i);
      expect(settledCount).toBe(2);

      const immediateAfterPlanStartupError = await quotaService.admit({
        userId: "u-async-pool",
        isAdmin: false,
        model: "claude",
        now,
      });
      expect(immediateAfterPlanStartupError).not.toBeNull();
      await quotaService.recordUsage({
        userId: "u-async-pool",
        model: "claude",
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        now,
        reservation: immediateAfterPlanStartupError,
      });

      const streamRes = await planProxy(
        { model: "claude", messages: [{ role: "user", content: "hi" }], tools: [] },
        new AbortController().signal,
      );
      await expect(streamRes.text()).rejects.toThrow();
      expect(settledCount).toBe(3);
    } finally {
      await failingHarness.stop(true);
    }
  });

  test("model-connection-proxy releases quota reservation when key pool is exhausted before outbound fetch", async () => {
    const now = Date.UTC(2026, 4, 15, 3, 0, 0);
    const keyPool = createModelKeyPool();
    keyPool.setPool("pool-exhaust", [{ id: "k1", label: "K1", apiKey: "sk-1" }]);
    keyPool.reportResult(
      "pool-exhaust",
      "k1",
      429,
      new Headers({ "retry-after": "60" }),
      now,
    );

    const quotaService = createQuotaService(createMemoryQuotaStorage());
    await quotaService.setQuota({
      userId: "u-pool",
      dailyRequestLimit: 1,
      bypassAdmin: false,
      updatedBy: "admin",
    });

    const proxy = createModelConnectionProxy(
      {
        provider: "openai",
        baseUrl: "https://api.openai.com/v1",
        apiKey: "sk-1",
        pooledKeys: [{ id: "k1", label: "K1", apiKey: "sk-1" }],
      },
      ["gpt-4o"],
      [],
      new AbortController().signal,
      {
        now: () => now,
        poolId: "pool-exhaust",
        keyPool,
        quota: {
          userId: "u-pool",
          isAdmin: false,
          admit: quotaService.admit,
          recordUsage: quotaService.recordUsage,
        },
      },
    );

    const exhaustedRes = await proxy(
      { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    );
    expect(exhaustedRes.status).toBe(429);
    expect(
      ((await exhaustedRes.json()) as { code?: string }).code,
    ).toBe("key_pool_exhausted");

    const nextAdmit = await quotaService.admit({
      userId: "u-pool",
      isAdmin: false,
      model: "gpt-4o",
      now,
    });
    expect(nextAdmit).not.toBeNull();
  });

  test("model-connection-proxy settles quota before delivering [DONE] and cancels upstream before slow accounting; plan-model-proxy aborts immediately on cancel", async () => {
    const now = Date.UTC(2026, 4, 15, 4, 0, 0);
    const quotaService = createQuotaService(createMemoryQuotaStorage());
    await quotaService.setQuota({
      userId: "u-settle",
      dailyRequestLimit: 1,
      bypassAdmin: false,
      updatedBy: "admin",
    });
    await quotaService.setQuota({
      userId: "u-settle-plan",
      dailyRequestLimit: 1,
      bypassAdmin: false,
      updatedBy: "admin",
    });

    let planUpstreamAborted = false;
    let openaiCancelAborted = false;
    const encoder = new TextEncoder();

    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        if (url.pathname === "/openai/v1/chat/completions") {
          const body = (await request.json()) as {
            messages?: Array<{ content?: string }>;
          };
          const prompt = body.messages?.[0]?.content ?? "";
          if (prompt === "hang") {
            request.signal.addEventListener("abort", () => {
              openaiCancelAborted = true;
            });
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(
                    encoder.encode(
                      'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
                    ),
                  );
                },
                cancel() {
                  openaiCancelAborted = true;
                },
              }),
              { headers: { "content-type": "text/event-stream" } },
            );
          }
          const sse = [
            'data: {"choices":[{"delta":{"content":"ok"}}]}\n\n',
            "data: [DONE]\n\n",
          ];
          return new Response(
            new ReadableStream<Uint8Array>({
              async start(controller) {
                for (const chunk of sse) {
                  controller.enqueue(encoder.encode(chunk));
                  await Bun.sleep(5);
                }
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }

        const planBody = (await request.json()) as {
          threadId?: string;
          runId?: string;
        };
        request.signal.addEventListener("abort", () => {
          planUpstreamAborted = true;
        });
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `data: ${JSON.stringify({ type: "RUN_STARTED", threadId: planBody.threadId, runId: planBody.runId })}\n\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_START", messageId: "p1", role: "assistant" })}\n\ndata: ${JSON.stringify({ type: "TEXT_MESSAGE_CONTENT", messageId: "p1", delta: "start" })}\n\n`,
                ),
              );
            },
            cancel() {
              planUpstreamAborted = true;
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });

    try {
      // 1. Hold recordUsage and prove [DONE] chunk is held until settlement so immediate follow-up admit sees released quota.
      let releaseFirst = () => {};
      const firstGatePromise = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      const modelProxy = createModelConnectionProxy(
        {
          provider: "openai",
          baseUrl: `${upstream.url}openai/v1`,
          apiKey: "sk-settle",
        },
        ["gpt-4o"],
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-settle",
            isAdmin: false,
            admit: quotaService.admit,
            recordUsage: async (input) => {
              await firstGatePromise;
              return quotaService.recordUsage(input);
            },
          },
        },
      );
      const res1 = await modelProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "done-test" }] },
        new AbortController().signal,
      );
      expect(res1.status).toBe(200);
      const reader1 = res1.body?.getReader();
      if (!reader1) throw new Error("expected body reader");
      const decoder = new TextDecoder();
      let seenText = "";
      let settledRead = false;
      const readPromise = (async () => {
        while (true) {
          const { value, done } = await reader1.read();
          if (done) break;
          seenText += decoder.decode(value, { stream: true });
          if (seenText.includes("[DONE]")) settledRead = true;
        }
      })();
      await Bun.sleep(40);
      expect(settledRead).toBe(false);
      releaseFirst();
      await readPromise;
      expect(settledRead).toBe(true);
      await quotaService.setQuota({
        userId: "u-settle",
        dailyRequestLimit: 2,
        bypassAdmin: false,
        updatedBy: "admin",
      });
      const immediateFollowup = await quotaService.admit({
        userId: "u-settle",
        isAdmin: false,
        model: "gpt-4o",
        now,
      });
      expect(immediateFollowup).not.toBeNull();
      await quotaService.recordUsage({
        userId: "u-settle",
        model: "gpt-4o",
        inputTokens: 0,
        outputTokens: 0,
        requests: 0,
        now,
        reservation: immediateFollowup,
      });

      // 2. Both model-connection-proxy and plan-model-proxy signal/cancel upstream immediately before delayed recordUsage settles.
      let releaseCancelAccounting = () => {};
      const cancelAccountingGate = new Promise<void>((resolve) => {
        releaseCancelAccounting = resolve;
      });
      const hangProxy = createModelConnectionProxy(
        {
          provider: "openai",
          baseUrl: `${upstream.url}openai/v1`,
          apiKey: "sk-cancel",
        },
        ["gpt-4o"],
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-settle",
            isAdmin: false,
            admit: quotaService.admit,
            recordUsage: async (input) => {
              await cancelAccountingGate;
              return quotaService.recordUsage(input);
            },
          },
        },
      );
      const hangRes = await hangProxy(
        { model: "gpt-4o", messages: [{ role: "user", content: "hang" }] },
        new AbortController().signal,
      );
      expect(hangRes.status).toBe(200);
      const hangReader = hangRes.body?.getReader();
      if (!hangReader) throw new Error("expected hang reader");
      await hangReader.read();
      let modelCancelResolved = false;
      const modelCancelPromise = hangReader.cancel("stop").then(() => {
        modelCancelResolved = true;
      });
      await Bun.sleep(20);
      expect(openaiCancelAborted).toBe(true);
      expect(modelCancelResolved).toBe(false);

      const planProxy = createPlanModelProxy(
        {
          provider: "chatgpt",
          endpoint: new URL(`${upstream.url}plan`),
          token: "plan-cancel-token",
        },
        "bot-cancel",
        {
          threadId: "t-cancel",
          runId: "r-cancel",
          state: {},
          messages: [],
          tools: [],
          context: [],
          forwardedProps: {},
        },
        [],
        new AbortController().signal,
        {
          now: () => now,
          quota: {
            userId: "u-settle-plan",
            isAdmin: false,
            admit: quotaService.admit,
            recordUsage: async (input) => {
              await cancelAccountingGate;
              return quotaService.recordUsage(input);
            },
          },
        },
      );
      const planRes = await planProxy(
        { model: "claude", messages: [{ role: "user", content: "hi" }], tools: [] },
        new AbortController().signal,
      );
      expect(planRes.status).toBe(200);
      const planReader = planRes.body?.getReader();
      if (!planReader) throw new Error("expected plan reader");
      await planReader.read();
      let planCancelResolved = false;
      const planCancelPromise = planReader.cancel("stop").then(() => {
        planCancelResolved = true;
      });
      await Bun.sleep(20);
      expect(planUpstreamAborted).toBe(true);
      expect(planCancelResolved).toBe(false);

      releaseCancelAccounting();
      await Promise.all([modelCancelPromise, planCancelPromise]);
      expect(modelCancelResolved).toBe(true);
      expect(planCancelResolved).toBe(true);
    } finally {
      await upstream.stop(true);
    }
  });

  test("summarizeRuns rejects crashed, page-error, explicit invalid, partial-scenario, and malformed runs across all phases", () => {
    const samplePhase = (fps: number, extra?: Record<string, unknown>) => ({
      fps,
      p95: 16,
      longTasks: 0,
      longTaskMs: 0,
      maxLongTask: 0,
      styleMs: 1,
      layoutMs: 1,
      scriptMs: 2,
      taskMs: 4,
      nodes: 100,
      interactions: [
        {
          label: "step",
          inp: 16,
          inputDelay: 2,
          processing: 5,
          presentation: 3,
          firstFrameAfterChange: 16,
          domSettled: 20,
          fps1s: fps,
          dropped1s: 0,
        },
      ],
      ...extra,
    });

    const validStreamCheck = {
      valid: true,
      addedMessages: 2,
      assistantAdded: 1,
      newErrorCards: 0,
      lastTextLen: 600,
      lastAssistantTextLen: 600,
      matchedAssistantTextLen: 600,
      expectedMinAssistantTextLen: 500,
      chunksSent: 24,
      observedLengths: [120, 420, 600],
      hasCompletionMarker: true,
      stillStreaming: false,
      matchedSubmission: true,
      incrementalOutput: true,
      completionEvent: true,
    };
    const validStreamPhase = (fps: number) => ({
      ...samplePhase(fps, { streamCheck: validStreamCheck }),
      interactions: [
        {
          label: "send",
          inp: 18,
          inputDelay: 2,
          processing: 5,
          presentation: 3,
          firstFrameAfterChange: 16,
          domSettled: 20,
          fps1s: fps,
          dropped1s: 0,
        },
      ],
    });

    const summary = summarizeRuns([
      {
        tag: "t",
        valid: false,
        pageErrors: 0,
        scenarios: ["switch"],
        phases: { switch: samplePhase(10) },
      },
      {
        tag: "t",
        scenarios: ["switch", "stream"],
        phases: {
          switch: samplePhase(12),
          stream: samplePhase(12, { streamCheck: { valid: false } }),
        },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["stream"],
        phases: {
          stream: {
            ...samplePhase(55, {
              streamCheck: {
                valid: true,
                assistantAdded: 0,
                newErrorCards: 1,
                stillStreaming: true,
                lastAssistantTextLen: 80,
                matchedSubmission: true,
                incrementalOutput: true,
                completionEvent: true,
              },
            }),
            interactions: [{ label: "send", inp: 12 }],
          },
        },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["stream"],
        phases: {
          stream: {
            ...samplePhase(55, { streamCheck: validStreamCheck }),
            interactions: [],
          },
        },
      },
      {
        tag: "t",
        valid: true,
        error: { message: "boom" },
        scenarios: ["switch"],
        phases: { switch: samplePhase(120) },
      },
      {
        tag: "t",
        valid: true,
        pageErrors: "0",
        scenarios: ["switch"],
        phases: { switch: samplePhase(120) },
      },
      {
        tag: "t",
        valid: true,
        cleanupErrors: "EBUSY",
        scenarios: ["switch"],
        phases: { switch: samplePhase(120) },
      },
      {
        tag: "t",
        valid: true,
        leftoverProfile: "/tmp/leftover",
        scenarios: ["switch"],
        phases: { switch: samplePhase(120) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["switch"],
        phases: {
          switch: {
            ...samplePhase(120),
            interactions: [{ label: "step", inp: -5 }],
          },
        },
      },
      {
        tag: "t",
        scenarios: ["switch", "scroll"],
        phases: { switch: samplePhase(20) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["switch"],
        phases: { switch: { fps: 40, interactions: [null] } },
      },
      {
        tag: "t",
        scenarios: "switch,scroll",
        phases: { switch: samplePhase(240) },
      },
      {
        tag: "t",
        phases: { stream: samplePhase(180) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["settings"],
        phases: { "settings-open-cold": samplePhase(30) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["switch"],
        phases: { switch: { fps: 25 } },
      },
      {
        tag: "t",
        valid: true,
        scenarios: [["switch"]],
        phases: { switch: samplePhase(900) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["toString"],
        phases: { switch: samplePhase(900) },
      },
      {
        tag: "t",
        valid: true,
        scenarios: ["switch"],
        phases: { switch: samplePhase(90) },
        cleanupErrors: ["profile.remove: EBUSY"],
      },
      {
        tag: "t",
        scenarios: ["stream"],
        phases: {},
      },
      {
        tag: "t",
        valid: true,
        pageErrors: 1,
        scenarios: ["switch"],
        phases: { switch: samplePhase(15) },
      },
      {
        tag: "t",
        valid: true,
        pageErrors: 0,
        scenarios: ["switch", "scroll", "stream"],
        phases: {
          switch: samplePhase(90),
          scroll: samplePhase(60),
          stream: validStreamPhase(88),
        },
      },
    ]);

    expect(summary.totalRuns).toBe(21);
    expect(summary.runs).toBe(1);
    expect(summary.invalidRuns).toBe(20);
    expect(summary.phases.switch.runs).toBe(1);
    expect(summary.phases.switch.fps).toBe(90);
    expect(summary.phases.scroll.runs).toBe(1);
    expect(summary.phases.scroll.fps).toBe(60);
    expect(summary.phases.stream.runs).toBe(1);
    expect(summary.phases.stream.fps).toBe(88);
  });

  test("perf/mock-server.mjs rejects port conflict and perf/jank.mjs isolates launch/bind/dist failures, clears stale summary.json, and leaks no temp profiles", async () => {
    const tmpRoot = mkdtempSync(
      path.join(os.tmpdir(), "chisabot-jank-harness-"),
    );
    const occupant = net.createServer();
    await new Promise<void>((resolve, reject) => {
      occupant.once("error", reject);
      occupant.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = occupant.address();
    const occupiedPort =
      addr && typeof addr === "object" ? addr.port : 0;
    try {
      const tmpDist = path.join(tmpRoot, "dist");
      const tmpOut = path.join(tmpRoot, "out");
      const tmpOutBind = path.join(tmpRoot, "out-bind");
      const tmpOutMissingDist = path.join(tmpRoot, "out-missing-dist");
      const tmpOsTmp = path.join(tmpRoot, "ostmp");
      mkdirSync(tmpDist, { recursive: true });
      mkdirSync(tmpOut, { recursive: true });
      mkdirSync(tmpOutBind, { recursive: true });
      mkdirSync(tmpOutMissingDist, { recursive: true });
      mkdirSync(tmpOsTmp, { recursive: true });
      writeFileSync(path.join(tmpDist, "index.html"), "<!doctype html>");
      writeFileSync(
        path.join(tmpOut, "summary.json"),
        JSON.stringify({ tag: "stale", runs: 99 }),
      );
      writeFileSync(
        path.join(tmpOutBind, "summary.json"),
        JSON.stringify({ tag: "stale", runs: 99 }),
      );
      writeFileSync(
        path.join(tmpOutMissingDist, "summary.json"),
        JSON.stringify({ tag: "stale", runs: 99 }),
      );

      await expect(
        startMockServer({ dist: tmpDist, port: occupiedPort, latencyMs: 0 }),
      ).rejects.toThrow(/EADDRINUSE|in use/i);

      const jankScript = fileURLToPath(
        new URL("../../perf/jank.mjs", import.meta.url),
      );
      const proc = Bun.spawnSync(
        [
          "node",
          jankScript,
          "--scenario=switch",
          "--runs=2",
          `--chrome=${path.join(tmpRoot, "missing-chrome.exe")}`,
          `--dist=${tmpDist}`,
          `--out=${tmpOut}`,
        ],
        {
          env: {
            ...process.env,
            TEMP: tmpOsTmp,
            TMP: tmpOsTmp,
            TMPDIR: tmpOsTmp,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      expect(proc.exitCode).toBe(1);
      const run1 = JSON.parse(
        readFileSync(path.join(tmpOut, "run-1.json"), "utf8"),
      ) as { valid?: boolean; error?: string };
      const run2 = JSON.parse(
        readFileSync(path.join(tmpOut, "run-2.json"), "utf8"),
      ) as { valid?: boolean; error?: string };
      expect(run1.valid).toBe(false);
      expect(run1.error).toBeTruthy();
      expect(run2.valid).toBe(false);
      expect(run2.error).toBeTruthy();

      const summary = JSON.parse(
        readFileSync(path.join(tmpOut, "summary.json"), "utf8"),
      ) as {
        tag?: string;
        runs?: number;
        totalRuns?: number;
        invalidRuns?: number;
        phases?: Record<string, unknown>;
      };
      expect(summary.tag).not.toBe("stale");
      expect(summary.runs).toBe(0);
      expect(summary.totalRuns).toBe(2);
      expect(summary.invalidRuns).toBe(2);
      expect(summary.phases).toEqual({});

      const bindProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          "--scenario=switch",
          "--runs=2",
          `--port=${occupiedPort}`,
          `--dist=${tmpDist}`,
          `--out=${tmpOutBind}`,
        ],
        {
          env: {
            ...process.env,
            TEMP: tmpOsTmp,
            TMP: tmpOsTmp,
            TMPDIR: tmpOsTmp,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(bindProc.exitCode).toBe(1);
      const bindRun1 = JSON.parse(
        readFileSync(path.join(tmpOutBind, "run-1.json"), "utf8"),
      ) as { valid?: boolean; error?: string };
      const bindRun2 = JSON.parse(
        readFileSync(path.join(tmpOutBind, "run-2.json"), "utf8"),
      ) as { valid?: boolean; error?: string };
      expect(bindRun1.valid).toBe(false);
      expect(bindRun1.error).toContain("EADDRINUSE");
      expect(bindRun2.valid).toBe(false);
      expect(bindRun2.error).toContain("EADDRINUSE");
      const bindSummary = JSON.parse(
        readFileSync(path.join(tmpOutBind, "summary.json"), "utf8"),
      ) as { tag?: string; runs?: number; invalidRuns?: number };
      expect(bindSummary.tag).not.toBe("stale");
      expect(bindSummary.runs).toBe(0);
      expect(bindSummary.invalidRuns).toBe(2);

      const missingDistProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          "--scenario=switch",
          `--dist=${path.join(tmpRoot, "missing-dist")}`,
          `--out=${tmpOutMissingDist}`,
        ],
        {
          env: {
            ...process.env,
            TEMP: tmpOsTmp,
            TMP: tmpOsTmp,
            TMPDIR: tmpOsTmp,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(missingDistProc.exitCode).not.toBe(0);
      expect(existsSync(path.join(tmpOutMissingDist, "summary.json"))).toBe(
        false,
      );

      const tmpOutBadArgs = path.join(tmpRoot, "out-bad-args");
      mkdirSync(tmpOutBadArgs, { recursive: true });
      writeFileSync(
        path.join(tmpOutBadArgs, "summary.json"),
        JSON.stringify({ tag: "stale", runs: 99 }),
      );
      const badArgsProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          "--scenario=bogus",
          `--dist=${tmpDist}`,
          `--out=${tmpOutBadArgs}`,
        ],
        {
          env: {
            ...process.env,
            TEMP: tmpOsTmp,
            TMP: tmpOsTmp,
            TMPDIR: tmpOsTmp,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(badArgsProc.exitCode).not.toBe(0);
      expect(existsSync(path.join(tmpOutBadArgs, "summary.json"))).toBe(false);
      expect(
        readdirSync(tmpOsTmp).filter((name) =>
          name.startsWith("chisabot-perf-"),
        ),
      ).toEqual([]);

      // Fault-inject profile cleanup EBUSY via vm.SourceTextModule without mock.module:
      // cleanup failure must mark an otherwise-valid run valid=false, record cleanupErrors, and exit 1.
      const tmpOutCleanup = path.join(tmpRoot, "out-cleanup-ebusy");
      mkdirSync(tmpOutCleanup, { recursive: true });
      const vmScript = `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { parseArgs } from "node:util";
import * as summaryMod from ${JSON.stringify(new URL("../../perf/summary.mjs", import.meta.url).href)};
import { summarizeTrace } from ${JSON.stringify(new URL("../../perf/trace-summary.mjs", import.meta.url).href)};

const jankPath = ${JSON.stringify(jankScript)};
const source = fs.readFileSync(jankPath, "utf8");
let fakeClock = 1000;
const RealDate = Date;
class FakeDate extends RealDate {
  static now() {
    fakeClock += 100;
    return fakeClock;
  }
}
const context = vm.createContext({
  console,
  Buffer,
  URL,
  setTimeout,
  clearTimeout,
  Date: FakeDate,
  performance,
  process: Object.assign(Object.create(process), {
    argv: ["node", jankPath, "--scenario=orb", "--runs=1", "--dist=${tmpDist.replace(/\\/g, "/")}", "--out=${tmpOutCleanup.replace(/\\/g, "/")}"],
    exit(code) { process.exit(code); },
  }),
});
const makeSyn = (exports) => new vm.SyntheticModule(Object.keys(exports), function () {
  for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
}, { context });
const fakePage = {
  on() {},
  async goto() {},
  async waitForTimeout() {},
  async evaluate() {
    return {
      an: [],
      fr: [0, 16, 32],
      lt: [],
      ev: [],
      mut: [],
      rc: [],
      runningAnimations: 0,
      infiniteAnimations: 0,
      nodes: 10,
      cssTextBytes: 0,
      styleRules: 0,
      selectors: 0,
      hasSelectors: 0,
      universalSelectors: 0,
      backdropFilter: 0,
      bigShadow: 0,
      canvases: 0,
    };
  },
};
const fakeCtx = {
  pages() { return [fakePage]; },
  async newPage() { return fakePage; },
  async addInitScript() {},
  async newCDPSession() {
    return {
      async send() { return { metrics: [{ name: "RecalcStyleDuration", value: 0 }, { name: "LayoutDuration", value: 0 }, { name: "ScriptDuration", value: 0 }, { name: "TaskDuration", value: 0 }, { name: "Nodes", value: 10 }] }; },
      on() {},
      off() {},
    };
  },
  async close() {},
};
const fsFault = {
  ...fs,
  rmSync(target, opts) {
    if (String(target).includes("chisabot-perf-")) {
      const err = new Error("EBUSY: resource busy or locked");
      err.code = "EBUSY";
      throw err;
    }
    return fs.rmSync(target, opts);
  },
};
const deps = new Map([
  ["node:fs", makeSyn({ ...fsFault, default: fsFault })],
  ["node:os", makeSyn({ ...os, default: os })],
  ["node:path", makeSyn({ ...path, default: path })],
  ["node:util", makeSyn({ parseArgs })],
  ["playwright-core", makeSyn({ chromium: { launchPersistentContext: async () => fakeCtx } })],
  ["./mock-server.mjs", makeSyn({ startMockServer: async () => ({ base: "http://127.0.0.1:1", seen: new Map(), setSignedOut() {}, close(cb) { cb?.(); } }) })],
  ["./summary.mjs", makeSyn(summaryMod)],
  ["./trace-summary.mjs", makeSyn({ summarizeTrace })],
]);
const mod = new vm.SourceTextModule(source, { context, identifier: jankPath });
await mod.link(async (spec) => {
  const m = deps.get(spec);
  if (!m) throw new Error("unexpected import: " + spec);
  return m;
});
await mod.evaluate();
`;
      const cleanupProc = Bun.spawnSync(
        [
          "node",
          "--experimental-vm-modules",
          "--input-type=module",
          "-e",
          vmScript,
        ],
        {
          env: {
            ...process.env,
            TEMP: tmpOsTmp,
            TMP: tmpOsTmp,
            TMPDIR: tmpOsTmp,
          },
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expect(cleanupProc.exitCode).toBe(1);
      const cleanupRun1 = JSON.parse(
        readFileSync(path.join(tmpOutCleanup, "run-1.json"), "utf8"),
      ) as { valid?: boolean; cleanupErrors?: string[]; leftoverProfile?: string };
      expect(cleanupRun1.valid).toBe(false);
      expect(cleanupRun1.cleanupErrors?.some((e) => e.includes("profile.remove"))).toBe(
        true,
      );
      expect(cleanupRun1.leftoverProfile).toBeTruthy();
      const cleanupSummary = JSON.parse(
        readFileSync(path.join(tmpOutCleanup, "summary.json"), "utf8"),
      ) as { runs?: number; invalidRuns?: number };
      expect(cleanupSummary.runs).toBe(0);
      expect(cleanupSummary.invalidRuns).toBe(1);
    } finally {
      await new Promise<void>((resolve) => occupant.close(() => resolve()));
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("summarizeRuns & isValidSummary enforce strict raw stream consistency, full phase metrics, declared scenarios, and compare/check exits", () => {
    const basePhase = (fps: number) => ({
      fps,
      p95: 14,
      longTasks: 0,
      longTaskMs: 0,
      maxLongTask: 0,
      styleMs: 1,
      layoutMs: 1,
      scriptMs: 5,
      taskMs: 8,
      nodes: 120,
      interactions: [
        {
          label: "send",
          inp: 20,
          inputDelay: 2,
          processing: 6,
          presentation: 3,
          firstFrameAfterChange: 16,
          domSettled: 20,
          fps1s: fps,
          dropped1s: 0,
        },
      ],
    });
    const baseStreamCheck = {
      valid: true,
      addedMessages: 2,
      assistantAdded: 1,
      newErrorCards: 0,
      lastTextLen: 720,
      lastAssistantTextLen: 720,
      matchedAssistantTextLen: 720,
      expectedMinAssistantTextLen: 650,
      chunksSent: 40,
      observedLengths: [140, 420, 720],
      hasCompletionMarker: true,
      stillStreaming: false,
      matchedSubmission: true,
      incrementalOutput: true,
      completionEvent: true,
    };

    const strictRejections = summarizeRuns([
      // chunksSent < 10
      {
        tag: "t",
        scenarios: ["stream"],
        phases: {
          stream: {
            ...basePhase(60),
            streamCheck: { ...baseStreamCheck, chunksSent: 3 },
          },
        },
      },
      // hasCompletionMarker === false
      {
        tag: "t",
        scenarios: ["stream"],
        phases: {
          stream: {
            ...basePhase(60),
            streamCheck: { ...baseStreamCheck, hasCompletionMarker: false },
          },
        },
      },
      // non-monotonic observedLengths
      {
        tag: "t",
        scenarios: ["stream"],
        phases: {
          stream: {
            ...basePhase(60),
            streamCheck: { ...baseStreamCheck, observedLengths: [240, 120, 720] },
          },
        },
      },
      // short matched text below expectedMinAssistantTextLen
      {
        tag: "t",
        scenarios: ["stream"],
        phases: {
          stream: {
            ...basePhase(60),
            streamCheck: { ...baseStreamCheck, lastAssistantTextLen: 520 },
          },
        },
      },
      // missing p95 / bad longTaskMs / negative trace.forcedMs
      {
        tag: "t",
        scenarios: ["switch"],
        phases: {
          switch: { ...basePhase(60), p95: undefined },
        },
      },
      {
        tag: "t",
        scenarios: ["switch"],
        phases: {
          switch: { ...basePhase(60), longTaskMs: Number.NaN },
        },
      },
      {
        tag: "t",
        scenarios: ["switch"],
        phases: {
          switch: { ...basePhase(60), trace: { forcedMs: -1 } },
        },
      },
      // missing scenarios or extra undeclared phase
      {
        tag: "t",
        phases: { switch: basePhase(60) },
      },
      {
        tag: "t",
        scenarios: ["switch"],
        phases: {
          switch: basePhase(60),
          scroll: basePhase(60),
        },
      },
    ]);
    expect(strictRejections.runs).toBe(0);
    expect(strictRejections.invalidRuns).toBe(9);
    expect(isValidSummary(strictRejections)).toBe(false);

    const goodSummary = summarizeRuns([
      {
        tag: "good",
        valid: true,
        pageErrors: 0,
        scenarios: ["switch", "stream"],
        phases: {
          switch: basePhase(90),
          stream: { ...basePhase(88), streamCheck: baseStreamCheck },
        },
      },
    ]);
    expect(goodSummary.runs).toBe(1);
    expect(goodSummary.scenarios).toEqual(["switch", "stream"]);
    expect(isValidSummary(goodSummary)).toBe(true);
    expect(isValidSummary(goodSummary, ["switch", "stream"])).toBe(true);
    expect(isValidSummary(goodSummary, ["stream", "switch"])).toBe(true);
    expect(isValidSummary(goodSummary, ["switch", "stream", "stream"])).toBe(
      false,
    );
    expect(isValidSummary(goodSummary, ["switch", "switch"])).toBe(false);
    expect(isValidSummary(goodSummary, ["switch"])).toBe(false);
    expect(isValidSummary(goodSummary, ["switch", "scroll"])).toBe(false);
    expect(
      isValidSummary({ ...goodSummary, scenarios: ["switch", "switch"] }),
    ).toBe(false);
    expect(isValidSummary({ ...goodSummary, scenarios: undefined })).toBe(
      false,
    );
    expect(
      isValidSummary({
        ...goodSummary,
        scenarios: ["switch", "settings"],
        phases: {
          ...goodSummary.phases,
          "settings-open-cold": { ...goodSummary.phases.switch },
        },
      }),
    ).toBe(false);
    expect(
      isValidSummary({
        tag: "partial-settings",
        runs: 1,
        scenarios: ["settings"],
        phases: {
          "settings-open-cold": { ...goodSummary.phases.switch },
        },
      }),
    ).toBe(false);
    expect(isValidSummary({ ...goodSummary, runs: 0 })).toBe(false);
    expect(
      isValidSummary({
        ...goodSummary,
        phases: {
          ...goodSummary.phases,
          switch: { ...goodSummary.phases.switch, longTaskMs: "bad" },
        },
      }),
    ).toBe(false);
    expect(
      isValidSummary({
        ...goodSummary,
        phases: {
          ...goodSummary.phases,
          bogus: { ...goodSummary.phases.switch },
        },
      }),
    ).toBe(false);
    expect(
      isValidSummary({
        ...goodSummary,
        phases: {
          ...goodSummary.phases,
          stream: { ...goodSummary.phases.stream, streamCheck: undefined },
        },
      }),
    ).toBe(false);

    // 8 ms quantized Event Timing jitter (e.g. pe - s > d) clamps cleanly to non-negative ms
    const quantizedTiming = computeEventTimingBreakdown({
      s: 100,
      ps: 102,
      pe: 118,
      d: 16,
    });
    expect(quantizedTiming).toEqual({
      inp: 16,
      inputDelay: 2,
      processing: 16,
      presentation: 0,
    });
    const quantizedSummary = summarizeRuns([
      {
        tag: "quantized",
        valid: true,
        pageErrors: 0,
        scenarios: ["switch"],
        phases: {
          switch: {
            ...basePhase(90),
            interactions: [
              {
                label: "click",
                ...quantizedTiming,
                firstFrameAfterChange: 16,
                domSettled: 20,
                fps1s: 90,
                dropped1s: 0,
              },
            ],
          },
        },
      },
    ]);
    expect(quantizedSummary.runs).toBe(1);
    expect(isValidSummary(quantizedSummary)).toBe(true);

    // 同一 interactionId 下相隔 400ms 的两个 24ms 事件只取单一获胜事件的 timestamp，不得跨事件拼接 ps/pe
    const sameDurationSelection = selectWinningInteractionEvent([
      { id: 42, s: 100, ps: 102, pe: 112, d: 24 },
      { id: 42, s: 520, ps: 524, pe: 534, d: 24 },
    ]);
    expect(sameDurationSelection.groupStart).toBe(100);
    expect(sameDurationSelection.winner?.s).toBe(100);
    expect(computeEventTimingBreakdown(sameDurationSelection.winner)).toEqual({
      inp: 24,
      inputDelay: 2,
      processing: 10,
      presentation: 12,
    });

    const maxDurationSelection = selectWinningInteractionEvent([
      { id: 42, s: 100, ps: 102, pe: 112, d: 24 },
      { id: 42, s: 520, ps: 524, pe: 544, d: 32 },
    ]);
    expect(maxDurationSelection.groupStart).toBe(100);
    expect(maxDurationSelection.winner?.s).toBe(520);
    expect(computeEventTimingBreakdown(maxDurationSelection.winner)).toEqual({
      inp: 32,
      inputDelay: 4,
      processing: 20,
      presentation: 8,
    });

    expect(parseRawOutArg(["--out", "-"])).toBe("-");
    expect(parseRawOutArg(["--out="])).toBe("");
    expect(parseRawOutArg(["--out", "--unknown-flag"])).toBe("perf/out/run");
    expect(parseRawOutArg(["--out=first", "--out"])).toBe("first");
    expect(parseRawOutArg(["--out=first", "--", "--out=second"])).toBe(
      "first",
    );
    expect(
      parseRawOutArg(["--out=first", "--tag", "--", "--out=second"]),
    ).toBe("first");
    expect(parseRawOutArg(["--tag", "--", "--out=second"])).toBe(
      "perf/out/run",
    );
    expect(parseRawOutArg(["--out", "--", "--out=second"])).toBe(
      "perf/out/run",
    );
    expect(parseRawOutArg(["--out=first", "--help=1"])).toBe("first");
    expect(parseRawOutArg(["--out=first", "--help=1", "--unknown-flag"])).toBe(
      "first",
    );
    expect(parseRawOutArg(["--out=first", "--help=1", "--help"])).toBeNull();
    expect(parseRawOutArg(["--out=first", "--tag", "--help"])).toBeNull();
    expect(parseRawOutArg(["--out=first", "--tag", "-hh"])).toBeNull();
    expect(parseRawOutArg(["--out=first", "--tag", "-hx"])).toBeNull();
    expect(
      parseRawOutArg(["--out=first", "--tag=-hh", "--unknown-flag"]),
    ).toBe("first");
    expect(parseRawOutArg(["--out=first", "--tag", "--", "-hh"])).toBe(
      "first",
    );
    expect(
      parseRawOutArg(["--tag", "--out=second", "--out=first"]),
    ).toBe("first");
    expect(parseRawOutArg(["--tag", "--out=second"])).toBe("perf/out/run");
    expect(parseRawOutArg(["--help", "--out=first"])).toBeNull();

    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "chisabot-summary-cli-"));
    try {
      const goodFile = path.join(tmpRoot, "good-summary.json");
      const partialSettingsFile = path.join(tmpRoot, "partial-settings.json");
      const badDir = path.join(tmpRoot, "bad-dir");
      const jankInvalidOut = path.join(tmpRoot, "jank-invalid-out");
      const jankPositionalOut = path.join(tmpRoot, "jank-positional-out");
      mkdirSync(badDir, { recursive: true });
      mkdirSync(jankInvalidOut, { recursive: true });
      mkdirSync(jankPositionalOut, { recursive: true });
      writeFileSync(goodFile, JSON.stringify(goodSummary));
      writeFileSync(
        partialSettingsFile,
        JSON.stringify({
          tag: "partial-settings",
          runs: 1,
          scenarios: ["settings"],
          phases: {
            "settings-open-cold": { ...goodSummary.phases.switch },
          },
        }),
      );
      writeFileSync(
        path.join(badDir, "summary.json"),
        JSON.stringify({ runs: 1, phases: { idle: { fps: 60 } } }),
      );
      const staleSummaryFile = path.join(jankInvalidOut, "summary.json");
      const untouchedPositionalFile = path.join(
        jankPositionalOut,
        "summary.json",
      );
      writeFileSync(staleSummaryFile, JSON.stringify(goodSummary));
      writeFileSync(untouchedPositionalFile, JSON.stringify(goodSummary));

      const summaryScript = fileURLToPath(
        new URL("../../perf/summary.mjs", import.meta.url),
      );
      const compareScript = fileURLToPath(
        new URL("../../perf/compare.mjs", import.meta.url),
      );
      const jankScript = fileURLToPath(
        new URL("../../perf/jank.mjs", import.meta.url),
      );

      expect(
        Bun.spawnSync(["node", summaryScript, "--check", goodFile]).exitCode,
      ).toBe(0);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=switch,stream",
        ]).exitCode,
      ).toBe(0);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=stream,switch",
        ]).exitCode,
      ).toBe(0);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=switch",
        ]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=switch,stream,stream",
        ]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=switch,,stream",
        ]).exitCode,
      ).toBe(2);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          goodFile,
          "--scenarios=switch,scroll,stream",
        ]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync(["node", summaryScript, "--check", partialSettingsFile])
          .exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync([
          "node",
          summaryScript,
          "--check",
          path.join(badDir, "summary.json"),
        ]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync(["node", compareScript, badDir]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync(["node", compareScript, partialSettingsFile]).exitCode,
      ).toBe(1);
      expect(
        Bun.spawnSync(["node", compareScript, goodFile]).exitCode,
      ).toBe(0);

      const unknownFlagProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          `--out=${jankInvalidOut}`,
          "--unknown-flag",
          "--",
          `--out=${jankPositionalOut}`,
        ],
        { cwd: tmpRoot },
      );
      expect(unknownFlagProc.exitCode).not.toBe(0);
      const fileExists = (p: string) => {
        try {
          readFileSync(p, "utf8");
          return true;
        } catch {
          return false;
        }
      };
      expect(fileExists(staleSummaryFile)).toBe(false);
      expect(fileExists(untouchedPositionalFile)).toBe(true);

      const tagValueProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          "--tag",
          `--out=${jankPositionalOut}`,
          "--unknown-flag",
        ],
        { cwd: tmpRoot },
      );
      expect(tagValueProc.exitCode).not.toBe(0);
      expect(fileExists(untouchedPositionalFile)).toBe(true);

      const dashOutSummary = path.join(tmpRoot, "-", "summary.json");
      mkdirSync(path.dirname(dashOutSummary), { recursive: true });
      writeFileSync(dashOutSummary, JSON.stringify(goodSummary));
      const dashOutProc = Bun.spawnSync(
        ["node", jankScript, "--out", "-", "--scenario=nope"],
        { cwd: tmpRoot },
      );
      expect(dashOutProc.exitCode).not.toBe(0);
      expect(fileExists(dashOutSummary)).toBe(false);

      const emptyOutSummary = path.join(tmpRoot, "summary.json");
      writeFileSync(emptyOutSummary, JSON.stringify(goodSummary));
      const emptyOutProc = Bun.spawnSync(
        ["node", jankScript, "--out=", "--scenario=nope"],
        { cwd: tmpRoot },
      );
      expect(emptyOutProc.exitCode).not.toBe(0);
      expect(fileExists(emptyOutSummary)).toBe(false);

      const bogusFlagOutDir = path.join(tmpRoot, "--unknown-flag");
      const bogusFlagOutSummary = path.join(bogusFlagOutDir, "summary.json");
      const defaultOutSummary = path.join(
        tmpRoot,
        "perf",
        "out",
        "run",
        "summary.json",
      );
      mkdirSync(bogusFlagOutDir, { recursive: true });
      mkdirSync(path.dirname(defaultOutSummary), { recursive: true });
      writeFileSync(bogusFlagOutSummary, JSON.stringify(goodSummary));
      writeFileSync(defaultOutSummary, JSON.stringify(goodSummary));
      const missingOutValProc = Bun.spawnSync(
        ["node", jankScript, "--out", "--unknown-flag"],
        { cwd: tmpRoot },
      );
      expect(missingOutValProc.exitCode).not.toBe(0);
      expect(fileExists(bogusFlagOutSummary)).toBe(true);
      expect(fileExists(defaultOutSummary)).toBe(false);

      const danglingFlagOut = path.join(tmpRoot, "dangling-flag-out");
      const danglingFlagSummary = path.join(danglingFlagOut, "summary.json");
      const untouchedAfterDashDir = path.join(tmpRoot, "after-dash-out");
      const untouchedAfterDashSummary = path.join(
        untouchedAfterDashDir,
        "summary.json",
      );
      mkdirSync(danglingFlagOut, { recursive: true });
      mkdirSync(untouchedAfterDashDir, { recursive: true });
      writeFileSync(danglingFlagSummary, JSON.stringify(goodSummary));
      writeFileSync(untouchedAfterDashSummary, JSON.stringify(goodSummary));
      const danglingFlagProc = Bun.spawnSync(
        [
          "node",
          jankScript,
          `--out=${danglingFlagOut}`,
          "--tag",
          "--",
          `--out=${untouchedAfterDashDir}`,
        ],
        { cwd: tmpRoot },
      );
      expect(danglingFlagProc.exitCode).not.toBe(0);
      expect(fileExists(danglingFlagSummary)).toBe(false);
      expect(fileExists(untouchedAfterDashSummary)).toBe(true);

      const shortHelpHelpDir = path.join(tmpRoot, "short-help-out");
      const shortHelpSummary = path.join(shortHelpHelpDir, "summary.json");
      mkdirSync(shortHelpHelpDir, { recursive: true });
      writeFileSync(shortHelpSummary, JSON.stringify(goodSummary));
      const shortHelpProc = Bun.spawnSync(
        ["node", jankScript, `--out=${shortHelpHelpDir}`, "--tag", "-hh"],
        { cwd: tmpRoot },
      );
      expect(shortHelpProc.exitCode).not.toBe(0);
      expect(fileExists(shortHelpSummary)).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  }, 15_000);

  test("exploreModel treats undefined as a first-class state in deadlock and invariant traces", () => {
    const deadlockResult = exploreModel<string | undefined>({
      name: "undefined-state-deadlock",
      initial: () => "start",
      canonicalize: (s) => (s === undefined ? "<undefined>" : s),
      transitions: [
        {
          name: "to_undefined",
          guard: (s) => s === "start",
          apply: () => undefined,
        },
      ],
      invariants: [],
    });

    expect(deadlockResult.ok).toBe(false);
    expect(deadlockResult.exploredStates).toBe(2);
    expect(deadlockResult.counterexample?.kind).toBe("deadlock");
    expect(deadlockResult.counterexample?.actions).toEqual(["to_undefined"]);
    expect(deadlockResult.counterexample?.states).toEqual([
      "start",
      undefined,
    ]);

    const invariantResult = exploreModel<string | undefined>({
      name: "undefined-state-invariant",
      initial: () => "start",
      canonicalize: (s) => (s === undefined ? "<undefined>" : s),
      transitions: [
        {
          name: "to_undefined",
          guard: (s) => s === "start",
          apply: () => undefined,
        },
      ],
      invariants: [
        {
          name: "defined",
          check: (s) => s !== undefined || "state became undefined",
        },
      ],
    });

    expect(invariantResult.ok).toBe(false);
    expect(invariantResult.counterexample?.kind).toBe("invariant");
    expect(invariantResult.counterexample?.failedInvariant).toBe("defined");
    expect(invariantResult.counterexample?.actions).toEqual(["to_undefined"]);
    expect(invariantResult.counterexample?.states).toEqual([
      "start",
      undefined,
    ]);
  });
});
