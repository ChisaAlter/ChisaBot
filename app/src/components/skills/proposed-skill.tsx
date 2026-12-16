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
      onRefusal(
        cause instanceof Error ? cause.message : "保存技能失败，请重试。",
      );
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
          <Button disabled={busy} onClick={() => void handleCreate()} size="sm">
            {busyAction === "create"
              ? "保存中…"
              : replaces
                ? "确认替换"
                : "创建技能"}
          </Button>
          <Button
            disabled={busy}
            onClick={() => void handleDecline()}
            size="sm"
            variant="outline"
          >
            {busyAction === "decline" ? "处理中…" : "不保存"}
          </Button>
        </>
      }
      eyebrow="需要你确认 · 技能草稿"
      icon={<IconWand className="size-4" />}
      subtitle={
        replaces ? describeReplacement(replaces) : "确认前不会保存任何更改。"
      }
      testId="proposed-skill-card"
      title={titleFor(values.slug, replaces)}
      tone="warn"
      trailing={<Badge tone="caution">{"待确认"}</Badge>}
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
              <dt className="truncate text-[var(--ink-4)]">{"简介"}</dt>
              <dd className="min-w-0 break-words text-[var(--ink-2)]">
                {values.summary}
              </dd>
            </>
          ) : null}
          {values.tools.length > 0 ? (
            <>
              <dt className="truncate text-[var(--ink-4)]">{"依赖工具"}</dt>
              <dd className="min-w-0 break-words font-mono text-[11px] text-[var(--ink-2)]">
                {values.tools.join(", ")}
              </dd>
            </>
          ) : null}
        </dl>

        <div className="flex flex-col gap-1 border-t border-[var(--line)] pt-2">
          <p className="text-[11.5px] font-medium text-[var(--ink-4)]">
            {"方法说明"}
          </p>
          <p className="tl-inset-output max-h-56 text-xs">
            {values.instructions}
          </p>
        </div>

        {values.tools.length > 0 ? (
          <p className="text-[11.5px] text-[var(--ink-4)]">
            {
              "声明依赖工具不会自动授予权限；仅当管理员已为机器人授权相应工具时才可调用。"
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

function describeReplacement(replaces: {
  title: string;
  ownership: string;
}): string {
  switch (replaces.ownership) {
    case "yours":
      return `将覆盖你现有的「${replaces.title}」技能。`;
    case "the deployment's":
      return `将覆盖当前部署共享的「${replaces.title}」技能。`;
    case "someone else's":
      return `同名技能「${replaces.title}」归他人所有。`;
    default:
      return `将覆盖现有的「${replaces.title}」（${replaces.ownership}）。`;
  }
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
      {"配置技能"}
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
      settledSummary="机器人生成的技能格式有误，未保存；已自动反馈错误原因供其修正。"
      state="failed"
      testId="proposed-skill-card"
      title="技能草稿无效"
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
