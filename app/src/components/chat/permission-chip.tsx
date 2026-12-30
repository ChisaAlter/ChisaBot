import { Popover } from "@base-ui/react/popover";
import {
  IconAlertCircle,
  IconCheck,
  IconHandStop,
  IconLoader2,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo, useCallback, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { agentQueryOptions } from "@/lib/agents/queries";
import {
  botPermissionQueryOptions,
  useSetBotPermission,
} from "@/lib/bot-permission";
import { t, useT } from "@/lib/i18n";
import { formatUserError } from "@/lib/user-error";
import { cn } from "@/lib/utils";
import {
  BOT_PERMISSION_MODES,
  type BotPermissionMode,
} from "../../../../shared/bot-permission";

const ICON: Record<BotPermissionMode, typeof IconHandStop> = {
  ask: IconHandStop,
  full: IconAlertCircle,
};

function permLabel(mode: BotPermissionMode): string {
  return mode === "full" ? t("perm.fullLabel") : t("perm.askLabel");
}
function permShort(mode: BotPermissionMode): string {
  return mode === "full" ? t("perm.fullShort") : t("perm.askShort");
}
function permDescription(mode: BotPermissionMode): string {
  return mode === "full" ? t("perm.fullDesc") : t("perm.askDesc");
}

/**
 * 输入框权限开关「请求批准 / 完全访问」：
 * - 视觉规则唯一收口于 `styles/composer.css`（`tokens.css` 令牌 + `--sem-warn` / `--sem-warn-soft`）；
 * - 弹层锚定整个输入框 form 上沿而非底栏 chip，向上弹出时与草稿文本区零相交。
 */
function PermissionChipImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  useT();
  const state = useQuery(botPermissionQueryOptions(agentId));
  const agent = useQuery(agentQueryOptions(agentId));
  const botName = agent.data?.name;
  const { choose, mutation } = useSetBotPermission(agentId, botName);
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const resolveComposerAnchor = useCallback(
    () =>
      triggerRef.current?.closest("form.glass-composer") ??
      triggerRef.current?.closest("form") ??
      null,
    [],
  );

  if (!agentId) return null;
  const mode: BotPermissionMode = state.data?.mode ?? "ask";
  const Icon = ICON[mode];
  const saving = mutation.isPending;

  async function pick(next: BotPermissionMode) {
    if (saving) return;
    if (next === mode && state.data?.stored) {
      setOpen(false);
      return;
    }
    setOpen(false);
    try {
      const done = await choose(next);
      if (done) {
        toast.success(
          next === "full" ? t("perm.enabledFull") : t("perm.changedAsk"),
        );
      }
    } catch (error) {
      toast.error(formatUserError(error, t("perm.saveFailed")));
    }
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>) {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    const items = [
      ...(listRef.current?.querySelectorAll<HTMLButtonElement>(
        "[role=menuitemradio]",
      ) ?? []),
    ];
    if (items.length === 0) return;
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? items.length - 1
          : (at + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
            items.length;
    items[next]?.focus();
    event.preventDefault();
  }

  const title = botName
    ? t("perm.titleWithBot", { name: botName })
    : t("perm.title");
  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          requestAnimationFrame(() =>
            listRef.current
              ?.querySelector<HTMLButtonElement>("[aria-checked=true]")
              ?.focus(),
          );
        }
      }}
    >
      <Popover.Trigger
        ref={triggerRef}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={t("perm.aria", { label: permLabel(mode) })}
        className={cn(
          "perm-chip shrink-0",
          `is-${mode}`,
          (state.isPending || saving) && "is-busy",
        )}
        data-danger={mode === "full" ? "true" : undefined}
        data-mode={mode}
        data-testid="permission-chip"
        disabled={disabled || state.isError || saving}
        title={
          state.isError
            ? (state.error?.message ?? t("perm.readFailed"))
            : `${permLabel(mode)}：${permDescription(mode)}`
        }
        type="button"
      >
        {saving ? (
          <IconLoader2
            aria-hidden="true"
            className="perm-chip-icon motion-safe:animate-spin"
          />
        ) : (
          <Icon aria-hidden="true" className="perm-chip-icon" />
        )}
        <span className="perm-chip-label">{permShort(mode)}</span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          align="start"
          anchor={resolveComposerAnchor}
          className="isolate z-popover"
          side="top"
          sideOffset={8}
        >
          <Popover.Popup
            aria-label={title}
            className="perm-popover border border-[var(--line-strong)] shadow-[var(--elevated-shadow)]"
            data-surface="elevated"
            data-testid="permission-popover"
          >
            <div className="perm-popover-head">
              <span className="perm-popover-title">{title}</span>
              <Link
                className="perm-popover-more"
                hash="about"
                onClick={() => setOpen(false)}
                to="/settings/approvals"
              >
                {t("perm.learnMore")}
              </Link>
            </div>
            <div
              aria-label={t("perm.levels")}
              className="perm-popover-list"
              onKeyDown={onKeyDown}
              ref={listRef}
              role="menu"
            >
              {BOT_PERMISSION_MODES.map((option) => {
                const OptionIcon = ICON[option];
                const on = option === mode;
                return (
                  <Button
                    aria-checked={on}
                    className={cn(
                      "perm-option",
                      `is-${option}`,
                      on && "is-on",
                    )}
                    data-mode={option}
                    disabled={saving}
                    key={option}
                    onClick={() => void pick(option)}
                    role="menuitemradio"
                    size="default"
                    tabIndex={on ? 0 : -1}
                    type="button"
                    variant="ghost"
                  >
                    <OptionIcon
                      aria-hidden="true"
                      className="perm-option-icon"
                    />
                    <span className="perm-option-text">
                      <span className="perm-option-title">
                        {permLabel(option)}
                      </span>
                      <span className="perm-option-sub">
                        {permDescription(option)}
                      </span>
                    </span>
                    <IconCheck
                      aria-hidden="true"
                      className={cn("perm-option-check", !on && "invisible")}
                    />
                  </Button>
                );
              })}
            </div>
            {state.data && !state.data.stored ? (
              <p className="perm-popover-foot">{t("perm.inheritNote")}</p>
            ) : null}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** 流式时父组件每个 token 都会重渲；props 没变就跳过（jank FIX-PLAN §5 / P2-1）。 */
PermissionChipImpl.displayName = "PermissionChip";
export const PermissionChip = memo(PermissionChipImpl);
