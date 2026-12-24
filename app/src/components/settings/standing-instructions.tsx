import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { PageSection, PageSkeleton } from "@/components/layout/page-shell";
import { Button } from "@/components/ui/button";
import { ErrorCard, SaveBar } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useUnsavedGuard } from "@/components/ui/unsaved-guard";
import { useTimeout } from "@/hooks";
import { useT } from "@/lib/i18n";
import { saveInstructionsMutationOptions } from "@/lib/settings/mutations";
import {
  INSTRUCTIONS_LIMIT,
  instructionsQueryOptions,
} from "@/lib/settings/queries";
import { queryClient } from "@/query-client";

/**
 * One box, applied to every coworker in every channel.
 *
 * WHAT IT IS FOR, said on the screen rather than left to be guessed. A coworker's role and this are
 * both durable instructions and a person meeting them for the first time has no reason to know which
 * belongs where, so the description draws the line the prompt draws: the role says what a coworker
 * is for, this says how the person wants things done. Without that sentence the obvious mistake is
 * to write a job description here and get it applied to every coworker at once.
 */
export function StandingInstructions() {
  const t = useT();
  const stored = useQuery(instructionsQueryOptions());
  const save = useMutation(saveInstructionsMutationOptions(queryClient));

  const [draft, setDraft] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /* Keep the bar up for the ✓ (≈1.5s) after a save, then let it slide away. */
  const [flash, setFlash] = useState(false);

  /*
   * Null means "has not been edited yet", so stored.data renders until somebody types without
   * overwriting input entered before the query resolves.
   */
  const text = draft ?? stored.data ?? "";
  const over = text.trim().length > INSTRUCTIONS_LIMIT;
  const unchanged = stored.data !== undefined && text === stored.data;
  const dirty = stored.data !== undefined && !unchanged;
  /* 有未保存的更改时，切左栏、后退先确认；刷新、关标签走浏览器的 beforeunload（审查模块 12 第 3 条）。 */
  useUnsavedGuard(dirty && !save.isPending);
  useTimeout(() => setFlash(false), flash ? 1600 : null);

  const submit = () => {
    setProblem(null);
    setFlash(false);
    const sent = text;
    save.mutate(sent, {
      onError: (thrown: Error) => {
        setProblem(thrown.message);
        toast.error(
          t("settings.general.instructions.saveFailed", {
            message: thrown.message,
          }),
        );
      },
      /* The server trims, so the box settles to what was actually stored rather than what was sent. */
      onSuccess: (asStored) => {
        /* 保存中框还能接着打：只有没再改过时才换成服务器存下的值，免得吞掉刚打的字。 */
        setDraft((current) => (current === sent ? asStored : current));
        setFlash(true);
      },
    });
  };

  return (
    <PageSection
      description={t("settings.general.instructions.description")}
      settingItem="general.instructions"
      title={t("settings.general.instructions.title")}
    >
      {stored.isPending ? <PageSkeleton rows={1} tall /> : stored.error ? (
        <ErrorCard
          action={
            <Button
              onClick={() => void stored.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {t("common.retry")}
            </Button>
          }
          title={stored.error.message}
        />
      ) : (
        <div className="mt-4 flex flex-col gap-2">
          <Textarea
            aria-label={t("settings.general.instructions.title")}
            className="min-h-40"
            onChange={(event) => {
              setDraft(event.target.value);
              setFlash(false);
            }}
            placeholder={t("settings.general.instructions.placeholder")}
            value={text}
          />
          <div className="flex min-w-0 flex-col gap-2">
            <p
              className={
                over
                  ? "shrink-0 text-destructive text-xs"
                  : "shrink-0 text-muted-foreground text-xs"
              }
            >
              {t("settings.general.instructions.counter", {
                count: text.trim().length,
                limit: INSTRUCTIONS_LIMIT,
              })}
            </p>
            {problem ? (
              <span className="text-destructive text-xs [overflow-wrap:anywhere]" role="alert">
                {problem}
              </span>
            ) : null}
          </div>
          {/* DESIGN.md §11 未保存栏: appears on the first edit, stays through 保存中… → 已保存. */}
          <SaveBar show={dirty || save.isPending || flash}>
            <Button
              disabled={save.isPending}
              onClick={() => {
                setDraft(stored.data ?? "");
                setProblem(null);
              }}
              size="sm"
              variant="ghost"
            >
              {t("common.discard")}
            </Button>
            <Button mutation={save}
              feedback="save"
              disabled={over || (unchanged && !save.isPending)}
              onClick={submit}
              size="sm"
            >
              {t("common.save")}
            </Button>
          </SaveBar>
        </div>
      )}
    </PageSection>
  );
}
