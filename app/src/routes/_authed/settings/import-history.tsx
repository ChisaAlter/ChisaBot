import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { ChatHistoryImportWorkbench } from "@/components/settings/chat-history-import-workbench";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/import-history")({
  head: () => pageHead("导入聊天记录"),
  validateSearch: (search: Record<string, unknown>) => ({
    botId: typeof search.botId === "string" && search.botId.trim()
      ? search.botId.trim()
      : undefined,
  }),
  component: ImportHistorySettingsPage,
});

function ImportHistorySettingsPage() {
  const { botId } = Route.useSearch();

  return (
    <PageShell
      description="从 ChatGPT、Open WebUI、LobeChat 或 Cherry Studio 导出文件导入历史对话，保留原始时间并支持跨会话检索。"
      title="导入聊天记录"
    >
      <ChatHistoryImportWorkbench initialBotId={botId} />
    </PageShell>
  );
}
