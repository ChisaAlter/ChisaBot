import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildVoiceWebSocketUrl,
  decodeBase64ToPcm16,
  detectAudioProcessingMode,
  encodePcm16ToBase64,
  float32ToPcm16,
  pcm16ToFloat32,
  resampleFloat32,
  resolveAudioProcessingFromTrack,
  VoiceCallClient,
} from "@/lib/voice/call-client";
import type { VoiceServerEvent } from "../../shared/voice-call";

type FakeSourceNode = {
  buffer: { duration: number } | null;
  onended: (() => void) | null;
  startedAt: number | null;
  stopped: boolean;
  disconnected: boolean;
  connect: () => void;
  start: (when?: number) => void;
  stop: () => void;
  disconnect: () => void;
};

type FakeProcessorNode = {
  onaudioprocess:
    | ((ev: { inputBuffer: { getChannelData: (c: number) => Float32Array } }) => void)
    | null;
  disconnected: boolean;
  connect: () => void;
  disconnect: () => void;
};

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  sampleRate: number;
  state = "running";
  currentTime = 0;
  destination = {};
  closed = false;
  readonly sources: FakeSourceNode[] = [];
  processor: FakeProcessorNode | null = null;

  constructor(opts?: { sampleRate?: number }) {
    this.sampleRate = opts?.sampleRate ?? 24_000;
    FakeAudioContext.instances.push(this);
  }

  resume = async () => {
    this.state = "running";
  };

  close = async () => {
    this.closed = true;
    this.state = "closed";
  };

  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return {
      duration: length / sampleRate,
      copyToChannel(src: Float32Array) {
        data.set(src);
      },
      getChannelData: () => data,
    };
  }

  createBufferSource(): FakeSourceNode {
    const node: FakeSourceNode = {
      buffer: null,
      onended: null,
      startedAt: null,
      stopped: false,
      disconnected: false,
      connect: () => {},
      start: (when?: number) => {
        node.startedAt = when ?? 0;
      },
      stop: () => {
        node.stopped = true;
      },
      disconnect: () => {
        node.disconnected = true;
      },
    };
    this.sources.push(node);
    return node;
  }

  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }

  createScriptProcessor(): FakeProcessorNode {
    const proc: FakeProcessorNode = {
      onaudioprocess: null,
      disconnected: false,
      connect: () => {},
      disconnect: () => {
        proc.disconnected = true;
      },
    };
    this.processor = proc;
    return proc;
  }

  createGain() {
    return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
  }
}

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    FakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== FakeWebSocket.CONNECTING) return;
      this.readyState = FakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  receive(payload: VoiceServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

const savedAudioContext = globalThis.window?.AudioContext;
const savedWebSocket = globalThis.WebSocket;
const savedFetch = globalThis.fetch;
const savedMediaDevicesDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  "mediaDevices",
);

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeWebSocket.instances = [];
});

afterEach(() => {
  if (globalThis.window) {
    (globalThis.window as unknown as { AudioContext?: unknown }).AudioContext =
      savedAudioContext;
  }
  globalThis.WebSocket = savedWebSocket;
  globalThis.fetch = savedFetch;
  if (savedMediaDevicesDescriptor) {
    Object.defineProperty(navigator, "mediaDevices", savedMediaDevicesDescriptor);
  } else {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: undefined,
    });
  }
});

describe("voice call-client pure codecs & capability helpers", () => {
  test("resampleFloat32, float32ToPcm16, pcm16ToFloat32, and base64 codecs round-trip cleanly", () => {
    const src = new Float32Array([0, 0.5, 1, -0.5, -1, 0]);
    const resampled = resampleFloat32(src, 48_000, 24_000);
    expect(resampled.length).toBe(3);

    const same = resampleFloat32(src, 24_000, 24_000);
    expect(same.length).toBe(src.length);

    const pcm = float32ToPcm16(new Float32Array([-1.5, -0.5, 0, 0.5, 1.5]));
    expect(Array.from(pcm)).toEqual([-32768, -16384, 0, 16384, 32767]);

    const b64 = encodePcm16ToBase64(pcm);
    const decoded = decodeBase64ToPcm16(b64);
    expect(Array.from(decoded)).toEqual(Array.from(pcm));

    const back = pcm16ToFloat32(decoded);
    expect(back[0]).toBeCloseTo(-1, 4);
    expect(back[2]).toBe(0);
    expect(back[4]).toBeCloseTo(1, 4);
  });

  test("buildVoiceWebSocketUrl, detectAudioProcessingMode, and resolveAudioProcessingFromTrack handle protocol and AEC fallback", () => {
    expect(
      buildVoiceWebSocketUrl("/api/voice/ws", {
        protocol: "https:",
        host: "bot.example.com",
      }),
    ).toBe("wss://bot.example.com/api/voice/ws");
    expect(
      buildVoiceWebSocketUrl("api/voice/ws", {
        protocol: "http:",
        host: "127.0.0.1:3000",
      }),
    ).toBe("ws://127.0.0.1:3000/api/voice/ws");

    expect(
      detectAudioProcessingMode({
        getSupportedConstraints: () => ({ echoCancellation: true }),
      }),
    ).toBe("web-aec-v1");
    expect(
      detectAudioProcessingMode({
        getSupportedConstraints: () => ({ echoCancellation: false }),
      }),
    ).toBe("legacy");
    expect(detectAudioProcessingMode(null)).toBe("legacy");

    expect(
      resolveAudioProcessingFromTrack("web-aec-v1", {
        getAudioTracks: () => [{ getSettings: () => ({ echoCancellation: false }) }],
      }),
    ).toBe("legacy");
    expect(
      resolveAudioProcessingFromTrack("web-aec-v1", {
        getAudioTracks: () => [{ getSettings: () => ({ echoCancellation: true }) }],
      }),
    ).toBe("web-aec-v1");
  });
});

describe("VoiceCallClient lifecycle, capture, playback queue, barge-in, and cleanup", () => {
  test("connects with ticket, streams mic PCM chunks, schedules playback + playback.done, flushes on barge_in, and cleans up tracks/contexts", async () => {
    let trackStopped = false;
    const fakeTrack = {
      stop: () => {
        trackStopped = true;
      },
      getSettings: () => ({ echoCancellation: true }),
    };

    (globalThis.window as unknown as { AudioContext: unknown }).AudioContext =
      FakeAudioContext;
    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getSupportedConstraints: () => ({ echoCancellation: true }),
        getUserMedia: async () => ({
          getTracks: () => [fakeTrack],
          getAudioTracks: () => [fakeTrack],
        }),
      },
    });
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ticket: "a".repeat(43),
          callId: "call_web_1",
          websocketPath: "/api/voice/ws",
          sampleRate: 24_000,
          audioProcessing: "web-aec-v1",
          expiresAt: Date.now() + 60_000,
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    const receivedEvents: VoiceServerEvent[] = [];
    const micLevels: number[] = [];
    const playbackLevels: number[] = [];

    const client = new VoiceCallClient({
      onServerEvent: (ev) => receivedEvents.push(ev),
      onMicAmplitude: (lvl) => micLevels.push(lvl),
      onPlaybackAmplitude: (lvl) => playbackLevels.push(lvl),
      onClose: () => {},
      onError: () => {},
    });

    const ticket = await client.connect({ botId: "bot_1", channelId: "ch_1" });
    expect(ticket.callId).toBe("call_web_1");
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    if (!ws) throw new Error("expected websocket");

    // Trigger mic capture (> CAPTURE_CHUNK_SAMPLES=1920 samples)
    const captureCtx = FakeAudioContext.instances[0];
    const playbackCtx = FakeAudioContext.instances[1];
    if (!captureCtx?.processor || !playbackCtx) {
      throw new Error("expected capture and playback audio contexts");
    }
    const samples = new Float32Array(2000).fill(0.25);
    captureCtx.processor.onaudioprocess?.({
      inputBuffer: { getChannelData: () => samples },
    });
    expect(ws.sent.some((m) => m.type === "audio.append")).toBe(true);
    expect(micLevels.some((lvl) => lvl > 0)).toBe(true);

    // Server sends audio chunk + audio done -> playback drains and sends playback.done
    const chunkB64 = encodePcm16ToBase64(new Int16Array(480).fill(4000));
    ws.receive({
      type: "assistant.audio.chunk",
      turnId: "t1",
      itemId: "item_1",
      sentenceIndex: 0,
      text: "你好",
      audio: chunkB64,
    });
    ws.receive({
      type: "assistant.audio.done",
      turnId: "t1",
      itemId: "item_1",
      sentenceIndex: 0,
      text: "你好",
    });
    expect(playbackCtx.sources).toHaveLength(1);
    expect(playbackLevels.some((lvl) => lvl > 0)).toBe(true);

    playbackCtx.sources[0]?.onended?.();
    expect(ws.sent).toContainEqual({ type: "playback.done", itemId: "item_1" });

    // Second chunk followed by barge_in flushes active AudioBufferSourceNode
    ws.receive({
      type: "assistant.audio.chunk",
      turnId: "t2",
      itemId: "item_2",
      sentenceIndex: 0,
      text: "第二句",
      audio: chunkB64,
    });
    expect(playbackCtx.sources).toHaveLength(2);
    client.interrupt();
    expect(playbackCtx.sources[1]?.stopped).toBe(true);
    expect(ws.sent).toContainEqual({ type: "barge_in" });

    // Disconnect sends session.close and cleans up tracks & AudioContexts
    client.disconnect();
    expect(ws.sent).toContainEqual({ type: "session.close" });
    expect(trackStopped).toBe(true);
    expect(captureCtx.closed).toBe(true);
    expect(playbackCtx.closed).toBe(true);
    expect(receivedEvents.length).toBeGreaterThanOrEqual(3);
  });
});
