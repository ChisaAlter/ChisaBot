import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect, useNavigate } from "@tanstack/react-router";
import { LazyMotion, MotionConfig } from "motion/react";
import { useEffect } from "react";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  goToSign,
  isGoingToLogin,
  isLoginLoopDetected,
  registerSignNavigator,
} from "@/lib/auth/login-redirect";
import {
  currentUserQueryOptions,
  needsOnboarding,
} from "@/lib/auth/queries";
import { botAttentionQueryOptions } from "@/lib/bot-lifecycle/queries";
import { channelListQueryOptions } from "@/lib/channels/queries";
import { setDraftFileAccount } from "@/lib/chat/ui-memory";
import { setControlAccount } from "@/lib/computers/use-control";
import { desktopWindow } from "@/lib/desktop-window";
import { AppHotkeys } from "@/lib/hotkeys/app-hotkeys";
import { userPreferencesQueryOptions } from "@/lib/settings/message-list";
import { ScopedErrorBoundary } from "../components/crash-recovery-card";
import { AccountDialogsHost } from "../components/layout/account-dialogs";
import { AuthedShell } from "../components/layout/authed-shell";
import { StartupFailure } from "../components/startup-status";
import { AfterIdle, lazyPart } from "../components/ui/lazy-part";
import { TooltipProvider } from "../components/ui/tooltip";

/*
 * 首屏用不到的两样（Alt+Space 速记带着整个 Markdown 渲染、定时任务提醒）等首屏画完、浏览器空下来再下载挂上
 * （DESIGN.md §41.5）。会话客户端 不在这里包了：它只包聊天这一块的主区，进聊天时才下载（components/layout/authed-shell.tsx）。
 */
const loadMotionFeatures = () =>
  import("@/lib/motion-features").then((m) => m.default);

const QuickSpotlight = lazyPart(() =>
  import("../components/chat/quick-spotlight").then((m) => m.QuickSpotlight),
);
const CommandPalette = lazyPart(() =>
  import("../components/command-palette/command-palette").then(
    (m) => m.CommandPalette,
  ),
);
const ScheduleNotifier = lazyPart(() =>
  import("../components/schedules/notifier").then((m) => m.ScheduleNotifier),
);

export const Route = createFileRoute("/_authed")({
  errorComponent: StartupFailure,
  beforeLoad: async ({ context, location }) => {
    const user = await context.queryClient.ensureQueryData(
      currentUserQueryOptions(),
    );
    if (!user) {
      // The gateway's 401: the page is already on its way to /login?next=… — stay on the boot
      // screen instead of flashing the app's /sign, which the gateway does not serve. Same when the
      // loop guard stopped the redirect: AuthLoopNotice (mounted in main.tsx) covers the page.
      if (isGoingToLogin() || isLoginLoopDetected())
        await new Promise<never>(() => {});
      throw redirect({ to: "/sign" });
    }
    // CB-107：多标签 control 轮询按账号隔离（锁名 / 频道名 / store）。
    setControlAccount(user.id);
    setDraftFileAccount(user.id);
    if (
      needsOnboarding(user) &&
      location.pathname !== "/onboarding" &&
      !location.pathname.startsWith("/sign-in") &&
      !desktopWindow()?.settingsWindow
    ) {
      throw redirect({ to: "/onboarding" });
    }
    if (
      location.pathname !== "/onboarding" &&
      !desktopWindow()?.settingsWindow
    ) {
      void context.queryClient.prefetchQuery(agentListQueryOptions());
      void context.queryClient.prefetchInfiniteQuery(channelListQueryOptions());
      void context.queryClient.prefetchQuery(botAttentionQueryOptions());
      void context.queryClient.prefetchQuery(
        userPreferencesQueryOptions(user.id),
      );
    }
  },
  // The conversation provider is mounted INSIDE the authed boundary (in AuthedShell, around the chat
  // area), not at the root: the runtime endpoint requires a session, so a provider above the sign-in
  // gate would open a run for a visitor who has not signed in yet.
  component: AuthedLayout,
});

function AuthedLayout() {
  const navigate = useNavigate();
  const { data: user } = useQuery(currentUserQueryOptions());

  useEffect(() => {
    return registerSignNavigator(() => {
      void navigate({ to: "/sign", replace: true });
    });
  }, [navigate]);

  useEffect(() => {
    if (user === null && !isGoingToLogin() && !isLoginLoopDetected()) {
      goToSign();
    }
  }, [user]);

  return (
    <LazyMotion features={loadMotionFeatures}>
      <MotionConfig reducedMotion="user">
        <TooltipProvider>
          <AppHotkeys />
          <AccountDialogsHost />
          <AuthedShell />
          <AfterIdle>
            <ScopedErrorBoundary
              description="命令面板渲染出现异常，不影响主工作区使用。"
              region="overlay-command-palette"
              routePath="overlay:command-palette"
              scope="overlay"
              title="命令面板暂时不可用"
              variant="overlay"
            >
              <CommandPalette />
            </ScopedErrorBoundary>
          </AfterIdle>
          {!desktopWindow()?.settingsWindow && (
            <AfterIdle>
              <ScopedErrorBoundary
                description="速记浮层渲染出现异常，不影响主工作区使用。"
                region="overlay-spotlight"
                routePath="overlay:spotlight"
                scope="overlay"
                title="速记浮层暂时不可用"
                variant="overlay"
              >
                <QuickSpotlight />
              </ScopedErrorBoundary>
              <ScopedErrorBoundary
                description="定时任务提醒渲染出现异常，不影响主工作区使用。"
                region="overlay-schedule-notifier"
                routePath="overlay:schedule-notifier"
                scope="overlay"
                title="任务提醒暂时不可用"
                variant="overlay"
              >
                <ScheduleNotifier />
              </ScopedErrorBoundary>
            </AfterIdle>
          )}
        </TooltipProvider>
      </MotionConfig>
    </LazyMotion>
  );
}
