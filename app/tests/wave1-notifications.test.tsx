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
import {
  type ReplyNotificationEvent,
  sanitizeNotificationExcerpt,
} from "../../shared/notifications";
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
  NotificationPreferencesSection: typeof import("@/components/settings/notification-settings").NotificationPreferencesSection;
  diagnoseBrowserNotification: typeof import("@/components/settings/notification-settings").diagnoseBrowserNotification;
  detectIosNonStandalonePwa: typeof import("@/components/settings/notification-settings").detectIosNonStandalonePwa;
  useReplyNotifications: typeof import("@/hooks/use-reply-notifications").useReplyNotifications;
  setDesktopNotificationsEnabled: typeof import("@/hooks/use-reply-notifications").setDesktopNotificationsEnabled;
  getDesktopNotificationsEnabled: typeof import("@/hooks/use-reply-notifications").getDesktopNotificationsEnabled;
  setNotificationExcerptEnabled: typeof import("@/hooks/use-reply-notifications").setNotificationExcerptEnabled;
  getNotificationExcerptEnabled: typeof import("@/hooks/use-reply-notifications").getNotificationExcerptEnabled;
  DESKTOP_NOTIFICATIONS_STORAGE_KEY: typeof import("@/hooks/use-reply-notifications").DESKTOP_NOTIFICATIONS_STORAGE_KEY;
  NOTIFICATION_EXCERPT_STORAGE_KEY: typeof import("@/hooks/use-reply-notifications").NOTIFICATION_EXCERPT_STORAGE_KEY;
  emitReplyNotification: typeof import("@/lib/notifications/api").emitReplyNotification;
  setPrivacyMask: typeof import("@/lib/privacy-mask").setPrivacyMask;
  getPrivacyMask: typeof import("@/lib/privacy-mask").getPrivacyMask;
  ScheduleNotifier: typeof import("@/components/schedules/notifier").ScheduleNotifier;
  formatScheduleSystemNotificationBody: typeof import("@/components/schedules/notifier").formatScheduleSystemNotificationBody;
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
const originalSecureContextDesc = Object.getOwnPropertyDescriptor(
  window,
  "isSecureContext",
);
const originalUserAgentDesc = Object.getOwnPropertyDescriptor(
  navigator,
  "userAgent",
);
const originalStandaloneDesc = Object.getOwnPropertyDescriptor(
  navigator,
  "standalone",
);
const originalPermissionsDesc = Object.getOwnPropertyDescriptor(
  navigator,
  "permissions",
);
const originalVisibilityDesc = Object.getOwnPropertyDescriptor(
  document,
  "visibilityState",
);

const activeClients: QueryClient[] = [];
let createdNotifications: CreatedNotificationRecord[] = [];
let mockPermission: NotificationPermission = "default";
let mockRequestPermissionImpl: () => Promise<NotificationPermission> =
  async () => {
    mockPermission = "granted";
    return "granted";
  };
let mockConstructorShouldThrow = false;

function installMockNotification(permission: NotificationPermission): void {
  mockPermission = permission;
  mockConstructorShouldThrow = false;

  class MockNotification {
    static get permission(): NotificationPermission {
      return mockPermission;
    }

    static requestPermission(): Promise<NotificationPermission> {
      return mockRequestPermissionImpl();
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

function setSecureContext(secure: boolean): void {
  Object.defineProperty(window, "isSecureContext", {
    configurable: true,
    value: secure,
  });
}

function setNavigatorEnv(options: {
  userAgent?: string;
  standalone?: boolean | undefined;
}): void {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    value:
      options.userAgent ??
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
  });
  Object.defineProperty(navigator, "standalone", {
    configurable: true,
    value: options.standalone,
  });
}

function isSwitchDisabled(el: HTMLElement): boolean {
  return (
    el.getAttribute("aria-disabled") === "true" ||
    el.hasAttribute("data-disabled") ||
    (el as HTMLButtonElement).disabled === true
  );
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
      mutations: {
        retry: false,
      },
    },
  });
  const userId = "user-notify-test";
  qc.setQueryData(authKeys.currentUser(), {
    id: userId,
    email: "notify@example.com",
    name: "Notify Tester",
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
    settingsMod,
    replyHookMod,
    notifyApiMod,
    privacyMod,
    scheduleMod,
    toastMod,
  ] = await Promise.all([
    import("@/components/settings/notification-settings"),
    import("@/hooks/use-reply-notifications"),
    import("@/lib/notifications/api"),
    import("@/lib/privacy-mask"),
    import("@/components/schedules/notifier"),
    import("@/components/ui/toast"),
  ]);

  mods = {
    NotificationPreferencesSection: settingsMod.NotificationPreferencesSection,
    diagnoseBrowserNotification: settingsMod.diagnoseBrowserNotification,
    detectIosNonStandalonePwa: settingsMod.detectIosNonStandalonePwa,
    useReplyNotifications: replyHookMod.useReplyNotifications,
    setDesktopNotificationsEnabled: replyHookMod.setDesktopNotificationsEnabled,
    getDesktopNotificationsEnabled: replyHookMod.getDesktopNotificationsEnabled,
    setNotificationExcerptEnabled: replyHookMod.setNotificationExcerptEnabled,
    getNotificationExcerptEnabled: replyHookMod.getNotificationExcerptEnabled,
    DESKTOP_NOTIFICATIONS_STORAGE_KEY:
      replyHookMod.DESKTOP_NOTIFICATIONS_STORAGE_KEY,
    NOTIFICATION_EXCERPT_STORAGE_KEY:
      replyHookMod.NOTIFICATION_EXCERPT_STORAGE_KEY,
    emitReplyNotification: notifyApiMod.emitReplyNotification,
    setPrivacyMask: privacyMod.setPrivacyMask,
    getPrivacyMask: privacyMod.getPrivacyMask,
    ScheduleNotifier: scheduleMod.ScheduleNotifier,
    formatScheduleSystemNotificationBody:
      scheduleMod.formatScheduleSystemNotificationBody,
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
  setSecureContext(true);
  setNavigatorEnv({});
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: "visible",
  });
  mockRequestPermissionImpl = async () => {
    mockPermission = "granted";
    return "granted";
  };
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
  if (originalPermissionsDesc) {
    Object.defineProperty(navigator, "permissions", originalPermissionsDesc);
  } else {
    Reflect.deleteProperty(navigator, "permissions");
  }
  await act(async () => {});
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (originalNotificationDesc) {
    Object.defineProperty(globalThis, "Notification", originalNotificationDesc);
  }
  if (originalSecureContextDesc) {
    Object.defineProperty(window, "isSecureContext", originalSecureContextDesc);
  }
  if (originalUserAgentDesc) {
    Object.defineProperty(navigator, "userAgent", originalUserAgentDesc);
  }
  if (originalStandaloneDesc) {
    Object.defineProperty(navigator, "standalone", originalStandaloneDesc);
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

describe("sanitizeNotificationExcerpt", () => {
  test("strips closed, nested, orphan, and streaming unclosed <think> / <thought> blocks", () => {
    expect(
      sanitizeNotificationExcerpt(
        "<think>检查用户密钥 sk-secret-123</think>\n最终结论：配置已生效。",
      ),
    ).toBe("最终结论：配置已生效。");

    expect(
      sanitizeNotificationExcerpt(
        "<thought>\nStep 1: internal draft\nStep 2: refine\n</thought>\n你好，世界！",
      ),
    ).toBe("你好，世界！");

    // 嵌套推理块与大小写属性变体
    expect(
      sanitizeNotificationExcerpt(
        '<THINK id="outer">outer <think>inner</think> secret draft</THINK>公开回复内容',
      ),
    ).toBe("公开回复内容");

    // 流式未闭合 <think> / <thought> 尾部推理绝不外泄
    expect(
      sanitizeNotificationExcerpt("<think>正在流式推理中但尚未闭合草稿"),
    ).toBe("");
    expect(
      sanitizeNotificationExcerpt(
        "前半段可见结论。\n<thought>后半段流式未闭合草稿 secret",
      ),
    ).toBe("前半段可见结论。");
    expect(
      sanitizeNotificationExcerpt('已输出摘要 <think attr="unclosed'),
    ).toBe("已输出摘要");
    expect(sanitizeNotificationExcerpt("正在准备回答 <thi")).toBe(
      "正在准备回答",
    );

    // 头部被截断遗留孤立闭合标签时同样剥离前段草稿
    expect(
      sanitizeNotificationExcerpt("残留的内部思考草稿</thought>真正的答复"),
    ).toBe("真正的答复");
  });

  test("strips data:image/... inline Base64, HTML/Markdown images, and link target URLs", () => {
    const inlinePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
    expect(
      sanitizeNotificationExcerpt(
        `报告已生成 ![趋势图](${inlinePng}) 请点击查看详情`,
      ),
    ).toBe("报告已生成 请点击查看详情");

    expect(
      sanitizeNotificationExcerpt(`裸内联图片 ${inlinePng} 已剥离完毕`),
    ).toBe("裸内联图片 已剥离完毕");

    expect(
      sanitizeNotificationExcerpt(
        'HTML 图表 <img src="data:image/jpeg;base64,/9j/4AAQSkZJRg==" alt="chart" /> 完成',
      ),
    ).toBe("HTML 图表 完成");

    // 流式截断在尾部的 data:image/...
    expect(
      sanitizeNotificationExcerpt(
        "正在生成渲染图 ![preview](data:image/webp;base64,UklGRiIAAABXRUJQ",
      ),
    ).toBe("正在生成渲染图");

    // Markdown 链接保留可读标签并剥离含敏感 token 的目标 URL
    expect(
      sanitizeNotificationExcerpt(
        "请查阅 [部署指南](https://internal.example.com/guide?token=top-secret) 与 ![架构图](https://cdn.example.com/arch.png)",
      ),
    ).toBe("请查阅 部署指南 与");
  });

  test("cleans Markdown headings, code blocks, inline code, lists, quotes, and emphasis into single-line text", () => {
    const markdown = [
      "# 发布摘要",
      "> [!NOTE] 核心变更如下",
      "- [x] 已完成 **类型检查** 与 *架构门禁*",
      "- 保留标识符 user_profile_id 与 `__init__` 及 `Promise<string>`，算式 2 * 3 * 4 不变形",
      "```bash",
      "bun run check",
      "```",
      "~~旧参数~~已移除。",
    ].join("\n");

    expect(sanitizeNotificationExcerpt(markdown, 200)).toBe(
      "发布摘要 核心变更如下 已完成 类型检查 与 架构门禁 保留标识符 user_profile_id 与 __init__ 及 Promise<string>，算式 2 * 3 * 4 不变形 bun run check 旧参数已移除。",
    );
  });

  test("truncates safely by Unicode code points for CJK, Emoji, and supplementary ideographs", () => {
    const cjk = "这是一段用于验证中文通知摘要按码点安全截断的测试文本";
    const truncatedCjk = sanitizeNotificationExcerpt(cjk, 12);
    expect(Array.from(truncatedCjk).length).toBe(12);
    expect(truncatedCjk).toBe("这是一段用于验证中文通…");

    // Emoji（UTF-16 代理对）绝不劈出半截高代理项
    const emojis = "🚀".repeat(15);
    expect(sanitizeNotificationExcerpt(emojis, 15)).toBe(emojis);
    const truncatedEmoji = sanitizeNotificationExcerpt(emojis, 10);
    expect(truncatedEmoji).toBe(`${"🚀".repeat(9)}…`);
    expect(Array.from(truncatedEmoji).length).toBe(10);

    // CJK 扩展 B 区汉字（𠮷 U+20BB7，占 2 个 UTF-16 码元但仅 1 个码点）
    const extB = "𠮷野家今日特惠套餐已送达";
    const truncatedExtB = sanitizeNotificationExcerpt(extB, 4);
    expect(truncatedExtB).toBe("𠮷野家…");
    expect(truncatedExtB.isWellFormed()).toBe(true);

    expect(sanitizeNotificationExcerpt("测试", 0)).toBe("");
    expect(sanitizeNotificationExcerpt("测试", 1)).toBe("…");
    expect(sanitizeNotificationExcerpt("   \n\t  ")).toBe("");
  });
});

describe("NotificationPreferencesSection 8-state diagnostics, live refresh, and test trigger", () => {
  test("covers all 8 diagnostic states including HTTP insecure context and iOS non-standalone PWA", () => {
    const { diagnoseBrowserNotification, detectIosNonStandalonePwa } = mods;

    // 1. HTTP 非安全上下文
    const insecure = diagnoseBrowserNotification(
      {
        isSecureContext: false,
        isIosNonStandalone: false,
        supported: true,
        permission: "default",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(insecure.state).toBe("insecure");
    expect(insecure.description).toContain("HTTPS");
    expect(insecure.description).toContain("localhost");
    expect(insecure.switchDisabled).toBe(true);
    expect(insecure.canTest).toBe(false);

    // 2. iOS Safari 未从主屏幕 PWA 打开 vs 从主屏幕 standalone 打开
    setNavigatorEnv({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      standalone: false,
    });
    expect(detectIosNonStandalonePwa()).toBe(true);
    const iosTab = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: true,
        supported: false,
        permission: "unsupported",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(iosTab.state).toBe("ios-pwa-required");
    expect(iosTab.description).toContain("添加到主屏幕");
    expect(iosTab.switchDisabled).toBe(true);

    setNavigatorEnv({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
      standalone: true,
    });
    expect(detectIosNonStandalonePwa()).toBe(false);

    // 3. 不支持 Notification API
    const unsupported = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: false,
        permission: "unsupported",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(unsupported.state).toBe("unsupported");
    expect(unsupported.switchDisabled).toBe(true);

    // 4. 已拒绝 denied
    const denied = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: true,
        permission: "denied",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(denied.state).toBe("denied");
    expect(denied.description).toContain("地址栏");
    expect(denied.switchDisabled).toBe(true);

    // 5. 待授权 default
    const pending = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: true,
        permission: "default",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(pending.state).toBe("default");
    expect(pending.switchChecked).toBe(false);
    expect(pending.switchDisabled).toBe(false);

    // 6. 已授权但本地关闭开关 paused
    const paused = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: true,
        permission: "granted",
      },
      { desktopEnabled: false, frequency: "every-reply" },
    );
    expect(paused.state).toBe("paused");
    expect(paused.switchChecked).toBe(false);
    expect(paused.canTest).toBe(false);

    // 7. 已授权且开启开关，但通知频率设为静音 muted
    const muted = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: true,
        permission: "granted",
      },
      { desktopEnabled: true, frequency: "muted" },
    );
    expect(muted.state).toBe("muted");
    expect(muted.switchChecked).toBe(true);
    expect(muted.canTest).toBe(true);

    // 8. 已就绪 ready
    const ready = diagnoseBrowserNotification(
      {
        isSecureContext: true,
        isIosNonStandalone: false,
        supported: true,
        permission: "granted",
      },
      { desktopEnabled: true, frequency: "every-reply" },
    );
    expect(ready.state).toBe("ready");
    expect(ready.switchChecked).toBe(true);
    expect(ready.canTest).toBe(true);
  });

  test("renders insecure HTTP, iOS Safari non-PWA, and unsupported states accurately in DOM", () => {
    const { NotificationPreferencesSection } = mods;

    // HTTP 非安全上下文渲染诊断
    setSecureContext(false);
    const qc1 = createSeededQueryClient();
    const view1 = render(
      <QueryClientProvider client={qc1}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );
    expect(
      view1
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("insecure");
    expect(view1.container.textContent).toContain("HTTPS");
    expect(view1.container.textContent).toContain("localhost");
    expect(
      isSwitchDisabled(view1.getByRole("switch", { name: "系统弹窗通知" })),
    ).toBe(true);
    expect(view1.queryByTestId("test-browser-notification")).toBeNull();
    cleanup();

    // iOS Safari 浏览器标签页非 standalone PWA 渲染引导
    setSecureContext(true);
    setNavigatorEnv({
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1",
      standalone: false,
    });
    const qc2 = createSeededQueryClient();
    const view2 = render(
      <QueryClientProvider client={qc2}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );
    expect(
      view2
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("ios-pwa-required");
    expect(view2.container.textContent).toContain("添加到主屏幕");
    expect(
      isSwitchDisabled(view2.getByRole("switch", { name: "系统弹窗通知" })),
    ).toBe(true);
    cleanup();

    // 不支持 Notification API
    setNavigatorEnv({});
    removeMockNotification();
    const qc3 = createSeededQueryClient();
    const view3 = render(
      <QueryClientProvider client={qc3}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );
    expect(
      view3
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("unsupported");
    expect(view3.container.textContent).toContain(
      "不支持浏览器 Notification API",
    );
  });

  test("refreshes permission live on window focus / visibilitychange / Permissions API and triggers one-click test notification", async () => {
    const { NotificationPreferencesSection } = mods;
    const permissionTarget = new EventTarget();
    Object.defineProperty(navigator, "permissions", {
      configurable: true,
      value: {
        query: async () => permissionTarget,
      },
    });

    installMockNotification("denied");
    const qc = createSeededQueryClient();
    const view = render(
      <QueryClientProvider client={qc}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );

    const pill = view.getByTestId("browser-notification-status-pill");
    expect(pill.getAttribute("data-state")).toBe("denied");
    expect(view.queryByTestId("test-browser-notification")).toBeNull();

    // 用户在浏览器地址栏将通知改为允许并切回窗口（触发 window focus），无需刷新即感知
    mockPermission = "granted";
    act(() => {
      fireEvent.focus(window);
    });

    await waitFor(() => {
      expect(
        view
          .getByTestId("browser-notification-status-pill")
          .getAttribute("data-state"),
      ).toBe("ready");
    });
    const desktopSwitch = view.getByRole("switch", { name: "系统弹窗通知" });
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("true");

    // 紧邻开关展示一键「测试通知」按钮，点击立即发送真实桌面测试通知并给出状态反馈
    const testBtn = view.getByTestId("test-browser-notification");
    fireEvent.click(testBtn);

    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.title).toBe("ChisaBot 测试通知");
    expect(createdNotifications[0]?.options?.body).toContain("测试桌面通知");
    const feedback = view.getByTestId("browser-notification-feedback");
    expect(feedback.getAttribute("role")).toBe("status");
    expect(feedback.textContent).toContain("勿扰");

    // 关闭本地系统弹窗通知开关 -> 进入 paused 态并收起「测试通知」按钮
    fireEvent.click(desktopSwitch);
    expect(desktopSwitch.getAttribute("aria-checked")).toBe("false");
    expect(
      view
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("paused");
    expect(view.queryByTestId("test-browser-notification")).toBeNull();

    // 重新开启开关后恢复 ready
    fireEvent.click(desktopSwitch);
    expect(
      view
        .getByTestId("browser-notification-status-pill")
        .getAttribute("data-state"),
    ).toBe("ready");

    // 浏览器地址栏再次撤销权限并通过 visibilitychange / Permissions API 实时感知
    mockPermission = "default";
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => {
      expect(
        view
          .getByTestId("browser-notification-status-pill")
          .getAttribute("data-state"),
      ).toBe("default");
    });

    mockPermission = "denied";
    await act(async () => {
      permissionTarget.dispatchEvent(new Event("change"));
    });
    await waitFor(() => {
      expect(
        view
          .getByTestId("browser-notification-status-pill")
          .getAttribute("data-state"),
      ).toBe("denied");
    });
  });
});

describe("Notification excerpt privacy toggle, Privacy Mask linkage, and delivery integration", () => {
  test("persists excerpt toggle and automatically hides excerpt when global Privacy Mask is active", async () => {
    const {
      NotificationPreferencesSection,
      setPrivacyMask,
      NOTIFICATION_EXCERPT_STORAGE_KEY,
    } = mods;

    const qc = createSeededQueryClient();
    const view = render(
      <QueryClientProvider client={qc}>
        <NotificationPreferencesSection />
      </QueryClientProvider>,
    );

    const excerptSwitch = view.getByRole("switch", {
      name: "在通知中显示消息摘要",
    });
    expect(excerptSwitch.getAttribute("aria-checked")).toBe("true");
    expect(isSwitchDisabled(excerptSwitch)).toBe(false);

    // 手动关闭「在通知中显示消息摘要」，写入 localStorage
    fireEvent.click(excerptSwitch);
    expect(excerptSwitch.getAttribute("aria-checked")).toBe("false");
    expect(window.localStorage.getItem(NOTIFICATION_EXCERPT_STORAGE_KEY)).toBe(
      "0",
    );

    // 重新开启摘要显示
    fireEvent.click(excerptSwitch);
    expect(excerptSwitch.getAttribute("aria-checked")).toBe("true");
    expect(window.localStorage.getItem(NOTIFICATION_EXCERPT_STORAGE_KEY)).toBe(
      "1",
    );

    // 激活全局隐私遮罩：自动隐藏摘要、禁用开关并展示明确联动提示，同时不破坏原有本地偏好值
    act(() => {
      setPrivacyMask(true);
    });
    await waitFor(() => {
      expect(
        view.getByTestId("notification-excerpt-masked-pill").textContent,
      ).toBe("已自动隐藏");
    });
    expect(excerptSwitch.getAttribute("aria-checked")).toBe("false");
    expect(isSwitchDisabled(excerptSwitch)).toBe(true);
    expect(view.container.textContent).toContain("隐私遮罩模式开启中");
    expect(window.localStorage.getItem(NOTIFICATION_EXCERPT_STORAGE_KEY)).toBe(
      "1",
    );

    // 关闭隐私遮罩后自动恢复用户原本开启的摘要偏好
    act(() => {
      setPrivacyMask(false);
    });
    await waitFor(() => {
      expect(excerptSwitch.getAttribute("aria-checked")).toBe("true");
    });
    expect(isSwitchDisabled(excerptSwitch)).toBe(false);
    expect(view.queryByTestId("notification-excerpt-masked-pill")).toBeNull();
  });

  test("useReplyNotifications sanitizes notification body and hides content when excerpt is off or Privacy Mask is active", async () => {
    const {
      useReplyNotifications,
      emitReplyNotification,
      setNotificationExcerptEnabled,
      setPrivacyMask,
      Toaster,
    } = mods;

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
    const routeTree = rootRoute.addChildren([channelRoute]);
    const router = createRouter({
      routeTree,
      history: createMemoryHistory({ initialEntries: ["/channel/ch-current"] }),
    });
    await router.load();

    render(
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );

    const makeEvent = (
      id: string,
      kind: ReplyNotificationEvent["kind"],
      preview: string,
    ): ReplyNotificationEvent => ({
      id,
      kind,
      channelId: "ch-background",
      agentId: "agent-1",
      agentName: "研究助手",
      preview,
      deepLink: "chisabot://channel/ch-background",
      createdAt: new Date().toISOString(),
    });

    // 1. 默认开启摘要：剥离 <think>、data:image/ 与链接 URL，仅弹出清洗后的纯文本
    act(() => {
      emitReplyNotification(
        makeEvent(
          "evt-1",
          "reply",
          "<think>机密草稿 token=xyz</think>## **核查完成**\n详见 [报告](https://secret.local/r?k=1) ![](data:image/png;base64,AAAA)",
        ),
      );
    });
    expect(createdNotifications.length).toBe(1);
    expect(createdNotifications[0]?.title).toBe("研究助手");
    expect(createdNotifications[0]?.options?.body).toBe("核查完成 详见 报告");
    expect(createdNotifications[0]?.options?.body).not.toContain("机密草稿");
    expect(createdNotifications[0]?.options?.body).not.toContain("data:image");

    // 2. 用户关闭「在通知中显示消息摘要」：不暴露任何具体回复内容，改为通用安全提示
    setNotificationExcerptEnabled(false);
    act(() => {
      emitReplyNotification(
        makeEvent("evt-2", "reply", "这句私密财务数据绝不能出现在桌面弹窗"),
      );
    });
    expect(createdNotifications.length).toBe(2);
    expect(createdNotifications[1]?.options?.body).toBe("收到一条新回复");

    // 3. 重新打开摘要开关，但开启全局隐私遮罩（Privacy Mask）：同样强制隐藏具体正文
    setNotificationExcerptEnabled(true);
    setPrivacyMask(true);
    act(() => {
      emitReplyNotification(
        makeEvent(
          "evt-3",
          "task-complete",
          "包含客户手机号 13800138000 的任务结果",
        ),
      );
    });
    expect(createdNotifications.length).toBe(3);
    expect(createdNotifications[2]?.options?.body).toBe(
      "后台任务已完成，点击查看",
    );
  });

  test("ScheduleNotifier sanitizes schedule result and hides excerpt when disabled or Privacy Mask is active", async () => {
    const {
      ScheduleNotifier,
      Toaster,
      setNotificationExcerptEnabled,
      setPrivacyMask,
      formatScheduleSystemNotificationBody,
    } = mods;

    // 校验纯格式化联动：默认清洗、关闭摘要与隐私遮罩兜底
    expect(
      formatScheduleSystemNotificationBody(
        {
          status: "ok",
          result:
            "<thought>内部草稿</thought>**晨间简报**：共 `5` 条更新 ![](data:image/png;base64,BBBB)",
        },
        true,
      ),
    ).toBe("晨间简报：共 5 条更新");
    expect(
      formatScheduleSystemNotificationBody(
        { status: "ok", result: "私密简报正文" },
        false,
      ),
    ).toBe("定时任务已完成，点击查看");
    expect(
      formatScheduleSystemNotificationBody(
        { status: "failed", autoPaused: true, result: "私密报错堆栈" },
        false,
      ),
    ).toBe("定时任务连续失败已自动暂停，点击查看");

    // 端到端挂载 ScheduleNotifier（后台标签页 visibilityState === "hidden"）
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });

    let callIndex = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/schedules/events")) {
        callIndex += 1;
        const events =
          callIndex === 1
            ? [
                {
                  runId: "run-sanitized-1",
                  scheduleId: "sched-1",
                  title: "每日巡检",
                  agentId: "agent-1",
                  threadId: "thread-1",
                  status: "ok",
                  result:
                    "<think>内部推理草稿</think>### **巡检正常**\n全部 `8` 个节点在线 ![](data:image/png;base64,CCCC)",
                  manual: false,
                  finishedAt: new Date().toISOString(),
                },
              ]
            : callIndex === 2
              ? [
                  {
                    runId: "run-masked-2",
                    scheduleId: "sched-1",
                    title: "每日巡检",
                    agentId: "agent-1",
                    threadId: "thread-1",
                    status: "ok",
                    result: "高度机密的巡检明细内容",
                    manual: false,
                    finishedAt: new Date().toISOString(),
                  },
                ]
              : [];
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

    const origSetTimeout = window.setTimeout;
    let triggerNextPoll: (() => void) | null = null;
    window.setTimeout = ((
      fn: TimerHandler,
      ms?: number,
      ...args: unknown[]
    ) => {
      if (ms === 4000) {
        return origSetTimeout(fn, 5, ...args);
      }
      if (ms === 20_000 && typeof fn === "function") {
        triggerNextPoll = () => {
          (fn as (...a: unknown[]) => void)(...args);
        };
        return origSetTimeout(() => {}, 60_000);
      }
      return origSetTimeout(fn, ms, ...args);
    }) as typeof window.setTimeout;

    try {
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

      render(
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(createdNotifications.length).toBe(1);
      });
      expect(createdNotifications[0]?.title).toBe("定时任务「每日巡检」");
      expect(createdNotifications[0]?.options?.body).toBe(
        "巡检正常 全部 8 个节点在线",
      );

      // 开启隐私遮罩（或关闭摘要开关）后触发下一轮，验证系统通知隐藏具体正文
      setPrivacyMask(true);
      setNotificationExcerptEnabled(false);
      await act(async () => {
        triggerNextPoll?.();
      });

      await waitFor(() => {
        expect(createdNotifications.length).toBe(2);
      });
      expect(createdNotifications[1]?.options?.body).toBe(
        "定时任务已完成，点击查看",
      );
      expect(createdNotifications[1]?.options?.body).not.toContain("高度机密");
    } finally {
      window.setTimeout = origSetTimeout;
    }
  });
});
