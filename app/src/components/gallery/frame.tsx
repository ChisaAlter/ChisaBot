import type { ReactNode } from "react";
import "@/components/chat/turn-timeline.css";

/**
 * 通用内容画廊外框（迁入 `data-surface="bubble"`，16px 单层圆角，彻底修复 `dark:border-transparent` 暗色失边）。
 */
export function GalleryFrame({
  title,
  caption,
  action,
  children,
}: {
  title?: string;
  /** One line under the title. The Bot's reason for showing this, not a description of the widget. */
  caption?: string;
  /** Buttons that act on what is shown, drawn beside the title rather than under the body. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <figure
      className="gallery-frame-v2 my-2"
      data-surface="bubble"
    >
      {(title || action) && (
        <figcaption className="flex items-start justify-between gap-4 border-b border-[var(--line)] px-4 py-3">
          <div className="min-w-0">
            {title ? (
              <p className="truncate text-sm font-semibold text-[var(--ink-1)]">
                {title}
              </p>
            ) : null}
            {caption ? (
              <p className="mt-0.5 text-xs text-[var(--ink-4)]">{caption}</p>
            ) : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </figcaption>
      )}
      <div className="px-4 py-3">{children}</div>
    </figure>
  );
}

/** Fixed semantic tone vocabulary for model-filled components. */
export type Tone = "neutral" | "positive" | "caution" | "negative";

const TONES: Record<Tone, string> = {
  neutral: "bg-[var(--inset-bg)] text-[var(--ink-3)]",
  positive: "bg-[var(--sem-success-soft)] text-[var(--sem-success)]",
  caution: "bg-[var(--sem-warn-soft)] text-[var(--sem-warn)]",
  negative: "bg-[var(--sem-danger-soft)] text-[var(--sem-danger)]",
};

export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: Tone;
  children: ReactNode;
}) {
  return (
    <span
      className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}
