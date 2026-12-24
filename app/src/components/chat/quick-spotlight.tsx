import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  IconArrowLeft,
  IconArrowRight,
  IconBolt,
  IconCalendarEvent,
  IconClipboardText,
  IconCommand,
  IconMail,
  IconMessageReply,
  IconPlugConnected,
  IconSparkles,
  IconSun,
  IconWand,
  IconX,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import {
  type KeyboardEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { BotBubbles } from "@/components/chat/bot-bubbles";
import { ContentEnter } from "@/components/ui/motion-primitives";
import { toast } from "@/components/ui/toast";
import { useWindowEvent } from "@/hooks";
import { botsTarget, isBotsChatPath } from "@/lib/bots-location";
import {
  CHISABOT_QUOTE_EVENT,
  CHISABOT_SPOTLIGHT_EVENT,
  openQuickSpotlight,
  sendPromptToChat,
} from "@/lib/chat/quote-event";
import { readClipboard } from "@/lib/clipboard";
import { t, useT } from "@/lib/i18n";
import { type PcQuickAskPrompt, pcBridge, usePcLocal } from "@/lib/pc-bridge";
import { generateMorningBrief } from "@/lib/personal-sources/mutations";
import {
  DEFAULT_QUICK_ASK_SHORTCUT,
  formatQuickAskAccelerator,
  matchesQuickAskAccelerator,
} from "@/lib/quick-ask-shortcut";
import { cn } from "@/lib/utils";
import {
  QUICK_ASK_ACTIONS,
  QUICK_ASK_PROMPTS,
  type QuickAskAction,
  type QuickAskIconKey,
} from "../../../../shared/quick-ask-actions";

export { CHISABOT_SPOTLIGHT_EVENT, openQuickSpotlight, sendPromptToChat };

/** 快捷浮窗写入输入框的纯中文起手句（共享单信源 shared/quick-ask-actions.ts，不暴露内部工具名）。 */
export const SPOTLIGHT_PROMPTS = QUICK_ASK_PROMPTS;

function renderSpotlightIcon(iconKey: QuickAskIconKey): React.ReactNode {
  switch (iconKey) {
    case "sun":
      return (
        <IconSun
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-amber-500"
        />
      );
    case "bolt":
      return (
        <IconBolt
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-orange-500"
        />
      );
    case "message-reply":
      return (
        <IconMessageReply
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-sky-500"
        />
      );
    case "clipboard":
      return (
        <IconClipboardText
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-cyan-500"
        />
      );
    case "calendar":
      return (
        <IconCalendarEvent
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-emerald-500"
        />
      );
    case "mail":
      return (
        <IconMail
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-violet-500"
        />
      );
    case "plug":
      return (
        <IconPlugConnected
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-indigo-500"
        />
      );
    case "wand":
      return (
        <IconWand
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-pink-500"
        />
      );
    case "command":
      return (
        <IconCommand
          aria-hidden="true"
          className="size-[var(--icon-sm)] text-muted-foreground"
        />
      );
  }
}

type SpotlightActionItem = {
  id: string;
  testId: string;
  icon: React.ReactNode;
  title: string;
  sub: string;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
};

function localizedAction(action: QuickAskAction): QuickAskAction {
  return {
    ...action,
    title: t(`spotlight.action.${action.id}.title` as never),
    sub: t(`spotlight.action.${action.id}.sub` as never),
  };
}

export function QuickSpotlight() {
  useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [briefMarkdown, setBriefMarkdown] = useState<string | null>(null);
  const [loadingBrief, setLoadingBrief] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const actionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const navigate = useNavigate();
  const [pcLocal] = usePcLocal();

  const quickAskEnabled = pcLocal ? pcLocal.quickAskEnabled !== false : true;
  const nativeGlobalShortcutActive =
    pcLocal?.quickAskShortcutStatus?.status === "registered";
  const activeAccelerator =
    pcLocal?.quickAskShortcut || DEFAULT_QUICK_ASK_SHORTCUT;
  const activeShortcutLabel = quickAskEnabled
    ? pcLocal?.quickAskShortcutLabel ||
      formatQuickAskAccelerator(activeAccelerator, pcLocal?.platform)
    : t("spotlight.shortcutOff");

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) {
      setBriefMarkdown(null);
      setActiveIndex(-1);
    }
  }, []);

  useWindowEvent("keydown", (e) => {
    if (!quickAskEnabled || nativeGlobalShortcutActive) return;
    if (matchesQuickAskAccelerator(e, activeAccelerator, pcLocal?.platform)) {
      e.preventDefault();
      handleOpenChange(!open);
    }
  });
  useWindowEvent(CHISABOT_SPOTLIGHT_EVENT, () => {
    setBriefMarkdown(null);
    setActiveIndex(-1);
    setOpen(true);
  });
  useWindowEvent(CHISABOT_QUOTE_EVENT, () => {
    if (open) {
      handleOpenChange(false);
    }
    // The quote is already addressed and pending; navigation never replays it.
    if (!isBotsChatPath(window.location.pathname))
      void navigate(botsTarget() as never);
  });

  const handleNativeQuickAskPrompt = useCallback(
    (payload: PcQuickAskPrompt | null) => {
      if (!payload || typeof payload !== "object") return;
      const text = typeof payload.text === "string" ? payload.text.trim() : "";
      if (!text) return;
      handleOpenChange(false);
      sendPromptToChat(
        navigate,
        text,
        payload.mode === "quote"
          ? payload.sourceLabel || t("spotlight.fallbackQuoteSource")
          : payload.sourceLabel,
      );
    },
    [handleOpenChange, navigate],
  );

  useEffect(() => {
    const bridge = pcBridge();
    if (!bridge) return;
    void bridge
      .consumeQuickAskPrompt?.()
      .then((pending) => {
        if (pending) handleNativeQuickAskPrompt(pending);
      })
      .catch(() => undefined);
    return bridge.onQuickAskPrompt?.((payload) => {
      handleNativeQuickAskPrompt(payload);
    });
  }, [handleNativeQuickAskPrompt]);

  const submitToComposer = useCallback(
    (text: string, sourceLabel?: string) => {
      const trimmed = text.trim();
      if (!trimmed) return;
      handleOpenChange(false);
      setQuery("");
      sendPromptToChat(navigate, trimmed, sourceLabel);
    },
    [handleOpenChange, navigate],
  );

  const handlePreviewMorningBrief = useCallback(async () => {
    if (loadingBrief) return;
    setLoadingBrief(true);
    try {
      const markdown = await generateMorningBrief();
      setBriefMarkdown(markdown);
    } catch (error) {
      toast.fromError(error, {
        fallback: t("spotlight.briefFailed"),
        action: {
          label: t("spotlight.retry"),
          onClick: () => {
            void handlePreviewMorningBrief();
          },
        },
      });
    } finally {
      setLoadingBrief(false);
    }
  }, [loadingBrief]);

  const handleSelectSharedAction = useCallback(
    async (action: QuickAskAction) => {
      switch (action.submitMode) {
        case "brief":
          await handlePreviewMorningBrief();
          return;
        case "quote": {
          const trimmed = query.trim();
          if (trimmed) {
            submitToComposer(
              trimmed,
              action.sourceLabel || t("spotlight.fallbackQuoteSource"),
            );
          } else {
            submitToComposer(
              action.fallbackPrompt || SPOTLIGHT_PROMPTS.quoteEmpty,
            );
          }
          return;
        }
        case "clipboard": {
          const fallback =
            action.fallbackPrompt || SPOTLIGHT_PROMPTS.clipboardFallback;
          try {
            const clip = (await readClipboard())?.trim();
            if (clip) {
              submitToComposer(
                clip.slice(0, 2000),
                action.sourceLabel || t("spotlight.clipboardSource"),
              );
            } else {
              submitToComposer(fallback);
            }
          } catch {
            submitToComposer(fallback);
          }
          return;
        }
        case "navigate":
          handleOpenChange(false);
          if (action.targetPath) {
            void navigate({ to: action.targetPath as never });
          }
          return;
        case "prefill":
          if (action.prompt) {
            submitToComposer(action.prompt, action.sourceLabel);
          }
          return;
      }
    },
    [
      handleOpenChange,
      handlePreviewMorningBrief,
      navigate,
      query,
      submitToComposer,
    ],
  );

  const actions: SpotlightActionItem[] = QUICK_ASK_ACTIONS.map((action) => ({
    id: action.id,
    testId: `spotlight-action-${action.id}`,
    icon: renderSpotlightIcon(action.iconKey),
    title:
      action.id === "brief" && loadingBrief
        ? t("spotlight.generatingBrief")
        : localizedAction(action).title,
    sub: localizedAction(action).sub,
    disabled: action.id === "brief" ? loadingBrief : undefined,
    onSelect: () => handleSelectSharedAction(action),
  }));

  const focusAction = (index: number) => {
    const count = actions.length;
    if (count === 0) return;
    let candidate = ((index % count) + count) % count;
    for (let step = 0; step < count; step++) {
      const btn = actionRefs.current[candidate];
      if (btn && !btn.disabled) {
        setActiveIndex(candidate);
        btn.focus();
        btn.scrollIntoView({ block: "nearest" });
        return;
      }
      candidate = (candidate + 1) % count;
    }
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (briefMarkdown) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAction(0);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      focusAction(actions.length - 1);
    }
  };

  const handleActionKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      focusAction(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (index === 0) {
        setActiveIndex(-1);
        inputRef.current?.focus();
      } else {
        focusAction(index - 1);
      }
    } else if (event.key === "Home") {
      event.preventDefault();
      focusAction(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusAction(actions.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      const item = actions[index];
      if (item && !item.disabled) {
        void item.onSelect();
      }
    }
  };

  return (
    <DialogPrimitive.Root modal onOpenChange={handleOpenChange} open={open}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="chat-spotlight-backdrop" />
        <DialogPrimitive.Popup
          aria-label={t("spotlight.panelAria")}
          className="chat-spotlight-panel fixed top-[min(14vh,110px)] left-1/2 z-modal flex max-h-[min(80dvh,640px)] -translate-x-1/2 flex-col overflow-hidden border border-[var(--line-strong)] shadow-[var(--elevated-shadow)]"
          data-surface="elevated"
          data-testid="quick-spotlight"
          initialFocus={inputRef}
        >
          <DialogPrimitive.Title className="sr-only">
            {t("spotlight.panelAria")}
          </DialogPrimitive.Title>
          <form
            className="chat-spotlight-bar shrink-0"
            onSubmit={(e) => {
              e.preventDefault();
              submitToComposer(query);
            }}
          >
            <span className="chat-spotlight-icon" aria-hidden="true">
              <IconSparkles className="size-[var(--icon-sm)]" />
            </span>
            <input
              aria-label={t("spotlight.inputAria")}
              className="chat-spotlight-input"
              data-testid="quick-spotlight-input"
              dir="auto"
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => setActiveIndex(-1)}
              onKeyDown={handleInputKeyDown}
              placeholder={t("spotlight.placeholder")}
              ref={inputRef}
              value={query}
            />
            <kbd
              className="chat-spotlight-kbd"
              data-testid="quick-spotlight-kbd"
            >
              {activeShortcutLabel}
            </kbd>
            <DialogPrimitive.Close
              aria-label={t("spotlight.closeAria")}
              className="chat-spotlight-close outline-none"
              data-testid="quick-spotlight-close"
              type="button"
            >
              <IconX className="size-[var(--icon-sm)]" />
            </DialogPrimitive.Close>
          </form>

          {briefMarkdown ? (
            <ContentEnter
              key="brief"
              className="chat-spotlight-brief min-h-0 flex-1 overflow-y-auto overscroll-contain"
              data-testid="quick-spotlight-brief"
            >
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 border-b border-border/50 pb-2">
                <button
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground outline-none"
                  data-testid="spotlight-brief-back-btn"
                  onClick={() => setBriefMarkdown(null)}
                  type="button"
                >
                  <IconArrowLeft
                    aria-hidden="true"
                    className="size-[var(--icon-sm)] shrink-0"
                  />
                  {t("spotlight.backToList")}
                </button>
                <button
                  className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/20 outline-none"
                  data-testid="spotlight-brief-quote-btn"
                  onClick={() =>
                    submitToComposer(SPOTLIGHT_PROMPTS.briefFollowup)
                  }
                  type="button"
                >
                  <IconMessageReply
                    aria-hidden="true"
                    className="size-[var(--icon-sm)] shrink-0"
                  />
                  {t("spotlight.continueInChat")}
                </button>
              </div>
              <BotBubbles text={briefMarkdown} />
            </ContentEnter>
          ) : (
            <ContentEnter
              key="actions"
              aria-label={t("spotlight.listAria")}
              className="chat-spotlight-actions min-h-0 flex-1 overflow-y-auto overscroll-contain"
              role="menu"
            >
              {actions.map((item, index) => {
                const isActive = activeIndex === index;
                return (
                  <button
                    className={cn(
                      "chat-spotlight-action outline-none",
                      isActive && "bg-[var(--active-wash)]",
                    )}
                    data-active={isActive ? "true" : undefined}
                    data-testid={item.testId}
                    disabled={item.disabled}
                    key={item.id}
                    onClick={() => void item.onSelect()}
                    onFocus={() => setActiveIndex(index)}
                    onKeyDown={(event) => handleActionKeyDown(event, index)}
                    onMouseEnter={() => setActiveIndex(index)}
                    ref={(el) => {
                      actionRefs.current[index] = el;
                    }}
                    role="menuitem"
                    tabIndex={
                      isActive || (activeIndex === -1 && index === 0) ? 0 : -1
                    }
                    type="button"
                  >
                    {item.icon}
                    <span className="chat-spotlight-action-main">
                      <span className="chat-spotlight-action-title">
                        {item.title}
                      </span>
                      <span className="chat-spotlight-action-sub">
                        {item.sub}
                      </span>
                    </span>
                    <IconArrowRight
                      aria-hidden="true"
                      className="size-[var(--icon-sm)] opacity-55"
                    />
                  </button>
                );
              })}
            </ContentEnter>
          )}
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
