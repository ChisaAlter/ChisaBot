import type { PromptAreaHandle } from "prompt-area";
import type { Segment } from "prompt-area/helpers";
import type * as React from "react";
import { type SubmitEvent, useRef } from "react";
import { useExternalConnection } from "@/hooks";
import { objectConnectionKey } from "@/lib/connection-key";
import type { DictationSession, DictationState } from "@/lib/dictation/session";

type UseComposerPostSubmitParams = {
  activeComposerRef: React.RefObject<() => boolean>;
  autoFocus: boolean;
  claimedAutoFocus: React.RefObject<boolean>;
  dictation: {
    session: DictationSession;
    state: DictationState;
    available: boolean;
    supported: boolean;
    busy: boolean;
  };
  disabled: boolean;
  isBusy: boolean;
  promptAreaRef: React.RefObject<PromptAreaHandle | null>;
  sendDictatedDraft: React.RefObject<boolean>;
  submitDraft: (segments: Segment[]) => Promise<void>;
  value: Segment[];
  wantsFocus: React.RefObject<boolean>;
};

export function useComposerPostSubmit(params: UseComposerPostSubmitParams) {
  const {
    activeComposerRef,
    autoFocus,
    claimedAutoFocus,
    dictation,
    disabled,
    isBusy,
    promptAreaRef,
    sendDictatedDraft,
    submitDraft,
    value,
    wantsFocus,
  } = params;

  // Submit after the transcript has been committed to the latest draft. The ref is consumed
  // before invoking the normal send path, so rerenders and StrictMode cannot submit twice.
  useExternalConnection(
    `${objectConnectionKey(value)}\0${objectConnectionKey(submitDraft)}`,
    () => {
      if (!sendDictatedDraft.current) return;
      sendDictatedDraft.current = false;
      void submitDraft(value);
    },
  );

  const wasDictating = useRef(false);
  /**
   * Put the caret back the moment the composer can accept it again.
   *
   * Keyed off the editor becoming interactive rather than off the send resolving, so it survives
   * whatever the parent does with `pending` in between — and it runs after the commit, which is the
   * only point at which the element is enabled and focusable.
   *
   * Dictation may return focus when it finishes; `autoFocus` runs once for this visible composer.
   * Completion of an ordinary send does not move focus away from the person's current control.
   */
  useExternalConnection(
    `${autoFocus ? 1 : 0}\0${disabled ? 1 : 0}\0${isBusy ? 1 : 0}\0${dictation.busy ? 1 : 0}`,
    () => {
      if (wasDictating.current && !dictation.busy) wantsFocus.current = true;
      wasDictating.current = dictation.busy;
      if (
        disabled ||
        isBusy ||
        dictation.busy ||
        !activeComposerRef.current()
      ) {
        return;
      }
      const owed =
        wantsFocus.current || (autoFocus && !claimedAutoFocus.current);
      if (!owed) {
        return;
      }
      wantsFocus.current = false;
      claimedAutoFocus.current = true;
      promptAreaRef.current?.focus();
    },
  );

  const handleFormSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submitDraft(value);
  };

  return {
    handleFormSubmit,
  };
}
