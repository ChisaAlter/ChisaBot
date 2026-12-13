import { describe, expect, test } from "bun:test";
import {
  parseVoiceServerEvent,
  VOICE_FRAME_BYTES,
  VOICE_SAMPLE_RATE,
  type VoiceServerEvent,
} from "../../shared/voice-call";
import {
  trimInterruptedVoiceTurnMessages,
  VoiceSession,
  type VoiceSocketLike,
  type VoiceSpokenTurnRecord,
} from "../src/voice/voice-session";

class FakeVoiceSocket implements VoiceSocketLike {
  readyState = 1;
  bufferedAmount = 0;
  readonly events: VoiceServerEvent[] = [];
  readonly closeCalls: Array<{ code?: number; reason?: string }> = [];
  pingCount = 0;
  terminated = false;

  send(data: string): void {
    const parsed = parseVoiceServerEvent(JSON.parse(data));
    if (parsed) this.events.push(parsed);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    this.readyState = 3;
  }

  ping(): void {
    this.pingCount += 1;
  }

  terminate(): void {
    this.terminated = true;
    this.readyState = 3;
  }
}

function makeVoicedBase64(): string {
  const samples = VOICE_FRAME_BYTES / 2;
  const buf = Buffer.alloc(VOICE_FRAME_BYTES);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(
      5000 * Math.sin((2 * Math.PI * 440 * i) / VOICE_SAMPLE_RATE),
    );
    buf.writeInt16LE(val, i * 2);
  }
  return buf.toString("base64");
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("trimInterruptedVoiceTurnMessages", () => {
  test("trims only the interrupted turn's assistant messages without touching earlier or later turns", () => {
    const messages = [
      { id: "u-prev", role: "user", content: "上一轮问题" },
      { id: "a-prev", role: "assistant", content: "上一轮完整回答" },
      { id: "voice-u-turn1", role: "user", content: "当前语音问题" },
      { id: "a-t1-1", role: "assistant", content: "第一句完整。第二句未播完。" },
      { id: "a-t1-2", role: "assistant", content: "第二段未播完内容" },
      { id: "voice-u-turn2", role: "user", content: "下一轮问题" },
      { id: "a-t2", role: "assistant", content: "下一轮正式回答" },
    ];

    const res = trimInterruptedVoiceTurnMessages(messages, "turn1", "第一句完整。");
    expect(res.changed).toBe(true);
    expect(res.updated[1]?.content).toBe("上一轮完整回答");
    expect(res.updated[3]?.content).toBe("第一句完整。");
    expect(res.updated[4]?.content).toBe("");
    expect(res.updated[6]?.content).toBe("下一轮正式回答");

    // Unknown turnId is a no-op
    const missing = trimInterruptedVoiceTurnMessages(messages, "nope", "x");
    expect(missing.changed).toBe(false);

    // Empty spokenText falls back to interruption marker
    const emptySpoken = trimInterruptedVoiceTurnMessages(messages, "turn1", "");
    expect(emptySpoken.updated[3]?.content).toBe("[语音回复已中断]");
  });
});

describe("VoiceSession full-duplex orchestration", () => {
  test("executes speech -> ASR -> LLM -> TTS streaming, commits spoken text after playback.done, and handles client barge-in with draft preservation", async () => {
    const ws = new FakeVoiceSocket();
    const spokenRecords: VoiceSpokenTurnRecord[] = [];
    let turnNum = 0;

    const session = new VoiceSession({
      ws,
      callId: "call_1",
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "web-aec-v1",
      heartbeatMs: 0,
      maxSessionMs: 0,
      silenceMs: 100,
      vadOptions: { listeningOnsetMs: 40 },
      playbackOptions: { tailGuardMs: 50, missingReceiptTimeoutMs: 250 },
      transcribe: async () => {
        turnNum += 1;
        return { text: turnNum === 1 ? "你好" : "第二句问题" };
      },
      runBotTurn: async ({ onTextDelta, signal }) => {
        if (turnNum === 1) {
          onTextDelta("第一句话。");
          return { replyText: "第一句话。" };
        }
        onTextDelta("前一句已说。");
        await waitMs(20);
        if (!signal.aborted) {
          onTextDelta("后一句被打断没说完。");
        }
        return { replyText: "前一句已说。后一句被打断没说完。" };
      },
      synthesizeStream: async function* ({ text, signal }) {
        if (text.includes("后一句")) {
          await new Promise<void>((resolve, reject) => {
            if (signal.aborted) {
              reject(new DOMException("aborted", "AbortError"));
              return;
            }
            const timer = setTimeout(resolve, 100);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(new DOMException("aborted", "AbortError"));
              },
              { once: true },
            );
          });
        }
        yield Buffer.alloc(480, 1);
      },
      recordSpokenTurn: (rec) => {
        spokenRecords.push(rec);
      },
    });

    try {
      expect(ws.events[0]?.type).toBe("session.ready");

      // Turn 1: voiced frames + manual audio.commit -> plays 1 sentence -> playback.done commits
      const voicedB64 = makeVoicedBase64();
      for (let i = 0; i < 3; i += 1) {
        session.handleRawMessage(
          JSON.stringify({ type: "audio.append", audio: voicedB64 }),
        );
      }
      session.handleRawMessage(JSON.stringify({ type: "audio.commit" }));

      // Wait for assistant.audio.done
      const deadline1 = Date.now() + 1_000;
      let audioDone1:
        | Extract<VoiceServerEvent, { type: "assistant.audio.done" }>
        | undefined;
      while (Date.now() < deadline1) {
        audioDone1 = ws.events.find(
          (e): e is Extract<VoiceServerEvent, { type: "assistant.audio.done" }> =>
            e.type === "assistant.audio.done",
        );
        if (audioDone1) break;
        await waitMs(10);
      }
      expect(audioDone1).toBeDefined();
      if (!audioDone1) throw new Error("expected audio.done");

      session.handleRawMessage(
        JSON.stringify({ type: "playback.done", itemId: audioDone1.itemId }),
      );
      await session.flushPendingCommits();

      expect(spokenRecords).toHaveLength(1);
      expect(spokenRecords[0]?.interrupted).toBe(false);
      expect(spokenRecords[0]?.spokenText).toContain("第一句话");

      // Wait past 50ms tailGuardMs so Turn 2 enters low-latency listening onset
      await waitMs(70);

      // Turn 2: client barge_in mid-speaking commits spoken prefix + draftText
      for (let i = 0; i < 3; i += 1) {
        session.handleRawMessage(
          JSON.stringify({ type: "audio.append", audio: voicedB64 }),
        );
      }
      session.handleRawMessage(JSON.stringify({ type: "audio.commit" }));

      const deadline2 = Date.now() + 1_000;
      let firstSentenceTurn2:
        | Extract<VoiceServerEvent, { type: "assistant.audio.done" }>
        | undefined;
      while (Date.now() < deadline2) {
        const doneEvents = ws.events.filter(
          (e): e is Extract<VoiceServerEvent, { type: "assistant.audio.done" }> =>
            e.type === "assistant.audio.done" &&
            e.turnId !== audioDone1.turnId,
        );
        if (doneEvents.length >= 1) {
          firstSentenceTurn2 = doneEvents[0];
          break;
        }
        await waitMs(10);
      }
      expect(firstSentenceTurn2).toBeDefined();
      if (!firstSentenceTurn2) throw new Error("expected first sentence of turn 2");

      // Acknowledge first sentence played, then barge-in before second sentence finishes
      session.handleRawMessage(
        JSON.stringify({
          type: "playback.done",
          itemId: firstSentenceTurn2.itemId,
        }),
      );
      session.handleRawMessage(JSON.stringify({ type: "barge_in" }));
      await session.flushPendingCommits();

      expect(ws.events.some((e) => e.type === "barge_in" && e.reason === "client")).toBe(
        true,
      );
      expect(spokenRecords.length).toBeGreaterThanOrEqual(2);
      const rec2 = spokenRecords[1];
      expect(rec2?.interrupted).toBe(true);
      expect(rec2?.spokenText).toContain("前一句已说");
    } finally {
      await session.close("test-end");
    }
  });

  test("commits turn via fallback timer when playback.done receipt is missing", async () => {
    const ws = new FakeVoiceSocket();
    const spokenRecords: VoiceSpokenTurnRecord[] = [];

    const session = new VoiceSession({
      ws,
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "web-aec-v1",
      heartbeatMs: 0,
      maxSessionMs: 0,
      vadOptions: { listeningOnsetMs: 40 },
      playbackOptions: { tailGuardMs: 20, missingReceiptTimeoutMs: 200 },
      transcribe: async () => ({ text: "测试兜底" }),
      runBotTurn: async ({ onTextDelta }) => {
        onTextDelta("兜底提交句。");
        return { replyText: "兜底提交句。" };
      },
      synthesizeStream: async function* () {
        yield Buffer.alloc(96, 1); // 2ms audio
      },
      recordSpokenTurn: (rec) => {
        spokenRecords.push(rec);
      },
    });

    try {
      const voicedB64 = makeVoicedBase64();
      for (let i = 0; i < 3; i += 1) {
        session.handleRawMessage(
          JSON.stringify({ type: "audio.append", audio: voicedB64 }),
        );
      }
      session.handleRawMessage(JSON.stringify({ type: "audio.commit" }));

      const deadline = Date.now() + 1_000;
      while (Date.now() < deadline && spokenRecords.length === 0) {
        await waitMs(15);
      }
      await session.flushPendingCommits();
      expect(spokenRecords).toHaveLength(1);
      expect(spokenRecords[0]?.spokenText).toContain("兜底提交句");
    } finally {
      await session.close("test-end");
    }
  });

  test("enforces payload size limit (1009), frame rate limit, backpressure close (1013), and heartbeat timeout", async () => {
    // 1. Payload size limit
    const wsBig = new FakeVoiceSocket();
    const sBig = new VoiceSession({
      ws: wsBig,
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "legacy",
      heartbeatMs: 0,
      maxSessionMs: 0,
      maxPayloadBytes: 64,
      transcribe: async () => ({ text: "" }),
      synthesizeStream: async function* () {},
      runBotTurn: async () => ({ replyText: "" }),
    });
    sBig.handleRawMessage("x".repeat(100));
    expect(sBig.isClosed).toBe(true);
    expect(wsBig.closeCalls[0]?.code).toBe(1009);

    // 2. Frame rate limit
    const wsRate = new FakeVoiceSocket();
    const sRate = new VoiceSession({
      ws: wsRate,
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "legacy",
      heartbeatMs: 0,
      maxSessionMs: 0,
      maxFramesPerSecond: 2,
      now: () => 5_000,
      transcribe: async () => ({ text: "" }),
      synthesizeStream: async function* () {},
      runBotTurn: async () => ({ replyText: "" }),
    });
    sRate.handleRawMessage(JSON.stringify({ type: "ping", ts: 1 }));
    sRate.handleRawMessage(JSON.stringify({ type: "ping", ts: 2 }));
    sRate.handleRawMessage(JSON.stringify({ type: "ping", ts: 3 }));
    expect(
      wsRate.events.some(
        (e) => e.type === "error" && e.code === "rate_limited",
      ),
    ).toBe(true);
    await sRate.close("test-end");

    // 3. Backpressure close (1013)
    const wsBp = new FakeVoiceSocket();
    const sBp = new VoiceSession({
      ws: wsBp,
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "legacy",
      heartbeatMs: 0,
      maxSessionMs: 0,
      maxBackpressureBytes: 100,
      transcribe: async () => ({ text: "" }),
      synthesizeStream: async function* () {},
      runBotTurn: async () => ({ replyText: "" }),
    });
    wsBp.bufferedAmount = 200;
    sBp.handleRawMessage(JSON.stringify({ type: "ping", ts: 1 }));
    expect(sBp.isClosed).toBe(true);
    expect(wsBp.closeCalls[0]?.code).toBe(1013);

    // 4. Heartbeat timeout terminates silent socket
    let nowMs = 1_000;
    const wsHb = new FakeVoiceSocket();
    const sHb = new VoiceSession({
      ws: wsHb,
      userId: "u1",
      botId: "b1",
      channelId: "ch1",
      audioProcessing: "legacy",
      heartbeatMs: 25,
      maxSessionMs: 0,
      now: () => nowMs,
      transcribe: async () => ({ text: "" }),
      synthesizeStream: async function* () {},
      runBotTurn: async () => ({ replyText: "" }),
    });
    // Advance clock past 2 * heartbeatMs without pong
    nowMs = 1_100;
    await waitMs(60);
    expect(wsHb.terminated).toBe(true);
    expect(sHb.isClosed).toBe(true);
    await sHb.close("test-end");
  });
});
