import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { toast } from "@/components/ui/toast";
import { currentUserQueryOptions } from "@/lib/auth/queries";

export const Route = createFileRoute("/_authed/admin")({
  beforeLoad: async ({ context }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    const isAdmin =
      user?.permissions?.includes("admin.access") === true ||
      user?.role === "admin";
    if (!isAdmin) {
      if (typeof window !== "undefined") {
        toast.info("需要管理员权限才能访问该页面");
      }
      throw redirect({ to: "/" });
    }
  },
  component: RouteComponent,
});

/** 外壳（管理左栏）由 `_authed` 的 `AuthedShell` 画（DESIGN.md §98）。 */
function RouteComponent() {
  return <Outlet />;
}
