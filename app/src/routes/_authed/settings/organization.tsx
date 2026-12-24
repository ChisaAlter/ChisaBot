import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { OrganizationManagement } from "@/components/settings/organization-management";
import { pageHeadKey } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/settings/organization")({
  head: () => pageHeadKey("settings.page.organization.title"),
  validateSearch: (search: Record<string, unknown>): { invite?: string } => {
    const invite =
      typeof search.invite === "string" && search.invite.trim()
        ? search.invite.trim()
        : undefined;
    return invite ? { invite } : {};
  },
  component: OrganizationSettingsPage,
});

function OrganizationSettingsPage() {
  const { invite } = Route.useSearch();
  const navigate = useNavigate();
  return (
    <OrganizationManagement
      inviteToken={invite}
      onInviteAccepted={() => {
        void navigate({
          to: "/settings/organization",
          search: {},
          replace: true,
        });
      }}
    />
  );
}
