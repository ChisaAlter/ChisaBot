import { lazyDialog } from "@/components/ui/lazy-dialog";

export const VoiceCallSheet = lazyDialog(() =>
  import("@/components/voice/voice-call-sheet").then((m) => m.VoiceCallSheet),
);
