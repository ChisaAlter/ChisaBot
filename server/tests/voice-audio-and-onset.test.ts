import { describe, expect, test } from "bun:test";
import {
  hasClientAec,
  parseVoiceClientEvent,
  parseVoiceServerEvent,
  SentenceChunker,
  sanitizeSpeechSentence,
  serializeVoiceEvent,
  VOICE_FRAME_BYTES,
  VOICE_FRAME_MS,
  VOICE_MAX_AUDIO_BASE64_LEN,
  VOICE_SAMPLE_RATE,
} from "../../shared/voice-call";
import {
  analyzePcm16Frame,
  decodeBase64Pcm16,
  encodePcm16ToWav,
  VoiceActivityDetector,
  VoiceAudioError,
} from "../src/voice/voice-audio";
import {
  LISTENING_ONSET_MS,
  SPEAKING_BARGE_IN_POLICY,
  VoiceOnset,
} from "../src/voice/voice-onset";
import { VoicePlaybackTracker } from "../src/voice/voice-playback";

function makeSineFrame(amplitude: number, freqHz = 440): Buffer {
  const samples = VOICE_FRAME_BYTES / 2;
  const buf = Buffer.alloc(VOICE_FRAME_BYTES);
  for (let i = 0; i < samples; i += 1) {
    const val = Math.round(
      amplitude * Math.sin((2 * Math.PI * freqHz * i) / VOICE_SAMPLE_RATE),
    );
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, val)), i * 2);
  }
  return buf;
}

function makeSilentFrame(): Buffer {
  return Buffer.alloc(VOICE_FRAME_BYTES, 0);
}

describe("voice-onset (VoiceOnset)", () => {
  test("confirms fast listening onset at LISTENING_ONSET_MS and rejects mid-onset silence", () => {
    const onset = new VoiceOnset();
    const framesNeeded = Math.ceil(LISTENING_ONSET_MS / VOICE_FRAME_MS);

    for (let i = 0; i < framesNeeded - 1; i += 1) {
      const r = onset.push(true, { speaking: false });
      expect(r.confirmed).toBe(false);
    }
    // Single unvoiced frame resets non-strict candidate
    const rejected = onset.push(false, { speaking: false });
    expect(rejected.confirmed).toBe(false);
    expect(rejected.rejected?.strict).toBe(false);
    expect(onset.isPending).toBe(false);

    // Consecutive voiced frames reach LISTENING_ONSET_MS
    let last = onset.push(true, { speaking: false });
    for (let i = 1; i < framesNeeded; i += 1) {
      last = onset.push(true, { speaking: false });
    }
    expect(last.confirmed).toBe(true);
    expect(last.evidence?.strict).toBe(false);
    expect(last.evidence?.voicedMs).toBeGreaterThanOrEqual(LISTENING_ONSET_MS);
  });

  test("enforces strict barge-in thresholds, allows short intra-sentence gap, rejects long gap or window overflow, and never relaxes strictness after speaking ends", () => {
    const onset = new VoiceOnset();

    // Start candidate while speaking=true -> strict=true
    for (let i = 0; i < 10; i += 1) {
      const r = onset.push(true, { speaking: true });
      expect(r.confirmed).toBe(false);
    }
    expect(onset.pending?.strict).toBe(true);

    // Speaking stops mid-candidate -> MUST stay strict (does not relax to 120ms!)
    const stillStrict = onset.push(true, { speaking: false });
    expect(stillStrict.confirmed).toBe(false);
    expect(onset.pending?.strict).toBe(true);

    // Short pause (< 500ms gapMs) is tolerated
    for (let i = 0; i < 4; i += 1) {
      const pause = onset.push(false, { speaking: false });
      expect(pause.confirmed).toBe(false);
      expect(pause.rejected).toBeUndefined();
    }

    // Resume voiced frames until voicedMs >= 420 && spanMs >= 500
    let confirmed = false;
    for (let i = 0; i < 15; i += 1) {
      const res = onset.push(true, { speaking: false });
      if (res.confirmed) {
        confirmed = true;
        expect(res.evidence?.strict).toBe(true);
        expect(res.evidence?.voicedMs).toBeGreaterThanOrEqual(
          SPEAKING_BARGE_IN_POLICY.voicedMs,
        );
        expect(res.evidence?.spanMs).toBeGreaterThanOrEqual(
          SPEAKING_BARGE_IN_POLICY.spanMs,
        );
        break;
      }
    }
    expect(confirmed).toBe(true);

    // Long silence gap (>= gapMs) rejects strict candidate
    onset.reset();
    onset.push(true, { speaking: true });
    let gapRejected = false;
    for (
      let i = 0;
      i < Math.ceil(SPEAKING_BARGE_IN_POLICY.gapMs / VOICE_FRAME_MS);
      i += 1
    ) {
      const res = onset.push(false, { speaking: true });
      if (res.rejected) {
        gapRejected = true;
        expect(res.rejected.gapMs).toBeGreaterThanOrEqual(
          SPEAKING_BARGE_IN_POLICY.gapMs,
        );
      }
    }
    expect(gapRejected).toBe(true);
  });
});

describe("voice-audio (PCM/WAV codecs & VoiceActivityDetector)", () => {
  test("encodePcm16ToWav writes valid 44-byte RIFF/WAVE header and decodeBase64Pcm16 validates alignment & size", () => {
    const pcm = makeSineFrame(4000);
    const wav = encodePcm16ToWav(pcm, VOICE_SAMPLE_RATE);
    expect(wav.byteLength).toBe(44 + pcm.byteLength);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.toString("ascii", 8, 16)).toBe("WAVEfmt ");
    expect(wav.readUInt32LE(24)).toBe(VOICE_SAMPLE_RATE);
    expect(wav.readUInt32LE(40)).toBe(pcm.byteLength);

    const decoded = decodeBase64Pcm16(pcm.toString("base64"));
    expect(decoded.equals(pcm)).toBe(true);

    // Invalid base64 / empty / odd byte count / oversized
    expect(() => decodeBase64Pcm16("")).toThrow(VoiceAudioError);
    expect(() => decodeBase64Pcm16("not-valid!")).toThrow(VoiceAudioError);
    expect(() =>
      decodeBase64Pcm16(Buffer.from([1, 2, 3]).toString("base64")),
    ).toThrow(VoiceAudioError);
    expect(() =>
      decodeBase64Pcm16("A".repeat(VOICE_MAX_AUDIO_BASE64_LEN + 4)),
    ).toThrow(VoiceAudioError);
  });

  test("analyzePcm16Frame computes RMS, ZCR, and peak accurately", () => {
    expect(analyzePcm16Frame(Buffer.alloc(0))).toEqual({
      rms: 0,
      zcr: 0,
      peak: 0,
    });
    const silence = analyzePcm16Frame(makeSilentFrame());
    expect(silence).toEqual({ rms: 0, zcr: 0, peak: 0 });

    const sine = analyzePcm16Frame(makeSineFrame(5000, 500));
    expect(sine.peak).toBeGreaterThan(4900);
    expect(sine.rms).toBeGreaterThan(3400);
    expect(sine.zcr).toBeGreaterThan(0.02);
    expect(sine.zcr).toBeLessThan(0.1);
  });

  test("VoiceActivityDetector retains pre-roll, updates noise floor EMA, supports skip() and manual commit()", () => {
    const starts: Array<{ audioStartMs: number; strict: boolean }> = [];
    const ends: Array<{ pcmBytes: number; durationMs: number; audioEndMs: number }> =
      [];

    const vad = new VoiceActivityDetector({
      silenceMs: 120,
      listeningOnsetMs: 60,
      initialNoiseFloor: 90,
      onStart: (ev) => starts.push({ audioStartMs: ev.audioStartMs, strict: ev.strict }),
      onEnd: (ev) =>
        ends.push({
          pcmBytes: ev.pcm.byteLength,
          durationMs: ev.durationMs,
          audioEndMs: ev.audioEndMs,
        }),
    });

    // Feed quiet ambient noise -> noise floor EMA adapts downward toward floor
    const initialThresh = vad.getThresholdRms();
    for (let i = 0; i < 10; i += 1) {
      vad.append(makeSilentFrame());
    }
    expect(vad.getThresholdRms()).toBeLessThanOrEqual(initialThresh);

    // Feed voiced frames -> triggers onStart with pre-roll preserved
    const voiced = makeSineFrame(4500, 440);
    for (let i = 0; i < 4; i += 1) {
      vad.append(voiced);
    }
    expect(starts).toHaveLength(1);
    expect(starts[0]?.strict).toBe(false);
    expect(vad.isActive()).toBe(true);

    // Manual commit flushes buffered frames including pre-roll
    vad.commit();
    expect(vad.isActive()).toBe(false);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.pcmBytes).toBeGreaterThan(voiced.byteLength * 4);

    // skip() drops audio while advancing monotonic timeline
    vad.skip(Buffer.alloc(VOICE_FRAME_BYTES * 5));
    for (let i = 0; i < 4; i += 1) {
      vad.append(voiced);
    }
    for (let i = 0; i < 7; i += 1) {
      vad.append(makeSilentFrame());
    }
    expect(ends).toHaveLength(2);
    expect(ends[1]?.audioEndMs).toBeGreaterThan(ends[0]?.audioEndMs ?? 0);
  });
});

describe("voice-playback (VoicePlaybackTracker)", () => {
  test("tracks estimated drain, 500ms tail guard, missing-receipt timeout, and half-duplex gating", () => {
    let nowMs = 1_000;
    const tracker = new VoicePlaybackTracker({
      now: () => nowMs,
      tailGuardMs: 500,
      missingReceiptTimeoutMs: 2_000,
    });

    expect(tracker.isPlaying()).toBe(false);
    expect(tracker.shouldGateCapture(false)).toBe(false);

    // 48 bytes/ms -> 4800 bytes = 100ms audio
    tracker.append("item_1", 4_800);
    expect(tracker.isPlaying()).toBe(true);
    expect(tracker.pendingCount()).toBe(1);
    expect(tracker.estimatedRemainingMs(["item_1"])).toBe(100);
    expect(tracker.shouldGateCapture(false)).toBe(true);
    expect(tracker.shouldGateCapture(true)).toBe(false);

    // Client acknowledges playback.done -> enters 500ms tail guard
    nowMs = 1_100;
    expect(tracker.finish("item_1")).toBe(true);
    expect(tracker.finish("item_1")).toBe(false);
    expect(tracker.pendingCount()).toBe(0);
    expect(tracker.isPlaying()).toBe(true);

    nowMs = 1_599;
    expect(tracker.isPlaying()).toBe(true);
    nowMs = 1_600;
    expect(tracker.isPlaying()).toBe(false);

    // Missing receipt expires after estimatedEnd + missingReceiptTimeoutMs (2000ms)
    tracker.append("item_lost", 4_800); // ends at 1700ms
    nowMs = 3_699;
    expect(tracker.isPlaying()).toBe(true);
    nowMs = 3_701;
    expect(tracker.isPlaying()).toBe(false);
    expect(tracker.pendingCount()).toBe(0);

    // cancel() clears pending items and sets tail guard
    tracker.append("item_cancel", 4_800);
    tracker.cancel();
    expect(tracker.pendingCount()).toBe(0);
    expect(tracker.isPlaying()).toBe(true);
    tracker.clear();
    expect(tracker.isPlaying()).toBe(false);
  });
});

describe("shared/voice-call (SentenceChunker, sanitizeSpeechSentence, event parsers)", () => {
  test("sanitizeSpeechSentence removes markdown formatting, code blocks, images, and URLs", () => {
    const raw =
      "### 标题\n> 引用 **加粗** 和 `code` 以及 [链接文字](https://example.com) ![图](https://a.com/x.png) ```ts\nconst x=1;\n``` https://raw.url/foo";
    const clean = sanitizeSpeechSentence(raw);
    expect(clean).toBe("标题 引用 加粗 和 code 以及 链接文字");
  });

  test("SentenceChunker splits streaming sentences without breaking decimals/abbreviations/surrogate pairs", () => {
    const chunker = new SentenceChunker({
      minChars: 2,
      softMaxChars: 50,
      hardMaxChars: 60,
      minClauseChars: 8,
    });

    expect(chunker.push("Dr. Smith checked v1.2 and 3.14")).toEqual([]);
    expect(chunker.push(" today. Next sentence!")).toEqual([
      "Dr. Smith checked v1.2 and 3.14 today.",
      "Next sentence!",
    ]);
    expect(chunker.push("你好。")).toEqual(["你好。"]);
    expect(chunker.push("还有半句")).toEqual([]);
    expect(chunker.flush()).toBe("还有半句");
    expect(chunker.flush()).toBeNull();

    // Hard limit avoids splitting surrogate pairs
    const emojiStream = "😀".repeat(35);
    const pieces = chunker.push(emojiStream);
    expect(pieces.length).toBeGreaterThanOrEqual(1);
    for (const piece of pieces) {
      const lastCode = piece.charCodeAt(piece.length - 1);
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false);
    }
  });

  test("event parsers and hasClientAec validate client/server voice protocol payloads", () => {
    expect(hasClientAec("web-aec-v1")).toBe(true);
    expect(hasClientAec("native-aec3-v1")).toBe(true);
    expect(hasClientAec("legacy")).toBe(false);

    expect(parseVoiceClientEvent({ type: "audio.append", audio: "AAAA" })).toEqual({
      type: "audio.append",
      audio: "AAAA",
    });
    expect(parseVoiceClientEvent({ type: "audio.append", audio: "" })).toBeNull();
    expect(
      parseVoiceClientEvent({ type: "playback.done", itemId: "item_1" }),
    ).toEqual({ type: "playback.done", itemId: "item_1" });
    expect(parseVoiceClientEvent({ type: "unknown" })).toBeNull();

    const ready = parseVoiceServerEvent({
      type: "session.ready",
      callId: "c1",
      sampleRate: 24_000,
      audioProcessing: "web-aec-v1",
    });
    expect(ready).toEqual({
      type: "session.ready",
      callId: "c1",
      sampleRate: 24_000,
      audioProcessing: "web-aec-v1",
    });
    expect(serializeVoiceEvent({ type: "barge_in", reason: "client" })).toBe(
      '{"type":"barge_in","reason":"client"}',
    );
    expect(
      parseVoiceServerEvent({ type: "barge_in", reason: "invalid" }),
    ).toBeNull();
  });
});
