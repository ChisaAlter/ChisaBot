import { IconPhoneCall } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { memo } from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { voiceStatusQueryOptions } from "@/lib/voice/call-client";

/**
 * 聊天输入框旁的实时语音通话入口按钮：
 * 仅在服务端 ASR 与 TTS 均已就绪时显示，零打扰未配置语音服务的部署。
 * 与重型的 `VoiceCallSheet` 分离，避免聊天首屏静态带入 `AgentOrb` 与通话引擎。
 */
export const VoiceCallTriggerButton = memo(function VoiceCallTriggerButton({
  disabled = false,
  onOpen,
}: {
  disabled?: boolean;
  onOpen: () => void;
}) {
  const t = useT();
  const voiceStatus = useQuery(voiceStatusQueryOptions());
  if (!voiceStatus.data?.ready) {
    return null;
  }

  return (
    <button
      aria-label={t("voice.trigger.aria")}
      className={cn(
        "perm-chip inline-flex items-center gap-1.5 text-foreground/80 transition-colors hover:text-foreground",
        disabled && "pointer-events-none opacity-50",
      )}
      data-testid="voice-call-trigger"
      disabled={disabled}
      onClick={onOpen}
      title={t("voice.trigger.title")}
      type="button"
    >
      <IconPhoneCall className="size-3.5" />
      <span className="perm-chip-label">{t("voice.trigger.label")}</span>
    </button>
  );
});
