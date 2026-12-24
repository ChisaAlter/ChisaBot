import type { PromptAreaHandle } from "prompt-area";
import {
  isSegmentsEmpty,
  mergeAdjacentTextSegments,
  type Segment,
  text,
} from "prompt-area/helpers";
import type * as React from "react";
import { useCallback, useRef, useState } from "react";
import { syncActiveQuoteHighlights } from "@/components/chat/reply-quote";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  type ComposerQuotePayload,
  composerTargetPath,
  currentChatTargetPath,
  mergeComposerQuotes,
  receiveComposerInputs,
} from "@/lib/chat/quote-event";
import {
  type RestoredQuotedSend,
  setThreadUi,
  threadUi,
} from "@/lib/chat/ui-memory";
import { objectConnectionKey } from "@/lib/connection-key";
import { t } from "@/lib/i18n";
import { useKeptVisibility } from "@/lib/kept-visible";

type UseComposerReplyQuoteParams = {
  channelId: string | undefined;
  disabled: boolean;
  draftKey: string | undefined;
  modelPickerSeqRef: React.RefObject<number>;
  onRevealModelPicker: (() => void) | undefined;
  promptAreaRef: React.RefObject<PromptAreaHandle | null>;
  setModelPickerOpenRequestId: (value: React.SetStateAction<number>) => void;
  setValue: (value: React.SetStateAction<Segment[]>) => void;
};

export function useComposerReplyQuote(params: UseComposerReplyQuoteParams) {
  const {
    channelId,
    disabled,
    draftKey,
    modelPickerSeqRef,
    onRevealModelPicker,
    promptAreaRef,
    setModelPickerOpenRequestId,
    setValue,
  } = params;

  const [replyQuotes, setReplyQuotes] = useState<ComposerQuotePayload[]>(() => {
    const savedDraft = threadUi(draftKey);
    const initial =
      savedDraft?.quotes ?? (savedDraft?.quote ? [savedDraft.quote] : []);
    if (initial.length === 0) return [];
    const restoredList =
      savedDraft?.restoredSend?.quotes ??
      (savedDraft?.restoredSend?.quote
        ? [savedDraft.restoredSend.quote]
        : null);
    return restoredList &&
      JSON.stringify(initial) === JSON.stringify(restoredList)
      ? [...restoredList]
      : [...initial];
  });
  const replyQuotesRef = useRef(replyQuotes);
  const savedQuotesRef = useRef(replyQuotes);
  replyQuotesRef.current = replyQuotes;
  const quoteRevision = useRef(0);
  const restoredQuotedSend = useRef<RestoredQuotedSend | null>(
    threadUi(draftKey)?.restoredSend ?? null,
  );
  const uncertainDraft = useRef(false);
  useExternalConnection(
    draftKey ? `${draftKey}\0${objectConnectionKey(replyQuotes)}` : false,
    () => {
      if (!draftKey || savedQuotesRef.current === replyQuotes) return;
      savedQuotesRef.current = replyQuotes;
      const restored = restoredQuotedSend.current;
      const persistedQuotes =
        uncertainDraft.current &&
        restored?.quotes &&
        JSON.stringify(restored.quotes) === JSON.stringify(replyQuotes)
          ? []
          : replyQuotes;
      setThreadUi(draftKey, {
        quotes: persistedQuotes.length > 0 ? persistedQuotes : undefined,
      });
    },
  );
  const removeReplyQuote = useCallback((index: number) => {
    quoteRevision.current++;
    const next = replyQuotesRef.current.filter((_, idx) => idx !== index);
    replyQuotesRef.current = next;
    setReplyQuotes(next);
  }, []);
  const clearAllReplyQuotes = useCallback(() => {
    quoteRevision.current++;
    replyQuotesRef.current = [];
    setReplyQuotes([]);
  }, []);
  const visibility = useKeptVisibility();
  const targetPath = composerTargetPath(channelId, draftKey);
  const highlightScopeKey = `${targetPath}\0${draftKey ?? ""}`;
  useExternalConnection(
    `${disabled ? 1 : 0}\0${highlightScopeKey}\0${objectConnectionKey(replyQuotes)}\0${objectConnectionKey(visibility)}`,
    () => {
      const sync = () => {
        const visible = !disabled && visibility.get();
        syncActiveQuoteHighlights(
          highlightScopeKey,
          visible ? replyQuotes : [],
        );
      };
      sync();
      const off = visibility.subscribe(sync);
      return () => {
        off();
        syncActiveQuoteHighlights(highlightScopeKey, []);
      };
    },
  );
  const activeComposer = () =>
    visibility.get() && currentChatTargetPath() === targetPath;
  const activeComposerRef = useRef(activeComposer);
  activeComposerRef.current = activeComposer;
  const onRevealModelPickerRef = useRef(onRevealModelPicker);
  onRevealModelPickerRef.current = onRevealModelPicker;
  useExternalConnection(
    `${disabled ? 1 : 0}\0${targetPath}\0${objectConnectionKey(visibility)}`,
    () => {
      const receiver = receiveComposerInputs({
        targetPath,
        active: () => !disabled && activeComposerRef.current(),
        consume: (input) => {
          if (input.kind === "open-model-picker") {
            onRevealModelPickerRef.current?.();
            setModelPickerOpenRequestId(++modelPickerSeqRef.current);
            return;
          }
          let shouldFocusEditor = true;
          const addition =
            input.kind === "quote" ? input.quote.prompt?.trim() : input.text;
          if (input.kind === "quote") {
            shouldFocusEditor = input.quote.mode !== "append";
            const merged = mergeComposerQuotes(
              replyQuotesRef.current,
              input.quote,
            );
            if (
              merged.overBudget &&
              merged.quotes.length === replyQuotesRef.current.length
            ) {
              toast.info(t("composer.quoteLimit"));
            } else if (!merged.duplicate) {
              quoteRevision.current++;
              replyQuotesRef.current = merged.quotes;
              setReplyQuotes(merged.quotes);
            }
          }
          if (addition) {
            setValue((current) =>
              mergeAdjacentTextSegments([
                ...current,
                text(isSegmentsEmpty(current) ? addition : `\n${addition}`),
              ]),
            );
          }
          if (shouldFocusEditor) {
            requestAnimationFrame(() => {
              if (!activeComposerRef.current()) return;
              promptAreaRef.current?.focus();
              promptAreaRef.current?.setCursorToEnd();
            });
          }
        },
      });
      const off = visibility.subscribe(() => {
        if (!visibility.get()) setModelPickerOpenRequestId(0);
        receiver.flush();
      });
      return () => {
        off();
        receiver.dispose();
        setModelPickerOpenRequestId(0);
      };
    },
  );

  return {
    activeComposerRef,
    clearAllReplyQuotes,
    quoteRevision,
    removeReplyQuote,
    replyQuotes,
    replyQuotesRef,
    restoredQuotedSend,
    setReplyQuotes,
    targetPath,
    uncertainDraft,
  };
}
