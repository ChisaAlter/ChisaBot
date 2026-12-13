import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { VoiceServerEvent } from "../../shared/voice-call";

class HookFakeAudioContext {
  sampleRate = 24_000;
  state = "running";
  currentTime = 0;
  destination = {};
  resume = async () => {};
  close = async () => {};
  createBuffer(_c: number, length: number, sampleRate: number) {
    return { duration: length / sampleRate, copyToChannel: () => {} };
  }
  createBufferSource() {
    return {
      buffer: null,
      onended: null,
      connect: () => {},
      start: () => {},
      stop: () => {},
      disconnect: () => {},
    };
  }
  createMediaStreamSource() {
    return { connect: () => {}, disconnect: () => {} };
  }
  createScriptProcessor() {
    return { onaudioprocess: null, connect: () => {}, disconnect: () => {} };
  }
  createGain() {
    return { gain: { value: 1 }, connect: () => {}, disconnect: () => {} };
  }
}

class HookFakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: HookFakeWebSocket[] = [];

  readyState = HookFakeWebSocket.CONNECTING;
  readonly sent: Array<Record<string, unknown>> = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;

  constructor(
    readonly url: string,
    readonly protocols?: string[],
  ) {
    HookFakeWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== HookFakeWebSocket.CONNECTING) return;
      this.readyState = HookFakeWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === HookFakeWebSocket.CLOSED) return;
    this.readyState = HookFakeWebSocket.CLOSED;
    this.onclose?.({ code, reason });
  }

  receive(payload: VoiceServerEvent): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

let savedAudioContext: unknown;
let savedWebSocket: typeof WebSocket;
let savedFetch: typeof fetch;
let savedMediaDevicesDescriptor: PropertyDescriptor | undefined;
let registeredHere = false;
let useVoiceCall: typeof import("@/hooks/use-voice-call").useVoiceCall;

let stoppedTracks = 0;

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }
  savedAudioContext = globalThis.window?.AudioContext;
  savedWebSocket = globalThis.WebSocket;
  savedFetch = globalThis.fetch;
  savedMediaDevicesDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "mediaDevices",
  );
  ({ useVoiceCall } = await import("@/hooks/use-voice-call"));
});

afterAll(async () => {
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

beforeEach(() => {
  HookFakeWebSocket.instances = [];
  stoppedTracks = 0;
  (globalThis.window as unknown as { AudioContext: unknown }).AudioContext =
    HookFakeAudioContext;
  globalThis.WebSocket = HookFakeWebSocket as unknown as typeof WebSocket;
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: {
      getSupportedConstraints: () => ({ echoCancellation: true }),
      getUserMedia: async () => ({
        getTracks: () => [
          {
            stop: () => {
              stoppedTracks += 1;
            },
            getSettings: () => ({ echoCancellation: true }),
          },
        ],
        getAudioTracks: () => [
          { getSettings: () => ({ echoCancellation: true }) },
        ],
      }),
    },
  });
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        ticket: "b".repeat(43),
        callId: "call_hook_1",
        websocketPath: "/api/voice/ws",
        sampleRate: 24_000,
        audioProcessing: "web-aec-v1",
        expiresAt: Date.now() + 60_000,
      }),
      { status: 201, headers: { "content-type": "application/json" } },
    )) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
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

describe("useVoiceCall hook", () => {
  test("manages call state transitions, caps subtitles at 24, handles barge-in and non-recoverable errors, and cleans up on target switch & unmount", async () => {
    let endedCount = 0;
    const { result, rerender, unmount } = renderHook(
      ({ botId, channelId }: { botId: string; channelId: string }) =>
        useVoiceCall({
          botId,
          channelId,
          onCallEnded: () => {
            endedCount += 1;
          },
        }),
      { initialProps: { botId: "bot_1", channelId: "ch_1" } },
    );

    expect(result.current.state).toBe("idle");

    await act(async () => {
      await result.current.start();
    });

    const ws = HookFakeWebSocket.instances[0];
    expect(ws).toBeDefined();
    if (!ws) throw new Error("expected websocket");

    act(() => {
      ws.receive({
        type: "session.ready",
        callId: "call_hook_1",
        sampleRate: 24_000,
        audioProcessing: "web-aec-v1",
      });
      ws.receive({ type: "state.change", state: "listening" });
    });
    expect(result.current.state).toBe("listening");

    // Push 30 distinct turns -> subtitles capped at MAX_SUBTITLE_ENTRIES (24)
    act(() => {
      for (let i = 1; i <= 30; i += 1) {
        ws.receive({
          type: "transcript.final",
          turnId: `turn_${i}`,
          text: `用户句 ${i}`,
        });
      }
    });
    expect(result.current.subtitles).toHaveLength(24);
    expect(result.current.subtitles[0]?.id).toBe("u:turn_7");
    expect(result.current.subtitles.at(-1)?.id).toBe("u:turn_30");

    // Barge-in resets active tool and updates status detail
    act(() => {
      ws.receive({
        type: "state.change",
        state: "speaking",
        toolName: "web_search",
      });
      ws.receive({ type: "barge_in", reason: "vad", turnId: "turn_30" });
    });
    expect(result.current.activeToolName).toBeNull();
    expect(result.current.statusDetail).toContain("已打断");

    // Non-recoverable server error transitions state to "error"
    act(() => {
      ws.receive({
        type: "error",
        code: "session_expired",
        message: "会话已过期",
        recoverable: false,
      });
    });
    expect(result.current.state).toBe("error");
    expect(result.current.error).toBe("会话已过期");

    // Switching target bot resets state & subtitles and disconnects active client
    rerender({ botId: "bot_2", channelId: "ch_2" });
    expect(result.current.state).toBe("idle");
    expect(result.current.subtitles).toHaveLength(0);
    expect(result.current.error).toBeNull();
    expect(stoppedTracks).toBeGreaterThanOrEqual(1);

    // Start again and hang up triggers onCallEnded
    await act(async () => {
      await result.current.start();
    });
    act(() => {
      result.current.hangUp();
    });
    expect(endedCount).toBe(1);
    expect(result.current.state).toBe("idle");

    unmount();
  });
});
