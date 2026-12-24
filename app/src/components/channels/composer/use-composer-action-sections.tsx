import type * as React from "react";
import type { ChangeEvent, DragEvent } from "react";
import type { Attachment } from "@/lib/chat/attachment-state";
import type { BusySendMode } from "@/lib/chat/busy-send-mode";
import type { ComposerQuotePayload } from "@/lib/chat/quote-event";
import { useT } from "@/lib/i18n";
import { Button } from "../../ui/button";
import {
  FILE_PICKER_ACCEPT,
  FILE_PICKER_ACCEPT_WITH_DOCUMENTS,
} from "./attachments";
import { Collapse } from "./collapse";
import {
  ComposerActionButton,
  type ComposerActionState,
} from "./composer-action-button";
import {
  STOP_ICON,
  StopFailedButton,
  tooManyStagedReason,
} from "./composer-helpers";

type UseComposerActionSectionsParams = {
  actionClassName: string;
  attachmentsEnabled: boolean;
  busySendMode?: BusySendMode;
  canAttach: boolean;
  canSend: boolean;
  canStop: boolean;
  canStopWhileRunning: boolean;
  chatFileAgentId: string | null | undefined;
  configureModelBtnRef: React.RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  draft: {
    text: string;
    agentId: string | null;
    commandIds: string[];
    isEmpty: boolean;
    attachments: Attachment[];
  };
  effectiveIsAdmin: boolean;
  fileInputRef: React.RefObject<HTMLInputElement | null>;
  handOff: (files: File[]) => void;
  handOffInputRef: React.RefObject<HTMLInputElement | null>;
  handleConfigureModel: () => void;
  handleDragOver: (event: DragEvent) => void;
  handleDrop: (event: DragEvent<HTMLDivElement>) => void;
  handleDropZoneLeave: (event: DragEvent<HTMLDivElement>) => void;
  handlePickedFiles: (event: ChangeEvent<HTMLInputElement>) => void;
  handsOff: boolean;
  modelSetupReturnTo: string | undefined;
  needsModelSetup: boolean;
  onRetryStop: (() => void) | undefined;
  onStop: (() => void) | undefined;
  parking: boolean;
  preventFocusLoss: (event: { preventDefault: () => void }) => void;
  refuseDragOver: (event: DragEvent<HTMLDivElement>) => void;
  refuseDrop: (event: DragEvent<HTMLDivElement>) => void;
  replyQuotes: ComposerQuotePayload[];
  sendLabel: string;
  sendTitle?: string;
  stopFailed: boolean;
  stopping: boolean;
  tooManyStaged: boolean;
};

export function useComposerActionSections(
  params: UseComposerActionSectionsParams,
) {
  const t = useT();
  const {
    actionClassName,
    attachmentsEnabled,
    busySendMode = "smart",
    canAttach,
    canSend,
    canStop,
    canStopWhileRunning,
    chatFileAgentId,
    configureModelBtnRef,
    disabled,
    draft,
    effectiveIsAdmin,
    fileInputRef,
    handOff,
    handOffInputRef,
    handleConfigureModel,
    handleDragOver,
    handleDrop,
    handleDropZoneLeave,
    handlePickedFiles,
    handsOff,
    modelSetupReturnTo,
    needsModelSetup,
    onRetryStop,
    onStop,
    parking,
    preventFocusLoss,
    refuseDragOver,
    refuseDrop,
    replyQuotes,
    sendLabel,
    sendTitle,
    stopFailed,
    stopping,
    tooManyStaged,
  } = params;

  const compactStopAction =
    parking && canStopWhileRunning ? (
      stopFailed && onRetryStop ? (
        <StopFailedButton
          className="glass-composer-icon"
          onRetry={onRetryStop}
        />
      ) : stopping ? (
        <Button
          aria-label={t("chat.composer.stoppingAria")}
          className="glass-composer-icon w-auto whitespace-nowrap px-2.5 text-xs"
          data-testid="composer-stopping"
          disabled
          onMouseDown={preventFocusLoss}
          size="sm"
          style={{ width: "auto" }}
          type="button"
          variant="ghost"
        >
          {t("chat.composer.stopping")}
        </Button>
      ) : (
        <Button
          aria-label={t("chat.composer.stopAria")}
          className="glass-composer-icon shrink-0"
          data-testid="composer-stop"
          onClick={onStop}
          onMouseDown={preventFocusLoss}
          size="icon"
          title={t("chat.composer.stopTitle")}
          type="button"
          variant="ghost"
        >
          {STOP_ICON}
        </Button>
      )
    ) : null;
  const primaryState: ComposerActionState =
    stopFailed && onRetryStop && !parking
      ? "retry-stop"
      : canStop && stopping
        ? "stopping"
        : canStop
          ? "stop"
          : !disabled && needsModelSetup && effectiveIsAdmin
            ? "configure-model"
            : parking
              ? busySendMode === "queue"
                ? "queue-insert"
                : "direct-insert"
              : "send";

  const showModelUnconfiguredStatus =
    !disabled && needsModelSetup && !effectiveIsAdmin && !(stopFailed && onRetryStop && !parking) && !canStop;

  const primaryAction = showModelUnconfiguredStatus ? (
    <span
      className="inline-flex h-[32px] shrink-0 items-center whitespace-nowrap rounded-full border border-[var(--control-border)] bg-[var(--control-bg)] px-3 text-[var(--ink-3)] text-xs"
      data-surface="control"
      data-testid="composer-model-unconfigured-status"
      role="status"
    >
      {t("chat.composer.adminModelHint")}
    </span>
  ) : (
    <>
      {compactStopAction}
      <ComposerActionButton
        actionClassName={actionClassName}
        canSend={canSend}
        configureModelBtnRef={configureModelBtnRef}
        key="primary"
        modelSetupReturnTo={modelSetupReturnTo}
        onConfigureModel={handleConfigureModel}
        onRetryStop={onRetryStop}
        onStop={onStop}
        preventFocusLoss={preventFocusLoss}
        sendLabel={sendLabel}
        sendTitle={sendTitle}
        state={primaryState}
      />
    </>
  );

  /**
   * EVERY COMPOSER IS A DROP TARGET. What changes with `canAttach` is what happens to the file,
   * never whether the browser gets to keep it — see `refuseDragOver` above for what an
   * uninstalled `dragover` handler actually does to this app.
   *
   * SPREAD ON THE CONTAINER, NOT ON THE FORM, AND THE DIFFERENCE IS A REAL GAP THAT WAS OPEN. The
   * refusal strip renders ABOVE the form — `RejectedFiles` is a sibling, moved there so the reasons
   * sit next to the drop that caused them rather than below the box — so with the handlers on the
   * form, a file let go over a refusal was let go over nothing. The most likely second drop in the
   * whole app lands exactly there: somebody drops two files, reads why the first was refused, and
   * aims the retry at the sentence they are reading.
   *
   * The container is also the element `containerRef` is on, which is the boundary our own paste
   * listener already uses to decide whether a paste is ours. One element now answers both
   * questions, so "inside this composer" means the same thing for a file that arrives by clipboard
   * and for one that arrives by hand.
   *
   * No `onDragLeave` on the refusing branch, and that is not an omission: `handleDragLeave` only
   * puts the hook's `dragOver` flag back down, and the branch that never raises it has nothing to
   * put down. (Nothing renders that flag today — see `handleDrop` above, which says why the call
   * is kept anyway.)
   */
  const dropZone = canAttach
    ? {
        onDragLeave: handleDropZoneLeave,
        onDragOver: handleDragOver,
        onDrop: handleDrop,
      }
    : handsOff
      ? {
          onDragOver: (event: DragEvent<HTMLDivElement>) =>
            event.preventDefault(),
          onDrop: (event: DragEvent<HTMLDivElement>) => {
            event.preventDefault();
            handOff(Array.from(event.dataTransfer?.files ?? []));
          },
        }
      : {
          onDragOver: refuseDragOver,
          onDrop: refuseDrop,
        };

  /**
   * Rendered only with a channel behind it: without one there is nothing to upload to, and a file
   * dialog that leads nowhere is worse than no button.
   *
   * `FILE_PICKER_ACCEPT` RATHER THAN `attachmentsConfig?.accept`, WHICH THESE TWO NO LONGER SHARE.
   * The config's `accept` is a GATE the SDK enforces on every file we hand it, and it is a wildcard
   * now for the reason set out on `attachmentsConfigFor` — a second, stricter, machine-worded gate
   * behind `screenPickedFiles` refused the very files that screen exists to pass. A dialog filter is
   * a HINT: it greys files out, refuses nothing, and drag and paste never meet it. Spending one
   * string on both meant the honest widening of the gate would have widened the hint to "any file",
   * which helps nobody. Two names, two jobs.
   */
  const pickerAccept = chatFileAgentId
    ? FILE_PICKER_ACCEPT_WITH_DOCUMENTS
    : FILE_PICKER_ACCEPT;
  const filePicker = attachmentsEnabled ? (
    <input
      accept={pickerAccept}
      aria-label={t("chat.composer.selectFile")}
      className="sr-only"
      // The input the `+` button clicks, shut along with it: a `click()` on a disabled input opens
      // no dialog, so the door is closed even to a caller that reaches past the button for the ref.
      disabled={disabled}
      multiple
      onChange={handlePickedFiles}
      ref={fileInputRef}
      type="file"
    />
  ) : handsOff ? (
    <input
      accept={pickerAccept}
      aria-label={t("chat.composer.selectFile")}
      className="sr-only"
      multiple
      onChange={(event) => {
        const picked = Array.from(event.target.files ?? []);
        event.target.value = "";
        handOff(picked);
      }}
      ref={handOffInputRef}
      type="file"
    />
  ) : null;
  const openFilePicker = () =>
    (attachmentsEnabled ? fileInputRef : handOffInputRef).current?.click();

  /**
   * WHY SEND IS SHUT WITH A FULL STRIP IN FRONT OF IT — drawn wherever the refusals are, because it
   * is the same kind of sentence and answers the same question.
   *
   * NOT DISMISSABLE, unlike `RejectedFiles`. A refusal is news about a file that is already gone,
   * so it is read once and cleared; this is a live description of the strip, and it goes away by
   * removing a chip rather than by being acknowledged. A dismiss would leave a dead Send button
   * with nothing on screen explaining it.
   *
   * `role="status"` and not `alert`: nothing happened at this instant — the person did not just do
   * something refusable — and interrupting a screen reader mid-sentence to describe a button's
   * state is not what an alert is for.
   */
  const tooManyStagedNotice = (
    <Collapse className="pb-2" open={tooManyStaged}>
      {tooManyStaged ? (
        <p
          className="rounded-xl border border-[var(--control-border)] bg-[var(--control-bg)] px-3 py-1.5 text-xs text-[var(--ink-2)]"
          data-surface="control"
          role="status"
        >
          {tooManyStagedReason(draft.attachments.length)}
        </p>
      ) : null}
    </Collapse>
  );

  const replyQuoteOpen = replyQuotes.length > 0;

  return {
    dropZone,
    filePicker,
    openFilePicker,
    primaryAction,
    replyQuoteOpen,
    tooManyStagedNotice,
  };
}
