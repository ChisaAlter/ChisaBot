import { IconPlaylistAdd } from "@tabler/icons-react";
import { type CSSProperties, type Ref, useState } from "react";
import { useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { Button } from "../../ui/button";
import { SEND_ICON, STOP_ICON } from "./composer-helpers";

export type ComposerActionState =
  | "send"
  | "direct-insert"
  | "queue-insert"
  | "stop"
  | "stopping"
  | "retry-stop"
  | "configure-model";

export const COMPOSER_ACTION_RANK: Record<ComposerActionState, number> = {
  send: 0,
  "direct-insert": 1,
  "queue-insert": 1,
  stop: 2,
  stopping: 3,
  "retry-stop": 4,
  "configure-model": 5,
};

export function resolveComposerActionDirection(
  prev: ComposerActionState,
  next: ComposerActionState,
): 1 | -1 | 0 {
  if (prev === next) return 0;
  return COMPOSER_ACTION_RANK[next] > COMPOSER_ACTION_RANK[prev] ? 1 : -1;
}

function prefersReducedMotion(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

const STOP_PILL_STYLE: CSSProperties = {
  width: "auto",
  paddingInline: "12px",
  borderRadius: "999px",
};

const CONFIGURE_MODEL_CLASS =
  "h-[34px] shrink-0 whitespace-nowrap rounded-full bg-[var(--accent)] px-3.5 font-semibold text-[var(--ink-on-accent)] text-xs shadow-sm transition-[opacity,transform] duration-150 hover:opacity-95";

export type ComposerActionButtonProps = {
  actionClassName: string;
  canSend: boolean;
  configureModelBtnRef?: Ref<HTMLButtonElement>;
  modelSetupReturnTo?: string | undefined;
  onConfigureModel?: (() => void) | undefined;
  onRetryStop?: (() => void) | undefined;
  onStop?: (() => void) | undefined;
  preventFocusLoss: (event: { preventDefault: () => void }) => void;
  sendLabel: string;
  sendTitle?: string;
  state: ComposerActionState;
};

/**
 * Persistent morphing primary action button for the composer (inspired by MonoCode `send_morph.rs`).
 *
 * Keeps ONE `<button>` DOM node mounted across all interactive states (`send`, `direct-insert`,
 * `stop`, `stopping`, `retry-stop`, `configure-model`) while animating the inner face vertically
 * on the compositor according to `COMPOSER_ACTION_RANK`.
 */
export function ComposerActionButton({
  actionClassName,
  canSend,
  configureModelBtnRef,
  modelSetupReturnTo,
  onConfigureModel,
  onRetryStop,
  onStop,
  preventFocusLoss,
  sendLabel,
  sendTitle,
  state,
}: ComposerActionButtonProps) {
  const t = useT();
  const [morph, setMorph] = useState<{
    current: ComposerActionState;
    dir: 1 | -1 | 0;
    seq: number;
  }>({
    current: state,
    dir: 0,
    seq: 0,
  });

  if (morph.current !== state) {
    const dir = resolveComposerActionDirection(morph.current, state);
    setMorph({ current: state, dir, seq: morph.seq + 1 });
  }

  const reducedMotion = prefersReducedMotion();
  const morphDir = reducedMotion
    ? "none"
    : morph.dir > 0
      ? "up"
      : morph.dir < 0
        ? "down"
        : "none";

  let ariaLabel: string;
  let testId: string;
  let title: string | undefined;
  let type: "submit" | "button";
  let disabled: boolean;
  let size: "icon" | "sm";
  let className: string;
  let style: CSSProperties | undefined;
  let dataReturnTo: string | undefined;
  let onClick: (() => void) | undefined;
  let content: React.ReactNode;
  let buttonRef: Ref<HTMLButtonElement> | undefined;

  switch (state) {
    case "retry-stop":
      ariaLabel = t("chat.composer.stopFailed");
      testId = "composer-stop-failed";
      title = undefined;
      type = "button";
      disabled = false;
      size = "sm";
      className = cn(
        actionClassName,
        "composer-action-btn w-auto whitespace-nowrap px-3 text-xs font-medium",
      );
      style = STOP_PILL_STYLE;
      onClick = onRetryStop;
      content = t("chat.composer.stopFailed");
      break;
    case "stopping":
      ariaLabel = t("chat.composer.stoppingAria");
      testId = "composer-stopping";
      title = undefined;
      type = "button";
      disabled = true;
      size = "sm";
      className = cn(
        actionClassName,
        "composer-action-btn w-auto whitespace-nowrap px-3 text-xs font-medium",
      );
      style = STOP_PILL_STYLE;
      onClick = undefined;
      content = t("chat.composer.stopping");
      break;
    case "stop":
      ariaLabel = t("chat.composer.stopAria");
      testId = "composer-stop";
      title = t("chat.composer.stopTitle");
      type = "button";
      disabled = false;
      size = "sm";
      className = cn(
        actionClassName,
        "composer-action-btn is-streaming w-auto gap-1.5 whitespace-nowrap px-3 text-xs font-medium",
      );
      style = STOP_PILL_STYLE;
      onClick = onStop;
      content = (
        <>
          {STOP_ICON}
          <span>{t("chat.composer.stop")}</span>
        </>
      );
      break;
    case "configure-model":
      ariaLabel = t("chat.composer.configureModel");
      testId = "composer-configure-model-cta";
      title = t("chat.composer.configureModelTitle");
      type = "button";
      disabled = false;
      size = "sm";
      className = cn(CONFIGURE_MODEL_CLASS, "composer-action-btn");
      style = undefined;
      dataReturnTo = modelSetupReturnTo;
      onClick = onConfigureModel;
      buttonRef = configureModelBtnRef;
      content = t("chat.composer.configureModel");
      break;
    case "direct-insert":
      ariaLabel = sendLabel;
      testId = "composer-send";
      title = sendTitle ?? t("chat.composer.interjectTitle");
      type = "submit";
      disabled = !canSend;
      size = "icon";
      className = cn(
        actionClassName,
        "composer-action-btn is-direct-insert",
      );
      style = undefined;
      onClick = undefined;
      content = SEND_ICON;
      break;
    case "queue-insert":
      ariaLabel = sendLabel;
      testId = "composer-send";
      title = sendTitle ?? t("chat.composer.queueTitle");
      type = "submit";
      disabled = !canSend;
      size = "icon";
      className = cn(
        actionClassName,
        "composer-action-btn is-queue-insert",
      );
      style = undefined;
      onClick = undefined;
      content = <IconPlaylistAdd aria-hidden="true" className="size-4" />;
      break;
    case "send":
      ariaLabel = sendLabel;
      testId = "composer-send";
      title = t("chat.composer.sendTitle");
      type = "submit";
      disabled = !canSend;
      size = "icon";
      className = cn(actionClassName, "composer-action-btn");
      style = undefined;
      onClick = undefined;
      content = SEND_ICON;
      break;
  }

  return (
    <Button
      aria-label={ariaLabel}
      className={className}
      data-action-state={state}
      data-morph-dir={morphDir}
      data-reduced-motion={reducedMotion ? "true" : undefined}
      data-return-to={dataReturnTo}
      data-testid={testId}
      disabled={disabled}
      onClick={onClick}
      onMouseDown={preventFocusLoss}
      ref={buttonRef}
      size={size}
      style={style}
      title={title}
      type={type}
    >
      <span
        className="composer-action-face inline-flex items-center justify-center gap-1.5"
        data-morph-dir={morphDir}
        key={reducedMotion ? state : `${state}-${morph.seq}`}
      >
        {content}
      </span>
    </Button>
  );
}
