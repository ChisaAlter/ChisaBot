import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { resolveComposerPlaceholder } from "./composer-helpers";

type UseComposerPlaceholderParams = {
  agentName?: string | undefined;
  busySendMode?: BusySendMode;
  canQueue: boolean;
  composing: boolean;
  disabled: boolean;
  isBusy: boolean;
};

export function useComposerPlaceholder(params: UseComposerPlaceholderParams) {
  const {
    agentName,
    busySendMode = "smart",
    canQueue,
    composing,
    disabled,
    isBusy,
  } = params;

  return {
    placeholder: resolveComposerPlaceholder({
      agentName,
      busySendMode,
      canQueue,
      composing,
      disabled,
      isBusy,
    }),
  };
}
