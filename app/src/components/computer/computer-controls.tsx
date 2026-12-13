import { Button } from "@/components/ui/button";
import { useExternalConnection } from "@/hooks";
import { controlHandoffHint } from "@/lib/computers/control";
import { useComputerControl } from "@/lib/computers/use-control";

/** The same ownership action appears in chat, the computer sidebar, and the full-size viewer. */
export function ComputerControlButton({
  computerId,
  onTakeControl,
}: {
  computerId: string;
  onTakeControl?: () => void;
}) {
  const { control, busy, problem, change } = useComputerControl(computerId);
  const human = control?.holder === "human";
  const handoffHint = controlHandoffHint(control);
  return (
    <div className="flex flex-col items-start gap-1">
      <Button
        size="sm"
        variant={human ? "default" : "outline"}
        disabled={busy || !control || control.transitioning}
        aria-busy={busy || control?.transitioning}
        onClick={async () => {
          if (await change?.(human ? "release" : "take")) {
            if (!human) onTakeControl?.();
          }
        }}
      >
        {human ? "交还" : "接管控制"}
      </Button>
      {control?.transitioning ? (
        <span className="text-xs text-muted-foreground" role="status">
          {"正在完成当前操作…"}
        </span>
      ) : null}
      {!control?.transitioning && !problem && handoffHint ? (
        <span className="max-w-[min(16rem,100%)] break-words [overflow-wrap:anywhere] text-xs text-muted-foreground">
          {handoffHint}
        </span>
      ) : null}
      {problem ? (
        <span
          className="max-w-[min(16rem,100%)] break-words [overflow-wrap:anywhere] text-xs text-destructive"
          role="alert"
        >
          {problem}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Whether this Bot's computer needs the person right now (a takeover request, a secret, an
 * interrupted step, or the person already holding control). Each new prompt opens the computer
 * pane once; closing it stays a real dismissal.
 */
export function useComputerAttention(
  computerId: string | undefined,
  onOpenChange: (open: boolean) => void,
): boolean {
  const { control } = useComputerControl(computerId ?? "", Boolean(computerId));
  const needsYou = Boolean(
    control &&
      (control.requested ||
        control.holder === "human" ||
        control.request?.status === "interrupted" ||
        control.secretWanted !== undefined),
  );
  const promptKey = needsYou
    ? `${computerId}:${control?.secretWanted ?? control?.request?.id ?? "human"}`
    : null;
  useExternalConnection(promptKey, () => {
    onOpenChange(true);
  });
  return needsYou;
}
