import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { authKeys } from "@/lib/auth/keys";
import { settingsKeys } from "@/lib/settings/queries";
import type { ReplyNotificationEvent } from "../../shared/notifications";
import {
  DEFAULT_USER_PREFERENCES,
  type UserPreferences,
} from "../../shared/user-preferences";

type CreatedNotificationRecord = {
  title: string;
  options: NotificationOptions | undefined;
  closed: boolean;
  onclick: ((this: Notification, ev: Event) => unknown) | null;
};

type LoadedModules = {
  dispatchSystemNotification: typeof import("@/lib/notifications/dispatch").dispatchSystemNotification;
  canSendSystemNotification: typeof import("@/lib/notifications/dispatch").canSendSystemNotification;
  useReplyNotifications: typeof import("@/hooks/use-reply-notifications").useReplyNotifications;
  setDesktopNotificationsEnabled: typeof import("@/hooks/use-reply-notifications").setDesktopNotificationsEnabled;
  getDesktopNotificationsEnabled: typeof import("@/hooks/use-reply-notifications").getDesktopNotificationsEnabled;
  setNotificationExcerptEnabled: typeof import("@/hooks/use-reply-notifications").setNotificationExcerptEnabled;
  emitReplyNotification: typeof import("@/lib/notifications/api").emitReplyNotification;
  setPrivacyMask: typeof import("@/lib/privacy-mask").setPrivacyMask;
  ScheduleNotifier: typeof import("@/components/schedules/notifier").ScheduleNotifier;
  useAttentionNotifications: typeof import("@/components/bot-profile/attention").useAttentionNotifications;
  NotificationPreferencesSection: typeof import("@/components/settings/notification-settings").NotificationPreferencesSection;
  Toaster: typeof import("@/components/ui/toast").Toaster;
  resetToastsForTest: typeof import("@/components/ui/toast").resetToastsForTest;
};

let mods: LoadedModules;
let registeredHere = false;
const realFetch = globalThis.fetch;
const originalNotificationDesc = Object.getOwnPropertyDescriptor(
  globalThis,
  "Notification",
);
const originalVisibilityDesc = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState",
);

const activeClients: QueryClient[] = [];
let createdNotifications: CreatedNotificationRecord[] = [];
let mockPermission: NotificationPermission = "default";
let mockConstructorShouldThrow = false;

function installMockNotification(permission: NotificationPermission): void {
  mockPermission = permission;
  mockConstructorShouldThrow = false;

  class MockNotification {
    static get permission(): NotificationPermission {
      return mockPermission;
    }

    static requestPermission(): Promise<NotificationPermission> {
      mockPermission = "granted";
      return Promise.resolve("granted");
    }

    title: string;
    body: string;
    tag: string;
    onclick: ((this: Notification, ev: Event) => unknown) | null = null;
    private record: CreatedNotificationRecord;

    constructor(title: string, options?: NotificationOptions) {
      if (mockConstructorShouldThrow) {
        throw new TypeError("Notification constructor blocked");
      }
      this.title = title;
      this.body = options?.body ?? "";
      this.tag = options?.tag ?? "";
      const rec: CreatedNotificationRecord = {
        title,
        options,
        closed: false,
        onclick: null,
      };
      this.record = rec;
      createdNotifications.push(rec);
    }

    close(): void {
      this.record.closed = true;
    }
  }

  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    writable: true,
    value: MockNotification,
  });
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: MockNotification,
  });
}

function removeMockNotification(): void {
  Object.defineProperty(globalThis, "Notification", {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Object.defineProperty(window, "Notification", {
    configurable: true,
    writable: true,
    value: undefined,
  });
}

function createSeededQueryClient(
  prefsOverrides?: Partial<UserPreferences>,
): QueryClient {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        retryOnMount: false,
        staleTime: Number.POSITIVE_INFINITY,
      },
      mutations: { retry: false },
    },
  });
  const userId = "user-notify-dispatch-test";
  qc.setQueryData(authKeys.currentUser(), {
    id: userId,
    email: "dispatch@example.com",
    name: "Dispatch Tester",
    role: "user",
  });
  qc.setQueryData(settingsKeys.preferences(userId), {
    ...DEFAULT_USER_PREFERENCES,
    ...prefsOverrides,
  });
  activeClients.push(qc);
  return qc;
}

beforeAll(async () => {
  if (
    typeof window === "undefined" ||
    typeof globalThis.getComputedStyle !== "function"
  ) {
    GlobalRegistrator.register({ url: "http://localhost/" });
    registeredHere = true;
  }

  const [
    dispatchMod,
    replyHookMod,
    notifyApiMod,
    privacyMod,
    scheduleMod,
    attentionMod,
    settingsMod,
    toastMod,
  ] = await Promise.all([
    import("@/lib/notifications/dispatch"),
    import("@/hooks/use-reply-notifications"),
    import("@/lib/notifications/api"),
    import("@/lib/privacy-mask"),
    import("@/components/schedules/notifier"),
    import("@/components/bot-profile/attention"),
    import("@/components/settings/notification-settings"),
    import("@/components/ui/toast"),
  ]);

  mods = {
    dispatchSystemNotification: dispatchMod.dispatchSystemNotification,
    canSendSystemNotification: dispatchMod.canSendSystemNotification,
    useReplyNotifications: replyHookMod.useReplyNotifications,
    setDesktopNotificationsEnabled: replyHookMod.setDesktopNotificationsEnabled,
    getDesktopNotificationsEnabled: replyHookMod.getDesktopNotificationsEnabled,
    setNotificationExcerptEnabled: replyHookMod.setNotificationExcerptEnabled,
    emitReplyNotification: notifyApiMod.emitReplyNotification,
    setPrivacyMask: privacyMod.setPrivacyMask,
    ScheduleNotifier: scheduleMod.ScheduleNotifier,
    useAttentionNotifications: attentionMod.useAttentionNotifications,
    NotificationPreferencesSection: settingsMod.NotificationPreferencesSection,
    Toaster: toastMod.Toaster,
    resetToastsForTest: toastMod.resetToastsForTest,
  };
});

beforeEach(() => {
  createdNotifications = [];
  window.localStorage.clear();
  mods.setPrivacyMask(false);
  mods.setDesktopNotificationsEnabled(true);
  mods.setNotificationExcerptEnabled(true);
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  installMockNotification("granted");
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ preferences: DEFAULT_USER_PREFERENCES }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })) as unknown as typeof fetch;
});

afterEach(async () => {
  cleanup();
  mods?.resetToastsForTest();
  mods?.setPrivacyMask(false);
  window.localStorage.clear();
  while (activeClients.length > 0) {
    activeClients.pop()?.clear();
  }
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (originalNotificationDesc) {
    Object.defineProperty(globalThis, "Notification", originalNotificationDesc);
  }
  if (originalVisibilityDesc) {
    Object.defineProperty(document, "visibilityState", originalVisibilityDesc);
  }
  await act(async () => {});
  if (registeredHere) {
    await GlobalRegistrator.unregister();
    registeredHere = false;
  }
});

describe("dispatchSystemNotification", () => {
  test("blocks every send when the desktop master switch is off, even with granted permission", () => {
    mods.setDesktopNotificationsEnabled(false);
    expect(mods.canSendSystemNotification()).toBe(false);

    const outcome = mods.dispatchSystemNotification({
      title: "不应发送",
      body: "主开关已关闭",
      tag: "dispatch-off",
    });

    expect(outcome).toEqual({ sent: false, reason: "disabled" });
    expect(createdNotifications.length).toBe(0);
  });

  test("blocks when permission is not granted, Notification is unsupported, or the constructor throws", () => {
    installMockNotification("default");
    expect(mods.canSendSystemNotification()).toBe(false);
    expect(
      mods.dispatchSystemNotification({ title: "未授权", body: "x" }),
    ).toEqual({ sent: false, reason: "permission" });

    installMockNotification("denied");
    expect(
      mods.dispatchSystemNotification({ title: "已拒绝", body: "x" }),
    ).toEqual({ sent: false, reason: "permission" });

    removeMockNotification();
    expect(mods.canSendSystemNotification()).toBe(false);
    expect(
      mods.dispatchSystemNotification({ title: "不支持", body: "x" }),
    ).toEqual({ sent: false, reason: "unsupported" });

    installMockNotification("granted");
    mockConstructorShouldThrow = true;
    expect(
      mods.dispatchSystemNotification({ title: "构造失败", body: "x" }),
    ).toEqual({ sent: false, reason: "error" });
    expect(createdNotifications.length).toBe(0);
  });

  test("sends with title, body, tag, silent, and wires click handling", () => {
    expect(mods.canSendSystemNotification()).toBe(true);
    const clicked: { current: Notification | null } = { current: null };

    const outcome = mods.dispatchSystemNotification({
      title: "统一入口",
      body: "正文",
      tag: "dispatch-on",
      silent: true,
      onClick: (notice) => {
        clicked.current = notice;
        notice.close();
      },
    });

    expect(outcome.sent).toBe(true);
    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.title).toBe("统一入口");
    expect(createdNotifications[0]?.options?.body).toBe("正文");
    expect(createdNotifications[0]?.options?.tag).toBe("dispatch-on");
    expect(createdNotifications[0]?.options?.silent).toBe(true);

    if (!outcome.sent) throw new Error("expected notification");
    outcome.notification.onclick?.call(
      outcome.notification,
      new Event("click"),
    );
    expect(clicked.current).toBe(outcome.notification);
    expect(createdNotifications[0]?.closed).toBe(true);
  });
});

describe("all notification paths honor the desktop master switch", () => {
  test("reply notifications only construct Notification when the master switch is on", async () => {
    const { useReplyNotifications, emitReplyNotification, Toaster } = mods;
    const qc = createSeededQueryClient({
      notificationSound: "none",
      notificationFrequency: "every-reply",
    });

    function ReplySubscriberHost() {
      useReplyNotifications();
      return <Toaster />;
    }

    const rootRoute = createRootRoute({
      component: () => (
        <>
          <ReplySubscriberHost />
          <Outlet />
        </>
      ),
    });
    const channelRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/channel/$channelId",
      component: () => <div>Active Channel</div>,
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([channelRoute]),
      history: createMemoryHistory({ initialEntries: ["/channel/ch-current"] }),
    });
    await router.load();

    render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const makeEvent = (id: string): ReplyNotificationEvent => ({
      id,
      kind: "reply",
      channelId: "ch-background",
      agentId: "agent-1",
      agentName: "研究助手",
      preview: "后台回复",
      deepLink: "chisabot://channel/ch-background",
      createdAt: new Date().toISOString(),
    });

    mods.setDesktopNotificationsEnabled(false);
    act(() => {
      emitReplyNotification(makeEvent("reply-off"));
    });
    expect(createdNotifications.length).toBe(0);

    mods.setDesktopNotificationsEnabled(true);
    act(() => {
      emitReplyNotification(makeEvent("reply-on"));
    });
    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.options?.tag).toBe("reply-on");
  });

  test("schedule notifications (normal and auto-paused) only construct Notification when the master switch is on", async () => {
    const { ScheduleNotifier, Toaster } = mods;
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });

    const origSetTimeout = window.setTimeout;
    window.setTimeout = ((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 4000) {
        return origSetTimeout(fn, 5, ...args);
      }
      if (ms === 20_000) {
        return origSetTimeout(() => {}, 60_000);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof window.setTimeout;

    const installScheduleFetch = (prefix: string) => {
      let served = false;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/api/schedules/events")) {
          const events = served
            ? []
            : [
                {
                  runId: `${prefix}-normal`,
                  scheduleId: "sched-1",
                  title: `${prefix}巡检`,
                  agentId: "agent-1",
                  threadId: "thread-1",
                  status: "ok",
                  result: "全部正常",
                  manual: false,
                  finishedAt: new Date().toISOString(),
                },
                {
                  runId: `${prefix}-autopause`,
                  scheduleId: "sched-2",
                  title: `${prefix}备份`,
                  agentId: "agent-1",
                  threadId: "thread-2",
                  status: "failed",
                  autoPaused: true,
                  result: "连续失败",
                  manual: false,
                  finishedAt: new Date().toISOString(),
                },
              ];
          served = true;
          return new Response(
            JSON.stringify({ events, now: new Date().toISOString() }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({}), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as unknown as typeof fetch;
    };

    const mountNotifier = async () => {
      const qc = createSeededQueryClient();
      const rootRoute = createRootRoute({
        component: () => (
          <>
            <ScheduleNotifier />
            <Toaster />
            <Outlet />
          </>
        ),
      });
      const indexRoute = createRoute({
        getParentRoute: () => rootRoute,
        path: "/",
        component: () => <div>Home</div>,
      });
      const router = createRouter({
        routeTree: rootRoute.addChildren([indexRoute]),
        history: createMemoryHistory({ initialEntries: ["/"] }),
      });
      await router.load();
      return render(
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );
    };

    try {
      // 主开关关闭：两条定时任务通知路径都不构造 Notification，但站内提示照常出现
      mods.setDesktopNotificationsEnabled(false);
      installScheduleFetch("关闭开关");
      const offView = await mountNotifier();
      await waitFor(() => {
        expect(offView.container.textContent).toContain("关闭开关巡检");
        expect(offView.container.textContent).toContain("关闭开关备份");
      });
      expect(createdNotifications.length).toBe(0);
      offView.unmount();

      // 主开关开启：普通完成与自动暂停两条路径都经统一入口构造 Notification
      mods.setDesktopNotificationsEnabled(true);
      installScheduleFetch("开启开关");
      const onView = await mountNotifier();
      await waitFor(() => {
        expect(createdNotifications.length).toBe(2);
      });
      const tags = createdNotifications.map((item) => item.options?.tag);
      expect(tags).toContain("chisabot-schedule-开启开关-normal");
      expect(tags).toContain("chisabot-schedule-autopause-开启开关-autopause");
      onView.unmount();
    } finally {
      window.setTimeout = origSetTimeout;
    }
  });

  test("attention notifications respect the desktop master switch", () => {
    const { useAttentionNotifications } = mods;

    const makeBot = (questions: number) => [
      {
        agentId: "agent-attention",
        name: "研究助手",
        questions,
        approvals: 0,
        handoffs: 0,
        unread: 0,
        paused: false,
        notify: "all" as const,
      },
    ];

    function AttentionHost({ bots }: { bots: ReturnType<typeof makeBot> }) {
      useAttentionNotifications(bots);
      return null;
    }

    // 首次渲染只记录基线，不通知
    const view = render(<AttentionHost bots={makeBot(0)} />);
    expect(createdNotifications.length).toBe(0);

    // 主开关关闭：需要输入数量上升也不构造 Notification
    mods.setDesktopNotificationsEnabled(false);
    view.rerender(<AttentionHost bots={makeBot(1)} />);
    expect(createdNotifications.length).toBe(0);

    // 主开关开启：数量再次上升时经统一入口构造 Notification
    mods.setDesktopNotificationsEnabled(true);
    view.rerender(<AttentionHost bots={makeBot(2)} />);
    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.options?.tag).toBe(
      "chisabot-attention-agent-attention",
    );
    expect(createdNotifications[0]?.title).toContain("研究助手");
  });

  test("settings test notification is unavailable when the master switch is off and sends through dispatch when on", () => {
    const { NotificationPreferencesSection } = mods;

    mods.setDesktopNotificationsEnabled(false);
    const offQc = createSeededQueryClient();
    const offView = render(
      <QueryClientProvider client={offQc}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );
    expect(
      offView
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("paused");
    expect(offView.queryByTestId("test-browser-notification")).toBeNull();
    expect(createdNotifications.length).toBe(0);
    offView.unmount();

    mods.setDesktopNotificationsEnabled(true);
    const onQc = createSeededQueryClient();
    const onView = render(
      <QueryClientProvider client={onQc}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );
    fireEvent.click(onView.getByTestId("test-browser-notification"));
    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.title).toBe("ChisaBot 测试通知");
    expect(createdNotifications[0]?.options?.tag).toContain(
      "chisabot-test-notification-",
    );
  });
});
