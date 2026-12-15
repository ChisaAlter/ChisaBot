import { useIsMobile } from "@/hooks";
import { resolveComposerPlaceholder } from "./composer-helpers";

type UseComposerPlaceholderParams = {
  canQueue: boolean;
  compact: boolean;
  composing: boolean;
  disabled: boolean;
  isBusy: boolean;
};

export function useComposerPlaceholder(params: UseComposerPlaceholderParams) {
  const { canQueue, compact, composing, disabled, isBusy } = params;

  const portrait = useIsMobile();
  const placeholder = resolveComposerPlaceholder({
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
