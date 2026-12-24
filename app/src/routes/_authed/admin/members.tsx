import { createFileRoute } from "@tanstack/react-router";
import { OrganizationManagement } from "@/components/settings/organization-management";
import { pageHead } from "@/lib/page-title";

export const Route = createFileRoute("/_authed/admin/members")({
  head: () => pageHead("成员与角色"),
  component: AdminMembersPage,
});

function AdminMembersPage() {
  return (
    <OrganizationManagement
      description="查看组织成员、角色与权限；管理员可在此调整角色或移除成员。"
      title="成员与角色"
    />
  );
}
