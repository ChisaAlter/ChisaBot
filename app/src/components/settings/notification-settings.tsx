import {
  IconBellRinging,
  IconBrandAndroid,
  IconDeviceMobile,
  IconPlayerPlay,
  IconPlus,
  IconSend,
  IconTrash,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useCallback, useId, useRef, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SecretInput,
  SettingsDialog,
  SettingsRow,
  SettingsTabs,
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { useDocumentEvent, useWindowEvent } from "@/hooks/use-dom-events";
import {
  useAbortScope,
  useExternalConnection,
} from "@/hooks/use-external-connection";
import {
  setDesktopNotificationsEnabled,
  setNotificationExcerptEnabled,
  useDesktopNotificationsEnabled,
  useNotificationExcerptEnabled,
} from "@/hooks/use-reply-notifications";
import {
  deletePushDeviceMutationOptions,
  hasAndroidPushSettingsBridge,
  notificationPreferencesFrom,
  openAndroidPushSettings,
  parseBarkInput,
  pushConfigQueryOptions,
  pushDevicesKeys,
  pushDevicesQueryOptions,
  type RegisterPushDevicePayload,
  registerPushDeviceMutationOptions,
  saveNotificationPreferencesMutationOptions,
  testPushDevice,
} from "@/lib/notifications/api";
import { playNotificationSound } from "@/lib/notifications/sounds";
import { pcBridge } from "@/lib/pc-bridge";
import { usePrivacyMask } from "@/lib/privacy-mask";
import { useUserPreferences } from "@/lib/settings/message-list";
import { formatUserError } from "@/lib/user-error";
import {
  NOTIFICATION_FREQUENCY_OPTIONS,
  NOTIFICATION_SOUND_OPTIONS,
  type NotificationFrequency,
  type NotificationSoundId,
  type PushDeviceView,
  type PushProvider,
} from "../../../../shared/notifications";

export type BrowserNotificationDiagnosticState =
  | "insecure"
  | "ios-pwa-required"
  | "unsupported"
  | "denied"
  | "default"
  | "paused"
  | "muted"
  | "ready";

export type BrowserNotificationSnapshot = {
  isSecureContext: boolean;
  isIosNonStandalone: boolean;
  supported: boolean;
  permission: NotificationPermission | "unsupported";
};

export type BrowserNotificationDiagnostic = {
  state: BrowserNotificationDiagnosticState;
  badgeLabel: string;
  badgeTone: StatusTone;
  badgeDot?: boolean;
  description: string;
  switchChecked: boolean;
  switchDisabled: boolean;
  canTest: boolean;
};

export function detectIosNonStandalonePwa(
  win: Window | undefined = typeof window !== "undefined" ? window : undefined,
  nav: Navigator | undefined = typeof navigator !== "undefined"
    ? navigator
    : undefined,
): boolean {
  if (!win || !nav) return false;
  const ua = nav.userAgent ?? "";
  const isIosDevice =
    /\b(?:iPhone|iPad|iPod)\b/i.test(ua) ||
    (nav.platform === "MacIntel" && (nav.maxTouchPoints ?? 0) > 1);
  if (!isIosDevice) return false;
  const navStandalone =
    (nav as Navigator & { standalone?: boolean }).standalone === true;
  const mediaStandalone =
    typeof win.matchMedia === "function" &&
    Boolean(win.matchMedia("(display-mode: standalone)")?.matches);
  return !navStandalone && !mediaStandalone;
}

export function readBrowserNotificationSnapshot(): BrowserNotificationSnapshot {
  if (typeof window === "undefined") {
    return {
      isSecureContext: true,
      isIosNonStandalone: false,
      supported: false,
      permission: "unsupported",
    };
  }
  const isSecureContext = window.isSecureContext !== false;
  const isIosNonStandalone = detectIosNonStandalonePwa(
    window,
    typeof navigator !== "undefined" ? navigator : undefined,
  );
  const supported = typeof Notification !== "undefined";
  const permission: NotificationPermission | "unsupported" = supported
    ? Notification.permission
    : "unsupported";
  return {
    isSecureContext,
    isIosNonStandalone,
    supported,
    permission,
  };
}

/**
 * 浏览器系统桌面通知 8 态诊断：
 * 1. `insecure`：非安全上下文（HTTP 内网连接），引导 HTTPS / localhost
 * 2. `ios-pwa-required`：iOS / iPadOS Safari 未从主屏幕 PWA 打开，引导「添加到主屏幕」
 * 3. `unsupported`：运行环境不支持 Notification API，回落站内轻提示
 * 4. `denied`：通知权限已被浏览器阻止，引导浏览器地址栏开启
 * 5. `default`：待授权，引导开启并在浏览器弹窗选择允许
 * 6. `paused`：浏览器已授权但本地关闭了系统弹窗开关
 * 7. `muted`：浏览器已授权且开关开启，但通知频率设为「静音」
 * 8. `ready`：已授权且已开启，桌面系统通知就绪
 */
export function diagnoseBrowserNotification(
  snapshot: BrowserNotificationSnapshot,
  options: {
    desktopEnabled: boolean;
    frequency: NotificationFrequency;
  },
): BrowserNotificationDiagnostic {
  if (!snapshot.isSecureContext) {
    return {
      state: "insecure",
      badgeLabel: "需要 HTTPS",
      badgeTone: "warn",
      description:
        "当前处于非安全上下文（HTTP 连接），浏览器已禁用系统通知。请改用 HTTPS 或 localhost 访问后再开启通知。",
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.isIosNonStandalone) {
    return {
      state: "ios-pwa-required",
      badgeLabel: "需添加到主屏幕",
      badgeTone: "warn",
      description:
        "iOS / iPadOS Safari 需先点击分享按钮并选择「添加到主屏幕」，从主屏幕打开应用后才能开启系统通知。",
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (!snapshot.supported || snapshot.permission === "unsupported") {
    return {
      state: "unsupported",
      badgeLabel: "不支持",
      badgeTone: "neutral",
      description:
        "当前运行环境不支持浏览器 Notification API，将自动回落为站内轻提示。",
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.permission === "denied") {
    return {
      state: "denied",
      badgeLabel: "已拒绝",
      badgeTone: "warn",
      description:
        "浏览器已禁止通知权限，请在浏览器地址栏左侧的站点权限设置中手动允许通知，切回本页后状态将自动刷新。",
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.permission === "default") {
    return {
      state: "default",
      badgeLabel: "待授权",
      badgeTone: "neutral",
      description:
        "尚未授予浏览器通知权限。开启右侧开关并在浏览器弹窗中选择「允许」，切到其他应用或标签页时也能收到系统提醒。",
      switchChecked: false,
      switchDisabled: false,
      canTest: false,
    };
  }

  if (!options.desktopEnabled) {
    return {
      state: "paused",
      badgeLabel: "已关闭",
      badgeTone: "neutral",
      description:
        "浏览器通知权限已就绪，但当前已关闭系统桌面弹窗，仅在页面内显示轻提示。",
      switchChecked: false,
      switchDisabled: false,
      canTest: false,
    };
  }

  if (options.frequency === "muted") {
    return {
      state: "muted",
      badgeLabel: "已静音",
      badgeTone: "neutral",
      description:
        "浏览器通知权限已开启，但下方「通知频率」当前处于静音状态，主动桌面提醒已暂停。仍可点击「测试通知」验证系统弹窗链路。",
      switchChecked: true,
      switchDisabled: false,
      canTest: true,
    };
  }

  return {
    state: "ready",
    badgeLabel: "已就绪",
    badgeTone: "ok",
    badgeDot: true,
    description:
      "回复完成或需要确认时提醒你，点按通知即可回到对话。",
    switchChecked: true,
    switchDisabled: false,
    canTest: true,
  };
}

function snapshotsEqual(
  a: BrowserNotificationSnapshot,
  b: BrowserNotificationSnapshot,
): boolean {
  return (
    a.isSecureContext === b.isSecureContext &&
    a.isIosNonStandalone === b.isIosNonStandalone &&
    a.supported === b.supported &&
    a.permission === b.permission
  );
}

function maskKeyPreview(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

const PUSH_PROVIDER_TABS: readonly { id: PushProvider; label: string }[] = [
  { id: "bark", label: "Bark" },
  { id: "fcm", label: "FCM" },
  { id: "apns", label: "APNs" },
  { id: "unifiedpush", label: "UnifiedPush" },
];

const APNS_ENV_TABS: readonly {
  id: "production" | "development";
  label: string;
}[] = [
  { id: "production", label: "生产环境" },
  { id: "development", label: "沙盒环境" },
];

type NotificationInlineFeedback = {
  tone: "ok" | "warn" | "neutral";
  message: string;
};

/**
 * 设置 → 通知与 Webhook → 通知偏好：
 * - 系统通知 8 态环境诊断、实时权限感知、开关与一键测试通知
 * - 通知摘要隐私开关（持久化本地偏好并与全局隐私遮罩 `usePrivacyMask` 实时联动）
 * - 通知频率（`SettingsTabs` 分段切换）与 5 种跨平台 WebAudio 提示音试听
 */
export function NotificationPreferencesSection() {
  const queryClient = useQueryClient();
  const preferences = useUserPreferences();
  const { frequency, sound } = notificationPreferencesFrom(preferences.data);
  const savePreferences = useMutation(
    saveNotificationPreferencesMutationOptions(queryClient, preferences.userId),
  );

  const abortScope = useAbortScope();
  const operationRef = useRef(0);

  const [snapshot, setSnapshot] = useState<BrowserNotificationSnapshot>(
    readBrowserNotificationSnapshot,
  );
  const [requestingPermission, setRequestingPermission] = useState(false);
  const [feedback, setFeedback] = useState<NotificationInlineFeedback | null>(
    null,
  );

  const desktopEnabled = useDesktopNotificationsEnabled();
  const excerptEnabled = useNotificationExcerptEnabled();
  const privacyMaskActive = usePrivacyMask();

  const refreshSnapshot = useCallback(() => {
    const next = readBrowserNotificationSnapshot();
    setSnapshot((prev) => {
      if (snapshotsEqual(prev, next)) return prev;
      if (prev.permission !== next.permission) {
        setFeedback(null);
      }
      return next;
    });
    return next;
  }, []);

  // 无需刷新页面：聚焦窗口、切换标签页可见性、ServiceWorker 切换或 Permissions API 变更时实时同步权限状态
  useWindowEvent("focus", () => {
    refreshSnapshot();
  });
  useDocumentEvent("visibilitychange", () => {
    refreshSnapshot();
  });
  useExternalConnection(
    "browser-notification-permission-watch",
    (_key, signal) => {
      refreshSnapshot();
      const cleanups: Array<() => void> = [];

      if (typeof navigator !== "undefined") {
        const sw = navigator.serviceWorker;
        if (sw && typeof sw.addEventListener === "function") {
          const onControllerChange = () => {
            refreshSnapshot();
          };
          sw.addEventListener("controllerchange", onControllerChange);
          cleanups.push(() => {
            sw.removeEventListener("controllerchange", onControllerChange);
          });
        }

        const perms = navigator.permissions;
        if (perms && typeof perms.query === "function") {
          void Promise.resolve(
            perms.query({ name: "notifications" as PermissionName }),
          )
            .then((status) => {
              if (!status || signal.aborted) return;
              const onPermChange = () => {
                refreshSnapshot();
              };
              if (typeof status.addEventListener === "function") {
                status.addEventListener("change", onPermChange);
                cleanups.push(() => {
                  status.removeEventListener("change", onPermChange);
                });
              } else {
                status.onchange = onPermChange;
                cleanups.push(() => {
                  if (status.onchange === onPermChange) {
                    status.onchange = null;
                  }
                });
              }
              refreshSnapshot();
            })
            .catch(() => undefined);
        }
      }

      return () => {
        for (const dispose of cleanups) {
          dispose();
        }
      };
    },
  );

  const diagnostic = diagnoseBrowserNotification(snapshot, {
    desktopEnabled,
    frequency,
  });

  const handleDesktopToggle = async (nextChecked: boolean) => {
    const opId = ++operationRef.current;
    setFeedback(null);

    if (!nextChecked) {
      setDesktopNotificationsEnabled(false);
      return;
    }

    const latest = refreshSnapshot();
    if (
      !latest.isSecureContext ||
      latest.isIosNonStandalone ||
      !latest.supported ||
      latest.permission === "unsupported"
    ) {
      return;
    }

    if (latest.permission === "granted") {
      setDesktopNotificationsEnabled(true);
      return;
    }

    if (latest.permission === "denied") {
      setFeedback({
        tone: "warn",
        message:
          "浏览器已拦截通知权限，请先在浏览器地址栏左侧的站点设置中允许通知。",
      });
      return;
    }

    if (typeof Notification === "undefined") return;
    setRequestingPermission(true);
    try {
      const nextPermission = await Promise.resolve(
        Notification.requestPermission(),
      );
      if (!abortScope.alive() || opId !== operationRef.current) return;
      refreshSnapshot();
      if (nextPermission === "granted") {
        setDesktopNotificationsEnabled(true);
        toast.success("已开启桌面系统通知");
      } else if (nextPermission === "denied") {
        setDesktopNotificationsEnabled(false);
        setFeedback({
          tone: "warn",
          message:
            "浏览器已拒绝通知权限，请在浏览器地址栏站点设置中手动允许通知。",
        });
        toast.error("浏览器已拦截通知权限，请在浏览器站点设置中重新允许。");
      } else {
        setDesktopNotificationsEnabled(false);
        setFeedback({
          tone: "neutral",
          message:
            "尚未完成授权。请重新打开开关，并在浏览器弹出的权限请求中选择「允许」。",
        });
      }
    } catch {
      if (!abortScope.alive() || opId !== operationRef.current) return;
      refreshSnapshot();
      setFeedback({
        tone: "warn",
        message: "无法请求浏览器通知权限，请检查当前浏览器设置后重试。",
      });
      toast.error("无法请求浏览器通知权限");
    } finally {
      if (abortScope.alive() && opId === operationRef.current) {
        setRequestingPermission(false);
      }
    }
  };

  const handleSendTestNotification = () => {
    const latest = refreshSnapshot();
    if (
      !latest.isSecureContext ||
      latest.isIosNonStandalone ||
      !latest.supported ||
      latest.permission !== "granted" ||
      typeof Notification === "undefined"
    ) {
      setFeedback({
        tone: "warn",
        message: "当前通知权限未就绪，请先确认浏览器已允许通知后再试。",
      });
      return;
    }

    const body =
      privacyMaskActive || !excerptEnabled
        ? "测试桌面通知已送达（当前已开启摘要隐藏保护，真实消息正文不会暴露在弹窗中）。"
        : "这是一条测试桌面通知。看到此弹窗即代表浏览器与系统通知链路畅通。";

    try {
      const notice = new Notification("ChisaBot 测试通知", {
        body,
        tag: `chisabot-test-notification-${Date.now()}`,
      });
      notice.onclick = () => {
        try {
          window.focus();
        } catch {
          // 忽略无焦点权限环境
        }
        void pcBridge()
          ?.focusWindow?.()
          .catch(() => undefined);
        notice.close?.();
      };
      setFeedback({
        tone: "ok",
        message:
          "已触发系统测试通知。若未看到桌面弹窗，请检查操作系统「勿扰 / 专注模式」及浏览器系统通知开关。",
      });
      toast.success("测试通知已发送，请留意屏幕弹窗");
    } catch {
      setFeedback({
        tone: "warn",
        message:
          "浏览器未能弹出桌面通知，请检查浏览器及操作系统的通知权限设置。",
      });
      toast.error("无法发送测试桌面通知，请检查系统通知权限。");
    }
  };

  const handleFrequencyChange = (next: NotificationFrequency) => {
    if (next === frequency) return;
    savePreferences.mutate(
      { notificationFrequency: next },
      {
        onSuccess: () => toast.success("通知频率已保存"),
        onError: (error: Error) =>
          toast.fromError(error, {
            fallback: "保存通知频率失败，请稍后重试。",
          }),
      },
    );
  };

  const handleSoundChange = (next: NotificationSoundId) => {
    if (next !== "none") {
      playNotificationSound(next, { force: true });
    }
    if (next === sound) return;
    savePreferences.mutate(
      { notificationSound: next },
      {
        onSuccess: () => toast.success("提示音已保存"),
        onError: (error: Error) =>
          toast.fromError(error, { fallback: "保存提示音失败，请稍后重试。" }),
      },
    );
  };

  const selectedFreqOption = NOTIFICATION_FREQUENCY_OPTIONS.find(
    (item) => item.id === frequency,
  );
  const selectedSoundOption = NOTIFICATION_SOUND_OPTIONS.find(
    (item) => item.id === sound,
  );

  const effectiveExcerptChecked = excerptEnabled && !privacyMaskActive;

  return (
    <PageSection
      settingItem="notifications.preferences general.notifications"
    >
      <PageRows>
        <SettingsRow
          badge={
            <StatusPill
              data-state={diagnostic.state}
              data-testid="browser-notification-status-pill"
              dot={diagnostic.badgeDot}
              tone={diagnostic.badgeTone}
            >
              {diagnostic.badgeLabel}
            </StatusPill>
          }
          checked={diagnostic.switchChecked}
          description={diagnostic.description}
          disabled={diagnostic.switchDisabled || requestingPermission}
          footer={
            feedback ? (
              <p
                aria-live="polite"
                className={
                  feedback.tone === "warn"
                    ? "text-destructive text-xs"
                    : "text-muted-foreground text-xs"
                }
                data-testid="browser-notification-feedback"
                role="status"
              >
                {feedback.message}
              </p>
            ) : undefined
          }
          kind="toggle"
          onCheckedChange={(next) => {
            void handleDesktopToggle(next);
          }}
          status={
            diagnostic.canTest ? (
              <Button
                data-testid="test-browser-notification"
                onClick={handleSendTestNotification}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconBellRinging className="size-3.5" />
                {"测试通知"}
              </Button>
            ) : null
          }
          switchLabel="系统弹窗通知"
          testId="browser-notification-row"
          title={"系统弹窗通知"}
        />

        <Separator />

        <SettingsRow
          badge={
            privacyMaskActive ? (
              <StatusPill
                data-testid="notification-excerpt-masked-pill"
                tone="warn"
              >
                {"已自动隐藏"}
              </StatusPill>
            ) : undefined
          }
          checked={effectiveExcerptChecked}
          description={
            privacyMaskActive
              ? "隐私遮罩模式开启中，关闭后会恢复原来的摘要设置。"
              : excerptEnabled
                ? "在桌面通知中预览一行消息正文。"
                : "只提示新回复或任务状态。"
          }
          disabled={privacyMaskActive}
          kind="toggle"
          onCheckedChange={(next) => {
            setNotificationExcerptEnabled(next);
          }}
          settingItem="notifications.excerpt-preview"
          switchLabel="在通知中显示消息摘要"
          testId="notification-excerpt-row"
          title={"在通知中显示消息摘要"}
        />

        <Separator />

        <SettingsRow
          actions={
            <SettingsTabs
              ariaLabel="通知频率"
              disabled={savePreferences.isPending}
              items={NOTIFICATION_FREQUENCY_OPTIONS.map((option) => ({
                id: option.id,
                label: option.label,
                testId: `notify-freq-${option.id}`,
              }))}
              onChange={handleFrequencyChange}
              value={frequency}
            />
          }
          description={
            selectedFreqOption?.description ?? "选择触发主动提醒的时机。"
          }
          kind="control"
          title={"通知频率"}
        />

        <Separator />

        <SettingsRow
          actions={
            <Button
              aria-label={`试听${selectedSoundOption?.label ?? "提示音"}`}
              disabled={sound === "none"}
              onClick={() => playNotificationSound(sound, { force: true })}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconPlayerPlay className="size-3.5" />
              {"试听"}
            </Button>
          }
          description={
            selectedSoundOption?.description ??
            "纯 WebAudio 本地柔和合成，跨平台可用。"
          }
          footer={
            <SettingsTabs
              ariaLabel="回复提示音"
              disabled={savePreferences.isPending}
              items={NOTIFICATION_SOUND_OPTIONS.map((option) => ({
                id: option.id,
                label: option.label,
                testId: `notify-sound-${option.id}`,
              }))}
              onChange={handleSoundChange}
              value={sound}
            />
          }
          kind="control"
          title={"回复提示音"}
        />
      </PageRows>
    </PageSection>
  );
}

/**
 * 设置 → 通知与 Webhook → 推送渠道 → 移动端推送设备：
 * - 移动推送设备管理（行级操作 + 渐进披露弹窗录入 Bark / FCM / APNs）
 */
export function PushDevicesSection() {
  const queryClient = useQueryClient();
  const devicesQuery = useQuery(pushDevicesQueryOptions());
  const configQuery = useQuery(pushConfigQueryOptions());
  const registerDevice = useMutation(
    registerPushDeviceMutationOptions(queryClient),
  );
  const deleteDevice = useMutation(
    deletePushDeviceMutationOptions(queryClient),
  );
  const androidBridge = hasAndroidPushSettingsBridge();

  const [testingId, setTestingId] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);

  const [providerTab, setProviderTab] = useState<PushProvider>("bark");
  const [deviceLabel, setDeviceLabel] = useState("");
  const [barkInput, setBarkInput] = useState("");
  const [fcmProjectId, setFcmProjectId] = useState("");
  const [fcmToken, setFcmToken] = useState("");
  const [fcmAccessToken, setFcmAccessToken] = useState("");
  const [apnsTopic, setApnsTopic] = useState("cn.ayase.chisabot");
  const [apnsToken, setApnsToken] = useState("");
  const [apnsBearerToken, setApnsBearerToken] = useState("");
  const [apnsEnv, setApnsEnv] = useState<"production" | "development">(
    "production",
  );
  const [upEndpoint, setUpEndpoint] = useState("");

  const labelInputId = useId();
  const barkInputId = useId();
  const fcmProjectInputId = useId();
  const fcmTokenInputId = useId();
  const fcmAccessInputId = useId();
  const apnsTopicInputId = useId();
  const apnsTokenInputId = useId();
  const apnsBearerInputId = useId();
  const upEndpointInputId = useId();

  const parsedBark = barkInput.trim() ? parseBarkInput(barkInput) : null;

  const dialogDirty = Boolean(
    deviceLabel.trim() ||
      barkInput.trim() ||
      fcmProjectId.trim() ||
      fcmToken.trim() ||
      fcmAccessToken.trim() ||
      apnsToken.trim() ||
      apnsBearerToken.trim() ||
      upEndpoint.trim(),
  );

  const resetAddDraft = () => {
    setProviderTab("bark");
    setDeviceLabel("");
    setBarkInput("");
    setFcmProjectId("");
    setFcmToken("");
    setFcmAccessToken("");
    setApnsTopic("cn.ayase.chisabot");
    setApnsToken("");
    setApnsBearerToken("");
    setApnsEnv("production");
    setUpEndpoint("");
  };

  const openAddDialog = () => {
    resetAddDraft();
    setAddOpen(true);
  };

  const handleAddDevice = () => {
    const label = deviceLabel.trim() || undefined;
    let payload: RegisterPushDevicePayload;

    if (providerTab === "bark") {
      if (!parsedBark) {
        toast.error("请粘贴完整的 Bark 推送链接或 curl 命令");
        return;
      }
      payload = {
        provider: "bark",
        ...(label ? { label } : {}),
        barkCurl: barkInput.trim(),
      };
    } else if (providerTab === "fcm") {
      if (!fcmProjectId.trim() || !fcmToken.trim() || !fcmAccessToken.trim()) {
        toast.error("请填写完整的 FCM 项目 ID、设备令牌与访问令牌");
        return;
      }
      payload = {
        provider: "fcm",
        ...(label ? { label } : {}),
        fcmProjectId: fcmProjectId.trim(),
        deviceToken: fcmToken.trim(),
        accessToken: fcmAccessToken.trim(),
      };
    } else if (providerTab === "unifiedpush") {
      const endpoint = upEndpoint.trim();
      let valid = false;
      try {
        const parsed = new URL(endpoint);
        valid =
          parsed.protocol === "https:" &&
          !parsed.username &&
          !parsed.password &&
          Boolean(parsed.hostname);
      } catch {
        valid = false;
      }
      if (!valid) {
        toast.error("请填写以 https:// 开头的 UnifiedPush endpoint");
        return;
      }
      payload = {
        provider: "unifiedpush",
        ...(label ? { label } : {}),
        endpoint,
      };
    } else {
      if (!apnsTopic.trim() || !apnsToken.trim() || !apnsBearerToken.trim()) {
        toast.error("请填写完整的 APNs Topic、设备令牌与鉴权令牌");
        return;
      }
      payload = {
        provider: "apns",
        ...(label ? { label } : {}),
        topic: apnsTopic.trim(),
        deviceToken: apnsToken.trim(),
        environment: apnsEnv,
        bearerToken: apnsBearerToken.trim(),
      };
    }

    registerDevice.mutate(payload, {
      onSuccess: (created) => {
        toast.success(`已添加推送设备：${created.label}`);
        resetAddDraft();
        setAddOpen(false);
      },
      onError: (error: Error) =>
        toast.fromError(error, {
          fallback: "添加推送设备失败，请检查后重试。",
        }),
    });
  };

  const handleTestDevice = async (deviceId: string) => {
    setTestingId(deviceId);
    try {
      const outcome = await testPushDevice(deviceId);
      if (outcome.ok) {
        toast.success("测试推送已发送，请在目标设备上查收。");
      } else {
        toast.error(
          outcome.error
            ? formatUserError(outcome.error, "测试推送未能送达。")
            : "测试推送未能送达。",
        );
        if (outcome.invalidTokenRemoved) {
          void queryClient.invalidateQueries({ queryKey: pushDevicesKeys.all });
        }
      }
    } catch (error) {
      toast.fromError(error, { fallback: "测试推送失败，请稍后重试。" });
    } finally {
      setTestingId(null);
    }
  };

  const handleRemoveDevice = async (device: PushDeviceView) => {
    const ok = await confirmDialog({
      title: `移除推送设备「${device.label}」？`,
      description: "移除后服务端将清理该设备凭据并停止发送离线提醒。",
      confirmLabel: "移除",
      destructive: true,
    });
    if (!ok) return;
    deleteDevice.mutate(device.id, {
      onSuccess: () => toast.success("已移除推送设备"),
      onError: (error: Error) =>
        toast.fromError(error, { fallback: "移除推送设备失败，请稍后重试。" }),
    });
  };

  const devices = devicesQuery.data ?? [];

  return (
    <PageSection
      action={
        <Button
          data-testid="add-push-device-open"
          onClick={openAddDialog}
          size="sm"
          type="button"
          variant="outline"
        >
          <IconPlus className="size-3.5" />
          {"添加推送设备"}
        </Button>
      }
      description={
        "离开电脑时把 AI 回复、任务完成与审批提醒推送到手机（支持 Bark、FCM、APNs 与 UnifiedPush，凭据使用 AES-256-GCM 加密保存；推送默认不含回复正文）。"
      }
      settingItem="notifications.push-devices"
      title={"移动端推送设备"}
    >
      {androidBridge ? (
        <SettingsRow
          actions={
            <Button
              onClick={() => openAndroidPushSettings()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"打开设置"}
            </Button>
          }
          description={
            "在手机上开启 UnifiedPush 离线推送、选择实时 / 均衡 / 省电三档后台策略并查看注册状态。"
          }
          icon={IconBrandAndroid}
          kind="control"
          title={"Android 离线推送与后台策略"}
        />
      ) : null}
      {devicesQuery.isPending ? (
        <PageSkeleton rows={2} />
      ) : devicesQuery.isError ? (
        <ErrorCard
          action={
            <Button
              onClick={() => void devicesQuery.refetch()}
              size="sm"
              type="button"
              variant="outline"
            >
              {"重试"}
            </Button>
          }
          error={devicesQuery.error}
          fallbackDescription="暂时无法读取推送设备列表，请稍后重试。"
          title="推送设备列表读取失败"
        />
      ) : devices.length === 0 ? (
        <PageEmpty>
          {
            "还没有登记移动推送设备。点击上方「添加推送设备」，支持粘贴 Bark 链接 / curl、FCM 或 APNs。"
          }
        </PageEmpty>
      ) : (
        <PageRows>
          {devices.map((device, index) => (
            <Fragment key={device.id}>
              {index > 0 ? <Separator /> : null}
              <SettingsRow
                actions={
                  <div className="flex items-center gap-1.5">
                    <Button
                      loading={testingId === device.id}
                      onClick={() => void handleTestDevice(device.id)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <IconSend className="size-3.5" />
                      {"测试推送"}
                    </Button>
                    <Button
                      aria-label={`移除 ${device.label}`}
                      disabled={deleteDevice.isPending}
                      onClick={() => void handleRemoveDevice(device)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <IconTrash className="size-3.5 text-destructive" />
                    </Button>
                  </div>
                }
                badge={
                  <StatusPill tone="neutral">
                    {device.provider.toUpperCase()}
                  </StatusPill>
                }
                description={
                  device.host
                    ? `${device.host} · ${device.platform}`
                    : device.platform
                }
                icon={IconDeviceMobile}
                kind="control"
                title={device.label}
              />
            </Fragment>
          ))}
        </PageRows>
      )}

      <SettingsDialog
        description="凭据在服务端加密保存，仅用于向你的移动设备推送任务与审批提醒。"
        dirty={dialogDirty}
        footer={
          <>
            <Button
              disabled={registerDevice.isPending}
              onClick={() => setAddOpen(false)}
              type="button"
              variant="ghost"
            >
              {"取消"}
            </Button>
            <Button loading={registerDevice.isPending} type="submit">
              <IconPlus className="size-3.5" />
              {providerTab === "bark"
                ? "添加 Bark 推送"
                : providerTab === "fcm"
                  ? "添加 FCM 设备"
                  : providerTab === "apns"
                    ? "添加 APNs 设备"
                    : "添加 UnifiedPush 设备"}
            </Button>
          </>
        }
        onOpenChange={(open) => {
          setAddOpen(open);
          if (!open) resetAddDraft();
        }}
        onSubmit={(event) => {
          event.preventDefault();
          handleAddDevice();
        }}
        open={addOpen}
        testId="add-push-device-dialog"
        title="添加移动推送设备"
      >
        <div className="space-y-4">
          <SettingsTabs
            ariaLabel="推送渠道"
            items={PUSH_PROVIDER_TABS}
            onChange={setProviderTab}
            value={providerTab}
          />

          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={labelInputId}>
                {"设备备注名称（可选）"}
              </FieldLabel>
              <Input
                id={labelInputId}
                onChange={(event) => setDeviceLabel(event.target.value)}
                placeholder={"例如：我的主力手机"}
                value={deviceLabel}
              />
            </Field>

            {providerTab === "bark" ? (
              <Field>
                <FieldLabel htmlFor={barkInputId}>
                  {"Bark 链接或 curl 命令"}
                </FieldLabel>
                <Textarea
                  className="min-h-24 font-mono text-xs"
                  id={barkInputId}
                  onChange={(event) => setBarkInput(event.target.value)}
                  placeholder={
                    '例如：curl "https://api.day.app/你的Key/推送标题/推送内容"'
                  }
                  value={barkInput}
                />
                <FieldDescription>
                  {"直接从 Bark App 复制粘贴，自动提取服务器与 Key。"}
                </FieldDescription>
                {barkInput.trim() ? (
                  parsedBark ? (
                    <p className="text-success text-[13px]">
                      {`已识别：${parsedBark.serverUrl} · Key ${maskKeyPreview(parsedBark.deviceKey)}`}
                    </p>
                  ) : (
                    <p className="text-destructive text-xs">
                      {
                        "未识别出有效的 Bark 地址与 Key，请检查是否粘贴了完整 URL 或 curl 命令。"
                      }
                    </p>
                  )
                ) : null}
              </Field>
            ) : providerTab === "fcm" ? (
              <>
                <Field>
                  <FieldLabel htmlFor={fcmProjectInputId}>
                    {"Firebase Project ID"}
                  </FieldLabel>
                  <Input
                    id={fcmProjectInputId}
                    onChange={(event) => setFcmProjectId(event.target.value)}
                    placeholder={"my-firebase-project"}
                    value={fcmProjectId}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={fcmTokenInputId}>
                    {"FCM 设备令牌"}
                  </FieldLabel>
                  <Input
                    id={fcmTokenInputId}
                    onChange={(event) => setFcmToken(event.target.value)}
                    placeholder={"设备注册的 FCM Registration Token"}
                    value={fcmToken}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={fcmAccessInputId}>
                    {"FCM OAuth2 Access Token"}
                  </FieldLabel>
                  <SecretInput
                    id={fcmAccessInputId}
                    onChange={(event) => setFcmAccessToken(event.target.value)}
                    placeholder={"服务端将加密保存，绝不明文落盘"}
                    value={fcmAccessToken}
                  />
                </Field>
              </>
            ) : providerTab === "apns" ? (
              <>
                <Field>
                  <FieldLabel htmlFor={apnsTopicInputId}>
                    {"App Bundle ID（apns-topic）"}
                  </FieldLabel>
                  <Input
                    id={apnsTopicInputId}
                    onChange={(event) => setApnsTopic(event.target.value)}
                    placeholder={"cn.ayase.chisabot"}
                    value={apnsTopic}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={apnsTokenInputId}>
                    {"APNs 十六进制设备令牌"}
                  </FieldLabel>
                  <Input
                    id={apnsTokenInputId}
                    onChange={(event) => setApnsToken(event.target.value)}
                    placeholder={"64 位十六进制 APNs Device Token"}
                    value={apnsToken}
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor={apnsBearerInputId}>
                    {"APNs Bearer JWT"}
                  </FieldLabel>
                  <SecretInput
                    id={apnsBearerInputId}
                    onChange={(event) => setApnsBearerToken(event.target.value)}
                    placeholder={"服务端加密保存"}
                    value={apnsBearerToken}
                  />
                </Field>
                <Field>
                  <FieldLabel>{"APNs 推送环境"}</FieldLabel>
                  <SettingsTabs
                    ariaLabel="APNs 推送环境"
                    items={APNS_ENV_TABS}
                    onChange={setApnsEnv}
                    value={apnsEnv}
                  />
                </Field>
              </>
            ) : (
              <>
                <Field>
                  <FieldLabel htmlFor={upEndpointInputId}>
                    {"UnifiedPush endpoint"}
                  </FieldLabel>
                  <Input
                    id={upEndpointInputId}
                    onChange={(event) => setUpEndpoint(event.target.value)}
                    placeholder={"https://ntfy.example.com/up/..."}
                    value={upEndpoint}
                  />
                  <FieldDescription>
                    {
                      "Android 端在「设置 → 通知 → Android 离线推送与后台策略」启用后会自动登记 endpoint；也可以在这里手动粘贴分发器给出的 HTTPS endpoint。"
                    }
                  </FieldDescription>
                </Field>
                {configQuery.data && !configQuery.data.unifiedPushEnabled ? (
                  <p className="text-destructive text-xs">
                    {
                      "服务端尚未启用 UnifiedPush：请设置 CHISABOT_PUSH_UNIFIEDPUSH_ENABLED=1 后重启服务端。"
                    }
                  </p>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  {
                    "UnifiedPush 推送默认不含回复正文，只发送通知类型与会话深链；同一会话的通知会按 collapse-id 折叠替换。"
                  }
                </p>
              </>
            )}
          </FieldGroup>
        </div>
      </SettingsDialog>
    </PageSection>
  );
}
