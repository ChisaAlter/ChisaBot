import { Skeleton } from "@/components/ui/skeleton";
import { t, useT } from "@/lib/i18n";

/**
 * The shape of a conversation, while it is still being fetched. Shaped like what is coming rather
 * than like a loading widget, on the same line pitch so the column does not jump when words land.
 */
const RESTORING_ANSWER_LINES = [
  { id: "line-1", width: "w-full" },
  { id: "line-2", width: "w-11/12" },
  { id: "line-3", width: "w-full" },
  { id: "line-4", width: "w-10/12" },
  { id: "line-5", width: "w-11/12" },
  { id: "line-6", width: "w-full" },
  { id: "line-7", width: "w-11/12" },
  { id: "line-8", width: "w-2/3" },
] as const;

export function RestoringTranscript() {
  useT();
  return (
    // One announcement, with every bar hidden from it: nine empty shapes read aloud is worse.
    <div aria-label={t("restoring.loading")} role="status">
      <div aria-hidden="true" className="flex justify-end pb-5">
        <Skeleton className="h-10 w-64 rounded-[18px] bg-muted/40 motion-reduce:animate-none" />
      </div>
      <div aria-hidden="true" className="flex flex-col gap-2.5">
        {RESTORING_ANSWER_LINES.map((line) => (
          <Skeleton
            className={`h-4 rounded-md bg-muted/40 motion-reduce:animate-none ${line.width}`}
            key={line.id}
          />
        ))}
      </div>
    </div>
  );
}
