import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { ApiTokensSection } from "@/components/settings/api-tokens-section";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/api-tokens")({
  head: () => pageHead("外部 API"),
  component: ApiTokensPage,
});

function ApiTokensPage() {
  return (
    <PageShell title="外部 API">
      <ApiTokensSection />
    </PageShell>
  );
}
