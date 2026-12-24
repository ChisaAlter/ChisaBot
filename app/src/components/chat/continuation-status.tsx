import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { continuationLabel } from "@/lib/chat/continuation";
import { t, useT } from "@/lib/i18n";
import type { ContinuationView } from "../../../../shared/confirmations";

/** Occupies the card's existing status/action slot; retry only reopens unadmitted work. */
export function ContinuationStatus({
  value,
  onRetry,
}: {
  value: ContinuationView;
  onRetry?: () => Promise<unknown>;
}) {
  useT();
  const retry = useAsyncAction(async () => onRetry?.(), {
    errorToast: (error) => error.message,
  });
  return (
    <span
      className="inline-flex shrink-0 items-center"
      data-continuation={value.state}
    >
      {value.state === "failed" && value.retryable && onRetry ? (
        <Button
          feedback={{
            pending: t("continuation.submitting"),
            success: t("continuation.submitted"),
            error: t("continuation.submitFailed"),
          }}
          onClick={() => void retry.run()}
          size="sm"
          state={retry.state}
          variant="outline"
        >
          {t("continuation.continue")}
        </Button>
      ) : (
        <span
          className={
            value.state === "failed"
              ? "text-xs leading-5 text-[var(--sem-danger)]"
              : "text-xs leading-5 text-[var(--ink-3)]"
          }
          role="status"
        >
          {continuationLabel(value)}
        </span>
      )}
    </span>
  );
}
