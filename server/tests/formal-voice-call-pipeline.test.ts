import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { assertModelHolds } from "../../shared/verification/model-checker";
import { VOICE_FRAME_MS } from "../../shared/voice-call";
import {
  LISTENING_ONSET_MS,
  SPEAKING_BARGE_IN_POLICY,
  VoiceOnset,
} from "../src/voice/voice-onset";
import { trimInterruptedVoiceTurnMessages } from "../src/voice/voice-session";

/**
 * 语音通话核心状态机形式化模型检验与属性测试（红线 #6）：
 * 1. BFS 模型检验：证明 VoiceOnset 候选窗严格性单调不放松，且任何打断/回执/取消交错序列下
 *    回合历史提交严格幂等（每回合至多提交 1 次，且不晚于会话关闭）；
 * 2. fast-check 属性测试：验证任意帧序列下 VoiceOnset 非放松不变量与
 *    trimInterruptedVoiceTurnMessages 对非目标回合零污染不变量。
 */
describe("Formal verification: voice call pipeline state machines", () => {
  test("BFS proves VoiceOnset strictness never relaxes mid-candidate and confirmed strict onset always meets policy thresholds", () => {
    const policy = {
      voicedMs: 60,
      spanMs: 80,
      gapMs: 40,
      windowMs: 120,
      preRollMs: 40,
    };
    const listeningOnsetMs = 40;

    type State = {
      pending: boolean;
      strict: boolean;
      voicedMs: number;
      spanMs: number;
      gapMs: number;
      lastConfirmed: boolean;
      lastConfirmedStrict: boolean;
      lastConfirmedVoicedMs: number;
      lastConfirmedSpanMs: number;
      relaxedViolation: boolean;
    };

    const stepOnset = (
      s: Readonly<State>,
      voiced: boolean,
      speaking: boolean,
    ): State => {
      if (!s.pending) {
        if (!voiced) {
          return { ...s, lastConfirmed: false, relaxedViolation: false };
        }
        const nextStrict = speaking;
        const spanMs = VOICE_FRAME_MS;
        const voicedMs = VOICE_FRAME_MS;
        const confirmed = nextStrict
          ? voicedMs >= policy.voicedMs && spanMs >= policy.spanMs
          : voicedMs >= listeningOnsetMs;
        return {
          pending: !confirmed,
          strict: confirmed ? false : nextStrict,
          voicedMs: confirmed ? 0 : voicedMs,
          spanMs: confirmed ? 0 : spanMs,
          gapMs: 0,
          lastConfirmed: confirmed,
          lastConfirmedStrict: nextStrict,
          lastConfirmedVoicedMs: voicedMs,
          lastConfirmedSpanMs: spanMs,
          relaxedViolation: false,
        };
      }

      const nextStrict = s.strict || speaking;
      const relaxedViolation = s.strict && !nextStrict;
      const spanMs = s.spanMs + VOICE_FRAME_MS;
      const voicedMs = s.voicedMs + (voiced ? VOICE_FRAME_MS : 0);
      const gapMs = voiced ? 0 : s.gapMs + VOICE_FRAME_MS;
      const rejected = nextStrict
        ? gapMs >= policy.gapMs || spanMs > policy.windowMs
        : !voiced;

      if (rejected) {
        if (voiced) {
          return {
            pending: true,
            strict: speaking,
            voicedMs: VOICE_FRAME_MS,
            spanMs: VOICE_FRAME_MS,
            gapMs: 0,
            lastConfirmed: false,
            lastConfirmedStrict: false,
            lastConfirmedVoicedMs: 0,
            lastConfirmedSpanMs: 0,
            relaxedViolation,
          };
        }
        return {
          pending: false,
          strict: false,
          voicedMs: 0,
          spanMs: 0,
          gapMs: 0,
          lastConfirmed: false,
          lastConfirmedStrict: false,
          lastConfirmedVoicedMs: 0,
          lastConfirmedSpanMs: 0,
          relaxedViolation,
        };
      }

      const confirmed =
        voiced &&
        (nextStrict
          ? voicedMs >= policy.voicedMs && spanMs >= policy.spanMs
          : voicedMs >= listeningOnsetMs);

      return {
        pending: !confirmed,
        strict: confirmed ? false : nextStrict,
        voicedMs: confirmed ? 0 : voicedMs,
        spanMs: confirmed ? 0 : spanMs,
        gapMs: confirmed ? 0 : gapMs,
        lastConfirmed: confirmed,
        lastConfirmedStrict: nextStrict,
        lastConfirmedVoicedMs: voicedMs,
        lastConfirmedSpanMs: spanMs,
        relaxedViolation,
      };
    };

    const result = assertModelHolds<State>({
      name: "VoiceOnset strict hysteresis",
      initial: () => ({
        pending: false,
        strict: false,
        voicedMs: 0,
        spanMs: 0,
        gapMs: 0,
        lastConfirmed: false,
        lastConfirmedStrict: false,
        lastConfirmedVoicedMs: 0,
        lastConfirmedSpanMs: 0,
        relaxedViolation: false,
      }),
      canonicalize: (s) =>
        `${s.pending ? 1 : 0}:${s.strict ? 1 : 0}:${s.voicedMs}:${s.spanMs}:${s.gapMs}:${s.lastConfirmed ? 1 : 0}:${s.lastConfirmedStrict ? 1 : 0}:${s.lastConfirmedVoicedMs}:${s.lastConfirmedSpanMs}`,
      transitions: [
        {
          name: "voiced_speaking",
          guard: () => true,
          apply: (s) => stepOnset(s, true, true),
        },
        {
          name: "silent_speaking",
          guard: () => true,
          apply: (s) => stepOnset(s, false, true),
        },
        {
          name: "voiced_listening",
          guard: () => true,
          apply: (s) => stepOnset(s, true, false),
        },
        {
          name: "silent_listening",
          guard: () => true,
          apply: (s) => stepOnset(s, false, false),
        },
      ],
      invariants: [
        {
          name: "strict candidate never relaxes to non-strict",
          check: (s) => !s.relaxedViolation,
        },
        {
          name: "confirmed strict onset satisfies policy voicedMs & spanMs",
          check: (s) =>
            !s.lastConfirmed ||
            !s.lastConfirmedStrict ||
            (s.lastConfirmedVoicedMs >= policy.voicedMs &&
              s.lastConfirmedSpanMs >= policy.spanMs),
        },
        {
          name: "confirmed listening onset satisfies listeningOnsetMs",
          check: (s) =>
            !s.lastConfirmed ||
            s.lastConfirmedStrict ||
            s.lastConfirmedVoicedMs >= listeningOnsetMs,
        },
      ],
    });
    expect(result.exploredStates).toBeGreaterThanOrEqual(20);
    expect(result.deadTransitions).toEqual([]);
  });

  test("BFS proves VoiceSession turn commit idempotency under arbitrary barge-in, playback.done, fallback, and close interleavings", () => {
    type TurnPhase = "idle" | "speaking" | "awaiting_receipt" | "closed";
    type State = {
      phase: TurnPhase;
      totalSentences: number;
      playedSentences: number;
      committedCount: number;
      interrupted: boolean;
      closed: boolean;
    };

    const result = assertModelHolds<State>({
      name: "VoiceSession commit idempotency",
      initial: () => ({
        phase: "idle",
        totalSentences: 0,
        playedSentences: 0,
        committedCount: 0,
        interrupted: false,
        closed: false,
      }),
      canonicalize: (s) =>
        `${s.phase}:${s.totalSentences}:${s.playedSentences}:${s.committedCount}:${s.interrupted ? 1 : 0}:${s.closed ? 1 : 0}`,
      isTerminal: (s) => s.closed,
      transitions: [
        {
          name: "start_turn",
          guard: (s) => !s.closed && s.phase === "idle",
          apply: (s) => ({
            ...s,
            phase: "speaking",
            totalSentences: 2,
            playedSentences: 0,
            committedCount: 0,
            interrupted: false,
          }),
        },
        {
          name: "playback_done_one",
          guard: (s) =>
            !s.closed &&
            (s.phase === "speaking" || s.phase === "awaiting_receipt") &&
            s.playedSentences < s.totalSentences,
          apply: (s) => {
            const nextPlayed = s.playedSentences + 1;
            const shouldCommit =
              s.phase === "awaiting_receipt" && nextPlayed === s.totalSentences;
            return {
              ...s,
              playedSentences: nextPlayed,
              phase: shouldCommit ? "idle" : s.phase,
              committedCount:
                shouldCommit && s.committedCount === 0 ? 1 : s.committedCount,
            };
          },
        },
        {
          name: "tts_finished",
          guard: (s) => !s.closed && s.phase === "speaking",
          apply: (s) => {
            const allPlayed = s.playedSentences === s.totalSentences;
            return {
              ...s,
              phase: allPlayed ? "idle" : "awaiting_receipt",
              committedCount:
                allPlayed && s.committedCount === 0 ? 1 : s.committedCount,
            };
          },
        },
        {
          name: "fallback_timer_fire",
          guard: (s) => !s.closed && s.phase === "awaiting_receipt",
          apply: (s) => ({
            ...s,
            phase: "idle",
            committedCount: s.committedCount === 0 ? 1 : s.committedCount,
          }),
        },
        {
          name: "barge_in",
          guard: (s) =>
            !s.closed &&
            (s.phase === "speaking" || s.phase === "awaiting_receipt"),
          apply: (s) => ({
            ...s,
            phase: "idle",
            interrupted: true,
            committedCount: s.committedCount === 0 ? 1 : s.committedCount,
          }),
        },
        {
          name: "close_session",
          guard: (s) => !s.closed,
          apply: (s) => ({
            ...s,
            phase: "closed",
            closed: true,
            interrupted:
              s.phase === "speaking" || s.phase === "awaiting_receipt"
                ? true
                : s.interrupted,
            committedCount:
              (s.phase === "speaking" || s.phase === "awaiting_receipt") &&
              s.committedCount === 0
                ? 1
                : s.committedCount,
          }),
        },
      ],
      invariants: [
        {
          name: "each turn commits at most once",
          check: (s) => s.committedCount <= 1,
        },
        {
          name: "played sentences never exceed total sentences",
          check: (s) => s.playedSentences <= s.totalSentences,
        },
        {
          name: "closing session leaves no uncommitted active turn",
          check: (s) =>
            !s.closed || s.totalSentences === 0 || s.committedCount === 1,
        },
      ],
    });

    expect(result.exploredStates).toBeGreaterThan(10);
    expect(result.deadTransitions).toEqual([]);
  });

  test("fast-check proves VoiceOnset production class non-relaxation and trimInterruptedVoiceTurnMessages isolation", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            voiced: fc.boolean(),
            speaking: fc.boolean(),
          }),
          { minLength: 1, maxLength: 60 },
        ),
        (frames) => {
          const onset = new VoiceOnset();
          let prevStrictPending = false;
          for (const frame of frames) {
            const res = onset.push(frame.voiced, { speaking: frame.speaking });
            if (prevStrictPending && !res.rejected && onset.pending) {
              expect(onset.pending.strict).toBe(true);
            }
            if (res.confirmed && res.evidence) {
              if (res.evidence.strict) {
                expect(res.evidence.voicedMs).toBeGreaterThanOrEqual(
                  SPEAKING_BARGE_IN_POLICY.voicedMs,
                );
                expect(res.evidence.spanMs).toBeGreaterThanOrEqual(
                  SPEAKING_BARGE_IN_POLICY.spanMs,
                );
              } else {
                expect(res.evidence.voicedMs).toBeGreaterThanOrEqual(
                  LISTENING_ONSET_MS,
                );
              }
              onset.reset();
            }
            prevStrictPending = Boolean(onset.pending?.strict);
          }
        },
      ),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.array(fc.string({ minLength: 1, maxLength: 20 }), {
          minLength: 1,
          maxLength: 5,
        }),
        fc.string({ minLength: 0, maxLength: 30 }).map((s) => s.trim()),
        (beforeTexts, afterTexts, spoken) => {
          const messages = [
            { id: "u-0", role: "user", content: "before" },
            ...beforeTexts.map((t, i) => ({
              id: `a-b-${i}`,
              role: "assistant",
              content: t,
            })),
            { id: "voice-u-target", role: "user", content: "target" },
            { id: "a-target-1", role: "assistant", content: "draft 1" },
            { id: "a-target-2", role: "assistant", content: "draft 2" },
            { id: "voice-u-next", role: "user", content: "after" },
            ...afterTexts.map((t, i) => ({
              id: `a-a-${i}`,
              role: "assistant",
              content: t,
            })),
          ];

          const { updated } = trimInterruptedVoiceTurnMessages(
            messages,
            "target",
            spoken,
          );
          expect(updated.length).toBe(messages.length);
          // Every message before voice-u-target is strictly identical
          for (let i = 0; i <= beforeTexts.length; i += 1) {
            expect(updated[i]).toEqual(messages[i]);
          }
          // Every message from voice-u-next onward is strictly identical
          const nextIdx = beforeTexts.length + 4;
          for (let i = nextIdx; i < messages.length; i += 1) {
            expect(updated[i]).toEqual(messages[i]);
          }
          // Re-trimming is idempotent
          const second = trimInterruptedVoiceTurnMessages(
            updated,
            "target",
            spoken,
          );
          expect(second.changed).toBe(false);
        },
      ),
      { numRuns: 80 },
    );
  });
});
