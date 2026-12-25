import type { MessageKey } from "@/lib/i18n";
import type {
  VoiceAudioProcessing,
  VoiceCallState,
} from "../../../../shared/voice-call";

export function formatVoiceDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function voiceStateLabelKey(state: VoiceCallState): MessageKey {
  switch (state) {
    case "connecting":
      return "voice.sheet.state.connecting";
    case "listening":
      return "voice.sheet.state.listening";
    case "thinking":
      return "voice.sheet.state.thinking";
    case "speaking":
      return "voice.sheet.state.speaking";
    case "error":
      return "voice.sheet.state.error";
    default:
      return "voice.sheet.state.idle";
  }
}

export function voiceAecLabelKey(mode: VoiceAudioProcessing): MessageKey {
  switch (mode) {
    case "native-aec3-v1":
      return "voice.sheet.aec.native";
    case "web-aec-v1":
      return "voice.sheet.aec.web";
    default:
      return "voice.sheet.aec.half";
  }
}

export function voiceStateDotClass(state: VoiceCallState): string {
  switch (state) {
    case "listening":
      return "bg-emerald-500";
    case "speaking":
      return "bg-sky-500";
    case "thinking":
    case "connecting":
      return "bg-amber-500";
    case "error":
      return "bg-destructive";
    default:
      return "bg-muted-foreground/50";
  }
}
