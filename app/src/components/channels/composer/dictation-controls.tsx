import {
  IconArrowUp,
  IconLoader2,
  IconMicrophone,
  IconPlayerStopFilled,
  IconX,
} from "@tabler/icons-react";
import { motion, useReducedMotion } from "motion/react";
import { type ReactNode, useRef } from "react";
import { Button } from "@/components/ui/button";
import { LiveWaveform } from "@/components/ui/live-waveform";
import { useAutoFocus } from "@/hooks";
import { useT } from "@/lib/i18n";
import {
  DURATION_MS,
  EASE_OUT,
  ENTRANCE_SECONDS,
  EXIT_SECONDS,
  usePresenceMount,
} from "@/lib/motion";
import { cn } from "@/lib/utils";
import type { useDictation } from "./use-dictation";

type Dictation = ReturnType<typeof useDictation>;

export function DictationButton({
  dictation,
  disabled,
}: {
  dictation: Dictation;
  disabled: boolean;
}) {
  const t = useT();
  if (!dictation.available) return null;
  return (
    <Button
      aria-label={t("chat.composer.voiceInput")}
      title={
        dictation.supported
          ? t("chat.composer.voiceInput")
          : t("chat.composer.voiceInputUnsupported")
      }
      className="glass-composer-icon shrink-0"
      disabled={disabled || !dictation.supported || dictation.busy}
      onClick={() => void dictation.session.start()}
      size="icon"
      type="button"
      variant="ghost"
    >
      <IconMicrophone className="size-4" />
    </Button>
  );
}

/**
 * 语音输入承载面：
 * - 内容主干挂语义类 `.composer-surface-body` 配合 `[data-sized]` 定高拉伸链；
 * - 录音控制层改为 `<motion.section>`，彻底隔离 `styles.css` 中 `form > div > div > div`
 *   定高通配规则，避免横排波形与按钮被强行折成竖排；
 * - 报错态切回常规流撑开最小可读高度，避免在 48px 单行胶囊里截断报错文案。
 */
export function DictationSurface({
  dictation,
  canSend,
  children,
  className,
}: {
  dictation: Dictation;
  canSend: boolean;
  children: ReactNode;
  className?: string;
}) {
  const controlsPresence = usePresenceMount(dictation.busy, DURATION_MS.exit);
  const errorFlow = dictation.busy && dictation.state.phase === "error";
  return (
    <div className={cn("composer-surface-shell flex min-h-0 flex-1 flex-col min-w-0", className)}>
      <div className="relative flex min-h-0 flex-1 flex-col min-w-0">
        <div
          aria-hidden={dictation.busy || undefined}
          inert={dictation.busy}
          className={cn(
            "composer-surface-body flex min-h-0 flex-1 flex-col min-w-0 transition-[opacity,transform] duration-200 ease-out motion-reduce:transform-none motion-reduce:transition-none",
            errorFlow
              ? "pointer-events-none h-0 min-h-0 flex-none overflow-hidden opacity-0"
              : dictation.busy
                ? "pointer-events-none -translate-y-1 opacity-0"
                : "opacity-100",
          )}
        >
          {children}
        </div>
        {controlsPresence.mounted && (
          <RecordingControls
            canSend={canSend}
            dictation={dictation}
            errorFlow={errorFlow}
            leaving={!dictation.busy}
          />
        )}
      </div>
    </div>
  );
}

function RecordingControls({
  dictation,
  canSend,
  errorFlow = false,
  leaving = false,
}: {
  dictation: Dictation;
  canSend: boolean;
  errorFlow?: boolean;
  leaving?: boolean;
}) {
  const t = useT();
  const { state, session } = dictation;
  const reduceMotion = useReducedMotion();
  const cancel = useRef<HTMLButtonElement>(null);
  useAutoFocus(cancel, !leaving);
  const recording = state.phase === "recording";
  const transcribing = state.phase === "transcribing";
  const transition = {
    duration: reduceMotion ? 0 : ENTRANCE_SECONDS,
    ease: EASE_OUT,
  };
  const arrive = { opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : 3 };
  const time = `${Math.floor(state.seconds / 60)}:${String(state.seconds % 60).padStart(2, "0")}`;
  return (
    <motion.section
      aria-hidden={leaving || undefined}
      aria-label={t("chat.composer.dictation.controlsAria")}
      inert={leaving}
      initial={{ opacity: reduceMotion ? 1 : 0, y: reduceMotion ? 0 : 4 }}
      animate={
        leaving
          ? { opacity: 0, y: reduceMotion ? 0 : 4 }
          : { opacity: 1, y: 0 }
      }
      transition={{
        duration: reduceMotion
          ? 0
          : leaving
            ? EXIT_SECONDS
            : ENTRANCE_SECONDS,
        ease: EASE_OUT,
      }}
      className={cn(
        "dictation-controls flex min-w-0 items-center gap-3",
        errorFlow ? "relative min-h-[44px] py-1" : "absolute inset-0",
        leaving && "pointer-events-none",
      )}
    >
      <Button
        ref={cancel}
        aria-label={t("chat.composer.dictation.cancel")}
        title={t("chat.composer.dictation.cancel")}
        size="icon"
        type="button"
        variant="ghost"
        className="glass-composer-icon size-8 shrink-0 rounded-full"
        onClick={session.cancel}
      >
        <IconX className="size-4" />
      </Button>
      <motion.div
        key={
          state.phase === "error" || state.phase === "requesting"
            ? state.phase
            : "waveform"
        }
        initial={arrive}
        animate={{ opacity: 1, y: 0 }}
        transition={transition}
        className={cn(
          "min-w-0 flex-1",
          errorFlow ? "leading-snug" : "max-h-full overflow-y-auto",
        )}
      >
        {state.phase === "error" ? (
          <p className="text-sm text-[var(--sem-danger)]" role="alert">
            {state.error}
          </p>
        ) : state.phase === "requesting" ? (
          <p className="text-sm text-[var(--ink-3)]" role="status">
            {t("chat.composer.dictation.waiting")}
          </p>
        ) : (
          <div className="flex min-w-0 items-center gap-3">
            <span className="sr-only" role="status">
              {transcribing ? t("chat.composer.dictation.transcribing") : t("chat.composer.dictation.listening")}
            </span>
            <LiveWaveform
              stream={state.stream}
              processing={transcribing}
              height={28}
              className="flex-1 text-foreground"
            />
            <span
              role="timer"
              aria-label={t("chat.composer.dictation.durationAria")}
              className="shrink-0 text-xs text-[var(--ink-3)] tabular-nums"
            >
              {time}
            </span>
          </div>
        )}
      </motion.div>
      <motion.div
        key={state.phase === "error" ? "recovery" : "actions"}
        initial={arrive}
        animate={{ opacity: 1, y: 0 }}
        transition={transition}
        className="shrink-0"
      >
        {state.phase === "error" ? (
          <Button
            className="rounded-full border border-[var(--line-strong)] bg-[var(--control-bg)] px-3 text-xs text-[var(--ink-1)]"
            size="sm"
            type="button"
            variant="ghost"
            onClick={() =>
              void (state.canRetry ? session.retry() : session.start())
            }
          >
            {state.canRetry ? t("chat.composer.dictation.retry") : t("chat.composer.dictation.recordAgain")}
          </Button>
        ) : (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              aria-label={t("chat.composer.dictation.stopToText")}
              title={t("chat.composer.dictation.stopToTextTitle")}
              disabled={!recording}
              size="icon"
              type="button"
              variant="ghost"
              className="glass-composer-icon size-8 rounded-full"
              onClick={() => void session.finish("draft")}
            >
              <IconPlayerStopFilled className="size-3.5" />
            </Button>
            <Button
              aria-label={t("chat.composer.dictation.transcribeAndSend")}
              title={t("chat.composer.dictation.transcribeAndSend")}
              disabled={!recording || !canSend}
              size="icon"
              type="button"
              className="glass-composer-send shrink-0"
              onClick={() => void session.finish("send")}
            >
              <motion.span
                key={transcribing ? "transcribing" : "send"}
                initial={{
                  opacity: reduceMotion ? 1 : 0,
                  scale: reduceMotion ? 1 : 0.85,
                }}
                animate={{ opacity: 1, scale: 1 }}
                transition={transition}
                className="flex"
              >
                {transcribing ? (
                  <IconLoader2
                    aria-hidden="true"
                    className="size-4 motion-safe:animate-spin"
                  />
                ) : (
                  <IconArrowUp className="size-4" />
                )}
              </motion.span>
            </Button>
          </div>
        )}
      </motion.div>
    </motion.section>
  );
}
