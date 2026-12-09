import { pageHead } from "@/lib/page-title";
import { createFileRoute } from "@tanstack/react-router";
import { UpdatesScreen } from "@/components/system-update/updates-screen";

export const Route = createFileRoute("/_authed/admin/system-update")({
  head: () => pageHead("系统更新"),
  component: UpdatesScreen,
});

export { UpdatesScreen as SystemUpdatePage } from "@/components/system-update/updates-screen";
