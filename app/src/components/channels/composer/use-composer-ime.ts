import type { Segment } from "prompt-area/helpers";
import type * as React from "react";
import { useCallback } from "react";
import { useElementEvent } from "@/hooks";
import {
  applyCommandChips,
  type CommandOption,
  enforceSingleAgent,
  type PromptTemplatePayload,
} from "./draft";

type UseComposerImeParams = {
  commandsRef: React.RefObject<readonly CommandOption[]>;
  compact: boolean;
  composingRef: React.RefObject<boolean>;
  containerRef: React.RefObject<HTMLDivElement | null>;
  pendingChangeRef: React.RefObject<Segment[] | null>;
  setComposing: (value: React.SetStateAction<boolean>) => void;
  setPendingTemplate: (
    value: React.SetStateAction<{
      template: PromptTemplatePayload;
      insertOffset: number;
    } | null>,
  ) => void;
  setValue: (value: React.SetStateAction<Segment[]>) => void;
};

export function useComposerIme(params: UseComposerImeParams) {
  const {
    commandsRef,
    compact,
    composingRef,
    containerRef,
    pendingChangeRef,
    setComposing,
    setPendingTemplate,
    setValue,
  } = params;

  const handleChange = useCallback(
    (next: Segment[]) => {
      // See `composingRef`: the editor keeps the composing text in its own DOM until the IME closes.
      if (composingRef.current) {
        pendingChangeRef.current = next;
        return;
      }
      const { segments, actionEntries } = applyCommandChips(
        enforceSingleAgent(next),
        commandsRef.current,
      );
      setValue(segments);
      // Run after the commit so an action that navigates or opens a panel is not fighting the
      // editor's own state update for the same tick.
      for (const entry of actionEntries) {
        entry.run({
          openPromptTemplate: (template) => {
            setPendingTemplate({ template, insertOffset: entry.offset });
          },
        });
      }
    },
    // Deliberately empty: see "STABLE EDITOR INPUTS" above.
    [setPendingTemplate, setValue, composingRef, commandsRef, pendingChangeRef],
  );

  /**
   * Apply whatever the IME produced while the composition was open, once it closes.
   *
   * Command chips are resolved here rather than in `handleChange` so a slash command that was
   * typed as part of the composition takes effect on the committed text.
   */
  const flushPendingChange = useCallback(() => {
    const next = pendingChangeRef.current;
    pendingChangeRef.current = null;
    if (!next) return;
    const { segments, actionEntries } = applyCommandChips(
      enforceSingleAgent(next),
      commandsRef.current,
    );
    setValue(segments);
    for (const entry of actionEntries) {
      entry.run({
        openPromptTemplate: (template) => {
          setPendingTemplate({ template, insertOffset: entry.offset });
        },
      });
    }
  }, [pendingChangeRef, setValue, setPendingTemplate, commandsRef]);

  /**
   * COMPOSITION IS TRACKED ON THE DOM, NOT THROUGH REACT STATE, for the reason `composingRef`
   * records: a render mid-composition is exactly what cancelled it. `setComposing` below does not
   * contradict that — see its comment: it changes the placeholder only, never `value`.
   *
   * THE BLUR RESET IS NOT BELT AND BRACES. `compositionend` is the only event that clears the flag,
   * and an interrupted composition does not always deliver one — switching windows, clicking away,
   * an IME that cancels on focus loss. Without a second way out, the flag stayed true for the rest
   * of the session and every later keystroke was held instead of committed: the box would show the
   * text and send nothing of it, which is worse than the bug this file fixes. A blurred editor
   * cannot still be composing, and whatever it holds at that moment is committed text.
   */
  const imeRebindKey = compact ? 1 : 0;
  useElementEvent(
    containerRef,
    "compositionstart",
    () => {
      composingRef.current = true;
      setComposing(true);
    },
    true,
    imeRebindKey,
  );
  useElementEvent(
    containerRef,
    "compositionend",
    () => {
      composingRef.current = false;
      setComposing(false);
      flushPendingChange();
    },
    true,
    imeRebindKey,
  );
  useElementEvent(
    containerRef,
    "blur",
    () => {
      if (!composingRef.current) return;
      composingRef.current = false;
      setComposing(false);
      flushPendingChange();
    },
    true,
    imeRebindKey,
  );

  return {
    handleChange,
  };
}
