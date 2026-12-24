import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, render } from "@testing-library/react";
import { createElement as h } from "react";
import { ComposerQuotes } from "../src/components/channels/composer/composer-quotes";
import { holdReasonLabel } from "../src/components/channels/composer/queue-dock";
import { RejectedFiles } from "../src/components/channels/composer/rejected-files";
import { MemoryPills } from "../src/components/channels/transcript/memory-pills";
import {
  DirectDeliveryHint,
  TurnInterruptedMarker,
} from "../src/components/channels/transcript/transcript-rows";
import { ParallelTaskStrip } from "../src/components/chat/parallel-task-strip";
import { ReplyQuote } from "../src/components/chat/reply-quote";
import { SkipToMainLink } from "../src/components/layout/skip-to-main-link";
import { WindowControls } from "../src/components/layout/window-controls";
import { SettingsSidebar } from "../src/components/settings/settings-sidebar";
import { SidebarProvider } from "../src/components/ui/sidebar";
import { Toaster } from "../src/components/ui/toast";
import { TooltipProvider } from "../src/components/ui/tooltip";
import { authKeys } from "../src/lib/auth/keys";
import { deploymentKeys } from "../src/lib/deployment/queries";
import type { DesktopWindowBridge } from "../src/lib/desktop-window";
import { resetLocaleForTests, setLocale, t } from "../src/lib/i18n";

const activeClients: QueryClient[] = [];

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        staleTime: Number.POSITIVE_INFINITY,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
        refetchOnReconnect: false,
      },
    },
  });
  activeClients.push(client);
  return client;
}

function renderSettingsSidebar(path: string) {
  const client = makeQueryClient();
  client.setQueryData(authKeys.currentUser(), {
    id: "u-1",
    email: "admin@example.com",
    name: "Admin",
    image: null,
    role: "admin",
    profileNeedsSetup: false,
    onboarding: { step: 0, completedAt: null },
  });
  client.setQueryData(deploymentKeys.capabilities(), {
    deploymentMode: "server",
    generativeUi: true,
    extras: [],
    accountsUi: true,
  });
  const rootRoute = createRootRoute({
    component: () =>
      h(QueryClientProvider, { client }, h(TooltipProvider, null, h(Outlet))),
  });
  const settingsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings/$section",
    component: () => h(SidebarProvider, null, h(SettingsSidebar)),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([settingsRoute]),
    history: createMemoryHistory({ initialEntries: [path] }),
  });
  return render(h(RouterProvider, { router }));
}

beforeEach(() => {
  resetLocaleForTests("zh-CN");
});

afterEach(() => {
  cleanup();
  for (const client of activeClients.splice(0)) client.clear();
  resetLocaleForTests("zh-CN");
});

describe("settings navigation and shell chrome i18n", () => {
  test("settings sidebar shows organization and member pages in English", async () => {
    setLocale("en");
    const view = renderSettingsSidebar("/settings/organization");
    expect(
      await view.findByRole("navigation", { name: "Settings sections" }),
    ).toBeTruthy();
    expect(view.getByText("Organization & members")).toBeTruthy();
    expect(view.getByText("Members & roles")).toBeTruthy();
  });

  test("settings sidebar keeps Chinese labels by default", async () => {
    const view = renderSettingsSidebar("/settings/organization");
    expect(
      await view.findByRole("navigation", { name: "设置分区" }),
    ).toBeTruthy();
    expect(view.getByText("组织与成员")).toBeTruthy();
    expect(view.getByText("成员与角色")).toBeTruthy();
  });

  test("skip link, window controls and toast region follow the locale", () => {
    setLocale("en");
    const skip = render(h(SkipToMainLink));
    expect(skip.getByTestId("skip-to-main-link").textContent).toBe(
      "Skip to main content",
    );
    skip.unmount();

    const bridge: DesktopWindowBridge = {
      platform: "win32",
      minimize: () => {},
      toggleMaximize: () => {},
      close: () => {},
      isMaximized: async () => false,
      onMaximizedChange: () => () => {},
    };
    const controls = render(h(WindowControls, { bridge, maximized: false }));
    expect(controls.getByRole("group", { name: "Window" })).toBeTruthy();
    expect(controls.getByRole("button", { name: "Minimize" })).toBeTruthy();
    expect(controls.getByRole("button", { name: "Maximize" })).toBeTruthy();
    expect(controls.getByRole("button", { name: "Close" })).toBeTruthy();
    controls.unmount();

    const toast = render(h(Toaster));
    expect(toast.getByRole("region", { name: "Notifications" })).toBeTruthy();
    toast.unmount();

    setLocale("zh-CN");
    const zhSkip = render(h(SkipToMainLink));
    expect(zhSkip.getByTestId("skip-to-main-link").textContent).toBe(
      "跳至主内容",
    );
    zhSkip.unmount();
    const zhToast = render(h(Toaster));
    expect(zhToast.getByRole("region", { name: "通知" })).toBeTruthy();
  });
});

describe("chat main UI i18n", () => {
  test("sidebar, message actions and work step copy translate to English", () => {
    setLocale("en");
    expect(t("sidebar.bots")).toBe("Bots");
    expect(t("sidebar.searchChats")).toBe("Search chats");
    expect(t("sidebar.newBot")).toBe("New bot");
    expect(t("sidebar.settingsSections")).toBe("Settings sections");
    expect(t("msg.copyAnswerAria")).toBe("Copy answer");
    expect(t("msg.edit")).toBe("Edit");
    expect(t("msg.withdraw")).toBe("Withdraw");
    expect(t("msg.regenerate")).toBe("Regenerate");
    expect(t("work.done.steps", { count: 1 })).toBe("Took 1 step");
    expect(t("work.done.steps", { count: 2 })).toBe("Took 2 steps");
    expect(t("work.seconds", { count: 25 })).toBe("25s");
    expect(t("group.backToBottom")).toBe("Back to bottom");
  });

  test("transcript delivery hints and interruption marker render English", () => {
    setLocale("en");
    const delivery = render(
      h(DirectDeliveryHint, {
        delivery: {
          status: "failed",
          error: "network down",
          onRetry: () => {},
          onWithdraw: () => {},
        },
      }),
    );
    expect(delivery.getByTestId("direct-delivery-hint").textContent).toContain(
      "Not sent · network down",
    );
    expect(delivery.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(delivery.getByRole("button", { name: "Withdraw" })).toBeTruthy();
    delivery.unmount();

    const pending = render(
      h(DirectDeliveryHint, { delivery: { status: "pending" } }),
    );
    expect(pending.getByTestId("direct-delivery-hint").textContent).toContain(
      "Pending",
    );
    pending.unmount();

    const interrupted = render(h(TurnInterruptedMarker, {}));
    expect(
      interrupted.getByTestId("turn-interrupted-marker").textContent,
    ).toContain("Interrupted by a newer message below");
  });

  test("memory pills, quote actions and composer quotes render English", () => {
    setLocale("en");
    const memory = render(
      h(MemoryPills, {
        items: [
          {
            id: "m1",
            summary: "prefers dark mode",
            kind: "preference",
            action: "save",
          },
        ],
      }),
    );
    expect(memory.getByTestId("memory-pills").textContent).toContain(
      "Remembered: prefers dark mode",
    );
    expect(memory.getByTestId("memory-pills").textContent).toContain(
      "Click to view/undo",
    );
    memory.unmount();

    const quotes = render(
      h(ComposerQuotes, {
        quotes: [
          { text: "first excerpt", source: "Bot reply" },
          { text: "second excerpt", source: "Bot reply" },
        ],
        onRemove: () => {},
        onClearAll: () => {},
      }),
    );
    expect(quotes.getByTestId("composer-reply-quote").textContent).toContain(
      "2 quoted excerpts",
    );
    expect(
      quotes.getByRole("button", { name: "Clear all quotes" }),
    ).toBeTruthy();
    quotes.unmount();

    const rejected = render(
      h(RejectedFiles, {
        onDismiss: () => {},
        rejected: [
          { id: "f1", name: "a.exe", reason: "unsupported" },
          { id: "f2", name: "b.exe", reason: "unsupported" },
        ],
      }),
    );
    expect(rejected.getByRole("alert").textContent).toContain(
      "2 files not added",
    );
    expect(
      rejected.getByRole("button", { name: "Dismiss these 2 notices" }),
    ).toBeTruthy();
    rejected.unmount();

    const quote = render(
      h(ReplyQuote, {
        excerpt: "quoted text",
        label: "Reply",
        targetMessageId: "m-1",
      }),
    );
    expect(
      quote.getByRole("button", { name: "Jump to Reply: quoted text" }),
    ).toBeTruthy();
  });

  test("parallel task strip and queue hold reasons render English", () => {
    setLocale("en");
    expect(holdReasonLabel("user_stop")).toBe(
      "Current reply stopped; queue paused",
    );
    expect(holdReasonLabel("run_error")).toBe(
      "Previous turn did not finish; queue paused",
    );

    const strip = render(
      h(ParallelTaskStrip, {
        defaultOpen: true,
        tasks: [
          {
            id: "t1",
            title: "Check logs",
            status: "running",
            step: "Reading logs",
          },
          {
            id: "t2",
            title: "Scan repo",
            status: "waiting",
            step: "Waiting",
          },
        ],
      }),
    );
    expect(strip.getByTestId("parallel-task-strip").textContent).toContain(
      "2 tasks running in parallel",
    );
    expect(strip.getByTestId("parallel-task-strip").textContent).toContain(
      "In progress",
    );
    expect(strip.getByTestId("parallel-task-strip").textContent).toContain(
      "Waiting for approval",
    );
  });
});
