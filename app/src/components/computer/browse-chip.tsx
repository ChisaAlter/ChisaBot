import {
  IconAlertTriangle,
  IconLoader2,
  IconWorld,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import "@/components/chat/turn-timeline.css";

/**
 * 聊天里一次「打开网页」的单行过程节点：接入单层 `data-surface="inset"` 与语义色（去硬编码色）。
 */
export function BrowseChip({
  url,
  title,
  state,
}: {
  url?: string;
  title?: string;
  state: "running" | "done" | "failed";
}) {
  const navigate = useNavigate();
  let host = url ?? "";
  try {
    if (url) {
      const u = new URL(url);
      host =
        u.hostname === "workspace.local"
          ? `工作区 · ${decodeURIComponent(u.pathname.slice(1))}`
          : u.hostname.replace(/^www\./, "");
    }
  } catch { /* ignore: invalid URL falls back to raw text */ }
  const label =
    state === "running"
      ? `正在打开 ${host || "网页"}…`
      : state === "failed"
        ? `没能打开 ${host || "网页"}`
        : title || host || "已打开网页";
  return (
    <button
      className="browse-chip browse-chip-v2"
      data-state={state}
      data-surface="inset"
      onClick={() =>
        void navigate({
          search: ((previous: Record<string, unknown>) => ({
            ...previous,
            watch: true,
          })) as never,
        })
      }
      title={url ? `${url}\n点击在右栏查看浏览器` : "点击在右栏查看浏览器"}
      type="button"
    >
      <span aria-hidden="true" className="browse-chip-icon shrink-0">
        {state === "running" ? (
          <IconLoader2 className="size-3.5 animate-spin text-[var(--accent)]" />
        ) : state === "failed" ? (
          <IconAlertTriangle className="size-3.5 text-[var(--sem-warn)]" />
        ) : (
          <IconWorld className="size-3.5 text-[var(--ink-4)]" />
        )}
      </span>
      <span className="browse-chip-text flex min-w-0 items-baseline gap-1.5">
        <span className="browse-chip-title truncate font-medium text-[var(--ink-2)]">
          {label}
        </span>
        {state === "done" && host && title ? (
          <span className="browse-chip-host shrink-0 text-[11px] text-[var(--ink-4)]">
            {host}
          </span>
        ) : null}
      </span>
    </button>
  );
}
