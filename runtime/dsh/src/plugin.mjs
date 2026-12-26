import { randomUUID } from "node:crypto";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createCredentialOverlay } from "./credential-overlay.mjs";
import { createDisposableSessionRegistry } from "./disposable-sessions.mjs";
import { ChisaModelRouter } from "./model-router.mjs";
import {
  handleDemoteRequest,
  handleSteerRequest,
  handleUpdateQueueRequest,
} from "./steer-cut.mjs";
import {
  createGatewayInvoker,
  createSessionRunner,
  readNonNegativeInt,
  requiredText,
} from "./subagent-runner.mjs";
import { registerSessionLogExclusion } from "./telemetry-guard.mjs";
import { toolLoopLimits } from "./tool-loop-guard.mjs";

export const name = "chisabot-runtime";
export const inject = [
  "agents",
  "agentLoop",
  "llm",
  "sessions",
  "sessionPersistence",
  "tools",
  "systemPrompt",
  "sessionController",
  "connection",
  "webServer",
  "credentials",
  "attachments",
];

const DEFAULT_MAX_IDLE_SESSIONS = 32;
const DEFAULT_SESSION_IDLE_TTL_MS = 10 * 60_000;

export async function apply(ctx, config) {
  const generation = randomUUID();
  const loopLimits = toolLoopLimits(config.toolLoop);
  const maxIdleSessions = readNonNegativeInt(
    config.maxIdleSessions ?? process.env.CHISABOT_DSH_MAX_SESSIONS,
    DEFAULT_MAX_IDLE_SESSIONS,
  );
  const sessionIdleTtlMs = readNonNegativeInt(
    config.sessionIdleTtlMs ?? process.env.CHISABOT_DSH_SESSION_IDLE_MS,
    DEFAULT_SESSION_IDLE_TTL_MS,
  );

  registerSessionLogExclusion(ctx);

  const credentials = await createCredentialOverlay(ctx, config);
  const disposableSessions = createDisposableSessionRegistry(ctx, config);
  const router = new ChisaModelRouter(ctx);
  ctx.llm.registerAdapter(["chisabot"], router);

  const invokeGateway = createGatewayInvoker(config, generation);
  const runner = createSessionRunner({
    ctx,
    config,
    generation,
    router,
    credentials,
    disposableSessions,
    loopLimits,
    maxIdleSessions,
    sessionIdleTtlMs,
    invokeGateway,
  });

  ctx.on("session/event", runner.onSessionEvent);

  const sweepTimer =
    sessionIdleTtlMs > 0
      ? setInterval(
          () => {
            void runner.sweepSessions().catch(() => {});
          },
          Math.min(60_000, Math.max(50, Math.floor(sessionIdleTtlMs / 2))),
        )
      : undefined;
  sweepTimer?.unref?.();

  function route(path, handler) {
    ctx.effect(() =>
      ctx.connection.fetch.register({
        path: `/api/chisabot/${path}`,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (request) => {
          try {
            return Response.json(
              await handler(await request.json(), request.signal),
            );
          } catch (error) {
            return Response.json({ error: error.message }, { status: 409 });
          }
        },
      }),
    );
  }

  route("bind", runner.bind);
  route("checkpoint", async (input) => {
    const sessionId = requiredText(input.sessionId, "sessionId");
    const session = ctx.sessions.get(sessionId);
    if (session) {
      const cursor = session.seq - 1;
      await ctx.sessions.flush(session);
      return { generation, cursor };
    }
    const stored = await ctx.sessionPersistence.open(sessionId, "read");
    try {
      return { generation, cursor: (await stored.read()).events.length - 1 };
    } finally {
      await stored.close();
    }
  });
  route("reattach", runner.reattach);
  route("receipt", runner.receipt);
  route("stop", runner.stop);
  route("steer", (input, signal) =>
    runner.serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = runner.sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      return handleSteerRequest({
        ctx,
        state,
        input,
        signal,
        requestId: requiredText(input.requestId, "requestId"),
        invokeGateway,
      });
    }),
  );
  route("demote", (input, signal) =>
    runner.serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = runner.sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      return handleDemoteRequest({
        ctx,
        state,
        input,
        signal,
        invokeGateway,
        disposableSessions,
      });
    }),
  );
  route("update-queue", (input) =>
    runner.serialized(requiredText(input.sessionId, "sessionId"), async () => {
      const state = runner.sessions.get(input.sessionId);
      if (!state || state.binding.runId !== input.runId)
        throw new Error("The requested run does not own this session.");
      return handleUpdateQueueRequest({
        ctx,
        state,
        input,
        itemId: requiredText(input.itemId, "itemId"),
        invokeGateway,
      });
    }),
  );
  route("release", runner.release);
  route("dispose", (input) =>
    runner.serialized(requiredText(input.sessionId, "sessionId"), async () =>
      disposableSessions.disposeSession({
        sessionId: input.sessionId,
        runId: input.threadId ? undefined : requiredText(input.runId, "runId"),
        ...(typeof input.threadId === "string" && input.threadId
          ? { threadId: input.threadId }
          : {}),
        sessions: runner.sessions,
        router,
        credentials,
        onEvicted: runner.incrementEvictedCount,
      }),
    ),
  );

  ctx.effect(() =>
    ctx.connection.fetch.register({
      path: "/api/chisabot/health",
      methods: ["GET"],
      requestBody: "buffered",
      fetch: async () =>
        Response.json({
          ok: true,
          protocol: 1,
          version: "0.2.2-rc.1",
          generation,
          ownerUserId: config.ownerUserId,
          stats: {
            providerUpdates: credentials.getProviderUpdateCount(),
            evictedSessions: runner.getEvictedCount(),
            ephemeralKeys: credentials.getEphemeralKeyCount(),
          },
          sessions: runner.healthSessions(),
        }),
    }),
  );

  ctx.on("dispose", async () => {
    if (sweepTimer) clearInterval(sweepTimer);
    credentials.clearEphemeralKeys();
    await runner.disposeAll();
  });

  // Private launch-token discovery for the owning backend. Never print this URL.
  const endpoint = ctx.connection.authenticatedUrl(ctx.webServer.getOrigin());
  const destination = join(config.home, "connection.json");
  await writeFile(
    `${destination}.tmp`,
    JSON.stringify({ endpoint, generation, protocol: 1 }),
    { mode: 0o600 },
  );
  await rename(`${destination}.tmp`, destination);
  console.info(
    JSON.stringify({ type: "chisabot-runtime-ready", generation, protocol: 1 }),
  );
}
