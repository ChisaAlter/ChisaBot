import { IconMessageReply, IconSparkles, IconTrash } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import { forgetMemoryNote } from "@/lib/memory-notes";
import { useRetainedValue } from "@/lib/motion";
export type MemoryPillItem = {
  id: string;
  noteId?: string | undefined;
  summary: string;
  kind?: string | undefined;
  subject?: string | undefined;
  action: "save" | "update" | "log";
};
export function splitUserQuote(raw: string): {
  quote?: string | undefined;
  body: string;
} {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  let q = 0;
  while (q < lines.length && /^\s{0,3}>(?:\s|$)/.test(lines[q] ?? "")) q++;
  if (q > 0 && q < lines.length) {
    const quote = lines
      .slice(0, q)
      .map((l) => l.replace(/^\s{0,3}>\s?/, "").trim())
      .filter(Boolean)
      .join(" ")
      .trim();
    const rest = lines.slice(q);
    while (rest.length && !rest[0]?.trim()) rest.shift();
    if (quote && rest.length) {
      return { quote: quote.slice(0, 140), body: rest.join("\n") };
    }
  }
  return { body: raw };
}

export function QuoteReplyAction({
  text,
  messageId,
  role,
}: {
  text: string;
  messageId?: string | undefined;
  role: "user" | "assistant";
}) {
  return (
    <button
      aria-label="引用追问"
      className="chat-msg-action"
      data-testid="msg-quote-reply"
      onClick={() => {
        const clean = text
          .replace(/```[\s\S]*?```/g, " ")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 110);
        if (!clean) return;
        dispatchComposerQuote({
          text: clean,
          messageId,
          source: role === "user" ? "我的消息" : "机器人回复",
        });
      }}
      title="引用此消息继续追问"
      type="button"
    >
      <span aria-hidden="true" className="icon-slot-14">
        <IconMessageReply className="size-3.5" />
      </span>
      <span>{"引用"}</span>
    </button>
  );
}

export const KIND_LABELS: Record<string, string> = {
  preference: "偏好",
  fact: "事实",
  decision: "决定",
  todo: "待办",
  log: "日志",
};
export function MemoryPills({ items }: { items: readonly MemoryPillItem[] }) {
  const [active, setActive] = useState<MemoryPillItem | null>(null);
  const shownActive = useRetainedValue(active);
  const [undoneIds, setUndoneIds] = useState<Record<string, boolean>>({});
  const [undoBusy, setUndoBusy] = useState(false);
  const [undoError, setUndoError] = useState<string | null>(null);

  if (items.length === 0) return null;

  const handleUndo = async (item: MemoryPillItem) => {
    setUndoBusy(true);
    setUndoError(null);
    try {
      if (item.noteId?.startsWith("mem_")) {
        await forgetMemoryNote(item.noteId);
      }
      setUndoneIds((prev) => ({ ...prev, [item.id]: true }));
    } catch (error) {
      setUndoError(error instanceof Error ? error.message : "撤销失败");
    } finally {
      setUndoBusy(false);
    }
  };

  return (
    <>
      <div className="chat-memory-pills" data-testid="memory-pills">
        {items.map((item) => {
          const isUndone = Boolean(undoneIds[item.id]);
          return (
            <button
              className="chat-memory-pill"
              data-testid="memory-pill"
              data-undone={isUndone || undefined}
              key={item.id}
              onClick={() => setActive(item)}
              type="button"
            >
              <IconSparkles
                aria-hidden="true"
                className="size-3.5 shrink-0 text-amber-400"
              />
              <span className="chat-memory-pill-text truncate">
                {isUndone
                  ? `已撤销记忆：${item.summary}`
                  : `已记住：${item.summary}`}
              </span>
              <span className="chat-memory-pill-cta">
                {isUndone ? "已撤销" : "点击查看/撤销"}
              </span>
            </button>
          );
        })}
      </div>

      <Dialog
        onOpenChange={(open) => {
          if (!open) {
            setActive(null);
            setUndoError(null);
          }
        }}
        open={active !== null}
      >
        {shownActive ? (
          <DialogContent className="max-w-md" data-testid="memory-pill-dialog">
            <div className="flex items-center gap-2 pb-2">
              <IconSparkles
                aria-hidden="true"
                className="size-4 text-amber-400"
              />
              <DialogTitle className="text-base">{"记忆写入详情"}</DialogTitle>
            </div>
            <div className="space-y-3 text-sm">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span className="rounded-md bg-muted px-2 py-0.5 font-medium text-foreground">
                  {KIND_LABELS[shownActive.kind ?? "fact"] ?? "记忆"}
                </span>
                {shownActive.subject ? (
                  <span className="rounded-md bg-muted/60 px-2 py-0.5">
                    {`对象：${shownActive.subject}`}
                  </span>
                ) : null}
              </div>
              <div className="rounded-xl border border-border/60 bg-muted/30 p-3.5 leading-relaxed text-foreground break-words [overflow-wrap:anywhere]">
                {shownActive.summary}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                {/*
                 * 用路由内跳转，并先关掉弹窗（CB-106）。原来是 <a href>：在打开的模态弹窗里整页重载，
                 * 整个应用（对话、会话客户端 连接、几千条记忆）从头再来一遍，s2 里这一下把标签页拖崩过。
                 */}
                <Link
                  className="text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground"
                  data-testid="memory-manage-link"
                  onClick={() => setActive(null)}
                  to="/settings/memory"
                >
                  {"管理全部长期记忆 →"}
                </Link>
                {undoneIds[shownActive.id] ? (
                  <span
                    className="text-[13px] font-medium text-success"
                    data-testid="memory-undone-status"
                  >
                    {"✓ 已从长期记忆中撤销"}
                  </span>
                ) : (
                  <button
                    className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-xs font-medium text-destructive transition hover:bg-destructive/20 disabled:opacity-50"
                    data-testid="memory-undo-btn"
                    disabled={undoBusy}
                    onClick={() => void handleUndo(shownActive)}
                    type="button"
                  >
                    <IconTrash className="size-3.5 shrink-0" />
                    <span>{undoBusy ? "正在撤销…" : "撤销此记忆"}</span>
                  </button>
                )}
              </div>
              {undoError ? (
                <p
                  className="break-words [overflow-wrap:anywhere] text-xs text-destructive"
                  data-testid="memory-undo-error"
                  role="alert"
                >
                  {undoError}
                </p>
              ) : null}
            </div>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
