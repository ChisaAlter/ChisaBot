import type { PromptAreaHandle } from "prompt-area";
import {
  isSegmentsEmpty,
  mergeAdjacentTextSegments,
  type Segment,
  text,
} from "prompt-area/helpers";
import type * as React from "react";
import { useRef, useState } from "react";
import { useExternalConnection } from "@/hooks";
import {
  type ComposerQuotePayload,
  composerTargetPath,
  currentChatTargetPath,
  receiveComposerInputs,
} from "@/lib/chat/quote-event";
import { setThreadUi, threadUi } from "@/lib/chat/ui-memory";
import { objectConnectionKey } from "@/lib/connection-key";
import { useKeptVisibility } from "@/lib/kept-visible";

type UseComposerReplyQuoteParams = {
  channelId: string | undefined;
  disabled: boolean;
  draftKey: string | undefined;
  modelPickerSeqRef: React.RefObject<number>;
  promptAreaRef: React.RefObject<PromptAreaHandle | null>;
  setExpanded: (next: boolean) => void;
  setModelPickerOpenRequestId: (value: React.SetStateAction<number>) => void;
  setValue: (value: React.SetStateAction<Segment[]>) => void;
};

export function useComposerReplyQuote(params: UseComposerReplyQuoteParams) {
  const {
    channelId,
    disabled,
    draftKey,
    modelPickerSeqRef,
    promptAreaRef,
    setExpanded,
    setModelPickerOpenRequestId,
    setValue,
  } = params;

  const [replyQuote, setReplyQuote] = useState<ComposerQuotePayload | null>(
    () => {
      const draft = threadUi(draftKey);
      if (!draft?.quote) return null;
      // JSON restored these as separate objects; share identity only for the same saved quote.
      return draft.restoredSend?.quote &&
        JSON.stringify(draft.quote) === JSON.stringify(draft.restoredSend.quote)
        ? draft.restoredSend.quote
        : draft.quote;
    },
  );
  const replyQuoteRef = useRef(replyQuote);
  const savedQuoteRef = useRef(replyQuote);
  replyQuoteRef.current = replyQuote;
  const quoteRevision = useRef(0);
  const restoredQuotedSend = useRef<{
    fullText: string;
    bodyText: string;
    quote: ComposerQuotePayload | null;
  } | null>(threadUi(draftKey)?.restoredSend ?? null);
  const uncertainDraft = useRef(false);
  useExternalConnection(
    draftKey
      ? `${draftKey}\0${replyQuote ? objectConnectionKey(replyQuote) : 0}`
      : false,
    () => {
      if (!draftKey || savedQuoteRef.current === replyQuote) return;
      savedQuoteRef.current = replyQuote;
      const restored = restoredQuotedSend.current;
      const quote =
        uncertainDraft.current && restored?.quote === replyQuote
          ? null
          : replyQuote;
      setThreadUi(draftKey, { quote: quote ?? undefined });
    },
  );
  const visibility = useKeptVisibility();
  const targetPath = composerTargetPath(channelId, draftKey);
  const activeComposer = () =>
    visibility.get() && currentChatTargetPath() === targetPath;
  const activeComposerRef = useRef(activeComposer);
  activeComposerRef.current = activeComposer;
  useExternalConnection(
    `${disabled ? 1 : 0}\0${targetPath}\0${objectConnectionKey(visibility)}`,
    () => {
      const receiver = receiveComposerInputs({
        targetPath,
        active: () => !disabled && activeComposerRef.current(),
        consume: (input) => {
          if (input.kind === "open-model-picker") {
            setExpanded(true);
            setModelPickerOpenRequestId(++modelPickerSeqRef.current);
            return;
          }
          const addition =
            input.kind === "quote" ? input.quote.prompt?.trim() : input.text;
          if (input.kind === "quote") {
            quoteRevision.current++;
            replyQuoteRef.current = input.quote;
            setReplyQuote(input.quote);
          }
          if (addition) {
            setValue((current) =>
              mergeAdjacentTextSegments([
                ...current,
                text(isSegmentsEmpty(current) ? addition : `\n${addition}`),
              ]),
            );
          }
          requestAnimationFrame(() => {
            if (!activeComposerRef.current()) return;
            promptAreaRef.current?.focus();
            promptAreaRef.current?.setCursorToEnd();
          });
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
    quoteRevision,
    replyQuote,
    replyQuoteRef,
    restoredQuotedSend,
    setReplyQuote,
    uncertainDraft,
  };
}
