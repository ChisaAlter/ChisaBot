import { IconMessages, IconUpload } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ItemList, ItemListRow } from "@/components/ui/item";
import {
  type BotThreadSummary,
  botThreadHistoryQueryOptions,
} from "@/lib/conversations/bot-thread";
import { getLocale, t, useT } from "@/lib/i18n";
import { cn } from "@/lib/utils";

/** 「刚刚 / 3 分钟前 / 5 小时前 / 10月12日」（跨年带年份）。 */
function whenText(at: string | null): string {
  if (!at) return "";
  const ms = Date.now() - Date.parse(at);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("time.justNow");
  if (minutes < 60) return t("time.minutesAgo", { count: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 24) return t("time.hoursAgo", { count: hours });
  const date = new Date(at);
  const sameYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(
    getLocale(),
    sameYear
      ? { month: "long", day: "numeric" }
      : { year: "numeric", month: "long", day: "numeric" },
  );
}

/**
 * 「历史对话」（DESIGN.md §42.6 / §68）：机器人 ⋯ 菜单里打开。列出你和这个机器人的对话（最近 30 条，频道聊天的
 * 和以前 `/bot` 的都在），点一条在频道聊天里打开（没有频道的旧对话由服务器补一个）。只是打开，不删、不改名。
 */
export function BotThreadHistoryDialog({
  agentId,
  currentThreadId,
  open,
  onOpenChange,
  onPick,
}: {
  agentId: string;
  currentThreadId: string | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPick: (threadId: string) => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const list = useQuery({
    ...botThreadHistoryQueryOptions(agentId),
    enabled: open,
  });
  const threads: BotThreadSummary[] =
    list.data && list.data !== "unsupported" ? list.data : [];
  const pick = (threadId: string) => {
    onOpenChange(false);
    if (threadId !== currentThreadId) onPick(threadId);
  };
  const openImport = () => {
    onOpenChange(false);
    void navigate({
      to: "/settings/import-history",
      search: { botId: agentId },
    });
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="bot-history max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{t("history.title")}</DialogTitle>
          <DialogDescription>{t("history.description")}</DialogDescription>
        </DialogHeader>
        {list.isPending ? (
          <div className="bot-history-list">
            {[0, 1, 2].map((i) => (
              <div aria-hidden className="bot-history-skel" key={i} />
            ))}
          </div>
        ) : list.isError ? (
          <div className="bot-history-list">
            <p className="bot-history-empty">
              {t("history.loadFailed")}
              <button
                className="bot-history-retry"
                onClick={() => void list.refetch()}
                type="button"
              >
                {t("common.retry")}
              </button>
            </p>
          </div>
        ) : list.data === "unsupported" || threads.length === 0 ? (
          <div className="bot-history-list">
            <p className="bot-history-empty">{t("history.empty")}</p>
          </div>
        ) : (
          <ItemList
            aria-label={t("history.listAria")}
            className="bot-history-list"
          >
            {threads.map((thread) => {
              const current = thread.threadId === currentThreadId;
              return (
                <ItemListRow key={thread.threadId}>
                  <button
                    aria-current={current ? "true" : undefined}
                    className={cn("bot-history-row", current && "is-current")}
                    onClick={() => pick(thread.threadId)}
                    type="button"
                  >
                    <IconMessages aria-hidden className="bot-history-icon" />
                    <span className="bot-history-main">
                      <span className="bot-history-title">{thread.title}</span>
                      <span className="bot-history-sub">
                        {t("history.messagesCount", {
                          count: thread.messages,
                          when: whenText(thread.updatedAt),
                        })}
                      </span>
                    </span>
                    {current ? (
                      <span className="bot-history-badge">
                        {t("history.current")}
                      </span>
                    ) : null}
                  </button>
                </ItemListRow>
              );
            })}
          </ItemList>
        )}
        <DialogFooter className="border-border/60 border-t pt-3">
          <Button
            className="w-full sm:w-auto"
            onClick={openImport}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconUpload className="mr-1.5 size-4" />
            {t("history.import")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
