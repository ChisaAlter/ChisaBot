import { DICTATION_HTTP_IDLE_SECONDS } from "../../../shared/dictation";
import { OPS_CODES } from "../../../shared/ops-codes";
import { bumpOps } from "../../../shared/ops-counters";
import type { AgentProfileStore } from "../agents/profile-store";
import type { createApp } from "../app";
import {
  GatewayReplayCache,
  isReplayedGatewayIdentity,
} from "../auth/gateway-identity";
import type { OrgRole, Permission } from "../auth/permissions";
import type { ChisaBotRole } from "../auth/roles";
import { websocket as channelSocket } from "../channels/socket";
import {
  buildComputerStreamUrl,
  type DemonstrationStore,
  parseDemonstrationActionFrame,
} from "../computer/demonstration-store";
import type { ComputerGateway } from "../computer/gateway";
import type { DeploymentConfig } from "../config";
import {
  authenticationRequired,
  isConversationPath,
} from "../conversations/protocol";
import { reasonWithoutStatement } from "../db/query-failure";
import { logger } from "../lib/logger";
import { sseConnections } from "../lib/sse";
import { rateLimitPrincipalFor } from "../rate-limit";
import {
  liveConnections,
  liveDisconnectWsClose,
} from "../security/http-hardening";
import {
  type ComputerStreamSocketData,
  createUpgradeDispatcher,
} from "../upgrade-routes";
import {
  isVoiceSocketData,
  type VoiceCallService,
  type VoiceSocketData,
} from "../voice/voice-routes";
import type { ChisaBotServerHost } from "./host";

type StreamData = ComputerStreamSocketData;
type ChannelSocket = Parameters<typeof channelSocket.open>[0];
export type ServerSocketData =
  | StreamData
  | VoiceSocketData
  | ChannelSocket["data"];

const isProxiedStream = (data: ServerSocketData): data is StreamData =>
  typeof (data as StreamData).upstream === "string";

const asChannelSocket = (ws: { data: ServerSocketData }) =>
  ws as unknown as ChannelSocket;

export async function startHttpAndWebSocketServer(deps: {
  serve: ChisaBotServerHost["serve"];
  config: DeploymentConfig;
  app: ReturnType<typeof createApp>;
  gatewaySecret: string | undefined;
  voiceCallService: VoiceCallService;
  hasConfiguredComputer: () => boolean;
  resolveComputerToken: () => string | undefined;
  resolveRequestActor: (request: Request) => Promise<{
    id: string;
    name: string;
    role: ChisaBotRole;
    organizationId?: string;
    orgRole?: OrgRole;
    permissions?: readonly Permission[];
  }>;
  agentProfileStore: AgentProfileStore;
  demonstrationStore: DemonstrationStore;
  computerGateway: ComputerGateway;
}) {
  const {
    serve,
    config,
    app,
    gatewaySecret,
    voiceCallService,
    hasConfiguredComputer,
    resolveComputerToken,
    resolveRequestActor,
    agentProfileStore,
    demonstrationStore,
    computerGateway,
  } = deps;

  const toStreamUrl = (baseUrl: string, botId: string, recordingId?: string) =>
    buildComputerStreamUrl(
      baseUrl,
      botId,
      resolveComputerToken() ?? "",
      recordingId,
    );

  const handleUpgrade = createUpgradeDispatcher({
    voiceCallService,
    isComputerConfigured: hasConfiguredComputer,
    resolveRequestActor,
    agentProfiles: agentProfileStore,
    isActiveRecording: (ownerUserId, botId, recordingId) =>
      demonstrationStore.isActiveRecording(ownerUserId, botId, recordingId),
    locateComputer: (botId) =>
      hasConfiguredComputer()
        ? computerGateway.locate(botId)
        : Promise.resolve(undefined),
    toStreamUrl,
  });

  const gatewayReplayCache = new GatewayReplayCache();
  const wsReleases = new WeakMap<object, () => void>();
  const wsPrincipal = (data: ServerSocketData): string => {
    const record = data as {
      ownerUserId?: unknown;
      userId?: unknown;
      url?: { pathname?: unknown };
    };
    if (typeof record.ownerUserId === "string" && record.ownerUserId.trim())
      return `user:${record.ownerUserId.trim()}`;
    if (typeof record.userId === "string" && record.userId.trim())
      return `user:${record.userId.trim()}`;
    if (record.url && typeof record.url.pathname === "string")
      return `ws:${record.url.pathname}`;
    return "ws:anonymous";
  };
  const wrapSseResponse = (
    response: Response,
    release: () => void,
  ): Response => {
    const body = response.body;
    if (!body) {
      release();
      return response;
    }
    const reader = body.getReader();
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      release();
    };
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish();
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (error) {
          finish();
          controller.error(error);
        }
      },
      async cancel(reason) {
        finish();
        await reader.cancel(reason);
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  return serve<ServerSocketData>({
    port: config.port,
    hostname: config.bindHost,
    async fetch(request, server) {
      if (
        gatewaySecret &&
        isReplayedGatewayIdentity(
          gatewaySecret,
          request.headers,
          gatewayReplayCache,
        )
      ) {
        return Response.json(
          { ok: false, error: "请先登录。", ...authenticationRequired() },
          { status: 401 },
        );
      }
      const url = new URL(request.url);
      if (
        url.pathname === "/api/audio/transcriptions" ||
        url.pathname === "/api/speech/asr"
      ) {
        server.timeout(request, DICTATION_HTTP_IDLE_SECONDS);
      }
      if (
        url.pathname.startsWith("/api/computers/") &&
        !request.headers.get("upgrade")
      )
        server.timeout(request, 0);
      if (url.pathname.startsWith("/api/approvals/computer/"))
        server.timeout(request, 0);
      if (url.pathname.startsWith("/api/internal/dsh-tools/"))
        server.timeout(request, 0);
      if (
        url.pathname.startsWith("/api/im/") &&
        !request.headers.get("upgrade")
      )
        server.timeout(request, 60);

      const isKnownStreamPath =
        isConversationPath(url.pathname) ||
        url.pathname.startsWith("/api/channels/") ||
        url.pathname.startsWith("/api/approvals/");
      const hasSessionOrToken = Boolean(
        request.headers.get("cookie") ||
          request.headers.get("authorization") ||
          request.headers.get("x-chisabot-gateway-sig") ||
          request.headers.get("x-chisabot-local-token"),
      );
      if (
        isConversationPath(url.pathname) ||
        ((isKnownStreamPath || hasSessionOrToken) &&
          request.headers.get("accept")?.includes("text/event-stream"))
      )
        server.timeout(request, 0);

      const upgradeResponse = await handleUpgrade(request, url, server);
      if (upgradeResponse !== null) {
        return upgradeResponse as Response;
      }
      const wantsSse =
        url.pathname.startsWith("/api/") &&
        (request.headers.get("accept") ?? "").includes("text/event-stream");
      let sseRelease: (() => void) | undefined;
      if (wantsSse) {
        const principal = rateLimitPrincipalFor(
          { headers: request.headers, trustForwardedHeaders: false },
          (name) => request.headers.get(name) ?? undefined,
        );
        const release = sseConnections.tryAcquire(principal);
        if (!release) {
          return Response.json(
            {
              error: "连接数已达上限，请稍后再试。",
              code: "sse_connection_limit",
            },
            { status: 429, headers: { "Retry-After": "5" } },
          );
        }
        sseRelease = release;
      }
      try {
        const response = await app.fetch(request, {
          server,
          ...(server.remoteAddress
            ? { remoteAddress: server.remoteAddress }
            : {}),
        });
        if (!sseRelease) return response;
        const contentType = response.headers.get("content-type") ?? "";
        if (!contentType.includes("text/event-stream") || !response.body) {
          sseRelease();
          return response;
        }
        return wrapSseResponse(response, sseRelease);
      } catch (error) {
        sseRelease?.();
        throw error;
      }
    },
    websocket: {
      sendPings: true,
      idleTimeout: 120,
      open(ws) {
        const release = sseConnections.tryAcquire(wsPrincipal(ws.data));
        if (!release) {
          try {
            ws.close(1013, "connection limit");
          } catch {
            /* ignore */
          }
          return;
        }
        wsReleases.set(ws, release);
        if (isVoiceSocketData(ws.data)) {
          voiceCallService.handleOpen(ws, ws.data);
          return;
        }
        if (!isProxiedStream(ws.data)) {
          channelSocket.open(asChannelSocket(ws));
          return;
        }
        const stream = ws.data;
        let inward: WebSocket;
        try {
          inward = new WebSocket(stream.upstream);
        } catch (error) {
          logger.error(
            JSON.stringify({
              type: "computer-stream-upstream-open-failed",
              error: reasonWithoutStatement(error).slice(0, 200),
            }),
          );
          bumpOps(OPS_CODES.STREAM_DISCONNECT, {
            fields: { reason: "upstream-open-failed" },
          });
          ws.close(1011, "upstream unavailable");
          return;
        }
        stream.inward = inward;
        stream.detachLive = liveConnections.track(
          [stream.ownerUserId, `user:${stream.ownerUserId}`],
          {
            kind: "ws",
            close: (reason, disconnectKind) => {
              try {
                inward.close();
              } catch {
                /* ignore */
              }
              try {
                const closeFrame = liveDisconnectWsClose(
                  reason,
                  disconnectKind,
                );
                ws.close(closeFrame.code, closeFrame.reason);
              } catch {
                /* ignore */
              }
            },
          },
        );
        inward.onmessage = (event) => {
          try {
            const payload = String(event.data);
            if (
              stream.recordingId &&
              payload.startsWith('{"type":"demonstration.action"')
            ) {
              const action = parseDemonstrationActionFrame(
                payload,
                stream.recordingId,
              );
              if (action) {
                demonstrationStore.appendAction(
                  stream.ownerUserId,
                  stream.botId,
                  stream.recordingId,
                  action,
                );
              }
            }
            const buffered = (ws as unknown as { bufferedAmount?: number })
              .bufferedAmount;
            if (typeof buffered === "number" && buffered > 2_000_000) {
              return;
            }
            ws.send(payload);
          } catch {
            try {
              inward.close();
            } catch {
              /* ignore */
            }
          }
        };
        inward.onclose = () => {
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        };
        inward.onerror = () => {
          bumpOps(OPS_CODES.STREAM_DISCONNECT, {
            fields: { reason: "upstream-error" },
          });
          try {
            ws.close();
          } catch {
            /* ignore */
          }
        };
      },
      message(ws, raw) {
        if (isVoiceSocketData(ws.data)) {
          voiceCallService.handleMessage(ws, ws.data, raw);
          return;
        }
        if (!isProxiedStream(ws.data)) {
          channelSocket.message(asChannelSocket(ws), raw);
          return;
        }
        if (ws.data.inward?.readyState === 1) ws.data.inward.send(String(raw));
      },
      pong(ws) {
        if (isVoiceSocketData(ws.data)) {
          voiceCallService.handlePong(ws.data);
        }
      },
      close(ws, code, reason) {
        const release = wsReleases.get(ws);
        wsReleases.delete(ws);
        try {
          if (isVoiceSocketData(ws.data)) {
            voiceCallService.handleClose(ws.data, code, reason);
            return;
          }
          if (!isProxiedStream(ws.data)) {
            channelSocket.close(asChannelSocket(ws), code, reason);
            return;
          }
          if (code !== 1000 && code !== 1001) {
            bumpOps(OPS_CODES.STREAM_DISCONNECT, {
              fields: { reason: "ws-close", code },
            });
          }
          ws.data.detachLive?.();
          ws.data.detachLive = undefined;
          ws.data.inward?.close();
        } finally {
          release?.();
        }
      },
    },
  });
}
