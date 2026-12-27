import { MAX_DICTATION_SECONDS } from "../../../../shared/dictation";
import { micDeniedMessage, type Recording } from "./recording";

export type DictationState = {
  phase: "idle" | "requesting" | "recording" | "transcribing" | "error";
  seconds: number;
  error?: string;
  canRetry: boolean;
  stream?: MediaStream;
  /**
   * 非用户主动的停止原因（OpenBot #41789 同族）：到达时长上限自动转写。
   * 用户主动按「停止」不收 notice——他知道录音停了；自动停止必须持久告知，
   * 否则用户基于「还在录」的假设继续讲，后面的词全丢而自己不知道。
   * 存 kind 而不是文案：文案归 i18n，由 UI 层翻译。
   */
  notice?: "limit-reached";
};

export type DictationIntent = "draft" | "send";

/** A transcription that failed without saying why; the audio is kept, so 「重试」 sends it again. */
export const DICTATION_TRANSCRIBE_FAILED_MESSAGE =
  "没能把录音转成文字。请点「重试」。";

/** 到达时长上限自动停止的 notice kind，UI 层据此翻译展示。 */
export const DICTATION_NOTICE_LIMIT_REACHED = "limit-reached" as const;

const idle: DictationState = { phase: "idle", seconds: 0, canRetry: false };

/** Owns a single recording, including results arriving after cancellation or navigation. */
export class DictationSession {
  private state = idle;
  private listeners = new Set<() => void>();
  private generation = 0;
  private recording?: Recording;
  private audio?: Blob;
  private abort?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private intent: DictationIntent = "draft";

  constructor(
    private readonly deps: {
      record: (onError: (error: Error) => void) => Promise<Recording>;
      transcribe: (audio: Blob, signal: AbortSignal) => Promise<string>;
      onTranscript: (text: string, intent: DictationIntent) => void;
    },
  ) {}

  getSnapshot = () => this.state;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  private automaticStopNotice?: "limit-reached";

  private update(state: DictationState) {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
  private clearTimer() {
    clearInterval(this.timer);
  }

  cancel = () => {
    this.generation++;
    this.clearTimer();
    this.recording?.cancel();
    this.recording = undefined;
    this.abort?.abort();
    this.audio = undefined;
    this.intent = "draft";
    this.automaticStopNotice = undefined;
    this.update(idle);
  };

  /** 用户读到了提示（或开始下一次录音），清掉持久 notice。 */
  dismissNotice = () => {
    if (!this.state.notice) return;
    this.update({ ...this.state, notice: undefined });
  };

  start = async () => {
    this.cancel();
    const generation = this.generation;
    this.update({ ...idle, phase: "requesting" });
    try {
      const recording = await this.deps.record((error) => {
        if (generation !== this.generation) return;
        this.cancel();
        this.update({ ...idle, phase: "error", error: error.message });
      });
      if (generation !== this.generation) {
        recording.cancel();
        return;
      }
      this.recording = recording;
      this.update({ ...idle, phase: "recording", stream: recording.stream });
      const started = Date.now();
      this.timer = setInterval(() => {
        const seconds = Math.floor((Date.now() - started) / 1000);
        if (seconds !== this.state.seconds)
          this.update({ ...this.state, seconds });
        if (seconds >= MAX_DICTATION_SECONDS) {
          /*
           * 到达上限的停止不是用户的选择：他还在讲。把这次停止标记为自动停止，
           * 转写完成后持久展示 notice——否则录音无声无息停了，他继续讲的内容全部丢失而他以为进了输入框。
           * 仍按 draft 落输入框而不是 send：用户没决定发送，自动停止不能替他做决定。
           */
          this.automaticStopNotice = DICTATION_NOTICE_LIMIT_REACHED;
          void this.finish("draft");
        }
      }, 250);
    } catch (error) {
      if (generation !== this.generation) return;
      this.update({
        ...idle,
        phase: "error",
        error:
          error instanceof Error && error.name === "NotAllowedError"
            ? micDeniedMessage()
            : "没能开始录音，检查一下麦克风再试。",
      });
    }
  };

  finish = async (intent: DictationIntent = "draft") => {
    if (this.state.phase !== "recording" || !this.recording) return;
    this.clearTimer();
    this.intent = intent;
    const generation = this.generation;
    this.update({ ...this.state, phase: "transcribing", stream: undefined });
    try {
      const audio = await this.recording.finish();
      if (generation !== this.generation) return;
      this.recording = undefined;
      this.audio = audio;
      await this.transcribe(generation);
    } catch {
      if (generation !== this.generation) return;
      this.recording?.cancel();
      this.recording = undefined;
      this.update({
        ...idle,
        phase: "error",
        error: "没能录完这一段，请重新录一次。",
      });
    }
  };

  /**
   * Try again after an error. With the audio still held (an upload or server failure) it is sent
   * again; when there is nothing reusable (nothing was heard, or browser recognition came back
   * empty) the only meaningful retry is a new recording, so the microphone is opened again.
   */
  retry = async () => {
    if (this.state.phase !== "error") return;
    if (!this.audio || !this.state.canRetry) {
      await this.start();
      return;
    }
    await this.transcribe(this.generation);
  };

  private async transcribe(generation: number) {
    if (!this.audio) return;
    this.abort = new AbortController();
    this.update({
      ...this.state,
      phase: "transcribing",
      error: undefined,
      canRetry: false,
    });
    try {
      const transcript = await this.deps.transcribe(
        this.audio,
        this.abort.signal,
      );
      if (generation !== this.generation) return;
      this.audio = undefined;
      const intent = this.intent;
      const notice = this.automaticStopNotice;
      this.automaticStopNotice = undefined;
      this.update(notice ? { ...idle, notice } : idle);
      this.deps.onTranscript(transcript, intent);
    } catch (error) {
      if (generation !== this.generation) return;
      const rerecord =
        typeof error === "object" &&
        error !== null &&
        "rerecord" in error &&
        error.rerecord === true;
      if (rerecord) this.audio = undefined;
      const notice = this.automaticStopNotice;
      this.automaticStopNotice = undefined;
      this.update({
        ...this.state,
        phase: "error",
        canRetry: !rerecord,
        error:
          error instanceof Error
            ? error.message
            : DICTATION_TRANSCRIBE_FAILED_MESSAGE,
        ...(notice ? { notice } : {}),
      });
    }
  }
}
