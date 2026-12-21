import { useIsMobile } from "@/hooks";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import { resolveComposerPlaceholder } from "./composer-helpers";
import { busyComposerPlaceholder } from "./submission-policy";

type UseComposerPlaceholderParams = {
  agentName?: string | undefined;
  busySendMode?: BusySendMode;
  canQueue: boolean;
  compact: boolean;
  composing: boolean;
  disabled: boolean;
  isBusy: boolean;
};

export function useComposerPlaceholder(params: UseComposerPlaceholderParams) {
  const {
    agentName,
    busySendMode = "smart",
    canQueue,
    compact,
    composing,
    disabled,
    isBusy,
  } = params;

  const portrait = useIsMobile();
  const placeholder =
    !composing && isBusy && canQueue && !disabled
      ? busyComposerPlaceholder(busySendMode, agentName, { portrait })
      : resolveComposerPlaceholder({
          agentName,
          composing,
          isBusy,
          canQueue,
          disabled,
          compact,
          portrait,
        });

  return {
    placeholder,
  };
}
