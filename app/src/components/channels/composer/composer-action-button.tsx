import { IconPlaylistAdd } from "@tabler/icons-react";
import type { Ref } from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "../../ui/button";
import { SEND_ICON, STOP_ICON } from "./composer-helpers";

export type ComposerActionState =
  | "send"
  | "direct-insert"
  | "queue-insert"
  | "configure-model";

export type ComposerStopState = "stop" | "stopping" | "retry-stop";

export type ComposerActionButtonProps = {
  actionClassName: string;
  canSend: boolean;
  configureModelBtnRef?: Ref<HTMLButtonElement>;
  modelSetupReturnTo?: string | undefined;
  onConfigureModel?: (() => void) | undefined;
  preventFocusLoss: (event: { preventDefault: () => void }) => void;
  sendLabel: string;
  sendTitle?: string;
  state: ComposerActionState;
};

/**
 * Main composer action slot: send, busy interject/queue submit, or model-setup CTA.
 *
 * Slot/separation structure adapted from open-source composer actions (never swaps Stop with Send
 * inside one button):
 * - DS-Bot (`Fei-Craft/DS-Bot`@`17c9aa7272376a38a46ef4443887caad5b429c84`, Apache-2.0),
 *   `app/ui/src/composer-area.js` (`trailingControls`: sibling `.dsb-stop` and `.dsb-send` buttons)
 *   and `app/ui/src/app.css` (`.dsb-composer-trailing`, fixed flex-none button geometry).
 * - assistant-ui (`assistant-ui/assistant-ui`@`c6c05dc5812fbda4c0acb6af3a122e4fc6f50ac8`, MIT,
 *   Copyright (c) 2026 AgentbaseAI Inc.),
 *   `packages/react/src/primitives/composer/ComposerSend.ts` and `ComposerCancel.ts` (independent
 *   send and cancel action buttons with independent disabled conditions).
 * Adapted to `ui/button` variants and `tokens.css` semantic tokens only.
 */
export function ComposerActionButton({
  actionClassName,
  canSend,
  configureModelBtnRef,
  modelSetupReturnTo,
  onConfigureModel,
  preventFocusLoss,
  sendLabel,
  sendTitle,
  state,
}: ComposerActionButtonProps) {
  const t = useT();

  if (state === "configure-model") {
    return (
      <Button
        aria-label={t("chat.composer.configureModel")}
        className="composer-configure-btn"
        data-return-to={modelSetupReturnTo}
        data-testid="composer-configure-model-cta"
        onClick={onConfigureModel}
        onMouseDown={preventFocusLoss}
        ref={configureModelBtnRef}
        size="sm"
        title={t("chat.composer.configureModelTitle")}
        type="button"
        variant="default"
      >
        {t("chat.composer.configureModel")}
      </Button>
    );
  }

  const ariaLabel = sendLabel;
  let title = sendTitle ?? t("chat.composer.sendTitle");
  let stateClass = "is-send";
  let content = SEND_ICON;

  if (state === "direct-insert") {
    title = sendTitle ?? t("chat.composer.interjectTitle");
    stateClass = "is-direct-insert";
  } else if (state === "queue-insert") {
    title = sendTitle ?? t("chat.composer.queueTitle");
    stateClass = "is-queue-insert";
    content = <IconPlaylistAdd aria-hidden="true" className="size-[18px]" />;
  } else {
    title = sendTitle ?? t("chat.composer.sendTitle");
  }

  return (
    <Button
      aria-label={ariaLabel}
      className={cn(
        actionClassName,
        "composer-action-btn composer-send-btn shrink-0",
        stateClass,
      )}
      data-action-state={state}
      data-testid="composer-send"
      disabled={!canSend}
      onMouseDown={preventFocusLoss}
      size="icon"
      title={title}
      type="submit"
      variant="default"
    >
      {content}
    </Button>
  );
}

export function ComposerStopButton({
  state,
  onStop,
  onRetryStop,
  focusEditor,
  preventFocusLoss,
}: {
  state: ComposerStopState;
  onStop?: (() => void) | undefined;
  onRetryStop?: (() => void) | undefined;
  focusEditor?: (() => void) | undefined;
  preventFocusLoss: (event: { preventDefault: () => void }) => void;
}) {
  const t = useT();

  if (state === "stopping") {
    return (
      <Button
        aria-busy="true"
        aria-label={t("chat.composer.stoppingAria")}
        className="composer-stop-btn is-stopping shrink-0"
        data-action-state="stopping"
        data-testid="composer-stopping"
        disabled
        onMouseDown={preventFocusLoss}
        size="sm"
        title={t("chat.composer.stoppingAria")}
        type="button"
        variant="ghost"
      >
        <span className="composer-stop-label">{t("chat.composer.stopping")}</span>
      </Button>
    );
  }

  if (state === "retry-stop") {
    return (
      <Button
        aria-label={t("chat.composer.stopFailed")}
        className="composer-stop-btn is-retry-stop shrink-0"
        data-action-state="retry-stop"
        data-testid="composer-stop-failed"
        onClick={() => {
          onRetryStop?.();
          focusEditor?.();
        }}
        onMouseDown={preventFocusLoss}
        size="sm"
        title={t("chat.composer.stopFailed")}
        type="button"
        variant="ghost"
      >
        <span className="composer-stop-face">
          {STOP_ICON}
          <span className="composer-stop-label">{t("common.retry")}</span>
        </span>
      </Button>
    );
  }

  return (
    <Button
      aria-label={t("chat.composer.stopAria")}
      className="composer-stop-btn is-stop shrink-0"
      data-action-state="stop"
      data-testid="composer-stop"
      onClick={() => {
        onStop?.();
        focusEditor?.();
      }}
      onMouseDown={preventFocusLoss}
      size="sm"
      title={t("chat.composer.stopTitle")}
      type="button"
      variant="ghost"
    >
      <span className="composer-stop-face">
        {STOP_ICON}
        <span className="composer-stop-label">{t("chat.composer.stop")}</span>
      </span>
    </Button>
  );
}
