import { IconChevronRight } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { useDrawnOnceOpened } from "@/components/chat/turn-timeline";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useToolActivityVisible } from "@/lib/chat/tool-activity";
import { t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/**
 * 单行工具调用过程节点（收编至 `TurnTimeline` 统一语义与单层 `inset` 输出槽）：
 * 详情在首次展开前零 DOM（`useDrawnOnceOpened`），超长原样文本截断至 OUTPUT_LIMIT。
 */
export const OUTPUT_LIMIT = 4000;

/** 截到 OUTPUT_LIMIT 个字，并说明还剩多少没显示。 */
export function clipToolOutput(
  output: string,
  limit = OUTPUT_LIMIT,
): { text: string; hidden: number } {
  const chars = Array.from(output);
  if (chars.length <= limit) return { text: output, hidden: 0 };
  return { text: chars.slice(0, limit).join(""), hidden: chars.length - limit };
}

export function ToolLine({
  label,
  detail,
  running,
  refused,
  failed,
  output,
  children,
}: {
  label: string;
  detail?: string;
  running?: boolean;
  refused?: boolean;
  failed?: boolean;
  output?: string;
  children?: ReactNode;
}) {
  useT();
  const [open, setOpen] = useState(false);
  const drawn = useDrawnOnceOpened(open);
  const visible = useToolActivityVisible();
  if (!visible) return null;

  const toneClass = refused
    ? "text-[var(--sem-danger)]"
    : failed
      ? "text-[var(--sem-warn)]"
      : "text-[var(--ink-3)]";
  const dotClass = refused
    ? "bg-[var(--sem-danger)]"
    : failed
      ? "bg-[var(--sem-warn)]"
      : running
        ? "bg-[var(--accent)]"
        : "bg-[var(--sem-success)]";

  const text = (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-full items-center gap-1.5 text-[12.5px] leading-5",
        toneClass,
        running && "tool-line-running",
      )}
    >
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", dotClass)}
      />
      <span className="shrink-0 font-medium">
        {refused
          ? t("toolLine.refused", { label })
          : failed
            ? t("toolLine.failed", { label })
            : label}
      </span>
      {detail ? (
        <span className="truncate text-[var(--ink-4)]">{detail}</span>
      ) : null}
    </span>
  );

  if (!children && !output) return <div className="my-1">{text}</div>;
  const clipped = output ? clipToolOutput(output) : null;

  return (
    <div className="tool-line my-1 min-w-0">
      <button
        aria-expanded={open}
        className="tl-trigger h-7 min-h-7 max-w-full"
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <IconChevronRight
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0 text-[var(--ink-4)] transition-transform",
            open && "rotate-90",
          )}
        />
        {text}
      </button>
      <SmoothCollapse open={open} unmountOnExit={false}>
        {drawn ? (
          <div
            className="tl-inset-output mt-1.5 max-h-80 [&_h1]:text-sm [&_h2]:text-xs [&_h3]:text-xs [&_h4]:text-xs [&_h1]:font-medium [&_h2]:font-medium [&_h3]:font-medium"
            data-surface="inset"
          >
            {clipped ? (
              <>
                <pre
                  className="whitespace-pre-wrap break-words font-mono"
                  data-testid={open ? "tool-output" : undefined}
                >
                  {clipped.text}
                </pre>
                {clipped.hidden ? (
                  <p className="mt-1 text-[var(--ink-4)]">
                    {t("toolLine.hiddenChars", { count: clipped.hidden })}
                  </p>
                ) : null}
              </>
            ) : (
              children
            )}
          </div>
        ) : null}
      </SmoothCollapse>
    </div>
  );
}
