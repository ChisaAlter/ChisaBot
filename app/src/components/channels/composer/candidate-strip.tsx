import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useElementSync, useInterval, useTimeout } from "@/hooks";
import { reportHabitFeedbackMutationOptions } from "@/lib/composer/mutations";
import {
  type ComposerCandidate,
  composerAiSuggestionsQueryOptions,
  composerCandidatesQueryOptions,
  composerSettingsQueryOptions,
} from "@/lib/composer/queries";

/**
 * 本地输入候选条：快捷短语与高频习惯，按服务器的排序原样渲染。
 *
 * 呈现在编辑器正上方，点击把整句填进输入框（不发送）。候选条是被动的：
 * 不参与键盘焦点以外的任何输入语义，中文输入法组合期间也只是安静待着——
 * 它从不往里写字，只有人点了才写。
 */

const PREVIEW_MAX = 42;

function preview(text: string): string {
  return text.length > PREVIEW_MAX ? `${text.slice(0, PREVIEW_MAX)}…` : text;
}

export function CandidateStrip({
  candidates,
  onAccept,
}: {
  candidates: readonly ComposerCandidate[];
  onAccept: (text: string) => void;
}) {
  if (candidates.length === 0) return null;
  return (
    <fieldset
      aria-label="输入候选"
      className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0 px-0.5 pb-1"
    >
      {candidates.map((candidate) => (
        <button
          aria-label={`填入候选：${candidate.text}`}
          className="max-w-full truncate rounded-full border border-[var(--control-border)] bg-[var(--control-bg)] px-2.5 py-1 text-left text-[var(--ink-2)] text-xs transition-colors hover:border-[var(--accent)] hover:bg-[var(--accent-soft)] hover:text-[var(--accent-ink)] focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-1"
          data-surface="control"
          key={candidate.text}
          onClick={() => onAccept(candidate.text)}
          title={candidate.text}
          type="button"
        >
          {candidate.source === "ai" ? (
            <span className="mr-1 font-semibold text-[var(--accent-ink)]">
              {"AI"}
            </span>
          ) : null}
          {preview(candidate.text)}
        </button>
      ))}
    </fieldset>
  );
}

/**
 * 候选条的容器：防抖、查询、门控全部收在这里。Composer 本体不直接碰查询——
 * 它是叶子组件，测试与若干表面在没有 QueryClientProvider 的地方渲染它；
 * 只有显式传了 candidatesBotId 的表面才会挂载本组件，查询也只在这里发生。
 */
export function ComposerCandidates({
  botId,
  text,
  hasChips,
  aiContext,
  onAccept,
  onVisibilityChange,
}: {
  botId: string | null;
  /** 最近对话上下文（AI 建议用，PR5）：输入为空且设置开启时出下一步建议。 */
  aiContext?: readonly { role: "user" | "bot"; text: string }[];
  /** 当前草稿纯文本（trim 后）；空串不出候选。 */
  text: string;
  /** 草稿带 @/命令 chip 时不出候选：填入是整框替换，不能毁字。 */
  hasChips: boolean;
  onAccept: (text: string) => void;
  /** 通知外层 Composer 当前是否展示候选条（用于 pill -> card 形态切换）。 */
  onVisibilityChange?: (visible: boolean) => void;
}) {
  const [prefix, setPrefix] = useState("");
  useTimeout(() => setPrefix(text), 180, text);
  const query = useQuery(composerCandidatesQueryOptions(botId, prefix));

  // AI 建议（PR5）：输入为空、设置开启、有对话上下文时，prefetch 下一步建议。
  // key 取上下文尾部指纹——新消息到达 key 变化自然重取，服务端 60s 缓存与限流兜底成本。
  const settingsQuery = useQuery(composerSettingsQueryOptions());
  const aiEnabled = settingsQuery.data?.aiEnabled === true;
  const contextKey = (aiContext ?? [])
    .map(
      (message) =>
        `${message.role}:${message.text.length}:${message.text.slice(0, 40)}`,
    )
    .join("|");
  const showAi =
    aiEnabled && text.length === 0 && !hasChips && contextKey.length > 0;
  const aiQuery = useQuery(
    composerAiSuggestionsQueryOptions(
      botId,
      showAi ? contextKey : "",
      aiContext ?? [],
    ),
  );

  const local =
    text.length > 0 && text === prefix && !hasChips ? (query.data ?? []) : [];
  const ai = showAi ? (aiQuery.data ?? []) : [];
  const seen = new Set<string>();
  const candidates: ComposerCandidate[] = [];
  for (const candidate of [...local, ...ai]) {
    const key = candidate.text.replace(/\s+/g, " ").trim().toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
    if (candidates.length >= 5) break;
  }
  /*
   * 习惯反馈记账（PR7）：只对 habit 来源候选计数（phrase 是用户自维护、ai 无习惯行）。
   * shown：候选进入条时记一次；accepted：点选时记；ignored：候选从条上消失且未被点选时记。
   * useElementSync 的 cleanup 天然是「消失」的语义——候选列表变化或组件卸载都会触发。
   * 事件进队列按 3s 合批上报；被动记账，失败静默。
   */
  const stripRef = useRef<HTMLDivElement | null>(null);
  const queueRef = useRef<
    { kind: "shown" | "accepted" | "ignored"; text: string }[]
  >([]);
  const shownPendingRef = useRef(new Set<string>());
  const feedback = useMutation(reportHabitFeedbackMutationOptions());
  const feedbackRef = useRef(feedback);
  feedbackRef.current = feedback;
  useInterval(() => {
    const queue = queueRef.current;
    if (!botId || queue.length === 0) return;
    queueRef.current = [];
    feedbackRef.current.mutate({ botId, events: queue }, { onError: () => {} });
  }, 3_000);
  const candidatesKey = candidates.map((c) => c.text).join("|");
  const prevHabitsRef = useRef(new Set<string>());
  useElementSync(stripRef, candidatesKey, () => {
    const current = new Set(
      candidates.filter((c) => c.source === "habit").map((c) => c.text),
    );
    for (const text of current) {
      if (!prevHabitsRef.current.has(text)) {
        queueRef.current.push({ kind: "shown", text });
        shownPendingRef.current.add(text);
      }
    }
    for (const text of prevHabitsRef.current) {
      if (!current.has(text) && shownPendingRef.current.has(text)) {
        shownPendingRef.current.delete(text);
        queueRef.current.push({ kind: "ignored", text });
      }
    }
    prevHabitsRef.current = current;
    return () => {
      // 组件卸载：仍在展示的 habit 候选按 ignored 收尾（近似语义，被动记账可接受）。
      for (const text of shownPendingRef.current) {
        queueRef.current.push({ kind: "ignored", text });
      }
      shownPendingRef.current.clear();
      prevHabitsRef.current = new Set();
    };
  });
  const acceptWithFeedback = (text: string) => {
    if (shownPendingRef.current.has(text)) {
      shownPendingRef.current.delete(text);
      queueRef.current.push({ kind: "accepted", text });
    }
    onAccept(text);
  };

  const hasVisibleCandidates = candidates.length > 0;
  const onVisibilityChangeRef = useRef(onVisibilityChange);
  onVisibilityChangeRef.current = onVisibilityChange;
  useElementSync(stripRef, hasVisibleCandidates, () => {
    onVisibilityChangeRef.current?.(hasVisibleCandidates);
    return () => {
      onVisibilityChangeRef.current?.(false);
    };
  });

  return (
    <div
      className={hasVisibleCandidates ? "pb-2" : undefined}
      ref={stripRef}
    >
      <CandidateStrip candidates={candidates} onAccept={acceptWithFeedback} />
    </div>
  );
}
