import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createVoiceStreamTts,
  VoiceStreamTtsError,
} from "../src/voice/voice-stream-tts";

async function collectStream(
  gen: AsyncGenerator<Buffer, void, void>,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

describe("voice-stream-tts SSRF protection via guardedFetchStream", () => {
  let canaryServer: ReturnType<typeof Bun.serve>;
  let redirectServer: ReturnType<typeof Bun.serve>;
  let pcmServer: ReturnType<typeof Bun.serve>;
  let canaryHits = 0;

  beforeAll(() => {
    canaryServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        canaryHits += 1;
        return new Response(Buffer.from([1, 2, 3, 4]), {
          status: 200,
          headers: { "content-type": "audio/pcm" },
        });
      },
    });

    redirectServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(null, {
          status: 302,
          headers: {
            location: `http://127.0.0.1:${canaryServer.port}/audio/speech`,
          },
        });
      },
    });

    pcmServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([0x01, 0x02, 0x03]));
            controller.enqueue(new Uint8Array([0x04, 0x05, 0x06]));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "audio/pcm" },
        });
      },
    });
  });

  afterAll(() => {
    canaryServer.stop(true);
    redirectServer.stop(true);
    pcmServer.stop(true);
  });

  test("blocks 0.0.0.0, cloud metadata IPs, and hostnames resolving to blocked IPs before opening a socket", async () => {
    canaryHits = 0;
    const blockedUrls = [
      `http://0.0.0.0:${canaryServer.port}`,
      "http://169.254.169.254",
      "http://100.100.100.200",
      "http://[fd00:ec2::254]",
    ];

    for (const baseUrl of blockedUrls) {
      const tts = createVoiceStreamTts({
        resolveConfig: () => ({
          provider: "openai",
          baseUrl,
          model: "tts-1",
          apiKey: "canary-key",
        }),
      });
      await expect(
        collectStream(tts.stream({ text: "canary-tts-probe" })),
      ).rejects.toThrow(VoiceStreamTtsError);
    }

    // Hostname resolving to blocked metadata IP must also fail closed
    const ttsDnsBlocked = createVoiceStreamTts({
      resolveConfig: () => ({
        provider: "openai",
        baseUrl: "http://evil-tts-canary.invalid",
        model: "tts-1",
        apiKey: "canary-key",
      }),
      resolveDns: async () => [{ address: "169.254.169.254", family: 4 }],
    });
    await expect(
      collectStream(ttsDnsBlocked.stream({ text: "canary-tts-probe" })),
    ).rejects.toThrow(VoiceStreamTtsError);

    expect(canaryHits).toBe(0);
  });

  test("rejects 3xx redirects without hitting redirect target", async () => {
    canaryHits = 0;
    const tts = createVoiceStreamTts({
      resolveConfig: () => ({
        provider: "openai",
        baseUrl: `http://127.0.0.1:${redirectServer.port}`,
        model: "tts-1",
        apiKey: "canary-key",
      }),
    });

    await expect(
      collectStream(tts.stream({ text: "redirect-probe" })),
    ).rejects.toThrow(VoiceStreamTtsError);
    expect(canaryHits).toBe(0);
  });

  test("streams 2-byte aligned PCM chunks from allowed loopback and IP-pinned endpoints", async () => {
    const ttsLoopback = createVoiceStreamTts({
      resolveConfig: () => ({
        provider: "openai",
        baseUrl: `http://127.0.0.1:${pcmServer.port}`,
        model: "tts-1",
        apiKey: "local-key",
      }),
      chunkBytes: 4,
    });
    const pcm = await collectStream(ttsLoopback.stream({ text: "你好世界" }));
    expect(Array.from(pcm)).toEqual([0x01, 0x02, 0x03, 0x04, 0x05, 0x06]);

    // IP-pinned hostname resolved via custom resolver
    const ttsPinned = createVoiceStreamTts({
      resolveConfig: () => ({
        provider: "openai",
        baseUrl: `http://tts-pin-canary.invalid:${pcmServer.port}`,
        model: "tts-1",
        apiKey: "local-key",
      }),
      resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
      chunkBytes: 4,
    });
    const pinnedPcm = await collectStream(
      ttsPinned.stream({ text: "pinned stream" }),
    );
    expect(Array.from(pinnedPcm)).toEqual([
      0x01, 0x02, 0x03, 0x04, 0x05, 0x06,
    ]);
  });
});
