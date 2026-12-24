import { createFileRoute } from "@tanstack/react-router";
import { PageShell } from "@/components/layout/page-shell";
import { ApiTokensSection } from "@/components/settings/api-tokens-section";
import { useT } from "@/lib/i18n";
import { pageHeadKey } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/api-tokens")({
  head: () => pageHeadKey("settings.page.api-tokens.title"),
  component: ApiTokensPage,
});

function ApiTokensPage() {
  const t = useT();
  return (
    <PageShell title={t("settings.page.api-tokens.title")}>
      <ApiTokensSection />
    </PageShell>
  );
}
