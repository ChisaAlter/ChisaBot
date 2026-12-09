import {
  IconBolt,
  IconBrandCodesandbox,
  IconBrandGoogle,
  IconBrandOpenai,
  IconCode,
  IconCpu,
  IconRobot,
  IconSparkles,
  IconTerminal2,
} from "@tabler/icons-react";
import { StatusBadge } from "@/components/ui/status-badge";
import { cn } from "@/lib/utils";
import type { UnifiedEngineDriver } from "../../../../shared/agent-core";

export type DriverIconSize = "xs" | "sm" | "md";

const FRAME_SIZE_CLASSES: Record<DriverIconSize, string> = {
  xs: "size-[18px] rounded-[5px]",
  sm: "size-[22px] rounded-[6px]",
  md: "size-[34px] rounded-[10px]",
};

const GLYPH_SIZE_CLASSES: Record<DriverIconSize, string> = {
  xs: "size-3",
  sm: "size-3.5",
  md: "size-[18px]",
};

function driverFrameTone(driver: UnifiedEngineDriver, slug?: string): string {
  const s = (slug ?? "").toLowerCase();
  if (driver === "dsh") {
    return "border-blue-500/25 bg-blue-500/15 text-blue-600 dark:text-blue-300";
  }
  if (driver === "codex") {
    return "border-emerald-500/25 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
  }
  if (driver === "antigravity") {
    return "border-sky-500/25 bg-sky-500/15 text-sky-700 dark:text-sky-300";
  }
  if (driver === "gemini") {
    return "border-indigo-500/25 bg-indigo-500/15 text-indigo-700 dark:text-indigo-300";
  }
  if (driver === "acp") {
    if (s.includes("devin")) {
      return "border-teal-500/25 bg-teal-500/15 text-teal-700 dark:text-teal-300";
    }
    return "border-emerald-500/25 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300";
  }
  if (driver === "classic" || driver === "builtin") {
    return "border-[var(--line)] bg-[var(--inset-soft)] text-[var(--ink-1)]";
  }
  if (driver === "custom") {
    return "border-[var(--line)] bg-[var(--inset-soft)] text-[var(--ink-2)]";
  }
  return "border-sky-500/25 bg-sky-500/15 text-sky-700 dark:text-sky-300";
}

function renderGlyph(
  driver: UnifiedEngineDriver,
  slug: string | undefined,
  iconClass: string,
  framed: boolean,
) {
  const s = (slug ?? "").toLowerCase();
  if (driver === "dsh") {
    return (
      <IconBolt
        className={cn(
          iconClass,
          !framed && "text-blue-600 dark:text-blue-400",
        )}
      />
    );
  }
  if (driver === "codex") {
    return (
      <IconBrandOpenai
        className={cn(
          iconClass,
          !framed && "text-emerald-600 dark:text-emerald-400",
        )}
      />
    );
  }
  if (driver === "claude") {
    return (
      <IconSparkles
        className={cn(
          iconClass,
          !framed && "text-amber-600 dark:text-amber-400",
        )}
      />
    );
  }
  if (driver === "antigravity") {
    return (
      <IconBrandGoogle
        className={cn(
          iconClass,
          !framed && "text-blue-600 dark:text-blue-400",
        )}
      />
    );
  }
  if (driver === "gemini") {
    return (
      <IconBrandGoogle
        className={cn(
          iconClass,
          !framed && "text-indigo-600 dark:text-indigo-400",
        )}
      />
    );
  }
  if (driver === "acp") {
    if (s.includes("devin")) {
      return (
        <IconBrandCodesandbox
          className={cn(
            iconClass,
            !framed && "text-teal-600 dark:text-teal-400",
          )}
        />
      );
    }
    return (
      <IconCode
        className={cn(
          iconClass,
          !framed && "text-emerald-600 dark:text-emerald-400",
        )}
      />
    );
  }
  if (driver === "classic" || driver === "builtin") {
    return <IconRobot className={cn(iconClass, !framed && "text-primary")} />;
  }
  if (driver === "custom") {
    return (
      <IconTerminal2
        className={cn(iconClass, !framed && "text-muted-foreground")}
      />
    );
  }
  return (
    <IconCpu
      className={cn(iconClass, !framed && "text-sky-600 dark:text-sky-400")}
    />
  );
}

/**
 * 统一的智能体 / 内核驱动图标（支持 DSH、ChisaBot 内置与全部外部提供方）。
 * - `framed={true}`：渲染 v9.3 液态玻璃圆角底框（18px / 22px / 34px），用于核心瓷砖、左栏行、详情头与聊天胶囊；
 * - `framed={false}`（默认）：仅渲染图标本体，兼容既有紧凑行与列表项。
 */
export function DriverIcon({
  driver,
  slug,
  size = "sm",
  framed = false,
  className,
}: {
  driver: UnifiedEngineDriver;
  slug?: string;
  size?: DriverIconSize;
  framed?: boolean;
  className?: string;
}) {
  if (framed) {
    if (driver === "claude") {
      return (
        <StatusBadge
          aria-hidden="true"
          className={cn(
            "inline-grid place-items-center p-0",
            FRAME_SIZE_CLASSES[size],
            className,
          )}
          tone="warn"
        >
          {renderGlyph(driver, slug, GLYPH_SIZE_CLASSES[size], true)}
        </StatusBadge>
      );
    }
    return (
      <span
        aria-hidden="true"
        className={cn(
          "inline-grid shrink-0 place-items-center border",
          FRAME_SIZE_CLASSES[size],
          driverFrameTone(driver, slug),
          className,
        )}
      >
        {renderGlyph(driver, slug, GLYPH_SIZE_CLASSES[size], true)}
      </span>
    );
  }
  return renderGlyph(driver, slug, cn("size-5 shrink-0", className), false);
}
