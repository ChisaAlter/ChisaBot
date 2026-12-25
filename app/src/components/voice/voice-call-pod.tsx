import {
  IconArrowsMaximize,
  IconHandStop,
  IconMicrophone,
  IconMicrophoneOff,
  IconPhoneCall,
  IconPhoneOff,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { VoiceCallState } from "../../../../shared/voice-call";
import {
  formatVoiceDuration,
  voiceStateDotClass,
  voiceStateLabelKey,
} from "./voice-call-labels";

export type PodLiftInput = {
  pod: { width: number; height: number };
  composer: {
    left: number;
    right: number;
    top: number;
    bottom: number;
    width: number;
    height: number;
  } | null;
  viewport: { width: number; height: number };
  margin?: number;
  gap?: number;
};

/**
 * 窄窗下浮舱默认的右下角位置会压住输入框与发送键：与输入框相交时抬到输入框上方，
 * 宽窗（输入框居中、浮舱在右侧面板上方）保持贴底。
 */
export function computePodLift({
  pod,
  composer,
  viewport,
  margin = 16,
  gap = 12,
}: PodLiftInput): number {
  if (!composer || composer.width <= 0 || composer.height <= 0) return 0;
  if (pod.width <= 0 || pod.height <= 0) return 0;
  const baseLeft = viewport.width - margin - pod.width;
  const baseRight = viewport.width - margin;
  const baseBottom = viewport.height - margin;
  const baseTop = baseBottom - pod.height;
  const overlaps =
    baseLeft < composer.right &&
    baseRight > composer.left &&
    baseTop < composer.bottom &&
    baseBottom > composer.top;
  if (!overlaps) return 0;
  const lift = Math.round(viewport.height - composer.top + gap);
  return Math.min(
    Math.max(0, lift),
    Math.max(0, viewport.height - pod.height - margin),
  );
}

export type VoiceCallPodProps = {
  state: VoiceCallState;
  muted: boolean;
  durationSeconds: number;
  botName?: string;
  canInterrupt: boolean;
  isLive: boolean;
  onToggleMute: () => void;
  onInterrupt: () => void;
  onExpand: () => void;
  onHangUp: () => void;
  onReconnect: () => void;
};

/**
 * 非阻塞语音浮舱：通话最小化后停在右下角，不遮罩、不抢焦点，聊天 / 文件 / 终端照常可交互。
 * 保留状态、时长、静音、打断、展开与挂断；展开回到完整通话面板。
 */
export function VoiceCallPod({
  state,
  muted,
  durationSeconds,
  botName,
  canInterrupt,
  isLive,
  onToggleMute,
  onInterrupt,
  onExpand,
  onHangUp,
  onReconnect,
}: VoiceCallPodProps) {
  const t = useT();
  const podRef = useRef<HTMLElement | null>(null);
  const [lifted, setLifted] = useState(0);

  useEffect(() => {
    const measure = () => {
      const pod = podRef.current;
      if (!pod) return;
      const rect = pod.getBoundingClientRect();
      const composer = document.querySelector(".glass-composer");
      const composerRect = composer?.getBoundingClientRect() ?? null;
      setLifted(
        computePodLift({
          pod: { width: rect.width, height: rect.height },
          composer: composerRect
            ? {
                left: composerRect.left,
                right: composerRect.right,
                top: composerRect.top,
                bottom: composerRect.bottom,
                width: composerRect.width,
                height: composerRect.height,
              }
            : null,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        }),
      );
    };
    measure();
    const composer = document.querySelector(".glass-composer");
    const observer =
      typeof ResizeObserver !== "undefined" && composer
        ? new ResizeObserver(measure)
        : null;
    if (observer && composer) observer.observe(composer);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, []);

  return (
    <section
      aria-label={t("voice.pod.aria")}
      className="fixed right-4 bottom-4 z-island flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-border bg-popover/95 py-1.5 pr-2 pl-3 text-sm text-popover-foreground shadow-lg"
      data-surface="elevated"
      data-testid="voice-call-pod"
      ref={podRef}
      style={lifted > 0 ? { bottom: lifted } : undefined}
    >
      <span
        aria-hidden
        className={cn(
          "size-2 shrink-0 rounded-full transition-colors duration-200",
          voiceStateDotClass(state),
        )}
      />
      <span className="flex min-w-0 flex-col leading-tight">
        <span className="max-w-[10rem] truncate text-xs font-medium">
          {botName
            ? t("voice.pod.withBot", { name: botName })
            : t("voice.pod.title")}
        </span>
        <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <span aria-atomic="true" aria-live="polite" role="status">
            {t(voiceStateLabelKey(state))}
          </span>
          {isLive ? (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {formatVoiceDuration(durationSeconds)}
              </span>
            </>
          ) : null}
        </span>
      </span>
      <div className="ml-1 flex items-center gap-1">
        <Button
          aria-label={muted ? t("voice.pod.unmute") : t("voice.pod.mute")}
          aria-pressed={muted}
          disabled={!isLive}
          onClick={onToggleMute}
          size="icon-sm"
          type="button"
          variant={muted ? "secondary" : "ghost"}
        >
          {muted ? (
            <IconMicrophoneOff
              aria-hidden
              className="size-4 text-destructive"
            />
          ) : (
            <IconMicrophone aria-hidden className="size-4" />
          )}
        </Button>
        <Button
          aria-label={t("voice.pod.interrupt")}
          disabled={!canInterrupt}
          onClick={onInterrupt}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <IconHandStop aria-hidden className="size-4" />
        </Button>
        <Button
          aria-label={t("voice.pod.expand")}
          onClick={onExpand}
          size="icon-sm"
          type="button"
          variant="ghost"
        >
          <IconArrowsMaximize aria-hidden className="size-4" />
        </Button>
        {isLive ? (
          <Button
            aria-label={t("voice.pod.hangUp")}
            onClick={onHangUp}
            size="icon-sm"
            type="button"
            variant="destructive"
          >
            <IconPhoneOff aria-hidden className="size-4" />
          </Button>
        ) : (
          <Button
            aria-label={t("voice.pod.reconnect")}
            onClick={onReconnect}
            size="icon-sm"
            type="button"
            variant="default"
          >
            <IconPhoneCall aria-hidden className="size-4" />
          </Button>
        )}
      </div>
    </section>
  );
}
