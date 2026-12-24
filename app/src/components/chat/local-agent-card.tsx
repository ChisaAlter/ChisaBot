import {
  IconChevronDown,
  IconDeviceDesktop,
  IconGitMerge,
  IconHelpCircle,
  IconLoader2,
  IconPlayerStopFilled,
  IconSend,
  IconServer,
  IconShieldCheck,
  IconTerminal2,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import {
  type SubmitEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DecisionCard,
  DecisionInsetSlot,
  DecisionOptionGroup,
} from "@/components/chat/decision-card";
import { jumpToQuotedMessage } from "@/components/chat/reply-quote";
import {
  type TimelineAnchorState,
  TurnTimeline,
  TurnTimelineNode,
} from "@/components/chat/turn-timeline";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { InlineRecoveryBanner } from "@/components/ui/inline-recovery-banner";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useBoundedLookup } from "@/hooks/use-bounded-lookup";
import { useConversationScope } from "@/lib/chat/conversation-scope";
import { isComposing } from "@/lib/composing";
import { formatElapsed } from "@/lib/conversations/workers";
import { type MessageKey, useT } from "@/lib/i18n";
import {
  decideDeviceApproval,
  localTaskQueryOptions,
  parseLocalAgentResult,
  useAnswerLocalTask,
  useContinueLocalTask,
  useLocalTaskAction,
  useThreadLocalTasks,
} from "@/lib/local-agents";
import { useNow } from "@/lib/use-now";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";
import {
  ACTIVE_LOCAL_TASK,
  LOCAL_AGENT_INFO,
  type LocalAgentLine,
  type LocalAgentPendingInput,
  type LocalAgentQuestion,
  type LocalAgentTaskStatus,
  type LocalAgentTaskView,
} from "../../../../shared/local-agents";

const STATUS_KEYS: Record<LocalAgentTaskStatus, MessageKey> = {
  pending_approval: "localAgent.status.pending_approval",
  starting: "localAgent.status.starting",
  running: "localAgent.status.running",
  needs_input: "localAgent.status.needs_input",
  done: "localAgent.status.done",
  failed: "localAgent.status.failed",
  cancelled: "localAgent.status.cancelled",
};

const PROFILE_KEYS: Record<LocalAgentTaskView["profile"], MessageKey> = {
  readonly: "localAgent.profile.readonly",
  workspace: "localAgent.profile.workspace",
  full: "localAgent.profile.full",
};

const ISOLATION_KEYS: Record<LocalAgentTaskView["isolation"], MessageKey> = {
  none: "localAgent.isolation.none",
  worktree: "localAgent.isolation.worktree",
  copy: "localAgent.isolation.copy",
  bwrap: "localAgent.isolation.bwrap",
  "sandbox-exec": "localAgent.isolation.sandbox-exec",
  docker: "localAgent.isolation.docker",
  podman: "localAgent.isolation.podman",
  wsl: "localAgent.isolation.wsl",
};

function profileLineLabel(
  task: Pick<LocalAgentTaskView, "profile" | "isolation" | "network">,
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
): string {
  return [
    t(PROFILE_KEYS[task.profile]),
    task.isolation === "none" ? null : t(ISOLATION_KEYS[task.isolation]),
    task.network ? null : t("localAgent.offline"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * 本地子代理任务富节点（收编至 `TurnTimeline` + 阻塞交互走 `DecisionCard`）：
 * - 彻底去除旧 4 层卡中卡嵌套，输出日志与代码 Diff 均落在单层 `data-surface="inset"`（`12px`）槽；
 * - 审批 (`ApprovalBar`) 与补充信息 (`PendingInputForm`) 升级为标准 `DecisionCard` 外露，绝不随输出折叠隐藏；
 * - 所有交互控件统一 `:focus-visible` (`--focus-line`) 与语义色令牌。
 */
export function LocalAgentCard({
  taskId,
  pendingTitle,
}: {
  taskId?: string;
  pendingTitle?: string;
}) {
  const t = useT();
  const chat = useConversationScope();
  const threadId = chat?.threadId;
  const tasks = useThreadLocalTasks(threadId);
  const lookup = useBoundedLookup({
    id: taskId,
    items: tasks.data,
    query: tasks,
    enabled: Boolean(threadId),
  });

  if (lookup.status === "found") {
    return (
      <LocalAgentCardBody task={lookup.item} threadId={threadId ?? null} />
    );
  }

  if (lookup.status === "error" || lookup.status === "not-found") {
    const isError = lookup.status === "error";
    const errorMessage =
      isError && lookup.error instanceof Error && lookup.error.message
        ? lookup.error.message
        : isError
          ? t("localAgent.loadError")
          : t("localAgent.notFound");
    return (
      <InlineRecoveryBanner
        className="worker-card la-card"
        dataStatus={lookup.status}
        message={errorMessage}
        onRetry={lookup.retry}
        retryAriaLabel={t("localAgent.retryLoadAria")}
        retryLabel={t("common.retry")}
        retrying={tasks.isFetching}
        role={isError ? "alert" : "status"}
        testId="local-agent-card"
        title={pendingTitle || t("localAgent.taskTitle")}
        tone="neutral"
      />
    );
  }

  return (
    <div
      className="worker-card la-card tl-inset-node is-pending"
      data-status="pending"
      data-surface="inset"
      data-testid="local-agent-card"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-2)]">
        <IconLoader2
          aria-hidden="true"
          className="size-3.5 shrink-0 animate-spin text-[var(--accent)]"
        />
        <span className="truncate font-medium text-[var(--ink-1)]">
          {pendingTitle || t("localAgent.taskTitle")}
        </span>
        <span className="tl-branch-badge shrink-0">
          {t("localAgent.handingOff")}
        </span>
      </div>
    </div>
  );
}

function OutputLines({ lines }: { lines: LocalAgentLine[] }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current && lines.length > 0) el.scrollTop = el.scrollHeight;
  }, [lines]);
  return (
    <div
      className="la-output tl-inset-output"
      data-testid="local-agent-output"
      onScroll={(event) => {
        const el = event.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
      ref={box}
    >
      {lines.length ? (
        lines.map((line, index) => (
          <div
            className={cn(
              "la-line",
              `is-${line.kind}`,
              line.kind === "tool" && "text-[var(--accent-ink)]",
              line.kind === "status" && "text-[var(--ink-4)]",
            )}
            // biome-ignore lint/suspicious/noArrayIndexKey: 静态列表：只追加、不重排、没有稳定 id
            key={`${line.at}-${index}`}
          >
            {line.kind === "tool" ? (
              <span className="la-line-mark mr-1 opacity-70">{"›"}</span>
            ) : null}
            {line.text}
          </div>
        ))
      ) : (
        <div className="la-line is-status text-[var(--ink-4)]">
          {t("localAgent.noOutput")}
        </div>
      )}
    </div>
  );
}

type PatchLineKind = "meta" | "hunk" | "add" | "del" | "ctx";

function classifyPatchLine(line: string): PatchLineKind {
  if (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("--- ") ||
    line.startsWith("+++ ")
  ) {
    return "meta";
  }
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "del";
  return "ctx";
}

function PatchViewer({ patch }: { patch: string }) {
  const t = useT();
  const lines = useMemo(() => {
    const raw = patch.split("\n");
    const counts = new Map<string, number>();
    return raw.map((text) => {
      const seen = (counts.get(text) ?? 0) + 1;
      counts.set(text, seen);
      return {
        id: `${seen}:${text}`,
        text,
        kind: classifyPatchLine(text),
      };
    });
  }, [patch]);

  return (
    <section
      aria-label={t("localAgent.patchAria")}
      className="la-patch tl-inset-output"
      data-testid="local-agent-patch"
    >
      {lines.map((line) => (
        <div
          className={cn(
            "la-patch-line",
            `is-${line.kind}`,
            line.kind === "add" && "text-[var(--sem-success)]",
            line.kind === "del" && "text-[var(--sem-danger)]",
            line.kind === "hunk" && "text-[var(--ink-4)]",
          )}
          data-kind={line.kind}
          key={line.id}
        >
          {line.text || " "}
        </div>
      ))}
    </section>
  );
}

function DiffBlock({
  task,
  threadId,
}: {
  task: LocalAgentTaskView;
  threadId: string | null;
}) {
  const t = useT();
  const act = useLocalTaskAction(threadId);
  const apply = useAsyncAction(() => act(task.id, "apply"), {
    errorToast: (error) =>
      t("localAgent.applyFailed", {
        message: formatUserError(error, t("localAgent.applyFallback")),
      }),
  });
  const discard = useAsyncAction(() => act(task.id, "discard"), {
    errorToast: (error) =>
      t("localAgent.discardFailed", {
        message: formatUserError(error, t("localAgent.discardFallback")),
      }),
  });
  const [all, setAll] = useState(false);
  const [patchOpen, setPatchOpen] = useState(false);
  const diff = task.diff;
  if (!diff || (!diff.files.length && !diff.patch)) return null;
  const patch = diff.patch?.trim() ? diff.patch : null;
  return (
    <div
      className="la-diff flex flex-col gap-2 border-t border-[var(--line)] pt-2"
      data-testid="local-agent-diff"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-[var(--ink-1)]">
          {t("localAgent.changedFiles", { count: diff.files.length })}
        </span>
        <span className="font-mono text-[var(--sem-success)]">
          {`+${diff.added}`}
        </span>
        <span className="font-mono text-[var(--sem-danger)]">
          {`−${diff.removed}`}
        </span>
        <span className="ml-auto text-[11.5px] text-[var(--ink-4)]">
          {diff.applied
            ? t("localAgent.appliedToOriginal")
            : diff.discarded
              ? t("localAgent.discarded")
              : diff.pending
                ? t("localAgent.pendingCopy")
                : t("localAgent.writtenToFolder")}
        </span>
      </div>
      {diff.files.length ? (
        <ul className="flex flex-col gap-1 text-xs">
          {diff.files.slice(0, 6).map((file) => (
            <li className="flex items-center gap-2" key={file.path}>
              <span
                className={cn(
                  "rounded px-1 py-0.5 text-[10.5px] font-medium",
                  file.status === "added"
                    ? "bg-[var(--sem-success-soft)] text-[var(--sem-success)]"
                    : file.status === "deleted"
                      ? "bg-[var(--sem-danger-soft)] text-[var(--sem-danger)]"
                      : "bg-[var(--accent-soft)] text-[var(--accent-ink)]",
                )}
              >
                {file.status === "added"
                  ? t("localAgent.fileAdded")
                  : file.status === "deleted"
                    ? t("localAgent.fileDeleted")
                    : t("localAgent.fileModified")}
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--ink-2)]">
                {file.path}
              </span>
              <span className="font-mono text-[11px] text-[var(--sem-success)]">
                {`+${file.added}`}
              </span>
              <span className="font-mono text-[11px] text-[var(--sem-danger)]">
                {`−${file.removed}`}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {diff.files.length > 6 ? (
        <>
          <SmoothCollapse open={all} unmountOnExit>
            <ul className="flex flex-col gap-1 text-xs">
              {diff.files.slice(6).map((file) => (
                <li className="flex items-center gap-2" key={file.path}>
                  <span
                    className={cn(
                      "rounded px-1 py-0.5 text-[10.5px] font-medium",
                      file.status === "added"
                        ? "bg-[var(--sem-success-soft)] text-[var(--sem-success)]"
                        : file.status === "deleted"
                          ? "bg-[var(--sem-danger-soft)] text-[var(--sem-danger)]"
                          : "bg-[var(--accent-soft)] text-[var(--accent-ink)]",
                    )}
                  >
                    {file.status === "added"
                      ? t("localAgent.fileAdded")
                      : file.status === "deleted"
                        ? t("localAgent.fileDeleted")
                        : t("localAgent.fileModified")}
                  </span>
                  <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--ink-2)]">
                    {file.path}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--sem-success)]">
                    {`+${file.added}`}
                  </span>
                  <span className="font-mono text-[11px] text-[var(--sem-danger)]">
                    {`−${file.removed}`}
                  </span>
                </li>
              ))}
            </ul>
          </SmoothCollapse>
          <button
            className="tl-inline-btn self-start"
            onClick={() => setAll((value) => !value)}
            type="button"
          >
            {all
              ? t("localAgent.collapse")
              : t("localAgent.moreFiles", { count: diff.files.length - 6 })}
          </button>
        </>
      ) : null}
      {patch ? (
        <div className="flex flex-col gap-1.5">
          <button
            aria-expanded={patchOpen}
            className="tl-inline-btn self-start"
            data-testid="local-agent-patch-toggle"
            onClick={() => setPatchOpen((value) => !value)}
            type="button"
          >
            <IconChevronDown
              className={cn(
                "size-3.5 transition-transform",
                !patchOpen && "-rotate-90",
              )}
            />
            {patchOpen ? t("localAgent.hidePatch") : t("localAgent.showPatch")}
          </button>
          {patchOpen ? <PatchViewer patch={patch} /> : null}
        </div>
      ) : null}
      {diff.pending ? (
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            data-testid="local-agent-apply"
            feedback={{
              pending: t("localAgent.applying"),
              success: t("localAgent.applied"),
              error: t("localAgent.applyError"),
            }}
            onClick={() => void apply.run()}
            size="sm"
            state={apply.state}
          >
            <IconGitMerge />
            {t("localAgent.applyChanges")}
          </Button>
          <Button
            feedback={{
              pending: t("localAgent.discarding"),
              success: t("localAgent.discarded"),
              error: t("localAgent.discardError"),
            }}
            onClick={() => void discard.run()}
            size="sm"
            state={discard.state}
            variant="outline"
          >
            <IconTrash />
            {t("localAgent.discard")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function collectQuestionAnswer(
  question: LocalAgentQuestion,
  selected: readonly string[],
  text: string,
): string[] {
  const trimmed = text.trim();
  if (!question.options?.length) {
    return trimmed ? [trimmed] : [];
  }
  const values = [...selected];
  if (trimmed && !values.includes(trimmed)) {
    values.push(trimmed);
  }
  return values;
}

function PendingInputForm({
  taskId,
  attempt,
  taskTitle,
  pendingInput,
  threadId,
}: {
  taskId: string;
  attempt: number;
  taskTitle: string;
  pendingInput: LocalAgentPendingInput;
  threadId: string | null;
}) {
  const t = useT();
  const answerTask = useAnswerLocalTask(threadId);
  const [selectedMap, setSelectedMap] = useState<Record<string, string[]>>({});
  const [textMap, setTextMap] = useState<Record<string, string>>({});

  const submit = useAsyncAction(
    async (answers: Record<string, string[]>) =>
      answerTask(taskId, answers, {
        requestId: pendingInput.reqId,
        attempt,
      }),
    {
      errorToast: (error) =>
        t("localAgent.submitAnswerFailed", { message: error.message }),
    },
  );

  const toggleOption = (question: LocalAgentQuestion, label: string) => {
    setSelectedMap((prev) => {
      const current = prev[question.id] ?? [];
      if (question.allowMultiple) {
        const next = current.includes(label)
          ? current.filter((item) => item !== label)
          : [...current, label];
        return { ...prev, [question.id]: next };
      }
      const next = current.includes(label) ? [] : [label];
      return { ...prev, [question.id]: next };
    });
  };

  const canSubmit = pendingInput.questions.every((question) => {
    if (question.required === false) return true;
    const values = collectQuestionAnswer(
      question,
      selectedMap[question.id] ?? [],
      textMap[question.id] ?? "",
    );
    return values.length > 0;
  });

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit || submit.state === "pending") return;
    const answers: Record<string, string[]> = {};
    for (const question of pendingInput.questions) {
      answers[question.id] = collectQuestionAnswer(
        question,
        selectedMap[question.id] ?? [],
        textMap[question.id] ?? "",
      );
    }
    void submit.run(answers);
  };

  return (
    <DecisionCard
      ariaLabel={t("localAgent.inputAria", { title: taskTitle })}
      icon={<IconHelpCircle className="size-4" />}
      originTaskTitle={taskTitle}
      testId="local-agent-input-card"
      title={t("localAgent.inputTitle")}
      tone="warn"
    >
      <form
        className="flex flex-col gap-3"
        data-testid="local-agent-input-form"
        onSubmit={handleSubmit}
      >
        <DecisionInsetSlot>
          {pendingInput.questions.map((question) => {
            const selected = selectedMap[question.id] ?? [];
            const selectedSet = new Set(selected);
            const text = textMap[question.id] ?? "";
            const hasOptions = Boolean(question.options?.length);
            return (
              <div className="flex flex-col gap-2" key={question.id}>
                {question.header ? (
                  <div className="text-[11.5px] font-semibold text-[var(--ink-4)]">
                    {question.header}
                  </div>
                ) : null}
                <div className="text-xs font-medium text-[var(--ink-1)]">
                  {question.question}
                </div>
                {hasOptions ? (
                  <DecisionOptionGroup
                    ariaLabel={question.header || question.question}
                    disabled={submit.state === "pending"}
                    onSelect={(value) => toggleOption(question, value)}
                    options={(question.options ?? []).map((option) => ({
                      value: option.label,
                      label: option.label,
                      description: option.description,
                    }))}
                    selectedValues={selectedSet}
                  />
                ) : null}
                <input
                  aria-label={question.header || question.question}
                  className="h-8 rounded-lg border border-input bg-[var(--stage-bg)] px-2.5 text-xs text-[var(--ink-1)] outline-none"
                  data-testid={`local-agent-input-field-${question.id}`}
                  dir="auto"
                  disabled={submit.state === "pending"}
                  onChange={(event) => {
                    const value = event.currentTarget.value;
                    setTextMap((prev) => ({ ...prev, [question.id]: value }));
                  }}
                  placeholder={
                    hasOptions
                      ? t("localAgent.customAnswerPlaceholder")
                      : t("localAgent.answerPlaceholder")
                  }
                  type="text"
                  value={text}
                />
              </div>
            );
          })}
        </DecisionInsetSlot>
        <div className="decision-actions">
          <Button
            data-testid="local-agent-input-submit"
            disabled={!canSubmit || submit.state === "pending"}
            feedback={{
              pending: t("localAgent.submitting"),
              success: t("localAgent.submitted"),
              error: t("localAgent.submitFailed"),
            }}
            size="sm"
            state={submit.state}
            type="submit"
          >
            {t("localAgent.submitAnswer")}
          </Button>
        </div>
      </form>
    </DecisionCard>
  );
}

function PendingInputBar({
  task,
  threadId,
}: {
  task: LocalAgentTaskView;
  threadId: string | null;
}) {
  if (task.status !== "needs_input" || !task.pendingInput?.questions.length) {
    return null;
  }
  const attempt = task.pendingInput.attempt ?? task.turnCount ?? 1;
  return (
    <PendingInputForm
      attempt={attempt}
      key={`${task.pendingInput.reqId}:${attempt}`}
      pendingInput={task.pendingInput}
      taskId={task.id}
      taskTitle={task.title}
      threadId={threadId}
    />
  );
}

function ContinueBar({
  task,
  threadId,
}: {
  task: LocalAgentTaskView;
  threadId: string | null;
}) {
  const t = useT();
  const continueTask = useContinueLocalTask(threadId);
  const [prompt, setPrompt] = useState("");
  const submit = useAsyncAction(
    async (text: string) =>
      continueTask(task.id, { prompt: text, mode: "async" }),
    {
      errorToast: (error) =>
        t("localAgent.continueFailed", { message: error.message }),
    },
  );

  const active = ACTIVE_LOCAL_TASK.includes(task.status);
  if (active || task.continuable === false || !task.sessionId) {
    return null;
  }

  const trimmed = prompt.trim();
  const triggerSubmit = () => {
    if (!trimmed || submit.state === "pending") return;
    void submit.run(trimmed).then((outcome) => {
      if (outcome) setPrompt("");
    });
  };

  return (
    <form
      className="flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-2"
      data-testid="local-agent-continue-form"
      onSubmit={(event) => {
        event.preventDefault();
        triggerSubmit();
      }}
    >
      <textarea
        aria-label={t("localAgent.continueAria")}
        className="min-h-8 min-w-[10rem] flex-1 resize-none rounded-lg border border-input bg-[var(--stage-bg)] px-2.5 py-1.5 text-xs text-[var(--ink-1)] outline-none"
        data-testid="local-agent-continue-input"
        dir="auto"
        disabled={submit.state === "pending"}
        onChange={(event) => setPrompt(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !isComposing(event)) {
            event.preventDefault();
            triggerSubmit();
          }
        }}
        placeholder={t("localAgent.continuePlaceholder")}
        rows={1}
        value={prompt}
      />
      <Button
        data-testid="local-agent-continue-submit"
        disabled={!trimmed || submit.state === "pending"}
        feedback={{
          pending: t("localAgent.continuing"),
          success: t("localAgent.continued"),
          error: t("localAgent.continueError"),
        }}
        size="sm"
        state={submit.state}
        type="submit"
      >
        <IconSend className="size-3.5" />
        {t("localAgent.continue")}
      </Button>
    </form>
  );
}

function ApprovalBar({ task }: { task: LocalAgentTaskView }) {
  const t = useT();
  const approvalId = task.approvalId ?? "";
  const allow = useAsyncAction(
    () => decideDeviceApproval(approvalId, "approve"),
    { errorToast: (error) => error.message },
  );
  const deny = useAsyncAction(() => decideDeviceApproval(approvalId, "deny"), {
    errorToast: (error) => error.message,
  });
  if (!approvalId) return null;
  const busy = allow.state === "pending" || deny.state === "pending";
  return (
    <DecisionCard
      actions={
        <>
          <Button
            data-testid="local-agent-allow"
            disabled={busy && allow.state !== "pending"}
            feedback={{
              pending: t("localAgent.processing"),
              success: t("localAgent.allowed"),
              error: t("localAgent.failed"),
            }}
            onClick={() => void allow.run()}
            size="sm"
            state={allow.state}
          >
            {t("localAgent.allow")}
          </Button>
          <Button
            disabled={busy && deny.state !== "pending"}
            feedback={{
              pending: t("localAgent.processing"),
              success: t("localAgent.denied"),
              error: t("localAgent.failed"),
            }}
            onClick={() => void deny.run()}
            size="sm"
            state={deny.state}
            variant="outline"
          >
            {t("localAgent.deny")}
          </Button>
        </>
      }
      ariaLabel={t("localAgent.approvalAria", {
        summary: task.approvalSummary || t("localAgent.needsApproval"),
      })}
      eyebrow={t("localAgent.approvalEyebrow")}
      icon={<IconShieldCheck className="size-4" />}
      originTaskTitle={task.title}
      role="group"
      testId="local-agent-approval"
      title={task.approvalSummary || t("localAgent.needsApproval")}
      tone="warn"
    />
  );
}

function localAgentAnchorState(
  status: LocalAgentTaskView["status"],
  active: boolean,
): TimelineAnchorState {
  if (status === "pending_approval" || status === "needs_input") {
    return "waiting";
  }
  if (active) return "running";
  if (status === "done") return "done";
  if (status === "cancelled") return "neutral";
  return "failed";
}

function LocalAgentCardBody({
  task,
  threadId,
}: {
  task: LocalAgentTaskView;
  threadId: string | null;
}) {
  const t = useT();
  const active = ACTIVE_LOCAL_TASK.includes(task.status);
  const now = useNow(active);
  const [outputOpen, setOutputOpen] = useState(true);
  const [userExpanded, setUserExpanded] = useState<boolean | null>(null);
  const [fullLog, setFullLog] = useState(false);
  const act = useLocalTaskAction(threadId);
  const stop = useAsyncAction(() => act(task.id, "stop"), {
    errorToast: (error) =>
      t("localAgent.stopFailed", { message: error.message }),
  });
  const full = useQuery({
    ...localTaskQueryOptions(task.id),
    enabled: fullLog,
  });

  const started = task.startedAt
    ? Date.parse(task.startedAt)
    : Date.parse(task.createdAt);
  const ended = task.finishedAt ? Date.parse(task.finishedAt) : now;
  const elapsed = formatElapsed(ended - started);
  const agentLabel =
    task.instanceName || LOCAL_AGENT_INFO[task.agent]?.label || task.agent;
  const ok = task.status === "done";
  const pendingDiff = Boolean(task.diff?.pending);
  const HostIcon = task.deviceId === "server" ? IconServer : IconDeviceDesktop;
  const isOpen = userExpanded ?? (active || pendingDiff);
  const lines = fullLog && full.data ? full.data.transcript : task.lines;

  const summaryText = active
    ? `${task.title} · ${task.step || t("localAgent.working")}`
    : `${task.title} · ${
        ok
          ? `${agentLabel}${
              task.diff?.files.length
                ? t("localAgent.fileCountSuffix", {
                    count: task.diff.files.length,
                    added: task.diff.added,
                    removed: task.diff.removed,
                    applied: task.diff.applied
                      ? t("localAgent.appliedSuffix")
                      : "",
                  })
                : task.summary
                  ? ` · ${task.summary.split("\n")[0]}`
                  : ` · ${t("localAgent.done")}`
            }`
          : task.error || t(STATUS_KEYS[task.status])
      }`;

  return (
    <div
      className={cn(
        "worker-card la-card flex flex-col gap-2",
        `is-${task.status === "pending_approval" ? "waiting" : task.status}`,
      )}
      data-status={task.status}
      data-testid="local-agent-card"
    >
      <TurnTimeline
        headerEnd={
          !active && task.resultMessageId ? (
            <button
              className="tl-inline-btn"
              onClick={() => {
                if (
                  !task.resultMessageId ||
                  !jumpToQuotedMessage(task.resultMessageId)
                ) {
                  setUserExpanded(true);
                }
              }}
              type="button"
            >
              {t("localAgent.jumpToResult")}
            </button>
          ) : null
        }
        meta={elapsed}
        onOpenChange={(next) => setUserExpanded(next)}
        open={isOpen}
        streaming={active}
        summary={summaryText}
        testId="local-agent-timeline"
        tone={
          task.status === "pending_approval" || task.status === "needs_input"
            ? "warn"
            : active
              ? "branch"
              : ok
                ? "default"
                : "failed"
        }
        turnKey={`local-agent:${task.id}`}
      >
        <TurnTimelineNode
          meta={
            <span
              className={cn(
                "tl-branch-badge",
                ok ? "is-done" : !active ? "is-failed" : undefined,
              )}
              data-testid="local-agent-status"
            >
              {t(STATUS_KEYS[task.status])}
            </span>
          }
          state={localAgentAnchorState(task.status, active)}
          title={task.title}
        >
          <div className="tl-inset-node" data-surface="inset">
            <div
              className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--ink-4)]"
              data-testid="local-agent-meta"
            >
              <HostIcon aria-hidden="true" className="size-3.5 shrink-0" />
              <span>{task.deviceName}</span>
              <span>{"·"}</span>
              <IconTerminal2 aria-hidden="true" className="size-3.5 shrink-0" />
              <span>{agentLabel}</span>
              <span
                className="min-w-0 break-all font-mono"
                data-testid="local-agent-profile"
              >
                {profileLineLabel(task, t)}
              </span>
            </div>

            <div
              className="break-words [overflow-wrap:anywhere] text-xs text-[var(--ink-2)]"
              data-testid="local-agent-step"
              key={task.step ?? task.status}
            >
              {active
                ? task.step || t("localAgent.working")
                : ok
                  ? (task.summary?.split("\n")[0] ?? t("localAgent.done"))
                  : task.error || t(STATUS_KEYS[task.status])}
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  aria-expanded={outputOpen}
                  className="tl-inline-btn"
                  onClick={() => setOutputOpen((value) => !value)}
                  type="button"
                >
                  <IconChevronDown
                    className={cn(
                      "size-3.5 transition-transform",
                      !outputOpen && "-rotate-90",
                    )}
                  />
                  {t("localAgent.outputLines", { count: task.lineCount })}
                </button>
                {outputOpen && task.lineCount > task.lines.length ? (
                  <button
                    aria-busy={fullLog && full.isPending ? true : undefined}
                    className="tl-inline-btn"
                    data-testid="local-agent-full-log-toggle"
                    onClick={() => setFullLog((value) => !value)}
                    type="button"
                  >
                    {fullLog && full.isPending ? (
                      <>
                        <IconLoader2
                          aria-hidden="true"
                          className="size-3.5 shrink-0 animate-spin"
                        />
                        {t("localAgent.loadingAll")}
                      </>
                    ) : fullLog ? (
                      t("localAgent.recentOnly")
                    ) : (
                      t("localAgent.viewAll")
                    )}
                  </button>
                ) : null}
              </div>
              {outputOpen && fullLog && full.isError ? (
                <InlineRecoveryBanner
                  message={t("localAgent.fullLogFailed")}
                  onRetry={() => void full.refetch()}
                  retryAriaLabel={t("localAgent.retryFullLogAria")}
                  retrying={full.isFetching}
                  retryLabel={t("localAgent.retryFullLog")}
                  role="alert"
                  testId="local-agent-full-log-error"
                  tone="danger"
                />
              ) : null}
              {outputOpen ? <OutputLines lines={lines} /> : null}
            </div>

            {!active && task.summary && ok ? (
              <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs text-[var(--ink-2)]">
                {task.summary}
              </div>
            ) : null}

            <DiffBlock task={task} threadId={threadId} />
            <ContinueBar task={task} threadId={threadId} />

            {active ? (
              <div className="flex items-center gap-2 pt-0.5">
                <Button
                  data-testid="local-agent-stop"
                  feedback="stop"
                  onClick={() => void stop.run()}
                  size="sm"
                  state={stop.state}
                  variant="outline"
                >
                  <IconPlayerStopFilled />
                  {t("localAgent.stop")}
                </Button>
              </div>
            ) : null}
          </div>
        </TurnTimelineNode>
      </TurnTimeline>

      {/* 阻塞审批与补充信息走标准 DecisionCard，永远外露不折叠 */}
      <ApprovalBar task={task} />
      <PendingInputBar task={task} threadId={threadId} />
    </div>
  );
}

/** 交回来的本地子代理结果消息：统一收编至 `TurnTimeline`。 */
export function LocalAgentResultRow({
  messageId,
  text,
}: {
  messageId: string;
  text: string;
}) {
  const t = useT();
  const parsed = parseLocalAgentResult(text);
  if (!parsed) return null;
  const ok = parsed.status === "done";
  const stopped = parsed.status === "cancelled";
  return (
    <div
      className={cn(
        "worker-result",
        ok ? "is-done" : stopped ? "is-stopped" : "is-failed",
      )}
      data-message-id={messageId}
      data-testid="local-agent-result"
    >
      <TurnTimeline
        meta={t("localAgent.viewResult")}
        summary={parsed.headline.replace(/。$/, "")}
        testId="local-agent-result-timeline"
        tone={ok ? "default" : stopped ? "warn" : "failed"}
        turnKey={`local-agent-result:${messageId}`}
      >
        <TurnTimelineNode
          state={ok ? "done" : stopped ? "neutral" : "failed"}
          title={t("localAgent.resultTitle")}
        >
          <div
            className="tl-inset-node whitespace-pre-wrap"
            data-surface="inset"
          >
            {parsed.body}
          </div>
        </TurnTimelineNode>
      </TurnTimeline>
    </div>
  );
}
