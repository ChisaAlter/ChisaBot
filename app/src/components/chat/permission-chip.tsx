import { Popover } from "@base-ui/react/popover";
import {
  IconAlertCircle,
  IconCheck,
  IconHandStop,
  IconLoader2,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { memo, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { agentQueryOptions } from "@/lib/agents/queries";
import {
  botPermissionQueryOptions,
  useSetBotPermission,
} from "@/lib/bot-permission";
import { cn } from "@/lib/utils";
import {
  BOT_PERMISSION_INFO,
  BOT_PERMISSION_MODES,
  type BotPermissionMode,
} from "../../../../shared/bot-permission";

const ICON: Record<BotPermissionMode, typeof IconHandStop> = {
  ask: IconHandStop,
  full: IconAlertCircle,
};

/**
 * 输入框左下角权限开关「请求批准 / 完全访问」：
 * - `is-full` 高危橙态由 `styles.css` 单一语义令牌（`--sem-warn` / `--sem-warn-soft`）驱动；
 * - `<= 640px` 小窗自动收折 `.perm-chip-label` 保留警示图标；
 * - 弹窗通过 Portal 挂载至顶层 `z-[90]` 并使用 `data-surface="elevated"` 确保全材质高可读。
 */
function PermissionChipImpl({
  agentId,
  disabled = false,
}: {
  agentId: string;
  disabled?: boolean;
}) {
  const state = useQuery(botPermissionQueryOptions(agentId));
  const agent = useQuery(agentQueryOptions(agentId));
  const botName = agent.data?.name;
  const { choose, mutation } = useSetBotPermission(agentId, botName);
  const [open, setOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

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
        toast.success(next === "full" ? "已开启完全访问" : "已改为请求批准");
      }
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "权限没保存上，请重试",
      );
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

  const title = `应如何批准${botName ? `「${botName}」` : "机器人"}的操作？`;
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
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label={`权限：${BOT_PERMISSION_INFO[mode].label}`}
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
            ? (state.error?.message ?? "无法读取机器人权限")
            : `${BOT_PERMISSION_INFO[mode].label}：${BOT_PERMISSION_INFO[mode].description}`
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
        <span className="perm-chip-label">
          {BOT_PERMISSION_INFO[mode].short}
        </span>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner
          align="start"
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
                {"了解更多"}
              </Link>
            </div>
            <div
              aria-label="权限档位"
              className="perm-popover-list"
              onKeyDown={onKeyDown}
              ref={listRef}
              role="menu"
            >
              {BOT_PERMISSION_MODES.map((option) => {
                const OptionIcon = ICON[option];
                const on = option === mode;
                return (
                  <button
                    aria-checked={on}
                    className={cn(
                      "perm-option",
                      `is-${option}`,
                      on && "is-on bg-[var(--active-wash)]",
                    )}
                    data-mode={option}
                    disabled={saving}
                    key={option}
                    onClick={() => void pick(option)}
                    role="menuitemradio"
                    tabIndex={on ? 0 : -1}
                    type="button"
                  >
                    <OptionIcon
                      aria-hidden="true"
                      className="perm-option-icon"
                    />
                    <span className="perm-option-text">
                      <span className="perm-option-title">
                        {BOT_PERMISSION_INFO[option].label}
                      </span>
                      <span className="perm-option-sub">
                        {BOT_PERMISSION_INFO[option].description}
                      </span>
                    </span>
                    <IconCheck
                      aria-hidden="true"
                      className={cn("perm-option-check", !on && "invisible")}
                    />
                  </button>
                );
              })}
            </div>
            {state.data && !state.data.stored ? (
              <p className="perm-popover-foot">
                {"没单独设过：现在沿用 设置 → 权限与审批 里「操作你的电脑」。"}
              </p>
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
