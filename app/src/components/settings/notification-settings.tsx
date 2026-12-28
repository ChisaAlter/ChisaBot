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
import { type MessageKey, t, useT } from "@/lib/i18n";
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
import { dispatchSystemNotification } from "@/lib/notifications/dispatch";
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
      badgeLabel: t("notify.diag.insecure.badge"),
      badgeTone: "warn",
      description: t("notify.diag.insecure.desc"),
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.isIosNonStandalone) {
    return {
      state: "ios-pwa-required",
      badgeLabel: t("notify.diag.iosPwa.badge"),
      badgeTone: "warn",
      description: t("notify.diag.iosPwa.desc"),
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (!snapshot.supported || snapshot.permission === "unsupported") {
    return {
      state: "unsupported",
      badgeLabel: t("notify.diag.unsupported.badge"),
      badgeTone: "neutral",
      description: t("notify.diag.unsupported.desc"),
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.permission === "denied") {
    return {
      state: "denied",
      badgeLabel: t("notify.diag.denied.badge"),
      badgeTone: "warn",
      description: t("notify.diag.denied.desc"),
      switchChecked: false,
      switchDisabled: true,
      canTest: false,
    };
  }

  if (snapshot.permission === "default") {
    return {
      state: "default",
      badgeLabel: t("notify.diag.default.badge"),
      badgeTone: "neutral",
      description: t("notify.diag.default.desc"),
      switchChecked: false,
      switchDisabled: false,
      canTest: false,
    };
  }

  if (!options.desktopEnabled) {
    return {
      state: "paused",
      badgeLabel: t("notify.diag.paused.badge"),
      badgeTone: "neutral",
      description: t("notify.diag.paused.desc"),
      switchChecked: false,
      switchDisabled: false,
      canTest: false,
    };
  }

  if (options.frequency === "muted") {
    return {
      state: "muted",
      badgeLabel: t("notify.diag.muted.badge"),
      badgeTone: "neutral",
      description: t("notify.diag.muted.desc"),
      switchChecked: true,
      switchDisabled: false,
      canTest: true,
    };
  }

  return {
    state: "ready",
    badgeLabel: t("notify.diag.ready.badge"),
    badgeTone: "ok",
    badgeDot: true,
    description: t("notify.diag.ready.desc"),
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
  labelKey: MessageKey;
}[] = [
  { id: "production", labelKey: "notify.apnsEnv.production" },
  { id: "development", labelKey: "notify.apnsEnv.development" },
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
  const t = useT();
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
        message: t("notify.permissionBlocked"),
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
        toast.success(t("notify.desktopEnabled"));
      } else if (nextPermission === "denied") {
        setDesktopNotificationsEnabled(false);
        setFeedback({
          tone: "warn",
          message: t("notify.permissionDenied"),
        });
        toast.error(t("notify.permissionBlockedAgain"));
      } else {
        setDesktopNotificationsEnabled(false);
        setFeedback({
          tone: "neutral",
          message: t("notify.permissionPending"),
        });
      }
    } catch {
      if (!abortScope.alive() || opId !== operationRef.current) return;
      refreshSnapshot();
      setFeedback({
        tone: "warn",
        message: t("notify.permissionRequestFailedDesc"),
      });
      toast.error(t("notify.permissionRequestFailed"));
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
        message: t("notify.permissionNotReady"),
      });
      return;
    }

    const body =
      privacyMaskActive || !excerptEnabled
        ? t("notify.testBodyMasked")
        : t("notify.testBody");

    const outcome = dispatchSystemNotification({
      title: t("notify.testTitle"),
      body,
      tag: `chisabot-test-notification-${Date.now()}`,
      onClick: (notice) => {
        try {
          window.focus();
        } catch {
          // 忽略无焦点权限环境
        }
        void pcBridge()
          ?.focusWindow?.()
          .catch(() => undefined);
        notice.close?.();
      },
    });
    if (outcome.sent) {
      setFeedback({
        tone: "ok",
        message: t("notify.testTriggered"),
      });
      toast.success(t("notify.testSent"));
    } else {
      setFeedback({
        tone: "warn",
        message: t("notify.testPopupFailed"),
      });
      toast.error(t("notify.testFailed"));
    }
  };

  const handleFrequencyChange = (next: NotificationFrequency) => {
    if (next === frequency) return;
    savePreferences.mutate(
      { notificationFrequency: next },
      {
        onSuccess: () => toast.success(t("notify.freqSaved")),
        onError: (error: Error) =>
          toast.fromError(error, {
            fallback: t("notify.freqSaveFailed"),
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
        onSuccess: () => toast.success(t("notify.soundSaved")),
        onError: (error: Error) =>
          toast.fromError(error, { fallback: t("notify.soundSaveFailed") }),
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
                {t("notify.testButton")}
              </Button>
            ) : null
          }
          switchLabel={t("notify.desktopSwitch")}
          testId="browser-notification-row"
          title={t("notify.desktopSwitch")}
        />

        <Separator />

        <SettingsRow
          badge={
            privacyMaskActive ? (
              <StatusPill
                data-testid="notification-excerpt-masked-pill"
                tone="warn"
              >
                {t("notify.excerptMasked")}
              </StatusPill>
            ) : undefined
          }
          checked={effectiveExcerptChecked}
          description={
            privacyMaskActive
              ? t("notify.excerptMaskedDesc")
              : excerptEnabled
                ? t("notify.excerptOnDesc")
                : t("notify.excerptOffDesc")
          }
          disabled={privacyMaskActive}
          kind="toggle"
          onCheckedChange={(next) => {
            setNotificationExcerptEnabled(next);
          }}
          settingItem="notifications.excerpt-preview"
          switchLabel={t("notify.excerptSwitch")}
          testId="notification-excerpt-row"
          title={t("notify.excerptSwitch")}
        />

        <Separator />

        <SettingsRow
          actions={
            <SettingsTabs
              ariaLabel={t("notify.freqAria")}
              disabled={savePreferences.isPending}
              items={NOTIFICATION_FREQUENCY_OPTIONS.map((option) => ({
                id: option.id,
                label: t(`notify.freq.${option.id}.label` as MessageKey),
                testId: `notify-freq-${option.id}`,
              }))}
              onChange={handleFrequencyChange}
              value={frequency}
            />
          }
          description={
            selectedFreqOption
              ? t(
                  `notify.freq.${selectedFreqOption.id}.description` as MessageKey,
                )
              : t("notify.freqFallbackDesc")
          }
          kind="control"
          title={t("notify.freqTitle")}
        />

        <Separator />

        <SettingsRow
          actions={
            <Button
              aria-label={t("notify.previewAria", {
                label: selectedSoundOption
                  ? t(
                      `notify.sound.${selectedSoundOption.id}.label` as MessageKey,
                    )
                  : t("notify.soundFallbackLabel"),
              })}
              disabled={sound === "none"}
              onClick={() => playNotificationSound(sound, { force: true })}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconPlayerPlay className="size-3.5" />
              {t("notify.preview")}
            </Button>
          }
          description={
            selectedSoundOption
              ? t(
                  `notify.sound.${selectedSoundOption.id}.description` as MessageKey,
                )
              : t("notify.soundFallbackDesc")
          }
          footer={
            <SettingsTabs
              ariaLabel={t("notify.soundAria")}
              disabled={savePreferences.isPending}
              items={NOTIFICATION_SOUND_OPTIONS.map((option) => ({
                id: option.id,
                label: t(`notify.sound.${option.id}.label` as MessageKey),
                testId: `notify-sound-${option.id}`,
              }))}
              onChange={handleSoundChange}
              value={sound}
            />
          }
          kind="control"
          title={t("notify.soundTitle")}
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
  const t = useT();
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
        toast.error(t("notify.barkInvalid"));
        return;
      }
      payload = {
        provider: "bark",
        ...(label ? { label } : {}),
        barkCurl: barkInput.trim(),
      };
    } else if (providerTab === "fcm") {
      if (!fcmProjectId.trim() || !fcmToken.trim() || !fcmAccessToken.trim()) {
        toast.error(t("notify.fcmInvalid"));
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
        toast.error(t("notify.unifiedPushInvalid"));
        return;
      }
      payload = {
        provider: "unifiedpush",
        ...(label ? { label } : {}),
        endpoint,
      };
    } else {
      if (!apnsTopic.trim() || !apnsToken.trim() || !apnsBearerToken.trim()) {
        toast.error(t("notify.apnsInvalid"));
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
        toast.success(t("notify.deviceAdded", { label: created.label }));
        resetAddDraft();
        setAddOpen(false);
      },
      onError: (error: Error) =>
        toast.fromError(error, {
          fallback: t("notify.deviceAddFailed"),
        }),
    });
  };

  const handleTestDevice = async (deviceId: string) => {
    setTestingId(deviceId);
    try {
      const outcome = await testPushDevice(deviceId);
      if (outcome.ok) {
        toast.success(t("notify.testPushSent"));
      } else {
        toast.error(
          outcome.error
            ? formatUserError(outcome.error, t("notify.testPushNotDelivered"))
            : t("notify.testPushNotDelivered"),
        );
        if (outcome.invalidTokenRemoved) {
          void queryClient.invalidateQueries({ queryKey: pushDevicesKeys.all });
        }
      }
    } catch (error) {
      toast.fromError(error, { fallback: t("notify.testPushFailed") });
    } finally {
      setTestingId(null);
    }
  };

  const handleRemoveDevice = async (device: PushDeviceView) => {
    const ok = await confirmDialog({
      title: t("notify.removeTitle", { label: device.label }),
      description: t("notify.removeDesc"),
      confirmLabel: t("notify.removeConfirm"),
      destructive: true,
    });
    if (!ok) return;
    deleteDevice.mutate(device.id, {
      onSuccess: () => toast.success(t("notify.deviceRemoved")),
      onError: (error: Error) =>
        toast.fromError(error, { fallback: t("notify.deviceRemoveFailed") }),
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
          {t("notify.addDevice")}
        </Button>
      }
      description={t("notify.devicesSectionDesc")}
      settingItem="notifications.push-devices"
      title={t("notify.devicesSectionTitle")}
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
              {t("notify.openSettings")}
            </Button>
          }
          description={t("notify.androidDesc")}
          icon={IconBrandAndroid}
          kind="control"
          title={t("notify.androidTitle")}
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
              {t("common.retry")}
            </Button>
          }
          error={devicesQuery.error}
          fallbackDescription={t("notify.devicesLoadFailedDesc")}
          title={t("notify.devicesLoadFailedTitle")}
        />
      ) : devices.length === 0 ? (
        <PageEmpty>
          {t("notify.devicesEmpty")}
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
                      {t("notify.testPush")}
                    </Button>
                    <Button
                      aria-label={t("notify.removeDeviceAria", { label: device.label })}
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
        description={t("notify.addDialogDesc")}
        dirty={dialogDirty}
        footer={
          <>
            <Button
              disabled={registerDevice.isPending}
              onClick={() => setAddOpen(false)}
              type="button"
              variant="ghost"
            >
              {t("common.cancel")}
            </Button>
            <Button loading={registerDevice.isPending} type="submit">
              <IconPlus className="size-3.5" />
              {providerTab === "bark"
                ? t("notify.addBark")
                : providerTab === "fcm"
                  ? t("notify.addFcm")
                  : providerTab === "apns"
                    ? t("notify.addApns")
                    : t("notify.addUnifiedPush")}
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
        title={t("notify.addDialogTitle")}
      >
        <div className="space-y-4">
          <SettingsTabs
            ariaLabel={t("notify.providerTabsAria")}
            items={PUSH_PROVIDER_TABS}
            onChange={setProviderTab}
            value={providerTab}
          />

          <FieldGroup>
            <Field>
              <FieldLabel htmlFor={labelInputId}>
                {t("notify.deviceLabel")}
              </FieldLabel>
              <Input
                id={labelInputId}
                onChange={(event) => setDeviceLabel(event.target.value)}
                placeholder={t("notify.deviceLabelPlaceholder")}
                value={deviceLabel}
              />
            </Field>

            {providerTab === "bark" ? (
              <Field>
                <FieldLabel htmlFor={barkInputId}>
                  {t("notify.barkLabel")}
                </FieldLabel>
                <Textarea
                  className="min-h-24 font-mono text-xs"
                  id={barkInputId}
                  onChange={(event) => setBarkInput(event.target.value)}
                  placeholder={t("notify.barkPlaceholder")}
                  value={barkInput}
                />
                <FieldDescription>
                  {t("notify.barkHint")}
                </FieldDescription>
                {barkInput.trim() ? (
                  parsedBark ? (
                    <p className="text-success text-[13px]">
                      {t("notify.barkRecognized", {
                        server: parsedBark.serverUrl,
                        key: maskKeyPreview(parsedBark.deviceKey),
                      })}
                    </p>
                  ) : (
                    <p className="text-destructive text-xs">
                      {t("notify.barkUnrecognized")}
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
                    {t("notify.fcmTokenLabel")}
                  </FieldLabel>
                  <Input
                    id={fcmTokenInputId}
                    onChange={(event) => setFcmToken(event.target.value)}
                    placeholder={t("notify.fcmTokenPlaceholder")}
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
                    placeholder={t("notify.fcmAccessPlaceholder")}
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
                    {t("notify.apnsTokenLabel")}
                  </FieldLabel>
                  <Input
                    id={apnsTokenInputId}
                    onChange={(event) => setApnsToken(event.target.value)}
                    placeholder={t("notify.apnsTokenPlaceholder")}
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
                    placeholder={t("notify.apnsBearerPlaceholder")}
                    value={apnsBearerToken}
                  />
                </Field>
                <Field>
                  <FieldLabel>{t("notify.apnsEnvLabel")}</FieldLabel>
                  <SettingsTabs
                    ariaLabel={t("notify.apnsEnvAria")}
                    items={APNS_ENV_TABS.map((item) => ({
                      id: item.id,
                      label: t(item.labelKey),
                    }))}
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
                    {t("notify.unifiedPushHint")}
                  </FieldDescription>
                </Field>
                {configQuery.data && !configQuery.data.unifiedPushEnabled ? (
                  <p className="text-destructive text-xs">
                    {t("notify.unifiedPushDisabled")}
                  </p>
                ) : null}
                <p className="text-muted-foreground text-xs">
                  {t("notify.unifiedPushNote")}
                </p>
              </>
            )}
          </FieldGroup>
        </div>
      </SettingsDialog>
    </PageSection>
  );
}
