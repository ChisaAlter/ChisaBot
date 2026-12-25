import {
  IconArrowsMinimize,
  IconHandStop,
  IconMicrophone,
  IconMicrophoneOff,
  IconPhoneCall,
  IconPhoneOff,
  IconTool,
  IconWaveSine,
} from "@tabler/icons-react";
import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import AgentOrb from "@/components/agents/orb/agent-orb";
import type { AIState } from "@/components/agents/orb/ai-core";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  ContentEnter,
  SmoothCollapse,
} from "@/components/ui/motion-primitives";
import { useExternalConnection } from "@/hooks";
import { useVoiceCall } from "@/hooks/use-voice-call";
import { useT } from "@/lib/i18n";
import { useRetainedValue } from "@/lib/motion";
import { cn } from "@/lib/utils";
import type { VoiceCallState } from "../../../../shared/voice-call";
import {
  formatVoiceDuration,
  voiceAecLabelKey,
  voiceStateLabelKey,
} from "./voice-call-labels";
import { VoiceCallPod } from "./voice-call-pod";

function mapCallStateToOrbState(state: VoiceCallState): AIState {
  switch (state) {
    case "listening":
      return "listening";
    case "connecting":
    case "thinking":
      return "thinking";
    case "speaking":
      return "streaming";
    case "error":
      return "error";
    default:
      return "idle";
  }
}

export type VoiceCallSheetProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botId: string;
  botName?: string;
  channelId?: string;
  onCallEnded?: () => void;
};

/**
 * 沉浸式双向实时语音通话浮层：
 * - 真正激活 `AgentOrb` 的实时 `amplitude` 声波共振与状态动效；
 * - 实时滚动展示用户与机器人字幕，并明确标识工具调用与被打断未播完草稿；
 * - 提供静音、随时手动打断与挂断控制；
 * - 可最小化为右下角非阻塞浮舱（`VoiceCallPod`），通话继续时聊天 / 文件 / 终端照常可交互。
 */
export function VoiceCallSheet({
  open,
  onOpenChange,
  botId,
  botName,
  channelId,
  onCallEnded,
}: VoiceCallSheetProps) {
  const t = useT();
  const [minimized, setMinimized] = useState(false);
  const call = useVoiceCall({
    botId,
    ...(channelId ? { channelId } : {}),
    ...(onCallEnded ? { onCallEnded } : {}),
  });

  // 打开浮层自动发起通话，关闭浮层自动挂断并释放麦克风与 WebSocket。
  useExternalConnection(open ? `${botId}\0${channelId ?? ""}` : false, () => {
    void call.start();
    return () => {
      call.hangUp();
    };
  });

  useEffect(() => {
    if (!open) setMinimized(false);
  }, [open]);

  const handleOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (!nextOpen) {
        setMinimized(false);
        call.hangUp();
      }
      onOpenChange(nextOpen);
    },
    [call, onOpenChange],
  );

  const orbState = mapCallStateToOrbState(call.state);
  const canInterrupt = call.state === "thinking" || call.state === "speaking";
  const isLive =
    call.state === "connecting" ||
    call.state === "listening" ||
    call.state === "thinking" ||
    call.state === "speaking";
  const shownError = useRetainedValue(call.error || null);

  if (open && minimized) {
    // 浮舱挂在 body 上，脱离聊天区的 isolate 堆叠上下文，避免被右侧面板盖住。
    return createPortal(
      <VoiceCallPod
        botName={botName}
        canInterrupt={canInterrupt}
        durationSeconds={call.durationSeconds}
        isLive={isLive}
        muted={call.muted}
        onExpand={() => setMinimized(false)}
        onHangUp={() => handleOpenChange(false)}
        onInterrupt={call.interrupt}
        onReconnect={() => void call.start()}
        onToggleMute={call.toggleMute}
        state={call.state}
      />,
      document.body,
    );
  }

  return (
    <Dialog onOpenChange={handleOpenChange} open={open}>
      <DialogContent
        className="max-w-md gap-5 border-border/70 p-4 sm:p-6"
        data-testid="voice-call-sheet"
      >
        <DialogHeader className="gap-1">
          <div className="flex items-center justify-between gap-2">
            <DialogTitle className="flex items-center gap-2 text-base font-semibold">
              <IconWaveSine className="size-4 text-primary" />
              <span>
                {botName
                  ? t("voice.sheet.titleWithBot", { name: botName })
                  : t("voice.sheet.title")}
              </span>
            </DialogTitle>
            <Button
              aria-label={t("voice.sheet.minimizeAria")}
              className="shrink-0"
              onClick={() => setMinimized(true)}
              size="icon-sm"
              type="button"
              variant="ghost"
            >
              <IconArrowsMinimize aria-hidden className="size-4" />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span
              aria-atomic="true"
              aria-live="polite"
              className="inline-flex items-center gap-1 rounded-full bg-muted/70 px-2 py-0.5 font-medium text-foreground/80"
              role="status"
            >
              <span
                aria-hidden="true"
                className={cn(
                  "size-1.5 rounded-full transition-colors duration-200",
                  call.state === "listening" && "bg-emerald-500",
                  call.state === "speaking" && "bg-sky-500",
                  (call.state === "thinking" || call.state === "connecting") &&
                    "bg-amber-500",
                  call.state === "error" && "bg-destructive",
                  call.state === "idle" && "bg-muted-foreground/50",
                )}
              />
              {t(voiceStateLabelKey(call.state))}
            </span>
            <span className="rounded-full bg-muted/50 px-2 py-0.5">
              {t(voiceAecLabelKey(call.audioProcessing))}
            </span>
            {isLive ? (
              <span className="tabular-nums">
                {formatVoiceDuration(call.durationSeconds)}
              </span>
            ) : null}
          </div>
        </DialogHeader>

        {/* 核心视觉：AgentOrb 声波共振舞台 */}
        <div className="flex flex-col items-center justify-center gap-3 py-3">
          <div className="relative flex items-center justify-center">
            <AgentOrb
              active={isLive}
              amplitude={call.amplitude}
              size="172px"
              state={orbState}
            />
          </div>

          <ContentEnter
            key={
              call.activeToolName
                ? `tool:${call.activeToolName}`
                : call.statusDetail
                  ? `detail:${call.statusDetail}`
                  : `hint:${call.state}`
            }
          >
            {call.activeToolName ? (
              <div
                className="inline-flex items-center gap-1.5 rounded-full border border-border/60 bg-muted/60 px-3 py-1 text-xs text-foreground/85"
                role="status"
              >
                <IconTool className="size-3.5 text-amber-500 motion-safe:animate-pulse" />
                <span>
                  {t("voice.sheet.tool", { name: call.activeToolName })}
                </span>
              </div>
            ) : call.statusDetail ? (
              <p
                className="text-center text-xs text-muted-foreground"
                role="status"
              >
                {call.statusDetail}
              </p>
            ) : (
              <p className="text-center text-xs text-muted-foreground">
                {call.state === "speaking"
                  ? t("voice.sheet.hintSpeaking")
                  : call.state === "listening"
                    ? t("voice.sheet.hintListening")
                    : t("voice.sheet.hintReady")}
              </p>
            )}
          </ContentEnter>
        </div>

        {/* 实时字幕流 */}
        <div
          aria-live="polite"
          className="flex max-h-48 min-h-24 flex-col gap-2 overflow-y-auto rounded-lg border border-border/50 bg-background/50 p-3 text-xs"
          data-testid="voice-call-subtitles"
        >
          {call.subtitles.length === 0 ? (
            <p className="my-auto text-center text-muted-foreground">
              {t("voice.sheet.subtitlesEmpty")}
            </p>
          ) : (
            call.subtitles.map((entry) => (
              <div
                className={cn(
                  "list-enter flex flex-col gap-0.5",
                  entry.role === "user" ? "items-end" : "items-start",
                )}
                key={entry.id}
              >
                <span className="text-[10px] text-muted-foreground">
                  {entry.role === "user"
                    ? t("voice.sheet.you")
                    : (botName ?? t("voice.sheet.bot"))}
                  {entry.interrupted
                    ? ` · ${t("voice.sheet.interrupted")}`
                    : ""}
                </span>
                <div
                  className={cn(
                    "max-w-[90%] rounded-lg px-2.5 py-1.5 leading-relaxed",
                    entry.role === "user"
                      ? "bg-primary/12 text-foreground"
                      : "bg-muted/80 text-foreground",
                  )}
                >
                  <span>{entry.text}</span>
                  {entry.draftText ? (
                    <span className="mt-1 block border-t border-border/40 pt-1 text-[11px] text-muted-foreground line-through">
                      {t("voice.sheet.draft", { text: entry.draftText })}
                    </span>
                  ) : null}
                </div>
              </div>
            ))
          )}
        </div>

        <SmoothCollapse open={Boolean(call.error)} unmountOnExit>
          {shownError ? (
            <div
              className="break-words rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive [overflow-wrap:anywhere]"
              role={call.error ? "alert" : undefined}
            >
              {shownError}
            </div>
          ) : null}
        </SmoothCollapse>

        {/* 底部控制栏 */}
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1 sm:gap-3">
          <Button
            aria-label={
              call.muted
                ? t("voice.sheet.unmuteAria")
                : t("voice.sheet.muteAria")
            }
            aria-pressed={call.muted}
            disabled={!isLive}
            onClick={call.toggleMute}
            size="sm"
            type="button"
            variant={call.muted ? "secondary" : "outline"}
          >
            {call.muted ? (
              <IconMicrophoneOff
                aria-hidden="true"
                className="size-4 text-destructive"
              />
            ) : (
              <IconMicrophone aria-hidden="true" className="size-4" />
            )}
            <span>
              {call.muted ? t("voice.sheet.muted") : t("voice.sheet.mute")}
            </span>
          </Button>

          <Button
            aria-label={t("voice.sheet.interruptAria")}
            disabled={!canInterrupt}
            onClick={call.interrupt}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconHandStop className="size-4" />
            <span>{t("voice.sheet.interrupt")}</span>
          </Button>

          {isLive ? (
            <Button
              aria-label={t("voice.sheet.hangUpAria")}
              onClick={() => handleOpenChange(false)}
              size="sm"
              type="button"
              variant="destructive"
            >
              <IconPhoneOff className="size-4" />
              <span>{t("voice.sheet.hangUp")}</span>
            </Button>
          ) : (
            <Button
              aria-label={t("voice.sheet.reconnectAria")}
              onClick={() => void call.start()}
              size="sm"
              type="button"
              variant="default"
            >
              <IconPhoneCall className="size-4" />
              <span>{t("voice.sheet.reconnect")}</span>
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
