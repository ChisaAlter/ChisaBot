import { pageHead } from "@/lib/page-title";
import { createFileRoute } from "@tanstack/react-router";
import { UpdatesScreen } from "@/components/system-update/updates-screen";

export const Route = createFileRoute("/_authed/settings/updates")({
  head: () => pageHead("版本与更新"),
  component: UpdatesScreen,
});
