import { createFileRoute } from "@tanstack/react-router";
import { OrganizationManagement } from "@/components/settings/organization-management";
import { pageHeadKey } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/admin/members")({
  head: () => pageHeadKey("settings.page.members.title"),
  component: AdminMembersPage,
});

function AdminMembersPage() {
  return <OrganizationManagement variant="admin" />;
}
