import {
  IconRotateClockwise,
  IconSearch,
  IconSearchOff,
  IconX,
} from "@tabler/icons-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { StatusPill } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { isComposing } from "@/lib/composing";
import { useSingleKeyShortcutsEnabled } from "@/lib/hotkeys/hotkey-preferences";
import {
  ALL_HOTKEYS,
  formatHotkey,
  type Hotkey,
  type HotkeyCategory,
  type HotkeyId,
  isCharacterOnlyCombo,
  LIGHTBOX_HOTKEYS,
  parseRecordedCombo,
  resetAllHotkeyOverrides,
  resetHotkeyOverride,
  setHotkeyCaptureActive,
  setHotkeyOverride,
  useEffectiveHotkey,
  useHotkeyOverrides,
} from "@/lib/hotkeys/hotkeys";
import { cn } from "@/lib/utils";

const CHEATSHEET_HOTKEYS: readonly Hotkey[] = [
  ...ALL_HOTKEYS,
  ...LIGHTBOX_HOTKEYS,
];

type CategoryTab = "all" | HotkeyCategory;

const CATEGORY_TABS: readonly { value: CategoryTab; label: string }[] = [
  { value: "all", label: "全部" },
  { value: "chat", label: "对话" },
  { value: "nav", label: "导航" },
  { value: "global", label: "全局" },
];

const SECTION_ORDER: readonly { category: HotkeyCategory; label: string }[] = [
  { category: "chat", label: "对话" },
  { category: "nav", label: "导航" },
  { category: "global", label: "全局" },
];

/**
 * Handles a keydown event during inline shortcut recording.
 * Exported for unit testing.
 */
export function handleCaptureKeyDown(
  event: KeyboardEvent,
  recordingId: HotkeyId,
  callbacks: {
    onCancel: () => void;
    onError: (message: string) => void;
    onSaved: () => void;
  },
): void {
  // Ignore IME composition (e.g., pressing Esc to dismiss an IME candidate window).
  if (isComposing(event)) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();

  if (
    event.key === "Escape" &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey
  ) {
    callbacks.onCancel();
    return;
  }

  const parsed = parseRecordedCombo(event);
  if (!parsed) return;
  if ("error" in parsed) {
    callbacks.onError(parsed.error);
    return;
  }
  const result = setHotkeyOverride(recordingId, parsed.combo);
  if (!result.ok) {
    callbacks.onError(result.error);
    return;
  }
  callbacks.onSaved();
}

function KeycapParts({
  parts,
  editable,
}: {
  parts: readonly string[];
  editable: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-1">
      {parts.map((part, idx) => (
        <React.Fragment key={part}>
          {idx > 0 ? (
            <span className="text-[11px] text-muted-foreground/70">+</span>
          ) : null}
          <kbd
            className={cn(
              "inline-flex min-w-6 items-center justify-center rounded-md border px-2 py-1 font-sans text-xs leading-none",
              editable
                ? "border-border/80 bg-muted/60 text-foreground/85 shadow-[0_1px_0_rgba(0,0,0,0.06)] transition-colors group-hover:border-primary/50 group-hover:text-primary group-focus-within:bg-muted/80 group-focus-within:text-primary touch:border-primary/50 touch:text-primary"
                : "cursor-not-allowed border-border/50 bg-muted/40 text-muted-foreground/75",
            )}
          >
            {part}
          </kbd>
        </React.Fragment>
      ))}
    </span>
  );
}

export function ShortcutsDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const overrides = useHotkeyOverrides();
  const singleKeyShortcutsEnabled = useSingleKeyShortcutsEnabled();
  const cheatsheetCombo = useEffectiveHotkey("open-cheatsheet");
  const [query, setQuery] = useState("");
  const [activeCategory, setActiveCategory] = useState<CategoryTab>("all");
  const [recordingId, setRecordingId] = useState<HotkeyId | null>(null);
  const [recordError, setRecordError] = useState<{
    id: HotkeyId;
    message: string;
  } | null>(null);

  const customizedCount = Object.keys(overrides).length;
  const cheatsheetLabel = formatHotkey(cheatsheetCombo).join("+");

  const stopRecording = useCallback(() => {
    setRecordingId(null);
    setRecordError(null);
  }, []);

  // Reset transient state whenever the dialog closes.
  useEffect(() => {
    if (!open) {
      setRecordingId(null);
      setRecordError(null);
      setQuery("");
      setActiveCategory("all");
    }
  }, [open]);

  // Pause global hotkeys and capture the next keystroke while recording.
  useEffect(() => {
    if (!open || !recordingId) return;
    setHotkeyCaptureActive(true);
    const onKeyDown = (event: KeyboardEvent) => {
      handleCaptureKeyDown(event, recordingId, {
        onCancel: stopRecording,
        onError: (message) => setRecordError({ id: recordingId, message }),
        onSaved: stopRecording,
      });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      setHotkeyCaptureActive(false);
    };
  }, [open, recordingId, stopRecording]);

  const sections = useMemo(() => {
    const q = query.trim().toLowerCase();
    const out: { category: HotkeyCategory; label: string; items: Hotkey[] }[] =
      [];

    for (const section of SECTION_ORDER) {
      if (activeCategory !== "all" && activeCategory !== section.category) {
        continue;
      }
      const items = CHEATSHEET_HOTKEYS.filter((hotkey) => {
        if (hotkey.category !== section.category) return false;
        if (!q) return true;
        const effectiveCombo =
          (overrides as Record<string, Hotkey["combo"] | undefined>)[
            hotkey.id
          ] ?? hotkey.combo;
        const formatted = formatHotkey(effectiveCombo).join("+").toLowerCase();
        const spaced = formatHotkey(effectiveCombo).join(" ").toLowerCase();
        return (
          hotkey.label.toLowerCase().includes(q) ||
          hotkey.description.toLowerCase().includes(q) ||
          formatted.includes(q) ||
          spaced.includes(q)
        );
      });
      if (items.length > 0) {
        out.push({ ...section, items });
      }
    }
    return out;
  }, [activeCategory, overrides, query]);

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent
        className="flex max-h-[85svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-[680px]"
        data-testid="shortcuts-dialog"
      >
        <DialogHeader className="px-6 pt-6 pb-4">
          <DialogTitle className="text-lg">{"键盘快捷键"}</DialogTitle>
          <DialogDescription>
            {`在 ChisaBot 任意位置按 ${cheatsheetLabel} 呼出，支持自定义常用快捷键。`}
          </DialogDescription>
        </DialogHeader>

        <Tabs
          className="flex min-h-0 flex-1 flex-col"
          onValueChange={(next) =>
            setActiveCategory(next as HotkeyCategory | "all")
          }
          value={activeCategory}
        >
          <div className="flex shrink-0 flex-col gap-3 px-6 pb-4">
            <div className="relative flex items-center">
              <IconSearch className="pointer-events-none absolute left-3 size-4 text-muted-foreground" />
              <input
                aria-label="搜索快捷键或功能"
                className="h-9 w-full rounded-lg border border-input bg-muted/40 pr-3 pl-9 text-foreground text-sm outline-none transition-colors placeholder:text-[var(--text-placeholder)]"
                data-testid="shortcuts-search"
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索快捷键或功能…"
                type="text"
                value={query}
              />
            </div>

            <TabsList
              aria-label="快捷键分类"
              className="flex items-center gap-1 rounded-lg border border-border/50 bg-muted/50 p-1"
            >
              {CATEGORY_TABS.map((tab) => {
                const active = activeCategory === tab.value;
                return (
                  <TabsTrigger
                    className={cn(
                      "flex-1 rounded-md px-3 py-1.5 font-medium text-sm transition-colors duration-150",
                      active
                        ? "bg-background text-foreground shadow-xs"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                    data-testid={`shortcuts-tab-${tab.value}`}
                    key={tab.value}
                    value={tab.value}
                  >
                    {tab.label}
                  </TabsTrigger>
                );
              })}
            </TabsList>
          </div>

          <TabsContent
            className="flex min-h-0 flex-1 flex-col"
            value={activeCategory}
          >
            <DialogBody className="mx-0 flex-1 gap-5 px-6 pb-4">
          {sections.length === 0 ? (
            <div
              className="flex flex-col items-center justify-center gap-2 py-12 text-center text-muted-foreground"
              data-testid="shortcuts-empty"
            >
              <IconSearchOff className="size-8 opacity-60" />
              <p className="text-sm">{"未找到匹配的快捷键"}</p>
            </div>
          ) : (
            sections.map((section) => (
              <section
                className="flex flex-col gap-2"
                data-testid={`shortcuts-section-${section.category}`}
                key={section.category}
              >
                <h3 className="px-1 font-medium text-muted-foreground text-xs tracking-wider">
                  {section.label}
                </h3>
                <div className="divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-background/60">
                  {section.items.map((hotkey) => {
                    const isRecording = recordingId === hotkey.id;
                    const overrideCombo = (
                      overrides as Record<string, Hotkey["combo"] | undefined>
                    )[hotkey.id];
                    const effectiveCombo = overrideCombo ?? hotkey.combo;
                    const isCustomized = Boolean(overrideCombo);
                    const disabledBySingleKey =
                      !singleKeyShortcutsEnabled &&
                      isCharacterOnlyCombo(effectiveCombo);
                    const rowError =
                      recordError?.id === hotkey.id
                        ? recordError.message
                        : null;

                    return (
                      <div
                        className={cn(
                          "flex flex-col gap-1.5 px-4 py-3 transition-colors duration-150",
                          isRecording
                            ? "bg-primary/8"
                            : "hover:bg-muted/40",
                          disabledBySingleKey && "opacity-70",
                        )}
                        data-hotkey-disabled={
                          disabledBySingleKey ? "true" : undefined
                        }
                        data-hotkey-id={hotkey.id}
                        data-testid={`shortcut-row-${hotkey.id}`}
                        key={hotkey.id}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
                          <div className="min-w-0 flex-[1_1_11rem]">
                            <div className="flex flex-wrap items-center gap-2 font-medium text-foreground text-sm">
                              <span>{hotkey.label}</span>
                              {disabledBySingleKey ? (
                                <StatusPill tone="neutral">{"已关闭"}</StatusPill>
                              ) : null}
                            </div>
                            <div className="text-muted-foreground text-xs">
                              {hotkey.description}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-2">
                            {isRecording ? (
                              <>
                                <span
                                  className="animate-pulse rounded-full border border-primary/30 bg-primary/15 px-3 py-1 font-medium text-primary text-xs"
                                  data-testid="shortcut-recording-pill"
                                >
                                  {"请按下新快捷键…"}
                                </span>
                                <Button
                                  aria-label="取消录制"
                                  className="size-6 rounded-full"
                                  onClick={stopRecording}
                                  size="icon-sm"
                                  type="button"
                                  variant="ghost"
                                >
                                  <IconX className="size-3.5" />
                                </Button>
                              </>
                            ) : hotkey.editable ? (
                              <>
                                {isCustomized ? (
                                  <Button
                                    aria-label={`恢复「${hotkey.label}」默认快捷键`}
                                    className="size-6 text-primary hover:bg-primary/10 hover:text-primary"
                                    data-testid={`shortcut-reset-${hotkey.id}`}
                                    onClick={() => {
                                      resetHotkeyOverride(
                                        hotkey.id as HotkeyId,
                                      );
                                      setRecordError(null);
                                    }}
                                    size="icon-sm"
                                    title="已自定义，点击恢复默认"
                                    type="button"
                                    variant="ghost"
                                  >
                                    <IconRotateClockwise className="size-3.5" />
                                  </Button>
                                ) : null}
                                <button
                                  aria-label={`修改「${hotkey.label}」快捷键`}
                                  className="group cursor-pointer rounded-md p-0.5 outline-none"
                                  data-testid={`shortcut-bind-${hotkey.id}`}
                                  onClick={() => {
                                    setRecordingId(hotkey.id as HotkeyId);
                                    setRecordError(null);
                                  }}
                                  title="点击修改快捷键"
                                  type="button"
                                >
                                  <KeycapParts
                                    editable
                                    parts={formatHotkey(effectiveCombo)}
                                  />
                                </button>
                              </>
                            ) : (
                              <KeycapParts
                                editable={false}
                                parts={formatHotkey(effectiveCombo)}
                              />
                            )}
                          </div>
                        </div>

                        {rowError ? (
                          <p
                            className="break-words text-destructive text-xs [overflow-wrap:anywhere]"
                            data-testid={`shortcut-error-${hotkey.id}`}
                            role="alert"
                          >
                            {rowError}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              </section>
            ))
          )}
            </DialogBody>
          </TabsContent>
        </Tabs>

        <DialogFooter className="justify-between border-border/60 border-t bg-muted/20 px-6 py-3.5">
          <Button
            data-testid="shortcuts-reset-all"
            disabled={customizedCount === 0}
            onClick={() => {
              resetAllHotkeyOverrides();
              stopRecording();
            }}
            type="button"
            variant="ghost"
          >
            {"恢复默认"}
          </Button>
          <Button
            onClick={() => onOpenChange(false)}
            type="button"
            variant="outline"
          >
            {"关闭"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
