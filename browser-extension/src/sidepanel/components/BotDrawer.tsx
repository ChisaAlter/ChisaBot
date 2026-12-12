import type { RefObject } from "react";
import type { BotSummary, ThreadSummary } from "../../types/protocol";
import { useModalDialog } from "./useModalDialog";

interface BotDrawerProps {
  open: boolean;
  bots: BotSummary[];
  selectedBotId: string | null;
  threads: ThreadSummary[];
  drafts?: ThreadSummary[];
  activeThreadId: string | null;
  returnFocusRef?: RefObject<HTMLElement | null>;
  onClose: () => void;
  onSelectBot: (bot: BotSummary) => void;
  onNewThread: () => void;
  onSelectThread: (threadId: string) => void;
}

export function BotDrawer({
  open,
  bots,
  selectedBotId,
  threads,
  drafts = [],
  activeThreadId,
  returnFocusRef,
  onClose,
  onSelectBot,
  onNewThread,
  onSelectThread,
}: BotDrawerProps) {
  const dialogRef = useModalDialog({ open, onClose, returnFocusRef });

  if (!open) return null;

  const local = drafts.filter((draft) => draft.botId === selectedBotId && !threads.some((thread) => thread.id === draft.id));
  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="sp-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="切换助手与历史会话"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <aside className="sp-drawer" data-surface="elevated">
        <div className="sp-drawer-head">
          <h2 className="sp-drawer-title">助手与会话</h2>
          <button
            type="button"
            className="sp-icon-btn"
            data-surface="control"
            aria-label="关闭抽屉"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <button
          type="button"
          className="sp-btn sp-btn-primary"
          onClick={() => {
            onNewThread();
            onClose();
          }}
        >
          ＋ 开启新对话
        </button>

        <div>
          <div className="sp-section-label">选择 Bot 助手</div>
          <div className="sp-list">
            {bots.map((bot) => (
              <button
                key={bot.id}
                type="button"
                className="sp-list-item"
                data-active={bot.id === selectedBotId}
                onClick={() => {
                  onSelectBot(bot);
                  onClose();
                }}
              >
                <span className="sp-role-avatar">
                  {bot.avatarUrl ? (
                    <img src={bot.avatarUrl} alt={bot.name} />
                  ) : (
                    bot.name.slice(0, 1)
                  )}
                </span>
                <span
                  style={{
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                >
                  {bot.name}
                </span>
              </button>
            ))}
          </div>
        </div>

        {[{ title: "本面板草稿", rows: local }, { title: "历史会话（全端同步）", rows: threads }].map(({title, rows}) =>
          rows === local && !rows.length ? null : (
          <div key={title}>
            <div className="sp-section-label">{title}</div>
            {rows.length === 0 ? (
              <p className="sp-tier-desc" style={{ margin: "4px 2px" }}>
                当前助手暂无其他历史对话
              </p>
            ) : (
              <div className="sp-list">
                {rows.map((thread) => (
                  <button
                    key={thread.id}
                    type="button"
                    className="sp-list-item"
                    data-active={thread.id === activeThreadId}
                    onClick={() => {
                      onSelectThread(thread.id);
                      onClose();
                    }}
                  >
                    <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {thread.title}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
      </aside>
    </div>
  );
}
