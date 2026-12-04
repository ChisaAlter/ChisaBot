import {
  createFileRoute,
  Outlet,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import { useExternalConnection } from "@/hooks";
import { rememberBotsLocation } from "@/lib/bots-location";

export const Route = createFileRoute("/_authed/_app")({
  component: RouteComponent,
});

/**
 * 机器人页面用登录后的那一个外壳（DESIGN.md §98，`AuthedShell`）：外壳、顶栏、左栏、
 * 右栏和留着的聊天都画在 `_authed`，这里只记住「机器人这边最后停在哪」（空闲预取已收口到 `AuthedShell`）。
 */
function RouteComponent() {
  const router = useRouter();
  const locationKey = useRouterState({
    select: (s) => {
      const loc = s.resolvedLocation ?? s.location;
      return `${loc.pathname}\0${JSON.stringify(loc.search)}`;
    },
  });
  useExternalConnection(locationKey, () => {
    const loc = router.state.resolvedLocation ?? router.state.location;
    rememberBotsLocation(loc.pathname, loc.search as Record<string, unknown>);
  });
  return <Outlet />;
}
