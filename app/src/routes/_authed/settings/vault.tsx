import { createFileRoute, redirect } from "@tanstack/react-router";
import { VaultSection } from "@/components/settings/vault-section";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/vault")({
  head: () => pageHead("密钥"),
  beforeLoad: () => {
    throw redirect({
      to: "/settings/connected-accounts",
      search: { tab: "api-keys" },
      replace: true,
    });
  },
  component: VaultPage,
});

/** 设置 → 密钥（DESIGN.md §52）：API 密钥和令牌。值只进不出：这里也看不到，只能替换。 */
function VaultPage() {
  return <VaultSection />;
}
