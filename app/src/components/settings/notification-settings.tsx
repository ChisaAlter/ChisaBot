import {
  IconBell,
  IconBellRinging,
  IconDeviceMobile,
  IconPlayerPlay,
  IconPlus,
  IconSend,
  IconTrash,
  IconVolume,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useId, useState } from "react";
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
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import {
  deletePushDeviceMutationOptions,
  notificationPreferencesFrom,
  parseBarkInput,
  pushDevicesKeys,
  pushDevicesQueryOptions,
  type RegisterPushDevicePayload,
  registerPushDeviceMutationOptions,
  saveNotificationPreferencesMutationOptions,
  testPushDevice,
} from "@/lib/notifications/api";
import { playNotificationSound } from "@/lib/notifications/sounds";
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

function readBrowserNotificationPermission():
  | NotificationPermission
  | "unsupported" {
  if (typeof window === "undefined" || typeof Notification === "undefined") {
    return "unsupported";
  }
  return Notification.permission;
}

function maskKeyPreview(key: string): string {
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

const PUSH_PROVIDER_TABS: readonly { id: PushProvider; label: string }[] = [
  { id: "bark", label: "Bark" },
  { id: "fcm", label: "FCM" },
  { id: "apns", label: "APNs" },
];

const APNS_ENV_TABS: readonly {
  id: "production" | "development";
  label: string;
}[] = [
  { id: "production", label: "生产环境" },
  { id: "development", label: "沙盒环境" },
];

/**
 * 设置 → 通知与 Webhook → 通知偏好：
 * - 系统通知权限与通知频率（`SettingsTabs` 分段切换）
 * - 5 种跨平台 WebAudio 提示音选择与试听
 */
export function NotificationPreferencesSection() {
  const queryClient = useQueryClient();
  const preferences = useUserPreferences();
  const { frequency, sound } = notificationPreferencesFrom(preferences.data);
  const savePreferences = useMutation(
    saveNotificationPreferencesMutationOptions(queryClient, preferences.userId),
  );

  const [permission, setPermission] = useState(
    readBrowserNotificationPermission,
  );

  const handleFrequencyChange = (next: NotificationFrequency) => {
    if (next === frequency) return;
    savePreferences.mutate(
      { notificationFrequency: next },
      {
        onSuccess: () => toast.success("通知频率已保存"),
        onError: (error: Error) =>
          toast.fromError(error, { fallback: "保存通知频率失败，请稍后重试。" }),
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

  const handleRequestPermission = async () => {
    if (typeof Notification === "undefined") return;
    try {
      const next = await Notification.requestPermission();
      setPermission(next);
      if (next === "granted") {
        toast.success("已开启桌面系统通知");
      } else if (next === "denied") {
        toast.error("浏览器已拦截通知权限，请在浏览器站点设置中重新允许。");
      }
    } catch {
      toast.error("无法请求浏览器通知权限");
    }
  };

  const selectedFreqOption = NOTIFICATION_FREQUENCY_OPTIONS.find(
    (item) => item.id === frequency,
  );
  const selectedSoundOption = NOTIFICATION_SOUND_OPTIONS.find(
    (item) => item.id === sound,
  );

  return (
    <PageSection
      description={
        "AI 回复完成或等待审批时自动提醒。正在查看的当前会话会自动抑制重复弹窗，不吞其他机器人的通知。"
      }
      settingItem="notifications.preferences general.notifications"
      title={"通知偏好"}
    >
      <PageRows>
        <SettingsRow
          actions={
            permission === "granted" ? (
              <StatusPill dot tone="ok">
                {"已开启"}
              </StatusPill>
            ) : permission === "denied" ? (
              <StatusPill tone="warn">{"已禁用"}</StatusPill>
            ) : permission === "unsupported" ? (
              <StatusPill tone="neutral">{"不支持"}</StatusPill>
            ) : (
              <Button
                onClick={() => void handleRequestPermission()}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconBellRinging className="size-3.5" />
                {"开启通知"}
              </Button>
            )
          }
          description={
            permission === "granted"
              ? "已允许发送浏览器 / 桌面通知，点击通知将直接聚焦并跳转到对应会话。"
              : permission === "denied"
                ? "浏览器已禁止通知权限，请在浏览器地址栏站点权限中手动开启。"
                : permission === "unsupported"
                  ? "当前运行环境不支持浏览器 Notification API，将自动回落为站内轻提示。"
                  : "开启后，即使切到其他应用或标签页，AI 回复完成时也会收到系统提醒。"
          }
          icon={IconBellRinging}
          kind="control"
          title={"系统弹窗通知"}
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
          icon={IconBell}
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
          icon={IconVolume}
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
  const registerDevice = useMutation(
    registerPushDeviceMutationOptions(queryClient),
  );
  const deleteDevice = useMutation(
    deletePushDeviceMutationOptions(queryClient),
  );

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

  const labelInputId = useId();
  const barkInputId = useId();
  const fcmProjectInputId = useId();
  const fcmTokenInputId = useId();
  const fcmAccessInputId = useId();
  const apnsTopicInputId = useId();
  const apnsTokenInputId = useId();
  const apnsBearerInputId = useId();

  const parsedBark = barkInput.trim() ? parseBarkInput(barkInput) : null;

  const dialogDirty = Boolean(
    deviceLabel.trim() ||
      barkInput.trim() ||
      fcmProjectId.trim() ||
      fcmToken.trim() ||
      fcmAccessToken.trim() ||
      apnsToken.trim() ||
      apnsBearerToken.trim(),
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
        toast.fromError(error, { fallback: "添加推送设备失败，请检查后重试。" }),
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
        "离开电脑时把 AI 回复、任务完成与审批提醒推送到手机（支持 Bark、FCM、APNs，凭据使用 AES-256-GCM 加密保存）。"
      }
      settingItem="notifications.push-devices"
      title={"移动端推送设备"}
    >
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
                  : "添加 APNs 设备"}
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
                    <p className="text-emerald-600 text-xs dark:text-emerald-400">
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
            ) : (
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
            )}
          </FieldGroup>
        </div>
      </SettingsDialog>
    </PageSection>
  );
}

/** 兼容聚合导出：同时渲染通知偏好与移动端推送设备。 */
export function NotificationSettingsSection() {
  return (
    <>
      <NotificationPreferencesSection />
      <PushDevicesSection />
    </>
  );
}
