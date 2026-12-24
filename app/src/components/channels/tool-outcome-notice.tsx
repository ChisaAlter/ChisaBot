import { IconAlertTriangle, IconClipboardCheck } from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";
import {
  DecisionCard,
  DecisionInsetSlot,
} from "@/components/chat/decision-card";
import { Button } from "@/components/ui/button";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import type { ConversationSession } from "@/lib/chat/session-client";
import { client } from "@/lib/client";
import { t, useT } from "@/lib/i18n";
import { useKeptVisibility } from "@/lib/kept-visible";
import { DURATION_MS, usePresenceMount, useRetainedValue } from "@/lib/motion";
import { pollingInterval } from "@/lib/polling";
import type {
  ToolOutcomeResolution,
  UnknownToolOperation,
} from "../../../../shared/conversations";

const instanceIds = new WeakMap<object, number>();
let nextInstanceId = 1;

function instanceKey(value: object): number {
  const existing = instanceIds.get(value);
  if (existing !== undefined) return existing;
  const created = nextInstanceId++;
  instanceIds.set(value, created);
  return created;
}

function outcomeOptions(): readonly {
  value: ToolOutcomeResolution["outcome"];
  label: string;
}[] {
  return [
    { value: "completed", label: t("outcome.completed") },
    { value: "not_executed", label: t("outcome.notExecuted") },
    { value: "failed", label: t("outcome.failed") },
  ];
}

/**
 * 待核对操作结果的阻塞决策卡（收编至唯一 `DecisionCard` 原语，使用项目 `<Select>` 替换原生 `<select>`）。
 */
export function ToolOutcomeNotice({
  agent,
  ready,
  onResolved,
}: {
  agent: ConversationSession;
  ready: boolean;
  onResolved: (continued: boolean) => void;
}) {
  useT();
  const cache = useQueryClient();
  const visibility = useKeptVisibility();
  const endpoint = `/api/conversations/${encodeURIComponent(agent.threadId)}/operations`;
  const key = ["conversation-operations", agent.threadId];
  const query = useQuery({
    queryKey: key,
    enabled: ready,
    queryFn: async ({ signal }) => {
      const response = await client(endpoint, {
        signal,
        fallback: t("outcome.loadFailed"),
      });
      return ((await response.json()) as { operations: UnknownToolOperation[] })
        .operations;
    },
    refetchInterval: pollingInterval<UnknownToolOperation[]>({
      intervalMs: (state) => (state.state.data?.length ? 5000 : false),
      enabled: () => visibility.get(),
    }),
    refetchIntervalInBackground: false,
  });
  const hasOperationsRef = useRef(false);
  hasOperationsRef.current = Boolean(query.data?.length);
  useExternalConnection(
    `${instanceKey(agent)}\0${instanceKey(cache)}\0${instanceKey(visibility)}`,
    () => {
      const subscription = agent.subscribe({
        onRunFinishedEvent: () => {
          void cache.invalidateQueries({
            queryKey: ["conversation-operations", agent.threadId],
          });
        },
      });
      let wasVisible = visibility.get();
      const offVis = visibility.subscribe(() => {
        const nowVisible = visibility.get();
        if (!wasVisible && nowVisible && hasOperationsRef.current) {
          void cache.invalidateQueries({
            queryKey: ["conversation-operations", agent.threadId],
          });
        }
        wasVisible = nowVisible;
      });
      return () => {
        subscription.unsubscribe();
        offVis();
      };
    },
  );
  const operation = query.data?.[0];
  const hasOperation = Boolean(operation);
  const retainedOperation = useRetainedValue(operation ?? null);
  const presence = usePresenceMount(hasOperation, DURATION_MS.collapse);
  if (query.isError && !operation) {
    return (
      <DecisionCard
        className="to-card ch-content-enter mb-2"
        fullWidth
        icon={<IconAlertTriangle className="size-4" />}
        role="alert"
        testId="tool-outcome-error"
        title={t("outcome.loadFailed")}
        tone="danger"
        trailing={
          <Button
            loading={query.isFetching}
            onClick={() => void query.refetch()}
            size="sm"
            variant="outline"
          >
            {t("common.retry")}
          </Button>
        }
      />
    );
  }
  const shown = operation ?? retainedOperation;
  if (!presence.mounted || !shown) return null;
  return (
    <SmoothCollapse open={hasOperation} unmountOnExit>
      <OutcomeForm
        active={hasOperation}
        endpoint={endpoint}
        key={shown.id}
        onResolved={(continued) => {
          void cache.invalidateQueries({ queryKey: key });
          onResolved(continued);
        }}
        operation={shown}
      />
    </SmoothCollapse>
  );
}

function OutcomeForm({
  active,
  operation,
  endpoint,
  onResolved,
}: {
  active: boolean;
  operation: UnknownToolOperation;
  endpoint: string;
  onResolved: (continued: boolean) => void;
}) {
  useT();
  const selectId = useId();
  const noteId = useId();
  const [outcome, setOutcome] = useState<ToolOutcomeResolution["outcome"] | "">(
    "",
  );
  const [note, setNote] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const resolve = useMutation({
    mutationFn: async (resolution: ToolOutcomeResolution) => {
      const response = await client(
        `${endpoint}/${encodeURIComponent(operation.id)}/resolve`,
        {
          method: "POST",
          body: resolution,
          fallback: t("outcome.saveFailed"),
        },
      );
      return response.json() as Promise<{ continued: boolean }>;
    },
    onSuccess: ({ continued }) => {
      toast.success(
        continued ? t("outcome.recordedContinue") : t("outcome.recorded"),
      );
      onResolved(continued);
    },
    onError: (error) => toast.error(error.message),
  });

  const options = outcomeOptions();
  const selectedLabel =
    options.find((item) => item.value === outcome)?.label ??
    t("outcome.selectPlaceholder");

  return (
    <DecisionCard
      ariaLabel={active ? t("outcome.aria") : undefined}
      className="to-card mb-2"
      eyebrow={t("outcome.eyebrow")}
      fullWidth
      icon={<IconClipboardCheck className="size-4" />}
      role="region"
      subtitle={t("outcome.subtitle")}
      testId="tool-outcome-card"
      title={t("outcome.title")}
      tone="warn"
    >
      <DecisionInsetSlot>
        <details onToggle={(event) => setDetailsOpen(event.currentTarget.open)}>
          <summary className="cursor-pointer text-xs font-medium text-[var(--ink-2)]">
            {t("outcome.viewOperation")}
          </summary>
          <SmoothCollapse open={detailsOpen}>
            <p className="mt-1.5 break-all font-mono text-xs text-[var(--ink-1)]">
              {operation.toolName}
            </p>
            <dl className="mt-2 space-y-1.5 text-xs">
              {operation.details.map((detail) => (
                <div key={detail.label}>
                  <dt className="text-[var(--ink-4)]">{detail.label}</dt>
                  <dd className="whitespace-pre-wrap break-words text-[var(--ink-1)]">
                    {detail.value}
                  </dd>
                </div>
              ))}
            </dl>
            {operation.error ? (
              <p className="mt-2 break-words text-xs text-[var(--ink-3)]">
                {operation.error}
              </p>
            ) : null}
          </SmoothCollapse>
        </details>

        <form
          className="flex flex-col gap-3 border-t border-[var(--line)] pt-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (outcome && note.trim()) {
              resolve.mutate({
                outcome,
                note: note.trim(),
                continue: operation.canContinue,
              });
            }
          }}
        >
          <div className="flex flex-col gap-1">
            <label
              className="text-xs font-medium text-[var(--ink-2)]"
              htmlFor={selectId}
            >
              {t("outcome.actualResult")}
            </label>
            <Select
              disabled={resolve.isPending}
              onValueChange={(value) =>
                setOutcome((value ?? "") as typeof outcome)
              }
              value={outcome}
            >
              <SelectTrigger
                aria-label={t("outcome.actualResult")}
                className="w-full"
                id={selectId}
              >
                <SelectValue placeholder={t("outcome.selectPlaceholder")}>
                  {outcome ? selectedLabel : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {options.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-1">
            <label
              className="text-xs font-medium text-[var(--ink-2)]"
              htmlFor={noteId}
            >
              {t("outcome.noteLabel")}
            </label>
            <Textarea
              aria-label={t("outcome.noteLabel")}
              dir="auto"
              disabled={resolve.isPending}
              id={noteId}
              maxLength={2000}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t("outcome.notePlaceholder")}
              required
              value={note}
            />
          </div>
          <div className="decision-actions">
            <Button
              disabled={!outcome || !note.trim()}
              feedback="save"
              mutation={resolve}
              size="sm"
              type="submit"
            >
              {operation.canContinue
                ? t("outcome.recordAndContinue")
                : t("outcome.record")}
            </Button>
          </div>
        </form>
      </DecisionInsetSlot>
    </DecisionCard>
  );
}
