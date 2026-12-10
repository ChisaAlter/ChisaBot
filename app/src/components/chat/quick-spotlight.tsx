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
import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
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
import { type PcQuickAskPrompt, pcBridge, usePcLocal } from "@/lib/pc-bridge";
import { generateMorningBrief } from "@/lib/personal-sources/mutations";
import {
  DEFAULT_QUICK_ASK_SHORTCUT,
  formatQuickAskAccelerator,
  matchesQuickAskAccelerator,
} from "@/lib/quick-ask-shortcut";
import { cn } from "@/lib/utils";

export { CHISABOT_SPOTLIGHT_EVENT, openQuickSpotlight, sendPromptToChat };

/** 快捷浮窗写入输入框的纯中文起手句（DESIGN.md §69.3 / §75.2，走可编辑 prefill，不暴露内部工具名）。 */
export const SPOTLIGHT_PROMPTS = {
  briefFollowup: "请根据今日晨报帮我梳理今天最重要的 3 件事并安排优先级",
  updates: "帮我巡检一下接下来两小时的临近会议、重要未读邮件和最新动态",
  quoteEmpty: "请帮我针对刚才的内容做进一步拆解与总结",
  clipboardFallback: "帮我查看我电脑当前的剪贴板内容并分析",
  calendar: "帮我查看未来 7 天的日程安排",
  email: "帮我查看最近的收件箱邮件并总结重点",
  connectors: "帮我看看目前连接了哪些账号和插件，以及它们的连接状态",
} as const;

type SpotlightActionItem = {
  id: string;
  testId: string;
  icon: React.ReactNode;
  title: string;
  sub: string;
  disabled?: boolean;
  onSelect: () => void | Promise<void>;
};

export function QuickSpotlight() {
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
  const activeAccelerator =
    pcLocal?.quickAskShortcut || DEFAULT_QUICK_ASK_SHORTCUT;
  const activeShortcutLabel = quickAskEnabled
    ? pcLocal?.quickAskShortcutLabel ||
      formatQuickAskAccelerator(activeAccelerator, pcLocal?.platform)
    : "已关闭";

  const handleOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) {
      setBriefMarkdown(null);
      setActiveIndex(-1);
    }
  }, []);

  useWindowEvent("keydown", (e) => {
    if (!quickAskEnabled) return;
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
          ? payload.sourceLabel || "快捷追问"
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
        fallback: "暂时无法生成今日晨报，请稍后重试。",
        action: {
          label: "重试",
          onClick: () => {
            void handlePreviewMorningBrief();
          },
        },
      });
    } finally {
      setLoadingBrief(false);
    }
  }, [loadingBrief]);

  const actions: SpotlightActionItem[] = [
    {
      id: "brief",
      testId: "spotlight-action-brief",
      icon: <IconSun aria-hidden="true" className="size-4 text-amber-500" />,
      title: loadingBrief ? "正在生成今日晨报…" : "🌅 立即生成今日晨报",
      sub: "汇总实时天气、今日日程、重要未读邮件与待办",
      disabled: loadingBrief,
      onSelect: handlePreviewMorningBrief,
    },
    {
      id: "updates",
      testId: "spotlight-action-updates",
      icon: <IconBolt aria-hidden="true" className="size-4 text-orange-500" />,
      title: "⚡ 主动巡检今日动态",
      sub: "一键检查 2 小时内临近会议、未读邮件与外部通知",
      onSelect: () => submitToComposer(SPOTLIGHT_PROMPTS.updates),
    },
    {
      id: "quote",
      testId: "spotlight-action-quote",
      icon: (
        <IconMessageReply aria-hidden="true" className="size-4 text-sky-500" />
      ),
      title: "💬 作为引用追问带入聊天框",
      sub: "将上方输入内容挂为引用胶囊，发给当前机器人",
      onSelect: () => {
        const trimmed = query.trim();
        if (trimmed) {
          submitToComposer(trimmed, "快捷追问");
        } else {
          submitToComposer(SPOTLIGHT_PROMPTS.quoteEmpty);
        }
      },
    },
    {
      id: "clipboard",
      testId: "spotlight-action-clipboard",
      icon: (
        <IconClipboardText
          aria-hidden="true"
          className="size-4 text-cyan-500"
        />
      ),
      title: "📋 附带剪贴板 / 桌面上下文追问",
      sub: "一键读取当前复制的报错、代码或段落挂入聊天框分析",
      onSelect: async () => {
        try {
          const clip = (await navigator.clipboard.readText())?.trim();
          if (clip) {
            submitToComposer(clip.slice(0, 2000), "剪贴板上下文");
          } else {
            submitToComposer(SPOTLIGHT_PROMPTS.clipboardFallback);
          }
        } catch {
          submitToComposer(SPOTLIGHT_PROMPTS.clipboardFallback);
        }
      },
    },
    {
      id: "calendar",
      testId: "spotlight-action-calendar",
      icon: (
        <IconCalendarEvent
          aria-hidden="true"
          className="size-4 text-emerald-500"
        />
      ),
      title: "📅 询问未来 7 天日历安排",
      sub: "读取已连接的个人日历日程",
      onSelect: () => submitToComposer(SPOTLIGHT_PROMPTS.calendar),
    },
    {
      id: "email",
      testId: "spotlight-action-email",
      icon: <IconMail aria-hidden="true" className="size-4 text-violet-500" />,
      title: "📬 检查收件箱重要未读邮件",
      sub: "汇总近期重要邮件与发件人，支持确认后回复",
      onSelect: () => submitToComposer(SPOTLIGHT_PROMPTS.email),
    },
    {
      id: "connectors",
      testId: "spotlight-action-connectors",
      icon: (
        <IconPlugConnected
          aria-hidden="true"
          className="size-4 text-indigo-500"
        />
      ),
      title: "🔌 查看已连接账号与扩展工具",
      sub: "检查邮箱、日历、通知推送与扩展服务状态",
      onSelect: () => submitToComposer(SPOTLIGHT_PROMPTS.connectors),
    },
    {
      id: "skills",
      testId: "spotlight-action-skills",
      icon: <IconWand aria-hidden="true" className="size-4 text-pink-500" />,
      title: "✨ 精选技能库与技能导入",
      sub: "前往设置 → 技能，安装个人助理技能或导入新技能",
      onSelect: () => {
        handleOpenChange(false);
        void navigate({ to: "/settings/skills" });
      },
    },
    {
      id: "settings",
      testId: "spotlight-action-settings",
      icon: (
        <IconCommand
          aria-hidden="true"
          className="size-4 text-muted-foreground"
        />
      ),
      title: "⚙️ 配置日历、收件箱与账号连接",
      sub: "前往偏好设置 → 账号连接",
      onSelect: () => {
        handleOpenChange(false);
        void navigate({ to: "/settings/connected-accounts" });
      },
    },
  ];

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
    <DialogPrimitive.Root
      modal
      onOpenChange={handleOpenChange}
      open={open}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop className="chat-spotlight-backdrop" />
        <DialogPrimitive.Popup
          aria-label="快捷指令与随手问浮窗"
          className="chat-spotlight-panel fixed top-[min(14vh,110px)] left-1/2 z-modal flex max-h-[min(80dvh,640px)] w-[min(620px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden border border-[var(--line-strong)] shadow-[var(--elevated-shadow)]"
          data-surface="elevated"
          data-testid="quick-spotlight"
          initialFocus={inputRef}
        >
          <DialogPrimitive.Title className="sr-only">
            {"快捷指令与随手问浮窗"}
          </DialogPrimitive.Title>
          <form
            className="chat-spotlight-bar shrink-0"
            onSubmit={(e) => {
              e.preventDefault();
              submitToComposer(query);
            }}
          >
            <span className="chat-spotlight-icon" aria-hidden="true">
              <IconSparkles className="size-4" />
            </span>
            <input
              aria-label="快捷输入或指令"
              className="chat-spotlight-input"
              data-testid="quick-spotlight-input"
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => setActiveIndex(-1)}
              onKeyDown={handleInputKeyDown}
              placeholder={
                quickAskEnabled
                  ? `随手问 ChisaBot，或输入引用内容回车直达输入框… (${activeShortcutLabel})`
                  : "随手问 ChisaBot，或输入引用内容回车直达输入框…"
              }
              ref={inputRef}
              value={query}
            />
            <kbd className="chat-spotlight-kbd" data-testid="quick-spotlight-kbd">
              {activeShortcutLabel}
            </kbd>
            <DialogPrimitive.Close
              aria-label="关闭快捷浮窗"
              className="chat-spotlight-close focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
              data-testid="quick-spotlight-close"
              type="button"
            >
              <IconX className="size-4" />
            </DialogPrimitive.Close>
          </form>

          {briefMarkdown ? (
            <ContentEnter
              key="brief"
              className="chat-spotlight-brief min-h-0 flex-1 overflow-y-auto overscroll-contain"
              data-testid="quick-spotlight-brief"
            >
              <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-border/50 pb-2">
                <button
                  className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                  data-testid="spotlight-brief-back-btn"
                  onClick={() => setBriefMarkdown(null)}
                  type="button"
                >
                  <IconArrowLeft aria-hidden="true" className="size-3.5" />
                  {"返回快捷指令列表"}
                </button>
                <button
                  className="inline-flex items-center gap-1 rounded-md bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary transition-colors hover:bg-primary/20 focus-visible:outline-2 focus-visible:outline-[var(--focus-line)]"
                  data-testid="spotlight-brief-quote-btn"
                  onClick={() =>
                    submitToComposer(SPOTLIGHT_PROMPTS.briefFollowup)
                  }
                  type="button"
                >
                  <IconMessageReply aria-hidden="true" className="size-3.5" />
                  {"带入聊天继续追问"}
                </button>
              </div>
              <BotBubbles text={briefMarkdown} />
            </ContentEnter>
          ) : (
            <ContentEnter
              key="actions"
              aria-label="快捷指令列表"
              className="chat-spotlight-actions min-h-0 flex-1 overflow-y-auto overscroll-contain"
              role="menu"
            >
              {actions.map((item, index) => {
                const isActive = activeIndex === index;
                return (
                  <button
                    className={cn(
                      "chat-spotlight-action focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-[-2px]",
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
                      className="size-3.5 opacity-55"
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
