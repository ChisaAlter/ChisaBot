import { createFileRoute } from "@tanstack/react-router";
import { PendingInbox } from "@/components/approvals/inbox";
import { PageShell } from "@/components/layout/page-shell";
import { pageHead } from "@/lib/page-title";
export const Route = createFileRoute("/_authed/_app/approvals")({
  head: () => pageHead("待处理"),
  component: ApprovalsPage,
});
/** 账号菜单 →「待处理」（DESIGN.md §71.1）。 */
function ApprovalsPage() {
  return (
    <PageShell
      title={"待处理"}
      description="在这里确认操作、回答助手的问题，也可以查看处理记录。"
    >
      <PendingInbox />
    </PageShell>
  );
}
