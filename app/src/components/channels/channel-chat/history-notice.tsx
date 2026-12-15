import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";

/**
 * 会话顶部（不是输入框上方）的一句历史提示；读不到时带「重试」按钮。按钮走 DESIGN.md 的按钮状态机：
 * 重试中… → 已加载 / 仍无法加载。
 */
export function HistoryNotice({
  text,
  onRetry,
}: {
  text: string;
  onRetry?: () => Promise<boolean>;
}) {
  const retry = useAsyncAction(
    async () => {
      if (!onRetry) return;
      if (!(await onRetry())) throw new Error("仍无法加载");
    },
    { errorToast: false },
  );
  return (
    <div
      className="chat-history-notice lg-surface"
      data-surface="bubble"
      role="status"
    >
      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
        {text}
      </span>
      {onRetry ? (
        <Button
          feedback={{
            pending: "重试中…",
            success: "已加载",
            error: "仍无法加载",
          }}
          onClick={() => void retry.run()}
          size="sm"
          state={retry.state}
          type="button"
          variant="outline"
        >
          {"重试"}
        </Button>
      ) : null}
    </div>
  );
}
