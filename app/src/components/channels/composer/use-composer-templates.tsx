import type { PromptAreaHandle } from "prompt-area";
import {
  hasChips,
  type Segment,
  segmentsToPlainText,
} from "prompt-area/helpers";
import type * as React from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { presenceRef } from "@/lib/presence-flag";
import { ComposerCandidates } from "./candidate-strip";
import { useReportComposerShape } from "./dock";
import { insertTextAtSegmentOffset, type PromptTemplatePayload } from "./draft";

type UseComposerTemplatesParams = {
  candidatesAiContext:
    | readonly { role: "user" | "bot"; text: string }[]
    | undefined;
  candidatesBotId: string | null | undefined;
  draftKey: string | undefined;
  setValue: (value: React.SetStateAction<Segment[]>) => void;
  value: Segment[];
};

export function useComposerTemplates(params: UseComposerTemplatesParams) {
  const { candidatesAiContext, candidatesBotId, draftKey, setValue, value } =
    params;

  const composerFormRef = useMemo(() => presenceRef("has-composer"), []);
  const promptAreaRef = useRef<PromptAreaHandle>(null);
  /*
   * 本地输入候选（快捷短语 + 高频习惯）：跟着整份草稿的纯文本走，防抖 180ms 后按前缀问服务器。
   * 带 chip（@ / 命令）的草稿不出候选——填入是整框替换，chip 会被抹掉，宁可不出也不毁字。
   * 候选条只在文本稳定（防抖追平）时显示，打字中途不闪旧候选。
   */
  const acceptCandidate = useCallback((phrase: string) => {
    promptAreaRef.current?.setText(phrase);
    promptAreaRef.current?.focus();
  }, []);
  /*
   * 行内补全接受（PR6）：suffix 只追加——无 chip 是出 ghost 的前置条件，
   * 纯文本拼接不毁任何字；setText 之后焦点与 caret 回到编辑器末尾。
   */
  const acceptInlineCompletion = useCallback(
    (suffix: string) => {
      promptAreaRef.current?.setText(`${segmentsToPlainText(value)}${suffix}`);
      promptAreaRef.current?.focus();
    },
    [value],
  );
  const [hasCandidates, setHasCandidates] = useState(false);
  const [wrappedMultiline, setWrappedMultiline] = useState(false);
  const [pendingTemplate, setPendingTemplate] = useState<{
    template: PromptTemplatePayload;
    insertOffset: number;
  } | null>(null);
  const lastTemplateDraftKeyRef = useRef(draftKey);
  if (lastTemplateDraftKeyRef.current !== draftKey) {
    lastTemplateDraftKeyRef.current = draftKey;
    if (pendingTemplate !== null) {
      setPendingTemplate(null);
    }
  }
  const handleInsertPromptTemplate = useCallback(
    (resolvedText: string) => {
      const offset = pendingTemplate?.insertOffset ?? 0;
      setPendingTemplate(null);
      if (resolvedText) {
        setValue((current) =>
          insertTextAtSegmentOffset(current, offset, resolvedText),
        );
      }
      requestAnimationFrame(() => {
        promptAreaRef.current?.focus();
      });
    },
    [pendingTemplate, setValue],
  );
  const handleCancelPromptTemplate = useCallback(() => {
    setPendingTemplate(null);
    requestAnimationFrame(() => {
      promptAreaRef.current?.focus();
    });
  }, []);
  const reportDockShape = useReportComposerShape();
  /*
   * 候选条按表面显式启用（candidatesBotId !== undefined）：Composer 是叶子组件，
   * 没有 QueryClientProvider 的测试与表面照样渲染它，查询只在容器组件里发生。
   */
  const candidateStrip =
    candidatesBotId === undefined ? null : (
      <ComposerCandidates
        botId={candidatesBotId}
        {...(candidatesAiContext ? { aiContext: candidatesAiContext } : {})}
        hasChips={hasChips(value)}
        onAccept={acceptCandidate}
        onVisibilityChange={setHasCandidates}
        text={segmentsToPlainText(value).trim()}
      />
    );

  return {
    acceptInlineCompletion,
    candidateStrip,
    composerFormRef,
    handleCancelPromptTemplate,
    handleInsertPromptTemplate,
    hasCandidates,
    pendingTemplate,
    promptAreaRef,
    reportDockShape,
    setPendingTemplate,
    setWrappedMultiline,
    wrappedMultiline,
  };
}
