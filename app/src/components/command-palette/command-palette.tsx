import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import {
  IconAlarm,
  IconArrowLeft,
  IconBell,
  IconBrain,
  IconCommand,
  IconCornerDownLeft,
  IconEyeOff,
  IconKeyboard,
  IconListCheck,
  IconMessagePlus,
  IconPlug,
  IconPlus,
  IconPuzzle,
  IconSearch,
  IconSparkles,
  IconSunMoon,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  type ComponentType,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { openCreateBot } from "@/lib/agents/create-bot";
import { getAppearanceConfig, setAppearanceMode } from "@/lib/appearance";
import { currentUserQueryOptions } from "@/lib/auth/queries";
import { botsTarget } from "@/lib/bots-location";
import { openQuickSpotlight } from "@/lib/chat/quote-event";
import { PALETTE_ACTIONS } from "@/lib/command-palette/actions";
import {
  closeCommandPalette,
  useCommandPaletteOpen,
} from "@/lib/command-palette/open-state";
import {
  type PaletteAction,
  type PaletteEntry,
  searchPalette,
} from "@/lib/command-palette/search";
import { isComposing } from "@/lib/composing";
import { deploymentCapabilitiesQueryOptions } from "@/lib/deployment/queries";
import { openShortcutsDialog } from "@/lib/hotkeys/use-hotkey";
import { useLocale, useT } from "@/lib/i18n";
import { pcBridge } from "@/lib/pc-bridge";
import { togglePrivacyMask } from "@/lib/privacy-mask";
import type { SettingsViewer } from "@/lib/settings/registry";
import { hitHash } from "@/lib/settings/search";
import { requestSidebarSearchFocus } from "@/lib/sidebar-search";
import { cn } from "@/lib/utils";

const ACTION_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  "new-bot": IconPlus,
  "new-topic": IconMessagePlus,
  "search-chats": IconSearch,
  shortcuts: IconKeyboard,
  "quick-spotlight": IconSparkles,
  "toggle-theme": IconSunMoon,
  "privacy-mask": IconEyeOff,
  "back-to-chat": IconArrowLeft,
  "open-tasks": IconListCheck,
  "open-schedules": IconAlarm,
  "open-skills": IconPuzzle,
  "open-memory": IconBrain,
  "open-notifications": IconBell,
  "open-connected-accounts": IconPlug,
};

const OPTION_ID_PREFIX = "command-palette-option-";
const LISTBOX_ID = "command-palette-results";

/**
 * 设置命令面板（Ctrl/⌘+K）：模糊搜索设置页、设置项与常用操作，键盘上下选择、回车跳转。
 * 挂在 `_authed`，设置 / 管理 / 桌面设置窗口共用；跳转沿用设置搜索的 `#find=` 定位与展开。
 */
export function CommandPalette() {
  const open = useCommandPaletteOpen();
  const t = useT();
  const locale = useLocale();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const { data: user } = useQuery({
    ...currentUserQueryOptions(),
    enabled: open,
  });
  const { data: capabilities } = useQuery({
    ...deploymentCapabilitiesQueryOptions(),
    enabled: open,
  });

  const viewer = useMemo<SettingsViewer>(
    () => ({
      admin: user?.role === "admin",
      permissions: user?.permissions,
      desktop: Boolean(pcBridge()),
      extras: capabilities?.extras ?? [],
      accountsUi: capabilities?.accountsUi !== false,
      desktopLocal: capabilities?.deploymentMode === "desktop-local",
    }),
    [
      user?.role,
      user?.permissions,
      capabilities?.extras,
      capabilities?.accountsUi,
      capabilities?.deploymentMode,
    ],
  );

  const actions = useMemo<PaletteAction[]>(
    () =>
      PALETTE_ACTIONS.map((spec) => ({
        id: spec.id,
        title: t(spec.titleKey),
        description: t(spec.descriptionKey),
        keywords: spec.keywords,
      })),
    [t],
  );

  const entries = useMemo(
    () => searchPalette(query, { viewer, actions, locale }),
    [query, viewer, actions, locale],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
  }, [open]);

  useEffect(() => {
    if (!open || entries.length === 0) return;
    const option = document.getElementById(`${OPTION_ID_PREFIX}${active}`);
    option?.scrollIntoView?.({ block: "nearest" });
  }, [open, active, entries.length]);

  const runAction = useCallback(
    (actionId: string) => {
      switch (actionId) {
        case "new-bot":
          openCreateBot();
          break;
        case "new-topic":
          void navigate({ to: "/channel/new" });
          break;
        case "search-chats":
          requestSidebarSearchFocus();
          void navigate(botsTarget() as never);
          break;
        case "shortcuts":
          openShortcutsDialog();
          break;
        case "quick-spotlight":
          openQuickSpotlight();
          break;
        case "toggle-theme":
          setAppearanceMode(
            getAppearanceConfig().mode === "dark" ? "light" : "dark",
          );
          break;
        case "privacy-mask":
          togglePrivacyMask();
          break;
        case "back-to-chat":
          void navigate(botsTarget() as never);
          break;
        case "open-tasks":
          void navigate({ to: "/tasks" });
          break;
        case "open-schedules":
          void navigate({ to: "/settings/schedules" });
          break;
        case "open-skills":
          void navigate({ to: "/settings/skills" });
          break;
        case "open-memory":
          void navigate({ to: "/settings/memory" });
          break;
        case "open-notifications":
          void navigate({ to: "/settings/notifications" });
          break;
        case "open-connected-accounts":
          void navigate({ to: "/settings/connected-accounts" });
          break;
      }
    },
    [navigate],
  );

  const runEntry = useCallback(
    (entry: PaletteEntry) => {
      closeCommandPalette();
      if (entry.kind === "settings" && entry.hit) {
        const hit = entry.hit;
        const hash = hitHash(hit);
        const tab = hit.item?.reveal?.tab;
        void navigate({
          to: hit.page.to,
          ...(tab ? { search: { tab } as never } : {}),
          ...(hash ? { hash } : {}),
        });
        return;
      }
      if (entry.actionId) runAction(entry.actionId);
    },
    [navigate, runAction],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(event)) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (entries.length) setActive((active + 1) % entries.length);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (entries.length)
        setActive((active - 1 + entries.length) % entries.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      setActive(0);
    } else if (event.key === "End") {
      event.preventDefault();
      setActive(Math.max(0, entries.length - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = entries[active];
      if (entry) runEntry(entry);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closeCommandPalette();
    }
  };

  const activeEntry = entries[active];

  return (
    <DialogPrimitive.Root
      modal
      onOpenChange={(next) => {
        if (!next) closeCommandPalette();
      }}
      open={open}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Backdrop
          className="fixed inset-0 z-modal bg-black/10 transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
          data-testid="command-palette-backdrop"
        />
        <DialogPrimitive.Popup
          aria-label={t("commandPalette.title")}
          className="fixed top-[min(16vh,120px)] left-1/2 z-modal flex max-h-[min(72dvh,560px)] w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-border bg-popover text-sm text-popover-foreground shadow-lg outline-none transition-[opacity,transform] duration-150 data-ending-style:scale-[0.98] data-ending-style:opacity-0 data-starting-style:scale-[0.98] data-starting-style:opacity-0"
          data-surface="elevated"
          data-testid="command-palette"
          initialFocus={inputRef}
        >
          <DialogPrimitive.Title className="sr-only">
            {t("commandPalette.title")}
          </DialogPrimitive.Title>
          <div className="flex shrink-0 items-center gap-2.5 border-b border-border/60 px-4">
            <IconSearch
              aria-hidden
              className="size-4 shrink-0 text-muted-foreground"
            />
            <input
              aria-activedescendant={
                activeEntry ? `${OPTION_ID_PREFIX}${active}` : undefined
              }
              aria-autocomplete="list"
              aria-controls={entries.length ? LISTBOX_ID : undefined}
              aria-expanded={entries.length > 0}
              aria-label={t("commandPalette.inputAria")}
              autoComplete="off"
              className="h-12 min-w-0 flex-1 border-0 bg-transparent text-sm text-foreground outline-none placeholder:text-muted-foreground"
              data-testid="command-palette-input"
              dir="auto"
              onChange={(event) => {
                setQuery(event.target.value);
                setActive(0);
              }}
              onKeyDown={handleKeyDown}
              placeholder={t("commandPalette.placeholder")}
              ref={inputRef}
              role="combobox"
              spellCheck={false}
              type="text"
              value={query}
            />
            <kbd
              aria-hidden
              className="hidden shrink-0 rounded-md border border-border/70 bg-muted/50 px-1.5 py-0.5 font-sans text-[11px] text-muted-foreground sm:inline-block"
            >
              Esc
            </kbd>
          </div>
          {entries.length > 0 ? (
            <span
              aria-atomic="true"
              aria-live="polite"
              className="sr-only"
              role="status"
            >
              {t("commandPalette.resultCount", { count: entries.length })}
            </span>
          ) : null}
          {entries.length === 0 ? (
            <div
              className="flex flex-col items-center gap-1 px-4 py-10 text-center"
              role="status"
            >
              <p className="text-sm font-medium text-foreground">
                {t("commandPalette.emptyTitle", { query: query.trim() })}
              </p>
              <p className="text-xs text-muted-foreground">
                {t("commandPalette.emptyHint")}
              </p>
            </div>
          ) : (
            <div
              aria-label={t("commandPalette.resultsAria")}
              className="min-h-0 flex-1 overflow-y-auto p-1.5"
              id={LISTBOX_ID}
              role="listbox"
            >
              {entries.map((entry, index) => {
                const Icon =
                  entry.kind === "settings" && entry.hit
                    ? entry.hit.page.icon
                    : (ACTION_ICONS[entry.actionId ?? ""] ?? IconCommand);
                const selected = index === active;
                return (
                  <button
                    aria-selected={selected}
                    className={cn(
                      "flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left outline-none transition-colors",
                      selected
                        ? "bg-muted text-foreground"
                        : "text-foreground/85 hover:bg-muted/60",
                    )}
                    data-testid={`command-palette-option-${entry.kind}`}
                    id={`${OPTION_ID_PREFIX}${index}`}
                    key={entry.id}
                    onClick={() => runEntry(entry)}
                    onMouseMove={() => {
                      if (!selected) setActive(index);
                    }}
                    role="option"
                    tabIndex={-1}
                    type="button"
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "grid size-8 shrink-0 place-items-center rounded-lg",
                        selected
                          ? "bg-primary/12 text-primary"
                          : "bg-muted/70 text-muted-foreground",
                      )}
                    >
                      <Icon className="size-4" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-sm font-medium">
                        {entry.title}
                      </span>
                      <span className="block truncate text-xs text-muted-foreground">
                        {entry.category
                          ? `${entry.category} · ${entry.description}`
                          : entry.description}
                      </span>
                    </span>
                    {selected ? (
                      <IconCornerDownLeft
                        aria-hidden
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                    ) : null}
                  </button>
                );
              })}
            </div>
          )}
          <div className="flex shrink-0 items-center gap-4 border-t border-border/60 px-4 py-2 text-[11px] text-muted-foreground">
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border/70 bg-muted/50 px-1 font-sans">
                ↑
              </kbd>
              <kbd className="rounded border border-border/70 bg-muted/50 px-1 font-sans">
                ↓
              </kbd>
              {t("commandPalette.hintNavigate")}
            </span>
            <span className="inline-flex items-center gap-1">
              <kbd className="rounded border border-border/70 bg-muted/50 px-1 font-sans">
                ↵
              </kbd>
              {t("commandPalette.hintOpen")}
            </span>
            <span className="ml-auto inline-flex items-center gap-1">
              <kbd className="rounded border border-border/70 bg-muted/50 px-1 font-sans">
                Esc
              </kbd>
              {t("commandPalette.hintClose")}
            </span>
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
