import "@/components/chat/turn-timeline.css";

/**
 * 可见组件拒绝卡（接入 `data-surface="inset"` 与语义危色 `--sem-danger` / `--sem-danger-soft`）。
 */
export function RefusedCard({
  title,
  reason,
}: {
  /** The component's own title where we know it, so a person is not shown a tool name. */
  title: string;
  reason: string;
}) {
  return (
    <div
      className="refused-card-v2 my-2"
      data-surface="inset"
      data-testid="component-refused"
      role="status"
    >
      <p className="text-sm font-semibold text-[var(--sem-danger)]">
        {"未显示："}
        {title}
      </p>
      <p className="mt-1 text-sm text-[var(--ink-2)]">{reason}</p>
    </div>
  );
}
