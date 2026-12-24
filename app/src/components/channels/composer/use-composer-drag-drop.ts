import { isSegmentsEmpty, type Segment } from "prompt-area/helpers";
import type * as React from "react";
import { type ChangeEvent, type DragEvent, useCallback, useRef } from "react";
import { useDocumentEvent } from "@/hooks";
import { MAX_IMAGE_BYTES } from "@/lib/channels/attachments";
import { setThreadUi } from "@/lib/chat/ui-memory";
import { normalizePickedImages } from "@/lib/image-normalize";
import { newId } from "@/lib/new-id";
import {
  claimedClipboardFiles,
  unacceptedDropReason,
} from "./composer-helpers";
import { screenPickedFiles } from "./picked-files";
import type { RejectedFile } from "./rejected-files";

type UseComposerDragDropParams = {
  canAttach: boolean;
  chatFileAgentId: string | null | undefined;
  containerRef: React.RefObject<HTMLDivElement | null>;
  disabled: boolean;
  disabledRef: React.RefObject<boolean>;
  draftKey: string | undefined;
  handleDragLeave: (event: DragEvent) => void;
  handsOff: boolean;
  onAttachWithoutChannel: ((files: File[]) => void) | undefined;
  setRejected: (value: React.SetStateAction<RejectedFile[]>) => void;
  stageFiles: (picked: readonly File[]) => Promise<void>;
  value: Segment[];
};

export function useComposerDragDrop(params: UseComposerDragDropParams) {
  const {
    canAttach,
    chatFileAgentId,
    containerRef,
    disabled,
    disabledRef,
    draftKey,
    handleDragLeave,
    handsOff,
    onAttachWithoutChannel,
    setRejected,
    stageFiles,
    value,
  } = params;

  const stagePastedImage = useCallback(
    (file: File) => {
      void stageFiles([file]);
    },
    [stageFiles],
  );

  // File-only pastes are captured before the attachment hook. They go through the same
  // size, type and count checks as the picker. Mixed text goes through handleRawPaste.
  const valueRef = useRef(value);
  valueRef.current = value;
  const handOff = useCallback(
    (files: File[]) => {
      if (!handsOff || files.length === 0) return;
      const finishHandOff = (candidateFiles: readonly File[]) => {
        // 先按 `stageFiles` 同样的规则筛一遍：全被拒（类型不支持、太大、太多）就不建草稿对话，拒收的说法留在这里。
        const screened = screenPickedFiles(candidateFiles, {
          alreadyStaged: 0,
          allowDocuments: Boolean(chatFileAgentId),
        });
        if (screened.rejected.length > 0) {
          setRejected((current) => [...current, ...screened.rejected]);
        }
        if (screened.accepted.length === 0) return;
        // 字先同步记下（平时是渲染后的 effect 写的），调用方接着就要把它挪到新对话的草稿键下。
        if (draftKey) {
          const current = valueRef.current;
          setThreadUi(draftKey, {
            draft: isSegmentsEmpty(current) ? undefined : current,
          });
        }
        onAttachWithoutChannel?.([...screened.accepted]);
      };
      if (files.some((file) => file.size > MAX_IMAGE_BYTES)) {
        void normalizePickedImages(files).then(({ files: normalized }) => {
          if (disabledRef.current) return;
          finishHandOff(normalized);
        });
        return;
      }
      finishHandOff(files);
    },
    [
      handsOff,
      draftKey,
      onAttachWithoutChannel,
      chatFileAgentId,
      setRejected,
      disabledRef,
    ],
  );
  const handOffPastedImage = useCallback(
    (file: File) => handOff([file]),
    [handOff],
  );

  useDocumentEvent(
    "paste",
    handsOff
      ? (event: ClipboardEvent) => {
          const files = claimedClipboardFiles(event, containerRef.current);
          if (!files) return;
          event.preventDefault();
          event.stopPropagation();
          handOff(files);
        }
      : null,
    true,
  );

  useDocumentEvent(
    "paste",
    canAttach
      ? (event: ClipboardEvent) => {
          const files = claimedClipboardFiles(event, containerRef.current);
          if (!files) return;
          event.preventDefault();
          event.stopPropagation();
          void stageFiles(files);
        }
      : null,
    true,
  );

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      /*
       * The hook's `dragOver` flag, put back down.
       *
       * NOTHING DRAWS IT TODAY, AND THIS IS STILL NOT DEAD CODE. `useAttachments` keeps a
       * `dragOver` boolean that its own chat components render a highlight from; this composer
       * does not destructure it and no border or overlay anywhere in `app/src` changes while a
       * file hovers. The comment that used to sit here said a missed drag-leave "would leave the
       * composer looking like a file is still hovering over it", which was describing a highlight
       * that does not exist — a reader chasing that sentence finds nothing.
       *
       * The call stays because the flag is the hook's, not ours: leaving it stuck at `true` after
       * a drop would hand a trap to whoever wires the highlight up, and they would have no reason
       * to suspect the drop path. It costs one function call per drop.
       */
      handleDragLeave(event);
      void stageFiles(Array.from(event.dataTransfer.files));
    },
    [handleDragLeave, stageFiles],
  );

  /**
   * The hook's leave handler, minus the leaves that are not leaves. `dragleave` fires every time the
   * pointer crosses into a CHILD of the drop zone, so the highlight drawn from `dragOver` would
   * flicker off and back on as a file moved over the editor and the toolbar.
   */
  const handleDropZoneLeave = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      const next = event.relatedTarget;
      if (next instanceof Node && event.currentTarget.contains(next)) return;
      handleDragLeave(event);
    },
    [handleDragLeave],
  );

  /**
   * THE DROP THIS COMPOSER CANNOT ACCEPT, CAUGHT ANYWAY — BECAUSE "NOT A DROP TARGET" IS NOT THE
   * SAME THING AS "IGNORES DROPS", AND THE DIFFERENCE IS THE WHOLE APP.
   *
   * An element becomes a drop target only when something calls `preventDefault` on its `dragover`.
   * With no handler at all — which is what `dropZone` used to spread whenever `canAttach` was
   * false — the composer is not a target, `drop` never fires on it, and the browser performs ITS
   * default for a file dropped on a document: it NAVIGATES THE TOP-LEVEL DOCUMENT TO THAT FILE.
   *
   * The comment this replaces called those "drag handlers it would only ignore". Ignoring is the
   * one thing that does not happen. The single-page app unloads and everything held in memory goes
   * with it: the sentence being typed on `/channel/new`, and on a `disabled` channel the entire
   * parked queue — whose own teardown effect in `conversation-view.tsx` never gets to run, because
   * the document is being REPLACED rather than unmounted, so the rows behind those parked messages
   * stay orphaned until the 24-hour sweep. The person sees their raw PNG on a blank page and
   * presses Back.
   *
   * ALWAYS INSTALLED; ONLY THE ACCEPTANCE IS CONDITIONAL. The states that reach here are the three
   * the `channelId` docblock names — `/channel/new`, the home screen, the onboarding poster — plus
   * every channel whose composer is `disabled`.
   *
   * THE APP-WIDE GUARD NOW EXISTS, AND THIS IS STILL NOT REDUNDANT. `useUnclaimedDropGuard` in
   * `routes/__root.tsx` refuses any drop nobody claimed, which covers the transcript, the sidebar,
   * the page margin and the onboarding poster's `pointer-events-none` composer — every surface a
   * leaf could never reach. It deliberately stands down the moment an event is already
   * `defaultPrevented`, because that is the browser's own signal that something in the tree owns
   * the drop. So the two do not fight, and they do different jobs: the root one can only refuse
   * silently, since it has no idea what the person was aiming at. This one KNOWS, and names the
   * file and the reason in `RejectedFiles`. Deleting it would turn a sentence into silence on the
   * one surface people actually aim files at.
   */
  const refuseDragOver = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    /*
     * `dropEffect = "none"` SO THE CURSOR TELLS THE TRUTH BEFORE THE PERSON LETS GO.
     *
     * `preventDefault` alone leaves the effect at its default, which draws the same copy-badge
     * cursor the working composer draws — so the guard would advertise an acceptance it is about
     * to refuse, and the refusal would then read as a bug rather than as an answer. "none" draws
     * the no-entry cursor and changes nothing else: the element is still a drop target, `drop`
     * still fires on it, and the browser still never gets the file.
     */
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = "none";
    }
  }, []);

  const refuseDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      // FIRST, AND UNCONDITIONALLY. Everything below this line is the explanation; this line is
      // the fix, and no branch of the explanation may be able to skip it.
      event.preventDefault();
      // `?.` and `??` because a drag event can reach a handler with no `dataTransfer` — happy-dom
      // builds one only when a test supplies it — and a throw here would be a page saved and a
      // refusal never written down.
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) {
        /*
         * A dragged link, or a selection of text, or a drag from another app carrying no file.
         * The default is still refused above — a dropped URL navigates just as a dropped file does
         * — but there is nothing to name and nothing was attempted, so a refusal written here
         * would be one invented for a gesture nobody made.
         */
        return;
      }
      /*
       * CHOSEN BY WHAT IS DEAD, NOT BY WHAT IS MISSING.
       *
       * This asked `attachmentsEnabled` — is there a channel — and got one of the four states
       * wrong. A composer that is BOTH `disabled` and channel-less was told "there is no
       * conversation here yet. Send this message first, then attach to the one it opens", while
       * the Send button beside the sentence is shut and pressing it does nothing. Advice that
       * cannot be followed is worse than none: it sends somebody to a control that is already
       * refusing them, and they conclude the app is broken rather than that this conversation is
       * over.
       *
       * `disabled` is the question actually being answered — CAN THIS PERSON DO THE THING THE
       * SENTENCE WILL TELL THEM TO DO. It is also the only one of the two that can be true while
       * the other is: `canAttach` is `attachmentsEnabled && !disabled`, so reaching here means at
       * least one is against us, and `disabled` is the one that makes the next step impossible.
       * The three states that were already right are unchanged: a live channel-less composer still
       * gets the "not yet" sentence, and a disabled channel still gets "can no longer take
       * messages".
       */
      const reason = unacceptedDropReason(
        disabled ? "cannot-send" : "no-conversation",
      );
      /*
       * `setRejected` directly rather than through `recordRejection`, which takes the SDK's
       * `UploadFailure` shape — a `file` plus a `message` — and would mean fabricating an upload
       * failure for a file no upload was ever attempted for. One line per file, matching every
       * other refusal on this composer: dropping two files on a dead channel is two files that did
       * not arrive, and folding them into one line loses which.
       */
      setRejected((current) => [
        ...current,
        ...files.map((file) => ({ id: newId(), name: file.name, reason })),
      ]);
    },
    [disabled, setRejected],
  );

  const handlePickedFiles = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const picked = Array.from(event.target.files ?? []);
      // Emptied so that picking the same file again still fires a change event: a file refused by
      // the screen above is a file somebody may well pick a second time by mistake, and an input
      // still holding it would silently do nothing.
      event.target.value = "";
      void stageFiles(picked);
    },
    [stageFiles],
  );

  return {
    handOff,
    handOffPastedImage,
    handleDrop,
    handleDropZoneLeave,
    handlePickedFiles,
    refuseDragOver,
    refuseDrop,
    stagePastedImage,
  };
}
