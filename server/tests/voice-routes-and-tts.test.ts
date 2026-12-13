import { describe, expect, test } from "bun:test";
import type { MiddlewareHandler } from "hono";
import { VOICE_WS_PROTOCOL_PREFIX } from "../../shared/voice-call";
import type { AppVariables } from "../src/auth/guards";
import { createVoiceCallService } from "../src/voice/voice-routes";
import {
  createVoiceStreamTts,
  VOICE_TTS_CHUNK_BYTES,
  VOICE_TTS_MAX_TEXT_CHARS,
  VoiceStreamTtsError,
} from "../src/voice/voice-stream-tts";

function fakeAuth(userId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

function makeByteStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });
}

describe("voice-stream-tts (createVoiceStreamTts)", () => {
  const openaiConfig = {
    provider: "openai" as const,
    baseUrl: "https://tts.example.com/v1",
    apiKey: "sk-test",
    model: "tts-1",
    voice: "alloy",
    speed: 1,
  };

  test("splits streaming PCM into 2-byte aligned chunks <= chunkBytes and verifies Fish URL formatting", async () => {
    const requestedUrls: string[] = [];
    const tts = createVoiceStreamTts({
      resolveConfig: () => openaiConfig,
      chunkBytes: 10,
      transport: async (url) => {
        requestedUrls.push(url);
        // Send odd-length chunks (3 + 10 + 5 = 18 bytes) -> must re-align to 2-byte PCM16 boundaries
        return new Response(
          makeByteStream([
            new Uint8Array(3).fill(1),
            new Uint8Array(10).fill(2),
            new Uint8Array(5).fill(3),
          ]),
          {
            status: 200,
            headers: { "content-type": "audio/pcm" },
          },
        );
      },
    });

    expect(await tts.isReady()).toBe(true);
    const out: Buffer[] = [];
    for await (const chunk of tts.stream({ text: "你好世界" })) {
      expect(chunk.byteLength % 2).toBe(0);
      expect(chunk.byteLength).toBeLessThanOrEqual(10);
      out.push(chunk);
    }
    expect(Buffer.concat(out).byteLength).toBe(18);
    expect(requestedUrls[0]).toBe("https://tts.example.com/v1/audio/speech");

    // Fish provider URL uses /v1/tts
    const fishUrls: string[] = [];
    const fishTts = createVoiceStreamTts({
      resolveConfig: () => ({
        provider: "fish" as const,
        baseUrl: "https://fish.example.com",
        apiKey: "sk-fish",
        model: "s1",
        voice: "ref-1",
        speed: 1,
      }),
      transport: async (url) => {
        fishUrls.push(url);
        return new Response(makeByteStream([new Uint8Array(4)]), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      },
    });
    for await (const _ of fishTts.stream({ text: "Fish 测试" })) {
      // drain
    }
    expect(fishUrls[0]).toBe("https://fish.example.com/v1/tts");
    tts.close();
    fishTts.close();
  });

  test("enforces VOICE_TTS_MAX_TEXT_CHARS, maxSentenceBytes, maxConcurrent, and AbortSignal cancellation", async () => {
    const tts = createVoiceStreamTts({
      resolveConfig: () => openaiConfig,
      maxSentenceBytes: VOICE_TTS_CHUNK_BYTES,
      maxConcurrent: 1,
      transport: async () =>
        new Response(makeByteStream([new Uint8Array(VOICE_TTS_CHUNK_BYTES + 2)]), {
          status: 200,
          headers: { "content-type": "audio/pcm" },
        }),
    });

    // Empty & > VOICE_TTS_MAX_TEXT_CHARS
    let emptyErr: unknown = null;
    try {
      for await (const _ of tts.stream({ text: "   " })) {
        // noop
      }
    } catch (e) {
      emptyErr = e;
    }
    expect(emptyErr).toBeInstanceOf(VoiceStreamTtsError);
    expect((emptyErr as VoiceStreamTtsError).status).toBe(400);

    let longErr: unknown = null;
    try {
      for await (const _ of tts.stream({
        text: "a".repeat(VOICE_TTS_MAX_TEXT_CHARS + 1),
      })) {
        // noop
      }
    } catch (e) {
      longErr = e;
    }
    expect(longErr).toBeInstanceOf(VoiceStreamTtsError);
    expect((longErr as VoiceStreamTtsError).status).toBe(413);

    // Exceeding maxSentenceBytes fails with 502
    let sizeErr: unknown = null;
    try {
      for await (const _ of tts.stream({ text: "超长音频" })) {
        // noop
      }
    } catch (e) {
      sizeErr = e;
    }
    expect(sizeErr).toBeInstanceOf(VoiceStreamTtsError);
    expect((sizeErr as VoiceStreamTtsError).code).toBe("upstream-failed");

    // Concurrency cap & AbortSignal cancellation
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const slowTts = createVoiceStreamTts({
      resolveConfig: () => openaiConfig,
      maxConcurrent: 1,
      transport: async (_url, init) => {
        await new Promise<void>((resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("aborted", "AbortError")),
            { once: true },
          );
          void gate.then(resolve);
        });
        return new Response(makeByteStream([new Uint8Array(4)]), {
          status: 200,
          headers: { "content-type": "audio/pcm" },
        });
      },
    });

    const ac = new AbortController();
    const firstIter = slowTts.stream({ text: "第一路", signal: ac.signal });
    const firstNext = firstIter.next();
    await new Promise((r) => setTimeout(r, 10));

    // Second concurrent call hits 429 rate-limited
    let capErr: unknown = null;
    try {
      for await (const _ of slowTts.stream({ text: "第二路" })) {
        // noop
      }
    } catch (e) {
      capErr = e;
    }
    expect(capErr).toBeInstanceOf(VoiceStreamTtsError);
    expect((capErr as VoiceStreamTtsError).status).toBe(429);

    // Cancel first via AbortSignal -> 499 cancelled
    ac.abort();
    let cancelErr: unknown = null;
    try {
      await firstNext;
    } catch (e) {
      cancelErr = e;
    }
    expect(cancelErr).toBeInstanceOf(VoiceStreamTtsError);
    expect((cancelErr as VoiceStreamTtsError).code).toBe("cancelled");
    expect((cancelErr as VoiceStreamTtsError).status).toBe(499);

    releaseFirst();
    tts.close();
    slowTts.close();
  });
});

describe("voice-routes (createVoiceCallService)", () => {
  test("GET /status, POST /sessions, 60s ticket expiry, exact Origin check, atomic single-use upgrade, concurrency caps, and releaseFailedUpgrade", async () => {
    let nowMs = 10_000;
    let checkReadyGate: Promise<void> | null = null;
    let readyState = { asrReady: true, ttsReady: true };

    const service = createVoiceCallService({
      now: () => nowMs,
      ticketTtlMs: 60_000,
      maxUserCalls: 1,
      maxGlobalCalls: 2,
      trustedOrigins: ["https://trusted.example.com"],
      checkReady: async () => {
        if (checkReadyGate) await checkReadyGate;
        return readyState;
      },
      resolveTargetChannel: async (_actor, botId, channelId) =>
        botId === "missing" ? null : { channelId: channelId ?? `ch_${botId}` },
      transcribe: async () => ({ text: "" }),
      synthesizeStream: async function* () {
        yield Buffer.alloc(4);
      },
      runBotTurn: async () => ({ replyText: "ok" }),
    });

    const appUser1 = service.routes(fakeAuth("u1"));
    const appUser2 = service.routes(fakeAuth("u2"));
    const appUser3 = service.routes(fakeAuth("u3"));

    // GET /status
    const statusRes = await appUser1.request("https://app.example.com/status");
    expect(statusRes.status).toBe(200);
    expect(statusRes.headers.get("Cache-Control")).toBe("no-store");
    expect(await statusRes.json()).toEqual({
      ready: true,
      asrReady: true,
      ttsReady: true,
      activeCalls: 0,
      maxCalls: 2,
    });

    // Untrusted Origin rejected with 403
    const badOriginRes = await appUser1.request(
      "https://app.example.com/sessions",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example.net",
        },
        body: JSON.stringify({ botId: "bot_1" }),
      },
    );
    expect(badOriginRes.status).toBe(403);

    // Issue ticket for u1 with trusted origin
    const issue1 = await appUser1.request("https://app.example.com/sessions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://trusted.example.com",
      },
      body: JSON.stringify({ botId: "bot_1" }),
    });
    expect(issue1.status).toBe(201);
    const t1 = (await issue1.json()) as { ticket: string; expiresAt: number };
    expect(t1.expiresAt).toBe(nowMs + 60_000);

    // Mismatched Origin on WS upgrade rejected with 403 (ticket NOT consumed yet)
    const badWsOrigin = await service.prepareUpgrade(
      new Request("https://app.example.com/api/voice/ws", {
        headers: {
          Origin: "https://app.example.com",
          "Sec-WebSocket-Protocol": `${VOICE_WS_PROTOCOL_PREFIX}${t1.ticket}`,
        },
      }),
    );
    expect(badWsOrigin).toMatchObject({ ok: false, status: 403 });

    // Atomic ticket deletion BEFORE await checkReady: two concurrent upgrades only let one pass
    let releaseReady!: () => void;
    checkReadyGate = new Promise<void>((resolve) => {
      releaseReady = resolve;
    });
    const reqGood = () =>
      new Request("https://app.example.com/api/voice/ws", {
        headers: {
          Origin: "https://trusted.example.com",
          "Sec-WebSocket-Protocol": `${VOICE_WS_PROTOCOL_PREFIX}${t1.ticket}`,
        },
      });
    const [upA, upB] = await Promise.all([
      service.prepareUpgrade(reqGood()),
      (async () => {
        const res = await service.prepareUpgrade(reqGood());
        releaseReady();
        return res;
      })(),
    ]);
    checkReadyGate = null;
    expect(upA.ok).toBe(true);
    expect(upB).toMatchObject({ ok: false, status: 401 });
    expect(service.activeCallCount()).toBe(1);

    // User 1 already holds 1 upgrade slot -> new session request hits 409
    const dupUserRes = await appUser1.request(
      "https://app.example.com/sessions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      },
    );
    expect(dupUserRes.status).toBe(409);

    // releaseFailedUpgrade frees u1's reserved slot
    if (!upA.ok) throw new Error("expected upgrade ok");
    service.releaseFailedUpgrade(upA.data);
    expect(service.activeCallCount()).toBe(0);

    // Ticket expiry after 60s returns 401
    const issueExp = await appUser1.request(
      "https://app.example.com/sessions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      },
    );
    const tExp = (await issueExp.json()) as { ticket: string };
    nowMs += 60_001;
    const expiredRes = await service.prepareUpgrade(
      new Request("https://app.example.com/api/voice/ws", {
        headers: {
          "Sec-WebSocket-Protocol": `${VOICE_WS_PROTOCOL_PREFIX}${tExp.ticket}`,
        },
      }),
    );
    expect(expiredRes).toMatchObject({ ok: false, status: 401 });

    // Global cap (2): u1 and u2 occupy 2 slots -> u3 gets 409
    const r1 = (await (
      await appUser1.request("https://app.example.com/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      })
    ).json()) as { ticket: string };
    const r2 = (await (
      await appUser2.request("https://app.example.com/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      })
    ).json()) as { ticket: string };

    const g1 = await service.prepareUpgrade(
      new Request("https://app.example.com/api/voice/ws", {
        headers: {
          "Sec-WebSocket-Protocol": `${VOICE_WS_PROTOCOL_PREFIX}${r1.ticket}`,
        },
      }),
    );
    const g2 = await service.prepareUpgrade(
      new Request("https://app.example.com/api/voice/ws", {
        headers: {
          "Sec-WebSocket-Protocol": `${VOICE_WS_PROTOCOL_PREFIX}${r2.ticket}`,
        },
      }),
    );
    expect(g1.ok && g2.ok).toBe(true);
    expect(service.activeCallCount()).toBe(2);

    const g3Res = await appUser3.request("https://app.example.com/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ botId: "bot_1" }),
    });
    expect(g3Res.status).toBe(409);

    // Readiness false -> 503
    if (g1.ok) service.releaseFailedUpgrade(g1.data);
    if (g2.ok) service.releaseFailedUpgrade(g2.data);
    readyState = { asrReady: false, ttsReady: true };
    const notReadyRes = await appUser1.request(
      "https://app.example.com/sessions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ botId: "bot_1" }),
      },
    );
    expect(notReadyRes.status).toBe(503);

    await service.closeAll();
  });
});
