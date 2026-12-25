import {
  IconArrowsMaximize,
  IconHandStop,
  IconMicrophone,
  IconMicrophoneOff,
  IconPhoneCall,
  IconPhoneOff,
} from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { VoiceCallState } from "../../../../shared/voice-call";
import {
  formatVoiceDuration,
  voiceStateDotClass,
  voiceStateLabelKey,
} from "./voice-call-labels";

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
  return (
    <section
      aria-label={t("voice.pod.aria")}
      className="fixed right-4 bottom-4 z-island flex max-w-[calc(100vw-2rem)] items-center gap-2 rounded-full border border-border bg-popover/95 py-1.5 pr-2 pl-3 text-sm text-popover-foreground shadow-lg"
      data-surface="elevated"
      data-testid="voice-call-pod"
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
        <span
          aria-atomic="true"
          aria-live="polite"
          className="text-[11px] text-muted-foreground"
          role="status"
        >
          {t(voiceStateLabelKey(state))}
          {isLive ? ` · ${formatVoiceDuration(durationSeconds)}` : ""}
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
