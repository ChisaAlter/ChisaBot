import { createFileRoute } from "@tanstack/react-router";
import { PendingInbox } from "@/components/approvals/inbox";
import { PageShell } from "@/components/layout/page-shell";
import { pageHead } from "@/lib/page-title";
export const Route = createFileRoute("/_authed/_app/approvals")({
  head: () => pageHead("待处理"),
  loader: ({ context }) => {
    void Promise.all([
      import("@/lib/approvals").then(({ approvalInboxOptions }) =>
        context.queryClient.prefetchQuery(approvalInboxOptions()),
      ),
      import("@/lib/confirmations").then(({ confirmationPageQueryOptions }) =>
        context.queryClient.prefetchQuery(
          confirmationPageQueryOptions({ view: "actionable" }),
        ),
      ),
      import("@/lib/task-center-api").then(({ decisionListOptions }) =>
        context.queryClient.prefetchInfiniteQuery(
          decisionListOptions("pending", true),
        ),
      ),
    ]).catch(() => undefined);
  },
  component: ApprovalsPage,
});
/** 账号菜单 →「待处理」（DESIGN.md §71.1）。 */
function ApprovalsPage() {
  return (
    <PageShell
      title={"待处理"}
    >
      <PendingInbox />
    </PageShell>
  );
}
