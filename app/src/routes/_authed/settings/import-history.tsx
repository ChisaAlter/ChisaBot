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
      description="导入后保留原始时间，支持跨对话搜索。"
      title="导入聊天记录"
    >
      <ChatHistoryImportWorkbench initialBotId={botId} />
    </PageShell>
  );
}
