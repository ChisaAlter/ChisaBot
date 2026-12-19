import { createRouter } from "@tanstack/react-router";
import { StartupFailure, StartupPending } from "./components/startup-status";
import {
  desktopWindow,
  resolveCrossWindowNavigation,
} from "./lib/desktop-window";
import type { RouterContext } from "./router-context";
import { routeTree } from "./routeTree.gen";

export const router = createRouter({
  routeTree,
  context: {} as RouterContext,
  /*
   * Boot shows the sky skeleton at once (it matches the static index.html, so nothing flashes).
   * Within the app a lazy route keeps its shell: `StartupPending` draws an inline skeleton when a
   * shell is on screen. No minimum pending time — a chunk that arrives in 40ms should not be held on
   * screen for 500ms — and links preload their route chunk on hover/focus so most clicks never
   * suspend at all.
   */
  defaultPendingMs: 0,
  defaultPendingMinMs: 0,
  defaultPreload: "intent",
  defaultPendingComponent: StartupPending,
  defaultErrorComponent: StartupFailure,
});

// 所有 Link、navigate 和 history.push 共用同一条跨窗口导航路径。
const desktop = desktopWindow();
if (desktop?.openSettings && desktop.openWorkspace) {
  desktop.onNavigate?.((href) => {
    if (router.history.location.href !== href) router.history.push(href);
  });
  router.history.block({
    enableBeforeUnload: false,
    blockerFn: async ({ nextLocation }) => {
      const target = resolveCrossWindowNavigation(
        Boolean(desktop.settingsWindow),
        nextLocation.pathname,
      );
      if (!target) {
        return false;
      }
      const open =
        target === "settings" ? desktop.openSettings : desktop.openWorkspace;
      const handled = await open?.(nextLocation.href).catch(() => false);
      if (handled) {
        // 完成原窗口中的导航事务，避免链接一直处于待跳转状态。
        await router.load();
      }
      return Boolean(handled);
    },
  });
}

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
