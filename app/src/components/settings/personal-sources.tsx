import {
  IconBellRinging,
  IconBolt,
  IconCalendarEvent,
  IconCopy,
  IconMail,
  IconMessageReply,
  IconPlugConnectedX,
  IconRefresh,
  IconSparkles,
  IconSun,
} from "@tabler/icons-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useEffect, useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import { useWindowEvent } from "@/hooks";
import { sendPromptToChat } from "@/lib/chat/quote-event";
import { writeClipboard } from "@/lib/clipboard";
import { formatUserError } from "@/lib/user-error";
import {
  type EmailConnectionInput,
  type EmailConnectionView,
  IMAP_PRESETS,
  type PersonalSourcesStatusView,
  SMTP_PRESETS,
} from "../../../../shared/personal-sources";

const LazyBotBubbles = lazy(() =>
  import("@/components/chat/bot-bubbles").then((m) => ({
    default: m.BotBubbles,
  })),
);

import {
  SecretInput,
  SettingsDialog,
  StatusPill,
} from "@/components/settings/settings-primitives";
import {
  useAsyncAction,
  useMutationFeedback,
} from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { confirmDialog } from "@/components/ui/confirm";
import { Field, FieldDescription, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@/components/ui/item";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { ErrorCard } from "@/components/ui/skyglass";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { type MessageKey, t, useT } from "@/lib/i18n";
import { agoText } from "@/lib/im";
import { useRetainedValue } from "@/lib/motion";
import {
  bindNotifyWebhookMutationOptions,
  connectCalendarMutationOptions,
  connectEmailMutationOptions,
  disconnectCalendarMutationOptions,
  disconnectEmailMutationOptions,
  disconnectNotifyWebhookMutationOptions,
  generateMorningBrief,
  rotateInboundTokenMutationOptions,
  runCheckUpdates,
  saveWeatherCity,
  sendTestNotification,
  simulateInboundEvent,
} from "@/lib/personal-sources/mutations";
import {
  personalSourcesKeys,
  personalSourcesStatusQueryOptions,
} from "@/lib/personal-sources/queries";

export { personalSourcesKeys };

export function PersonalSourcesSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const status = useQuery(personalSourcesStatusQueryOptions());

  const [calOpen, setCalOpen] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [briefMarkdown, setBriefMarkdown] = useState<string | null>(null);
  const retainedBriefMarkdown = useRetainedValue(briefMarkdown);
  const [briefModalTitle, setBriefModalTitle] = useState(() =>
    t("personalSources.briefPreviewTitle"),
  );
  const [cityInput, setCityInput] = useState("");
  const serverCity = status.data?.weatherCity;
  const [prevServerCity, setPrevServerCity] = useState<string | undefined>(undefined);
  if (serverCity !== prevServerCity) {
    setPrevServerCity(serverCity);
    if (serverCity) setCityInput(serverCity);
  }

  useWindowEvent("chisabot-quote", briefMarkdown ? () => setBriefMarkdown(null) : null);

  const generateBrief = useAsyncAction(
    async () => {
      const city =
        cityInput.trim() || status.data?.weatherCity || t("personalSources.defaultCity");
      if (city !== status.data?.weatherCity) {
        await saveWeatherCity(city);
        await queryClient.invalidateQueries({
          queryKey: personalSourcesKeys.all,
        });
      }
      const markdown = await generateMorningBrief(city);
      setBriefModalTitle(t("personalSources.briefPreviewTitle"));
      setBriefMarkdown(markdown);
    },
    {
      errorToast: (err) =>
        formatUserError(err, t("personalSources.briefGenerateFailed")),
    },
  );

  const checkUpdates = useAsyncAction(
    async () => {
      const markdown = await runCheckUpdates();
      setBriefModalTitle(t("personalSources.checkUpdatesTitle"));
      setBriefMarkdown(markdown);
      await queryClient.invalidateQueries({
        queryKey: personalSourcesKeys.all,
      });
    },
    {
      errorToast: (err) =>
        formatUserError(err, t("personalSources.checkUpdatesFailed")),
    },
  );

  const disconnectCalendarMutation = useMutation(
    disconnectCalendarMutationOptions(queryClient),
  );
  const disconnectCalendarAction = useAsyncAction(
    async () => {
      await disconnectCalendarMutation.mutateAsync();
      toast.success(t("personalSources.calendarDisconnected"));
    },
    {
      errorToast: (err) =>
        t("personalSources.calendarDisconnectFailed", {
          error: formatUserError(err, t("personalSources.retryLater")),
        }),
    },
  );
  const disconnectEmailMutation = useMutation(
    disconnectEmailMutationOptions(queryClient),
  );
  const disconnectEmailAction = useAsyncAction(
    async () => {
      await disconnectEmailMutation.mutateAsync();
      toast.success(t("personalSources.emailDisconnected"));
    },
    {
      errorToast: (err) =>
        t("personalSources.emailDisconnectFailed", {
          error: formatUserError(err, t("personalSources.retryLater")),
        }),
    },
  );

  async function disconnectCalendar() {
    const ok = await confirmDialog({
      title: t("personalSources.disconnectCalendarTitle"),
      description: t("personalSources.disconnectCalendarDesc"),
      confirmLabel: t("personalSources.disconnect"),
      destructive: true,
    });
    if (!ok) return;
    await disconnectCalendarAction.run();
  }

  async function disconnectEmail() {
    const ok = await confirmDialog({
      title: t("personalSources.disconnectEmailTitle"),
      description: t("personalSources.disconnectEmailDesc"),
      confirmLabel: t("personalSources.disconnect"),
      destructive: true,
    });
    if (!ok) return;
    await disconnectEmailAction.run();
  }

  const cal = status.data?.calendar ?? null;
  const mail = status.data?.email ?? null;

  return (
    <PageSection
      description={t("personalSources.sectionDesc")}
      settingItem="connected-accounts.personal-calendar connected-accounts.personal-email connected-accounts.morning-brief"
      title={t("personalSources.sectionTitle")}
    >
      <CalendarConnectDialog onOpenChange={setCalOpen} open={calOpen} />
      <EmailConnectDialog
        key={mail?.connectedAt ?? "new-email"}
        connection={mail}
        onOpenChange={setMailOpen}
        open={mailOpen}
      />
      <SettingsDialog
        className="max-w-2xl"
        description={t("personalSources.briefDialogDesc")}
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              data-testid="brief-dialog-send-chat-btn"
              onClick={() => {
                setBriefMarkdown(null);
                sendPromptToChat(
                  navigate,
                  t("personalSources.briefSendPrompt"),
                );
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconMessageReply className="size-3.5" />
              {t("personalSources.bringToChat")}
            </Button>
            <Button
              onClick={() => setBriefMarkdown(null)}
              type="button"
              variant="outline"
            >
              {t("personalSources.close")}
            </Button>
          </div>
        }
        onOpenChange={(open) => {
          if (!open) setBriefMarkdown(null);
        }}
        open={Boolean(briefMarkdown)}
        testId="morning-brief-preview-dialog"
        title={briefModalTitle}
      >
        {retainedBriefMarkdown ? (
          <Suspense
            fallback={
              <div className="text-sm text-muted-foreground">
                {retainedBriefMarkdown}
              </div>
            }
          >
            <LazyBotBubbles text={retainedBriefMarkdown} />
          </Suspense>
        ) : null}
      </SettingsDialog>

      {status.isPending ? (
        <PageSkeleton rows={2} />
      ) : status.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void status.refetch()}
              size="sm"
              variant="outline"
            >
              {t("personalSources.reload")}
            </Button>
          }
          error={status.error}
          fallbackDescription={t("personalSources.statusLoadFailedDesc")}
          title={t("personalSources.statusLoadFailedTitle")}
        />
      ) : (
        <div
          className="flex flex-col gap-3"
          data-testid="personal-sources-section"
        >
          <PageRows>
            {/* 日历只读接入 */}
            <Item data-testid="personal-calendar-card" size="sm">
              <ItemMedia variant="icon">
                <IconCalendarEvent className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle className="flex flex-wrap items-center gap-2">
                  <span>{cal ? cal.label : t("personalSources.personalCalendar")}</span>
                  {cal ? (
                    <>
                      <StatusPill dot tone="ok">
                        {t("personalSources.connectedReadOnly")}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {t("personalSources.eventCount", { count: cal.eventCount })}
                      </StatusPill>
                      <StatusPill tone="neutral">{cal.urlHint}</StatusPill>
                    </>
                  ) : null}
                </ItemTitle>
                <ItemDescription>
                  {cal
                    ? t("personalSources.calendarSynced", {
                        ago: agoText(cal.checkedAt) ?? "",
                        timeZone: cal.timeZone || "Asia/Shanghai",
                      })
                    : t("personalSources.calendarNotConnected")}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="shrink-0">
                <Button
                  data-testid="connect-calendar-btn"
                  disabled={disconnectCalendarAction.state === "pending"}
                  onClick={() => setCalOpen(true)}
                  size="sm"
                  variant={cal ? "outline" : "default"}
                >
                  {cal ? t("personalSources.changeCalendar") : t("personalSources.connectCalendar")}
                </Button>
                {cal ? (
                  <Button
                    aria-label={t("personalSources.disconnectCalendarAria")}
                    feedback={{
                      pending: t("personalSources.disconnecting"),
                      success: t("personalSources.disconnected"),
                      error: t("personalSources.disconnectFailed"),
                    }}
                    onClick={() => void disconnectCalendar()}
                    size="icon-sm"
                    state={disconnectCalendarAction.state}
                    variant="ghost"
                  >
                    <IconPlugConnectedX className="size-4" />
                  </Button>
                ) : null}
              </ItemActions>
            </Item>

            <Separator />

            {/* 邮箱 IMAP 收信 + SMTP 审批发信 */}
            <Item data-testid="personal-email-card" size="sm">
              <ItemMedia variant="icon">
                <IconMail className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle className="flex flex-wrap items-center gap-2">
                  <span>
                    {mail ? mail.email : t("personalSources.emailTitle")}
                  </span>
                  {mail ? (
                    <>
                      <StatusPill dot tone="ok">
                        {t("personalSources.inboxVerified")}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {t("personalSources.unreadCount", {
                          count: mail.unreadCount,
                        })}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {`${mail.imapHost}:${mail.imapPort}`}
                      </StatusPill>
                      <StatusPill tone={mail.smtpCheckedAt ? "ok" : "neutral"}>
                        {mail.smtpCheckedAt
                          ? t("personalSources.smtpVerified")
                          : t("personalSources.smtpUnverified")}
                      </StatusPill>
                    </>
                  ) : null}
                </ItemTitle>
                <ItemDescription>
                  {mail
                    ? t("personalSources.emailChecked", {
                        ago: agoText(mail.checkedAt) ?? "",
                        smtp: mail.smtpCheckedAt
                          ? t("personalSources.smtpSuffix", {
                              host: mail.smtpHost ?? "",
                              port: mail.smtpPort ?? "",
                            })
                          : "",
                      })
                    : t("personalSources.emailNotConnected")}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="shrink-0">
                <Button
                  data-testid="connect-email-btn"
                  disabled={disconnectEmailAction.state === "pending"}
                  onClick={() => setMailOpen(true)}
                  size="sm"
                  variant={mail ? "outline" : "default"}
                >
                  {mail ? t("personalSources.configureEmail") : t("personalSources.connectEmail")}
                </Button>
                {mail ? (
                  <Button
                    aria-label={t("personalSources.disconnectInboxAria")}
                    feedback={{
                      pending: t("personalSources.disconnecting"),
                      success: t("personalSources.disconnected"),
                      error: t("personalSources.disconnectFailed"),
                    }}
                    onClick={() => void disconnectEmail()}
                    size="icon-sm"
                    state={disconnectEmailAction.state}
                    variant="ghost"
                  >
                    <IconPlugConnectedX className="size-4" />
                  </Button>
                ) : null}
              </ItemActions>
            </Item>
          </PageRows>

          <section
            className="px-1 py-2"
            aria-label={t("personalSources.recentDeliveriesAria")}
            data-testid="personal-deliveries"
          >
            <div className="mb-2 flex items-center justify-between gap-3">
              <h3 className="text-sm font-medium">{t("personalSources.recentDeliveries")}</h3>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void status.refetch()}
              >
                {t("personalSources.refreshRecords")}
              </Button>
            </div>
            {status.data?.deliveries?.length ? (
              <ul className="divide-y divide-border/60">
                {status.data.deliveries.map((item) => (
                  <li className="py-3 text-sm" key={item.id}>
                    <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                      <span className="min-w-0 break-words font-medium">
                        {item.title}
                      </span>
                      <span
                        className={
                          item.state === "outcome_unknown" ||
                          item.state === "failed"
                            ? "text-destructive"
                            : "text-muted-foreground"
                        }
                      >
                        {t(
                          `personalSources.delivery.${item.state}` as MessageKey,
                        )}
                      </span>
                    </div>
                    <p className="mt-1 break-words text-muted-foreground">
                      {item.target} · {agoText(item.createdAt)}
                    </p>
                    {item.error ? (
                      <p className="mt-1 break-words text-muted-foreground">
                        {item.error}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                {t("personalSources.noDeliveries")}
              </p>
            )}
          </section>
          {/* 每日晨报（Morning Brief）生成与城市设置 */}
          <PageRows>
            <Item data-testid="morning-brief-config-card" size="sm">
              <ItemMedia variant="icon">
                <IconSun className="size-4" />
              </ItemMedia>
              <ItemContent>
                <ItemTitle>{t("personalSources.morningBriefTitle")}</ItemTitle>
                <ItemDescription>
                  {t("personalSources.morningBriefDesc")}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="flex flex-wrap justify-end gap-2">
                <Input
                  aria-label={t("personalSources.cityAria")}
                  className="h-8 w-28 text-xs"
                  data-testid="morning-brief-city-input"
                  onChange={(e) => setCityInput(e.target.value)}
                  placeholder={t("personalSources.cityPlaceholder")}
                  value={cityInput}
                />
                <Button
                  data-testid="personal-check-updates-btn"
                  feedback={{
                    pending: t("personalSources.checkingUpdates"),
                    success: t("personalSources.checkedUpdates"),
                    error: t("personalSources.failed"),
                  }}
                  onClick={() => void checkUpdates.run()}
                  size="sm"
                  state={checkUpdates.state}
                  variant="outline"
                >
                  <IconBolt className="size-3.5 text-amber-500" />
                  {t("personalSources.checkUpdates")}
                </Button>
                <Button
                  data-testid="generate-morning-brief-btn"
                  feedback={{
                    pending: t("personalSources.generating"),
                    success: t("personalSources.generated"),
                    error: t("personalSources.failed"),
                  }}
                  onClick={() => void generateBrief.run()}
                  size="sm"
                  state={generateBrief.state}
                >
                  <IconSparkles className="mr-1 size-3.5" />
                  {t("personalSources.previewBrief")}
                </Button>
              </ItemActions>
            </Item>
          </PageRows>
        </div>
      )}
    </PageSection>
  );
}

/**
 * 设置 → 通知与 Webhook → 推送渠道 → 群机器人与随身推送：
 * 飞书 / 钉钉 / 企业微信 / Server酱 / 自定义 Webhook 随身推送通道（Bark 移动端已收口至上方「移动端推送设备」）。
 */
export function PersonalPushWebhookSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const status = useQuery(personalSourcesStatusQueryOptions());
  const [notifyOpen, setNotifyOpen] = useState(false);

  const disconnectNotifyMutation = useMutation(
    disconnectNotifyWebhookMutationOptions(queryClient),
  );
  const disconnectNotifyAction = useAsyncAction(
    async () => {
      await disconnectNotifyMutation.mutateAsync();
      toast.success(t("personalSources.notifyDisconnected"));
    },
    {
      errorToast: (err) =>
        t("personalSources.notifyDisconnectFailed", {
          error: formatUserError(err, t("personalSources.retryLater")),
        }),
    },
  );

  async function disconnectNotifyWebhook() {
    const ok = await confirmDialog({
      title: t("personalSources.disconnectNotifyTitle"),
      description: t("personalSources.disconnectNotifyDesc"),
      confirmLabel: t("personalSources.disconnect"),
      destructive: true,
    });
    if (!ok) return;
    await disconnectNotifyAction.run();
  }

  const testNotify = useAsyncAction(
    async () => {
      try {
        await sendTestNotification(crypto.randomUUID());
      } finally {
        await queryClient.invalidateQueries({
          queryKey: personalSourcesKeys.all,
        });
      }
      toast.success(t("personalSources.notifyTestAccepted"));
    },
    {
      errorToast: (err) =>
        formatUserError(err, t("personalSources.notifyTestFailed")),
    },
  );

  const notifyWh = status.data?.notifyWebhook ?? null;

  return (
    <PageSection
      action={
        <Button
          data-testid="connect-notify-webhook-btn"
          disabled={disconnectNotifyAction.state === "pending"}
          onClick={() => setNotifyOpen(true)}
          size="sm"
          type="button"
          variant={notifyWh ? "default" : "default"}
        >
          {t("personalSources.bindNotify")}
        </Button>
      }
      description={t("personalSources.notifySectionDesc")}
      settingItem="notifications.push-webhooks connected-accounts.notify-webhook"
      title={t("personalSources.notifySectionTitle")}
    >
      <NotifyWebhookDialog onOpenChange={setNotifyOpen} open={notifyOpen} />
      {status.isPending ? (
        <PageSkeleton rows={1} />
      ) : status.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void status.refetch()}
              size="sm"
              variant="outline"
            >
              {t("common.retry")}
            </Button>
          }
          error={status.error}
          fallbackDescription={t("personalSources.notifyLoadFailedDesc")}
          title={t("personalSources.notifyLoadFailedTitle")}
        />
      ) : notifyWh ? (
        <PageRows>
          <Item data-testid="personal-webhook-card" size="sm">
            <ItemMedia variant="icon">
              <IconBellRinging className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle className="flex flex-wrap items-center gap-2">
                <span>{notifyWh.label}</span>
                <StatusPill dot tone="ok">
                  {t("personalSources.bound")}
                </StatusPill>
                <StatusPill tone="neutral">{notifyWh.urlHint}</StatusPill>
              </ItemTitle>
              <ItemDescription>
                {t("personalSources.autoPushDesc")}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="flex flex-wrap justify-end gap-2">
              <Button
                data-testid="test-notify-webhook-btn"
                disabled={disconnectNotifyAction.state === "pending"}
                feedback={{
                  pending: t("personalSources.pushing"),
                  success: t("personalSources.pushed"),
                  error: t("personalSources.failed"),
                }}
                onClick={() => void testNotify.run()}
                size="sm"
                state={testNotify.state}
                variant="outline"
              >
                {t("personalSources.testPush")}
              </Button>
              <Button
                disabled={disconnectNotifyAction.state === "pending"}
                onClick={() => setNotifyOpen(true)}
                size="sm"
                type="button"
                variant="outline"
              >
                {t("personalSources.changePush")}
              </Button>
              <Button
                aria-label={t("personalSources.disconnectNotifyAria")}
                feedback={{
                  pending: t("personalSources.disconnecting"),
                  success: t("personalSources.disconnected"),
                  error: t("personalSources.disconnectFailed"),
                }}
                onClick={() => void disconnectNotifyWebhook()}
                size="icon-sm"
                state={disconnectNotifyAction.state}
                variant="ghost"
              >
                <IconPlugConnectedX className="size-4" />
              </Button>
            </ItemActions>
          </Item>
        </PageRows>
      ) : (
        <PageEmpty>
          {t("personalSources.notifyEmpty")}
        </PageEmpty>
      )}
    </PageSection>
  );
}

/**
 * 设置 → 通知与 Webhook → 入站 Webhook → 个人入站事件触发器：
 * 供个人快捷外部脚本/服务向 ChisaBot 投递入站事件（无需签名规则配置）。
 */
export function PersonalInboundTriggerSection() {
  const t = useT();
  const queryClient = useQueryClient();
  const status = useQuery(personalSourcesStatusQueryOptions());

  const simulateInboundWebhook = useAsyncAction(
    async () => {
      const path = status.data?.inboundWebhook?.path;
      if (!path) throw new Error(t("personalSources.inboundNotReady"));
      await simulateInboundEvent(path);
      await queryClient.invalidateQueries({
        queryKey: personalSourcesKeys.all,
      });
      toast.success(t("personalSources.inboundSimulated"));
    },
    {
      errorToast: (err) =>
        formatUserError(err, t("personalSources.inboundSimulateFailed")),
    },
  );

  const rotateInboundTokenMutation = useMutation(
    rotateInboundTokenMutationOptions(queryClient),
  );
  const rotateInboundToken = useAsyncAction(
    async () => {
      await rotateInboundTokenMutation.mutateAsync();
      toast.success(t("personalSources.inboundRotated"));
    },
    {
      errorToast: (err) =>
        formatUserError(err, t("personalSources.inboundRotateFailed")),
    },
  );

  const inboundWh = status.data?.inboundWebhook ?? null;

  return (
    <PageSection
      description={t("personalSources.inboundSectionDesc")}
      settingItem="notifications.personal-inbound"
      title={t("personalSources.inboundSectionTitle")}
    >
      {status.isPending ? (
        <PageSkeleton rows={1} />
      ) : status.isError ? (
        <ErrorCard
          action={
            <Button
              className="mt-2"
              onClick={() => void status.refetch()}
              size="sm"
              variant="outline"
            >
              {t("common.retry")}
            </Button>
          }
          error={status.error}
          fallbackDescription={t("personalSources.inboundLoadFailedDesc")}
          title={t("personalSources.inboundLoadFailedTitle")}
        />
      ) : inboundWh ? (
        <PageRows>
          <Item data-testid="personal-inbound-card" size="sm">
            <ItemMedia variant="icon">
              <IconBolt className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{t("personalSources.inboundAddressTitle")}</ItemTitle>
              <ItemDescription>
                {inboundWh.lastSummary
                  ? t("personalSources.inboundLastSummary", {
                      summary: inboundWh.lastSummary,
                    })
                  : t("personalSources.inboundAddressDesc")}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="flex flex-wrap justify-end gap-2">
              <Button
                data-testid="copy-inbound-webhook-btn"
                onClick={() => {
                  const fullUrl = `${window.location.origin}${inboundWh.path}`;
                  void writeClipboard(fullUrl).catch(() => {});
                  toast.success(t("personalSources.inboundCopied"));
                }}
                size="sm"
                variant="outline"
              >
                <IconCopy className="mr-1 size-3.5" />
                {t("personalSources.copyInbound")}
              </Button>
              <Button
                data-testid="test-inbound-webhook-btn"
                feedback={{
                  pending: t("personalSources.triggering"),
                  success: t("personalSources.triggered"),
                  error: t("personalSources.failed"),
                }}
                onClick={() => void simulateInboundWebhook.run()}
                size="sm"
                state={simulateInboundWebhook.state}
                title={t("personalSources.simulateTitle")}
                variant="outline"
              >
                <IconBolt className="mr-1 size-3.5 text-amber-500" />
                {t("personalSources.simulateInbound")}
              </Button>
              <Button
                aria-label={t("personalSources.resetInboundAria")}
                data-testid="rotate-inbound-webhook-btn"
                onClick={() => void rotateInboundToken.run()}
                size="icon-sm"
                title={t("personalSources.resetInboundAria")}
                variant="ghost"
              >
                <IconRefresh className="size-3.5" />
              </Button>
            </ItemActions>
          </Item>
        </PageRows>
      ) : (
        <PageEmpty>{t("personalSources.inboundNotInitialized")}</PageEmpty>
      )}
    </PageSection>
  );
}

export type PersonalSourceKind = "calendar" | "email" | "notify";

/** 构造对话内连接/更新个人数据源成功后的续聊文案（只含公开名称或邮箱，绝不携带密码、ICS 或 Webhook 链接）。 */
export function formatPersonalSourceConnectedPrompt(
  kind: PersonalSourceKind,
  status: PersonalSourcesStatusView,
  replacing: boolean,
): string {
  const paren = (value?: string) =>
    value ? t("personalSources.labelParen", { label: value }) : "";
  if (kind === "calendar") {
    const label = status.calendar?.label?.trim();
    return t(
      replacing
        ? "personalSources.connectedPrompt.calendarReplacing"
        : "personalSources.connectedPrompt.calendar",
      { label: paren(label) },
    );
  }
  if (kind === "email") {
    const email = status.email?.email?.trim();
    return t(
      replacing
        ? "personalSources.connectedPrompt.emailReplacing"
        : "personalSources.connectedPrompt.email",
      { label: paren(email) },
    );
  }
  const label = status.notifyWebhook?.label?.trim();
  return t(
    replacing
      ? "personalSources.connectedPrompt.notifyReplacing"
      : "personalSources.connectedPrompt.notify",
    { label: paren(label) },
  );
}

export function CalendarConnectDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (next: PersonalSourcesStatusView) => void;
}) {
  const t = useT();
  const defaultTimeZone = () =>
    Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const [label, setLabel] = useState(() =>
    t("personalSources.defaultCalendarLabel"),
  );
  const [icsUrl, setIcsUrl] = useState("");
  const [icsText, setIcsText] = useState("");
  const [timeZone, setTimeZone] = useState(defaultTimeZone);

  const queryClient = useQueryClient();
  const save = useMutation(connectCalendarMutationOptions(queryClient));
  const { reset: resetSave } = save;
  const saveState = useMutationFeedback(save);

  useEffect(() => {
    if (!open) {
      setLabel(t("personalSources.defaultCalendarLabel"));
      setIcsUrl("");
      setIcsText("");
      setTimeZone(
        Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      );
      resetSave();
    }
  }, [open, resetSave, t]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLabel(t("personalSources.defaultCalendarLabel"));
      setIcsUrl("");
      setIcsText("");
      setTimeZone(defaultTimeZone());
      resetSave();
    }
    onOpenChange(next);
  };

  const submit = () => {
    save.mutate(
      {
        label: label.trim() || t("personalSources.defaultCalendarName"),
        icsUrl: icsUrl.trim() || undefined,
        icsText: icsText.trim() || undefined,
        timeZone,
      },
      {
        onSuccess: (data) => {
          onSaved?.(data);
          toast.success(t("personalSources.calendarConnected"));
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, { fallback: t("personalSources.calendarConnectFailed") }),
      },
    );
  };

  const valid = Boolean(
    icsUrl.trim() || icsText.trim().includes("BEGIN:VCALENDAR"),
  );

  return (
    <SettingsDialog
      className="max-w-lg"
      description={t("personalSources.calendarDialogDesc")}
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
          <Button
            data-testid="calendar-save-btn"
            disabled={!valid}
            feedback={{
              pending: t("personalSources.verifying"),
              success: t("personalSources.connected"),
              error: t("personalSources.failed"),
            }}
            state={saveState}
            type="submit"
          >
            {t("personalSources.saveAndConnect")}
          </Button>
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && saveState !== "pending") submit();
      }}
      open={open}
      testId="calendar-connect-dialog"
      title={t("personalSources.calendarDialogTitle")}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="calendar-label-input">{t("personalSources.calendarNameLabel")}</FieldLabel>
          <Input
            data-testid="calendar-label-input"
            id="calendar-label-input"
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t("personalSources.calendarNamePlaceholder")}
            value={label}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="calendar-url-input">
            {t("personalSources.calendarUrlLabel")}
          </FieldLabel>
          <Input
            className="font-mono text-xs"
            data-testid="calendar-url-input"
            id="calendar-url-input"
            onChange={(e) => {
              const next = e.target.value;
              setIcsUrl(next);
              if (next) setIcsText("");
            }}
            placeholder={t("personalSources.calendarUrlPlaceholder")}
            value={icsUrl}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="calendar-timezone-input">
            {t("personalSources.calendarTimezoneLabel")}
          </FieldLabel>
          <Input
            data-testid="calendar-timezone-input"
            id="calendar-timezone-input"
            onChange={(e) => setTimeZone(e.target.value)}
            placeholder="Asia/Shanghai"
            value={timeZone}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="calendar-ics-textarea">
            {t("personalSources.calendarIcsLabel")}
          </FieldLabel>
          <Textarea
            className="min-h-[110px] font-mono text-xs"
            data-testid="calendar-ics-textarea"
            id="calendar-ics-textarea"
            onChange={(e) => {
              const next = e.target.value;
              setIcsText(next);
              if (next) setIcsUrl("");
            }}
            placeholder="BEGIN:VCALENDAR..."
            value={icsText}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

export function EmailConnectDialog({
  open,
  onOpenChange,
  onSaved,
  connection,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (next: PersonalSourcesStatusView) => void;
  connection: EmailConnectionView | null;
}) {
  const t = useT();
  const [email, setEmail] = useState(connection?.email ?? "");
  const [imapHost, setImapHost] = useState(connection?.imapHost ?? "");
  const [imapPort, setImapPort] = useState(String(connection?.imapPort ?? 993));
  const [password, setPassword] = useState("");
  const [configureSmtp, setConfigureSmtp] = useState(
    Boolean(connection?.smtpCheckedAt),
  );
  const [smtpHost, setSmtpHost] = useState(connection?.smtpHost ?? "");
  const [smtpPort, setSmtpPort] = useState(String(connection?.smtpPort ?? 465));
  const [smtpUser, setSmtpUser] = useState(connection?.smtpUser ?? "");
  const [smtpPassword, setSmtpPassword] = useState("");
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setEmail(connection?.email ?? "");
      setImapHost(connection?.imapHost ?? "");
      setImapPort(String(connection?.imapPort ?? 993));
      setPassword("");
      setConfigureSmtp(Boolean(connection?.smtpCheckedAt));
      setSmtpHost(connection?.smtpHost ?? "");
      setSmtpPort(String(connection?.smtpPort ?? 465));
      setSmtpUser(connection?.smtpUser ?? "");
      setSmtpPassword("");
    } else {
      setPassword("");
      setSmtpPassword("");
    }
  }

  function setSmtpPreset(domain: string) {
    const preset = SMTP_PRESETS[domain];
    if (!preset) return;
    setSmtpHost(preset.host);
    setSmtpPort(String(preset.port));
  }

  function handleEmailChange(val: string) {
    setEmail(val);
    const domain = val.split("@")[1]?.toLowerCase()?.trim();
    if (domain && IMAP_PRESETS[domain]) {
      setImapHost(IMAP_PRESETS[domain].host);
      setImapPort(String(IMAP_PRESETS[domain].port));
    }
    if (domain) setSmtpPreset(domain);
  }

  const queryClient = useQueryClient();
  const save = useMutation(connectEmailMutationOptions(queryClient));
  const { reset: resetSave } = save;
  const saveState = useMutationFeedback(save);

  useEffect(() => {
    if (!open) resetSave();
  }, [open, resetSave]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setPassword("");
      setSmtpPassword("");
      resetSave();
    }
    onOpenChange(next);
  };

  const submit = () => {
    save.mutate(
      {
        email: email.trim(),
        imapHost: imapHost.trim(),
        imapPort: Number(imapPort) || 993,
        password: password.trim(),
        ...(configureSmtp
          ? {
              smtp: {
                host: smtpHost.trim(),
                port: Number(smtpPort),
                ...(smtpUser.trim() ? { user: smtpUser.trim() } : {}),
                ...(smtpPassword ? { password: smtpPassword } : {}),
              },
            }
          : {}),
      } satisfies EmailConnectionInput,
      {
        onSuccess: (data) => {
          onSaved?.(data);
          toast.success(
            configureSmtp
              ? t("personalSources.emailConnectedSmtp")
              : t("personalSources.emailConnected"),
          );
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, { fallback: t("personalSources.emailConnectFailed") }),
      },
    );
  };

  const valid =
    email.includes("@") &&
    password.trim().length >= 4 &&
    imapHost.trim().length > 0 &&
    (!configureSmtp || smtpHost.trim().length > 0);

  return (
    <SettingsDialog
      className="max-w-lg"
      description={t("personalSources.emailDialogDesc")}
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
          <Button
            data-testid="email-save-btn"
            disabled={!valid}
            feedback={{
              pending: t("personalSources.verifying"),
              success: t("personalSources.connected"),
              error: t("personalSources.connectFailed"),
            }}
            state={saveState}
            type="submit"
          >
            {t("personalSources.verifyAndConnect")}
          </Button>
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && saveState !== "pending") submit();
      }}
      open={open}
      testId="email-connect-dialog"
      title={t("personalSources.emailDialogTitle")}
    >
      <FieldGroup>
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: "qq", label: t("personalSources.qqMail"), domain: "qq.com" },
            { key: "163", label: t("personalSources.mail163"), domain: "163.com" },
            { key: "gmail", label: "Gmail", domain: "gmail.com" },
            { key: "outlook", label: "Outlook", domain: "outlook.com" },
            { key: "icloud", label: "iCloud", domain: "icloud.com" },
          ].map((preset) => (
            <Button
              data-testid={`email-preset-${preset.key}`}
              key={preset.key}
              onClick={() => {
                const info = IMAP_PRESETS[preset.domain];
                if (info) {
                  setImapHost(info.host);
                  setImapPort(String(info.port));
                  setSmtpPreset(preset.domain);
                  if (!email.includes("@")) {
                    setEmail(`user@${preset.domain}`);
                  }
                }
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              {preset.label}
            </Button>
          ))}
        </div>
        <Field>
          <FieldLabel htmlFor="email-address-input">{t("personalSources.emailAddressLabel")}</FieldLabel>
          <Input
            data-testid="email-address-input"
            id="email-address-input"
            onChange={(e) => handleEmailChange(e.target.value)}
            placeholder="you@qq.com / you@gmail.com"
            value={email}
          />
        </Field>
        <div className="grid grid-cols-3 gap-2">
          <Field className="col-span-2">
            <FieldLabel htmlFor="email-host-input">
              {t("personalSources.imapServerLabel")}
            </FieldLabel>
            <Input
              className="font-mono text-xs"
              data-testid="email-host-input"
              id="email-host-input"
              onChange={(e) => setImapHost(e.target.value)}
              placeholder="imap.qq.com"
              value={imapHost}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="email-port-input">{t("personalSources.portLabel")}</FieldLabel>
            <Input
              className="font-mono text-xs"
              data-testid="email-port-input"
              id="email-port-input"
              onChange={(e) => setImapPort(e.target.value)}
              placeholder="993"
              value={imapPort}
            />
          </Field>
        </div>
        <Field>
          <FieldLabel htmlFor="email-password-input">
            {t("personalSources.appPasswordLabel")}
          </FieldLabel>
          <SecretInput
            className="font-mono"
            data-testid="email-password-input"
            id="email-password-input"
            onChange={(e) => setPassword(e.target.value)}
            placeholder="•••• •••• •••• ••••"
            value={password}
          />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={configureSmtp}
            data-testid="email-configure-smtp"
            onCheckedChange={(checked) => setConfigureSmtp(checked)}
          />
          {t("personalSources.configureSmtp")}
        </label>
        {configureSmtp ? (
          <FieldGroup>
            <FieldDescription>
              {t("personalSources.smtpVerifyNote")}
            </FieldDescription>
            <div className="grid grid-cols-[minmax(0,1fr)_10rem] gap-2">
              <Field>
                <FieldLabel htmlFor="email-smtp-host-input">
                  {t("personalSources.smtpHostLabel")}
                </FieldLabel>
                <Input
                  data-testid="email-smtp-host-input"
                  id="email-smtp-host-input"
                  onChange={(e) => setSmtpHost(e.target.value)}
                  placeholder="smtp.example.com"
                  value={smtpHost}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="email-smtp-port-input">{t("personalSources.portLabel")}</FieldLabel>
                <Select
                  onValueChange={(next) => {
                    if (next) setSmtpPort(next);
                  }}
                  value={smtpPort}
                >
                  <SelectTrigger
                    className="w-full"
                    data-testid="email-smtp-port-input"
                    id="email-smtp-port-input"
                  >
                    <SelectValue>
                      {smtpPort === "587" ? "587 · STARTTLS" : "465 · TLS"}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="465">465 · TLS</SelectItem>
                    <SelectItem value="587">587 · STARTTLS</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor="email-smtp-user-input">{t("personalSources.smtpUserLabel")}</FieldLabel>
              <Input
                autoComplete="username"
                data-testid="email-smtp-user-input"
                id="email-smtp-user-input"
                onChange={(e) => setSmtpUser(e.target.value)}
                placeholder={email || t("personalSources.smtpDefaultUserPlaceholder")}
                value={smtpUser}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="email-smtp-password-input">
                {t("personalSources.smtpPasswordLabel")}
              </FieldLabel>
              <SecretInput
                data-testid="email-smtp-password-input"
                id="email-smtp-password-input"
                onChange={(e) => setSmtpPassword(e.target.value)}
                placeholder={t("personalSources.smtpPasswordPlaceholder")}
                value={smtpPassword}
              />
            </Field>
          </FieldGroup>
        ) : (
          <FieldDescription>
            {t("personalSources.smtpOptionalNote")}
          </FieldDescription>
        )}
      </FieldGroup>
    </SettingsDialog>
  );
}

export function NotifyWebhookDialog({
  open,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (next: PersonalSourcesStatusView) => void;
}) {
  const t = useT();
  const [label, setLabel] = useState(() =>
    t("personalSources.defaultNotifyLabel"),
  );
  const [url, setUrl] = useState("");

  const queryClient = useQueryClient();
  const save = useMutation(bindNotifyWebhookMutationOptions(queryClient));
  const { reset: resetSave } = save;
  const saveState = useMutationFeedback(save);

  useEffect(() => {
    if (!open) {
      setLabel(t("personalSources.defaultNotifyLabel"));
      setUrl("");
      resetSave();
    }
  }, [open, resetSave, t]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLabel(t("personalSources.defaultNotifyLabel"));
      setUrl("");
      resetSave();
    }
    onOpenChange(next);
  };

  const submit = () => {
    save.mutate(
      {
        label: label.trim() || undefined,
        url: url.trim(),
      },
      {
        onSuccess: (data) => {
          onSaved?.(data);
          toast.success(t("personalSources.notifyBound"));
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, {
            fallback: t("personalSources.notifyBindFailed"),
          }),
      },
    );
  };

  const valid = Boolean(url.trim().startsWith("https://"));

  return (
    <SettingsDialog
      className="max-w-lg"
      description={t("personalSources.notifyDialogDesc")}
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {t("common.cancel")}
          </Button>
          <Button
            data-testid="notify-save-btn"
            disabled={!valid}
            feedback={{
              pending: t("personalSources.saving"),
              success: t("personalSources.bound"),
              error: t("personalSources.failed"),
            }}
            state={saveState}
            type="submit"
          >
            {t("personalSources.saveAndEnable")}
          </Button>
        </>
      }
      onOpenChange={handleOpenChange}
      onSubmit={(e) => {
        e.preventDefault();
        if (valid && saveState !== "pending") submit();
      }}
      open={open}
      testId="notify-webhook-dialog"
      title={t("personalSources.notifyDialogTitle")}
    >
      <FieldGroup>
        <FieldDescription>
          {t("personalSources.notifyAutoDetect")}
        </FieldDescription>
        <Field>
          <FieldLabel htmlFor="notify-label-input">{t("personalSources.notifyChannelLabel")}</FieldLabel>
          <Input
            data-testid="notify-label-input"
            id="notify-label-input"
            onChange={(e) => setLabel(e.target.value)}
            placeholder={t("personalSources.notifyLabelPlaceholder")}
            value={label}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="notify-url-input">{"Webhook URL"}</FieldLabel>
          <Input
            className="font-mono text-xs"
            data-testid="notify-url-input"
            id="notify-url-input"
            onChange={(e) => setUrl(e.target.value)}
            placeholder={t("personalSources.notifyUrlPlaceholder")}
            value={url}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}
