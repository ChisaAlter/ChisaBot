import {
  IconAlertTriangle,
  IconCircleCheck,
  IconWand,
} from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { ContinuationStatus } from "@/components/chat/continuation-status";
import {
  DecisionCard,
  DecisionInsetSlot,
} from "@/components/chat/decision-card";
import { Badge } from "@/components/gallery/frame";
import { Button } from "@/components/ui/button";
import { useExternalConnection } from "@/hooks";
import { continuationError } from "@/lib/chat/continuation";
import type { SkillFormValues } from "@/lib/skills/form";
import {
  checkProposal,
  type ProposedSkill,
  skillCardAnswer,
  wasSaved,
} from "@/lib/skills/proposal";
import type { ContinuationView } from "../../../../shared/confirmations";

export type ProposedSkillCardProps = {
  /** Partial while the model is still streaming the arguments. */
  args: Partial<ProposedSkill>;
  replaces?: { title: string; ownership: string };
  /** Answering resumes the Bot. Absent while streaming, and once this card has been answered. */
  respond?: (result: unknown) => Promise<void>;
  /** The recorded answer, once there is one. Completed cards show it instead of controls. */
  result?: string;
  continuation?: ContinuationView;
  retryContinuation?: () => Promise<unknown>;
  save?: (values: SkillFormValues) => Promise<void>;
};

/**
 * 技能创建/替换审批决策卡（收编至唯一 `DecisionCard` + `DecisionInsetSlot` + `useAsyncAction`）。
 */
export function ProposedSkillCard({
  args,
  replaces,
  respond,
  result,
  continuation,
  retryContinuation,
  save,
}: ProposedSkillCardProps) {
  const [refusal, setRefusal] = useState<string | null>(null);

  if (result !== undefined) {
    const saved = wasSaved(result);
    return (
      <DecisionCard
        icon={<IconCircleCheck className="size-4" />}
        settled
        settledSummary={continuationError(continuation) ?? result}
        state={saved ? "done" : "settled"}
        testId="proposed-skill-card"
        title={titleFor(args.slug, replaces)}
        tone={saved ? "success" : "default"}
        trailing={
          <div className="flex items-center gap-2">
            {args.slug && saved ? <PutItOnABot slug={args.slug} /> : null}
            {continuation ? (
              <ContinuationStatus
                onRetry={retryContinuation}
                value={continuation}
              />
            ) : (
              <Badge tone="neutral">{saved ? "已保存" : "已记录"}</Badge>
            )}
          </div>
        }
      />
    );
  }

  if (!respond) {
    return (
      <DecisionCard
        eyebrow="技能草稿"
        icon={<IconWand className="size-4" />}
        subtitle="正在编写技能…"
        testId="proposed-skill-card"
        title={titleFor(args.slug, replaces)}
        tone="accent"
      />
    );
  }

  const checked = checkProposal(args);
  if (!checked.ok) {
    return <Unwritable problems={checked.problems} respond={respond} />;
  }

  return (
    <WritableSkillProposal
      onRefusal={setRefusal}
      refusal={refusal}
      replaces={replaces}
      respond={respond}
      save={save}
      values={checked.values}
    />
  );
}

function WritableSkillProposal({
  values,
  replaces,
  respond,
  save,
  refusal,
  onRefusal,
}: {
  values: SkillFormValues;
  replaces?: { title: string; ownership: string };
  respond: (result: unknown) => Promise<void>;
  save?: (values: SkillFormValues) => Promise<void>;
  refusal: string | null;
  onRefusal: (message: string | null) => void;
}) {
  const [busyAction, setBusyAction] = useState<"create" | "decline" | null>(
    null,
  );
  const busyRef = useRef(false);

  const handleCreate = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction("create");
    onRefusal(null);
    try {
      if (save) {
        await save(values);
        await respond(skillCardAnswer.saved(values.slug));
      } else {
        await respond({ kind: "save-skill", values });
      }
    } catch (cause) {
      onRefusal(cause instanceof Error ? cause.message : "技能未保存。");
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const handleDecline = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyAction("decline");
    try {
      await answer(respond, skillCardAnswer.declined());
    } finally {
      busyRef.current = false;
      setBusyAction(null);
    }
  };

  const busy = busyAction !== null;

  return (
    <DecisionCard
      actions={
        <>
          <Button
            disabled={busy}
            onClick={() => void handleCreate()}
            size="sm"
          >
            {busyAction === "create"
              ? "正在保存…"
              : replaces
                ? "替换它"
                : "创建"}
          </Button>
          <Button
            disabled={busy}
            onClick={() => void handleDecline()}
            size="sm"
            variant="outline"
          >
            {busyAction === "decline" ? "…" : "不要保存"}
          </Button>
        </>
      }
      eyebrow="需要你确认 · 技能草稿"
      icon={<IconWand className="size-4" />}
      subtitle={
        replaces
          ? `这将替换 ${replaces.title}，它是 ${replaces.ownership}。`
          : "直到按下按钮才会保存任何内容。"
      }
      testId="proposed-skill-card"
      title={titleFor(values.slug, replaces)}
      tone="warn"
      trailing={<Badge tone="caution">{"等待您"}</Badge>}
    >
      <DecisionInsetSlot>
        <dl className="grid grid-cols-[minmax(0,6.5rem)_1fr] gap-x-3 gap-y-1.5 text-xs">
          <dt className="truncate text-[var(--ink-4)]">{"命令"}</dt>
          <dd className="min-w-0 break-words font-mono text-[var(--ink-1)]">
            /{values.slug}
          </dd>
          <dt className="truncate text-[var(--ink-4)]">{"标题"}</dt>
          <dd className="min-w-0 break-words text-[var(--ink-1)]">
            {values.title}
          </dd>
          {values.summary ? (
            <>
              <dt className="truncate text-[var(--ink-4)]">{"单行命令"}</dt>
              <dd className="min-w-0 break-words text-[var(--ink-2)]">
                {values.summary}
              </dd>
            </>
          ) : null}
          {values.tools.length > 0 ? (
            <>
              <dt className="truncate text-[var(--ink-4)]">{"需要"}</dt>
              <dd className="min-w-0 break-words font-mono text-[11px] text-[var(--ink-2)]">
                {values.tools.join(", ")}
              </dd>
            </>
          ) : null}
        </dl>

        <div className="flex flex-col gap-1 border-t border-[var(--line)] pt-2">
          <p className="text-[11.5px] font-medium text-[var(--ink-4)]">
            {"指令"}
          </p>
          <p className="tl-inset-output max-h-56 text-xs">
            {values.instructions}
          </p>
        </div>

        {values.tools.length > 0 ? (
          <p className="text-[11.5px] text-[var(--ink-4)]">
            {
              "命名工具不会授予任何权限。只有管理员已授予机器人这些工具时，机器人才能使用。"
            }
          </p>
        ) : null}

        {refusal ? (
          <p className="text-xs text-[var(--sem-danger)]" role="alert">
            {refusal}
          </p>
        ) : null}
      </DecisionInsetSlot>
    </DecisionCard>
  );
}

function titleFor(
  slug: string | undefined,
  replaces: { title: string } | undefined,
): string {
  const name = slug ? `/${slug}` : "新技能";
  return replaces ? `替换 ${name}` : `创建 ${name}`;
}

function PutItOnABot({ slug }: { slug: string }) {
  return (
    <Link
      className="text-xs font-medium text-[var(--accent-ink)] underline underline-offset-2"
      search={{ edit: slug }}
      to="/settings/skills"
    >
      {"将其放在机器人上"}
    </Link>
  );
}

function Unwritable({
  problems,
  respond,
}: {
  problems: string[];
  respond: (result: unknown) => Promise<void>;
}) {
  const answered = useRef(false);
  useExternalConnection(true, () => {
    if (answered.current) return;
    answered.current = true;
    void answer(respond, skillCardAnswer.unwritable(problems));
  });

  return (
    <DecisionCard
      icon={<IconAlertTriangle className="size-4" />}
      settled
      settledSummary="机器人的草稿不是有效的技能，因此未保存任何内容。已告知如何修复。"
      state="failed"
      testId="proposed-skill-card"
      title="技能"
      tone="danger"
      trailing={<Badge tone="negative">{"未保存"}</Badge>}
    />
  );
}

function answer(
  respond: (result: unknown) => Promise<void>,
  sentence: string,
): Promise<void> {
  return respond(sentence).catch(() => {});
}
