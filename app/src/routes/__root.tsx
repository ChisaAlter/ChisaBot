import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  useRouterState,
} from "@tanstack/react-router";
import { DesktopStrip } from "@/components/layout/desktop-strip";
import { RouteAnnouncer } from "@/components/layout/route-announcer";
import { NotFoundRoute } from "@/components/not-found";
import { SkyBackground } from "@/components/sky-background";
import { StartupFailure } from "@/components/startup-status";
import { ThemeProvider } from "@/components/theme-provider";
import { AfterIdle, lazyPart } from "@/components/ui/lazy-part";
import { LiveAnnouncer } from "@/components/ui/live-announcer";
import { PageLoaderHost } from "@/components/ui/page-loader";
import { Toaster } from "@/components/ui/toast";
import { useDocumentEvent, useMotionRest } from "@/hooks";
import { desktopWindow } from "@/lib/desktop-window";
import { pageHead } from "@/lib/page-title";
import type { RouterContext } from "../router-context";

/*
 * 根部低频提示横幅与全局确认弹窗宿主不阻塞首屏渲染：
 * 首屏画完且浏览器空闲后再下载挂载（与 `_authed.tsx` 同模式，DESIGN.md §41.5），
 * 将 `@base-ui/react` Dialog 闭包移出同步入口 `index-*.js`。
 */
const ConfirmHost = lazyPart(() =>
  import("@/components/ui/confirm").then((m) => m.ConfirmHost),
);
const LazyFileReaderDialogHost = lazyPart(() =>
  import("@/components/rich-previews/file-reader-host").then(
    (m) => m.FileReaderDialogHost,
  ),
);
const UpdateBanner = lazyPart(() =>
  import("@/components/update-banner").then((m) => m.UpdateBanner),
);
const PcLinkHint = lazyPart(() =>
  import("@/components/pc-link-hint").then((m) => m.PcLinkHint),
);

export const Route = createRootRouteWithContext<RouterContext>()({
  head: () => pageHead(),
  component: RootComponent,
  errorComponent: StartupFailure,
  /*
   * 认不出的地址给一个真正的 404（`not-found.tsx`）。不再 `<Navigate replace to="/" />`：`/` 会按
   * 「上次停在哪」跳到别的页签，打错一个地址就变成「应用突然换了页面」的错觉，人也说不出原本想看
   * 的是什么（2026-10-20 审查）。地址栏不改写，刷新 / 后退 / 复制链接都还是那个地址。
   */
  notFoundComponent: NotFoundRoute,
});

/**
 * A FILE DROPPED ON A PART OF THIS APP THAT WANTED NO FILE DOES NOT UNLOAD THIS APP.
 *
 * The browser's default for a file dropped on a document is to NAVIGATE THE TOP-LEVEL DOCUMENT TO
 * THAT FILE. Not "ignore it" — replace the page with it. The single-page app unloads and everything
 * held in memory goes with it: the sentence somebody was typing, the parked queue on a channel
 * (whose teardown effect in `conversation-view.tsx` never runs, because the document is REPLACED
 * rather than unmounted, so the rows behind those parked messages stay orphaned until the 24-hour
 * sweep), every open dialog, the socket. The person sees their raw PNG on a blank page and presses
 * Back. Nothing in the app has to be wrong for this to happen; it is what a browser does when
 * nobody claims a drop.
 *
 * WHY THE ROOT, AND NOT EACH SURFACE THAT MIGHT BE AIMED AT. The composer already guards its own
 * form — see `refuseDragOver` in `composer.tsx` — and that comment argued, correctly, that the
 * app-wide guard could not be installed by a leaf: several composers can be mounted at once, so a
 * `document` listener owned by one of them would be installed once per composer and torn down by
 * whichever unmounted first. The leaf approach also cannot reach every surface even in principle.
 * The onboarding poster (`_authed/onboarding.tsx`) wraps its decorative composer in
 * `pointer-events-none` on purpose, so that composer can never receive a drop at all: the event
 * goes straight past it to the document. So do the transcript, the sidebar, the page margin, and
 * every screen that will ever be added without thinking about drag and drop. The root is the one
 * place where "once" is a fact rather than a hope: `RootComponent` mounts once per app.
 *
 * WHAT MAKES THIS SAFE TO INSTALL APP-WIDE — `defaultPrevented` IS NOT A HEURISTIC, IT IS THE
 * BROWSER'S OWN PREDICATE. An element becomes a drop target only by calling `preventDefault` on
 * `dragover`; a handler that does not do that has already declined the drop as far as the browser
 * is concerned. This listener is on `document` in the BUBBLE phase, so it runs after every handler
 * in the tree has had the event, and it acts only on an event nobody prevented. A future drop
 * target therefore cannot be swallowed by this: the very line it must write to work at all is the
 * line that makes this guard stand down. Capture phase would be the opposite and would break every
 * drop in the app, which is why the phase is load-bearing rather than incidental.
 *
 * `dropEffect = "none"` ON THE UNCLAIMED `dragover`, for the reason `refuseDragOver` records: a
 * prevented `dragover` left at its default effect draws the copy-badge cursor, promising to accept
 * a file that is about to be dropped into nothing. "none" is the no-entry cursor and it is the only
 * part of this refusal the person sees before they let go.
 *
 * THIS IS A FLOOR, NOT AN ANSWER. Refusing the drop is all it does — nothing is said, because at
 * this level there is nothing true to say: the guard does not know what the person was aiming at.
 * A surface that wants to explain itself claims the drop and writes its own sentence, which is what
 * the composer does with `RejectedFiles`. Silence about a file nobody can place is a poorer outcome
 * than an explanation and a far better one than losing the page.
 */
export function useUnclaimedDropGuard() {
  const refuse = (event: DragEvent) => {
      // Somebody in the tree already claimed it: the composer's container, or any drop target
      // added later. Returning here is what keeps this guard from becoming the thing that breaks
      // them.
      if (event.defaultPrevented) {
        return;
      }
      /*
       * FILES ONLY, AND THIS NARROWING IS THE DIFFERENCE BETWEEN A FLOOR AND A WRECKING BALL.
       *
       * An editable element — a text input, or the composer's own contenteditable editor — is a
       * drop target the BROWSER makes, with no script calling `preventDefault` anywhere. So a
       * guard that refused every unclaimed drop would refuse dragging a selected phrase into the
       * message box, which is a gesture people use and which nothing in this app would have been
       * left to re-implement.
       *
       * `types` carrying "Files" is how a drag says it holds files rather than text, and it is set
       * on `dragover` as well as on `drop` — the browser deliberately exposes the kinds before it
       * exposes the contents. A file is also the only payload worth this guard: dropping one is
       * what unloads the app.
       *
       * THE LIMIT THIS LEAVES, NAMED RATHER THAN HIDDEN. A LINK dragged out of another tab and let
       * go on the page margin still navigates, because its drag carries no file and refusing it
       * here would also refuse dropping that link into the editor as text. Files are the case that
       * costs somebody their unsent message; a dragged link is deliberate and rare.
       */
      if (!event.dataTransfer?.types.includes("Files")) {
        return;
      }
      event.preventDefault();
      if (event.type === "dragover") {
        event.dataTransfer.dropEffect = "none";
      }
    };
    /*
     * Both, and both are needed. `dragover` is what stops the browser treating the document as a
     * plain navigation target and is what fixes the cursor; `drop` is the event that actually
     * carries the file, and a browser that never saw a prevented `dragover` — a drop that arrived
     * some other way, or a `dragover` an extension stopped — would still navigate on it.
     */
  useDocumentEvent("dragover", refuse);
  useDocumentEvent("drop", refuse);
}

function RootComponent() {
  useUnclaimedDropGuard();
  useMotionRest();
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  return (
    <div className="min-h-dvh w-full antialiased">
      <HeadContent />
      <RouteAnnouncer />
      <ThemeProvider>
        <SkyBackground />
        <DesktopStrip />
        {/* Standalone pages and 404s need the same foreground layer as the app shell. */}
        <div className="relative z-10"><Outlet /></div>
        <LiveAnnouncer />
        <PageLoaderHost />
        <LazyFileReaderDialogHost />
        <Toaster pathname={pathname} />
        <AfterIdle>
          <ConfirmHost />
          {!desktopWindow()?.settingsWindow && (
            <>
              <UpdateBanner />
              <PcLinkHint />
            </>
          )}
        </AfterIdle>
      </ThemeProvider>
    </div>
  );
}
