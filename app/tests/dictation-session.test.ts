import {
  afterEach,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { MAX_DICTATION_SECONDS } from "../../shared/dictation";
import type { Recording } from "../src/lib/dictation/recording";
import {
  DICTATION_NOTICE_LIMIT_REACHED,
  type DictationIntent,
  DictationSession,
} from "../src/lib/dictation/session";

function makeRecording(): Recording {
  return {
    finish: async () => new Blob(["audio"], { type: "audio/webm" }),
    cancel: () => {},
  };
}

async function flush() {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

function setup(transcribe: () => Promise<string> = async () => "hello") {
  const transcripts: Array<{ text: string; intent: DictationIntent }> = [];
  const session = new DictationSession({
    record: async () => makeRecording(),
    transcribe,
    onTranscript: (text, intent) => transcripts.push({ text, intent }),
  });
  return { session, transcripts };
}

describe("DictationSession — non-user-initiated stops announce themselves", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  test("hitting the recording limit transcribes as a draft and leaves a persistent notice", async () => {
    const { session, transcripts } = setup();
    await session.start();
    expect(session.getSnapshot().phase).toBe("recording");

    jest.advanceTimersByTime((MAX_DICTATION_SECONDS + 1) * 1000);
    await flush();

    expect(transcripts).toEqual([{ text: "hello", intent: "draft" }]);
    const state = session.getSnapshot();
    expect(state.phase).toBe("idle");
    expect(state.notice).toBe(DICTATION_NOTICE_LIMIT_REACHED);
  });

  test("a user-initiated stop leaves no notice", async () => {
    const { session, transcripts } = setup();
    await session.start();
    jest.advanceTimersByTime(2_000);
    await session.finish("draft");
    await flush();

    expect(transcripts).toEqual([{ text: "hello", intent: "draft" }]);
    expect(session.getSnapshot().notice).toBeUndefined();
  });

  test("dismissing the notice clears it; starting a new recording also clears it", async () => {
    const { session } = setup();
    await session.start();
    jest.advanceTimersByTime((MAX_DICTATION_SECONDS + 1) * 1000);
    await flush();
    expect(session.getSnapshot().notice).toBe(DICTATION_NOTICE_LIMIT_REACHED);

    session.dismissNotice();
    expect(session.getSnapshot().notice).toBeUndefined();

    await session.start();
    jest.advanceTimersByTime((MAX_DICTATION_SECONDS + 1) * 1000);
    await flush();
    expect(session.getSnapshot().notice).toBe(DICTATION_NOTICE_LIMIT_REACHED);
    await session.start();
    expect(session.getSnapshot().notice).toBeUndefined();
    session.cancel();
  });

  test("the notice survives a failed transcription after an automatic stop", async () => {
    const { session, transcripts } = setup(async () => {
      throw new Error("transcribe failed");
    });
    await session.start();
    jest.advanceTimersByTime((MAX_DICTATION_SECONDS + 1) * 1000);
    await flush();

    expect(transcripts).toEqual([]);
    const state = session.getSnapshot();
    expect(state.phase).toBe("error");
    expect(state.error).toBe("transcribe failed");
    expect(state.notice).toBe(DICTATION_NOTICE_LIMIT_REACHED);
    session.cancel();
  });
});
