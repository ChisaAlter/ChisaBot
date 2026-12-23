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
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const status = useQuery(personalSourcesStatusQueryOptions());

  const [calOpen, setCalOpen] = useState(false);
  const [mailOpen, setMailOpen] = useState(false);
  const [briefMarkdown, setBriefMarkdown] = useState<string | null>(null);
  const retainedBriefMarkdown = useRetainedValue(briefMarkdown);
  const [briefModalTitle, setBriefModalTitle] = useState("每日晨报卡片预览");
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
      const city = cityInput.trim() || status.data?.weatherCity || "上海";
      if (city !== status.data?.weatherCity) {
        await saveWeatherCity(city);
        await queryClient.invalidateQueries({
          queryKey: personalSourcesKeys.all,
        });
      }
      const markdown = await generateMorningBrief(city);
      setBriefModalTitle("每日晨报卡片预览");
      setBriefMarkdown(markdown);
    },
    {
      errorToast: (err) =>
        formatUserError(err, "暂时无法生成今日晨报，请稍后重试。"),
    },
  );

  const checkUpdates = useAsyncAction(
    async () => {
      const markdown = await runCheckUpdates();
      setBriefModalTitle("⚡ 个人助理主动巡检动态");
      setBriefMarkdown(markdown);
      await queryClient.invalidateQueries({
        queryKey: personalSourcesKeys.all,
      });
    },
    {
      errorToast: (err) =>
        formatUserError(err, "暂时无法巡检今日动态，请稍后重试。"),
    },
  );

  const disconnectCalendarMutation = useMutation(
    disconnectCalendarMutationOptions(queryClient),
  );
  const disconnectCalendarAction = useAsyncAction(
    async () => {
      await disconnectCalendarMutation.mutateAsync();
      toast.success("已断开日历");
    },
    {
      errorToast: (err) =>
        `断开日历失败：${formatUserError(err, "请稍后重试。")}`,
    },
  );
  const disconnectEmailMutation = useMutation(
    disconnectEmailMutationOptions(queryClient),
  );
  const disconnectEmailAction = useAsyncAction(
    async () => {
      await disconnectEmailMutation.mutateAsync();
      toast.success("已断开收件箱");
    },
    {
      errorToast: (err) =>
        `断开收件箱失败：${formatUserError(err, "请稍后重试。")}`,
    },
  );

  async function disconnectCalendar() {
    const ok = await confirmDialog({
      title: "断开日历？",
      description:
        "将从服务器移除你的 ICS 日历订阅地址，机器人不再读取你的日程。",
      confirmLabel: "断开",
      destructive: true,
    });
    if (!ok) return;
    await disconnectCalendarAction.run();
  }

  async function disconnectEmail() {
    const ok = await confirmDialog({
      title: "断开收件箱？",
      description:
        "将从服务器永久删除加密保存的邮箱专用密码，机器人不再读取你的收件箱。",
      confirmLabel: "断开",
      destructive: true,
    });
    if (!ok) return;
    await disconnectEmailAction.run();
  }

  const cal = status.data?.calendar ?? null;
  const mail = status.data?.email ?? null;

  return (
    <PageSection
      description="连接只读日历（ICS/WebCal）、邮件头摘要与 SMTP 发信，以及每日晨报。通知推送与入站 Webhook 已统一迁至「通知与 Webhook」。"
      settingItem="connected-accounts.personal-calendar connected-accounts.personal-email connected-accounts.morning-brief"
      title="日程、收件箱与每日晨报"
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
        description={
          "在聊天中对机器人说「早安」或「巡检今日动态」，机器人也会自动调用对应工具生成这张结构化卡片。"
        }
        footer={
          <div className="flex w-full flex-wrap items-center justify-between gap-2">
            <Button
              data-testid="brief-dialog-send-chat-btn"
              onClick={() => {
                setBriefMarkdown(null);
                sendPromptToChat(
                  navigate,
                  "请根据刚才的晨报与动态巡检结果，帮我梳理今天最优先的 3 项行动计划",
                );
              }}
              size="sm"
              type="button"
              variant="outline"
            >
              <IconMessageReply className="size-3.5" />
              {"带入聊天继续追问"}
            </Button>
            <Button
              onClick={() => setBriefMarkdown(null)}
              type="button"
              variant="outline"
            >
              {"关闭"}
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
              {"重新读取"}
            </Button>
          }
          error={status.error}
          fallbackDescription="暂时无法读取连接状态，请稍后重试。"
          title="连接状态读取失败"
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
                  <span>{cal ? cal.label : "个人日历（ICS / WebCal 只读）"}</span>
                  {cal ? (
                    <>
                      <StatusPill dot tone="ok">
                        {"已连接（只读）"}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {`${cal.eventCount} 个日程事件`}
                      </StatusPill>
                      <StatusPill tone="neutral">{cal.urlHint}</StatusPill>
                    </>
                  ) : null}
                </ItemTitle>
                <ItemDescription>
                  {cal
                    ? `${agoText(cal.checkedAt)}同步 · ${cal.timeZone || "Asia/Shanghai"} · 聊天与晨报共用`
                    : "未连接 · 支持 Apple iCloud / Google / Outlook / 飞书日历的 ICS 订阅链接或直接粘贴 ICS"}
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
                  {cal ? "更换日历" : "连接日历"}
                </Button>
                {cal ? (
                  <Button
                    aria-label="断开日历"
                    feedback={{
                      pending: "断开中…",
                      success: "已断开",
                      error: "断开失败",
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
                    {mail
                      ? mail.email
                      : "电子邮箱（IMAP 收件箱 + SMTP 确认发信）"}
                  </span>
                  {mail ? (
                    <>
                      <StatusPill dot tone="ok">
                        {"收件箱已验证"}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {`未读 ${mail.unreadCount} 封`}
                      </StatusPill>
                      <StatusPill tone="neutral">
                        {`${mail.imapHost}:${mail.imapPort}`}
                      </StatusPill>
                      <StatusPill tone={mail.smtpCheckedAt ? "ok" : "neutral"}>
                        {mail.smtpCheckedAt
                          ? "SMTP 连接已验证"
                          : "SMTP 连接未验证"}
                      </StatusPill>
                    </>
                  ) : null}
                </ItemTitle>
                <ItemDescription>
                  {mail
                    ? `${agoText(mail.checkedAt)}检查过 · 读取标题、发件人与时间；发信按审批偏好确认${
                        mail.smtpCheckedAt
                          ? ` · 发信：${mail.smtpHost}:${mail.smtpPort}`
                          : ""
                      }`
                    : "未连接 · 用应用专用密码连接 QQ / 163 / Gmail / Outlook / iCloud（支持收件箱摘要与确认后发信）"}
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
                  {mail ? "配置邮箱" : "连接邮箱"}
                </Button>
                {mail ? (
                  <Button
                    aria-label="断开收件箱"
                    feedback={{
                      pending: "断开中…",
                      success: "已断开",
                      error: "断开失败",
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
            aria-label="最近发送记录"
            data-testid="personal-deliveries"
          >
            <div className="mb-2 flex items-center justify-between gap-3">
              <h3 className="text-sm font-medium">最近发送记录</h3>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => void status.refetch()}
              >
                刷新记录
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
                        {
                          {
                            queued: "等待发送",
                            sending: "正在发送",
                            sent: "平台已接受",
                            failed: "发送失败",
                            outcome_unknown: "结果待核对",
                            cancelled: "已取消",
                          }[item.state]
                        }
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
                还没有邮件或通知发送记录。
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
                <ItemTitle>{"每日晨报卡片 & 主动动态巡检（Morning Brief）"}</ItemTitle>
                <ItemDescription>
                  {"汇总实时天气、今日日历安排、重要未读邮件、定时任务与近期记忆，生成可交互的「每日晨报卡片」或「主动巡检动态」。"}
                </ItemDescription>
              </ItemContent>
              <ItemActions className="flex flex-wrap justify-end gap-2">
                <Input
                  aria-label="晨报天气城市"
                  className="h-8 w-28 text-xs"
                  data-testid="morning-brief-city-input"
                  onChange={(e) => setCityInput(e.target.value)}
                  placeholder="城市（如 上海）"
                  value={cityInput}
                />
                <Button
                  data-testid="personal-check-updates-btn"
                  feedback={{
                    pending: "巡检中…",
                    success: "已巡检",
                    error: "失败",
                  }}
                  onClick={() => void checkUpdates.run()}
                  size="sm"
                  state={checkUpdates.state}
                  variant="outline"
                >
                  <IconBolt className="size-3.5 text-amber-500" />
                  {"巡检动态"}
                </Button>
                <Button
                  data-testid="generate-morning-brief-btn"
                  feedback={{
                    pending: "生成中…",
                    success: "已生成",
                    error: "失败",
                  }}
                  onClick={() => void generateBrief.run()}
                  size="sm"
                  state={generateBrief.state}
                >
                  <IconSparkles className="mr-1 size-3.5" />
                  {"预览今日晨报"}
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
  const queryClient = useQueryClient();
  const status = useQuery(personalSourcesStatusQueryOptions());
  const [notifyOpen, setNotifyOpen] = useState(false);

  const disconnectNotifyMutation = useMutation(
    disconnectNotifyWebhookMutationOptions(queryClient),
  );
  const disconnectNotifyAction = useAsyncAction(
    async () => {
      await disconnectNotifyMutation.mutateAsync();
      toast.success("已断开随身通知推送");
    },
    {
      errorToast: (err) =>
        `断开通知推送失败：${formatUserError(err, "请稍后重试。")}`,
    },
  );

  async function disconnectNotifyWebhook() {
    const ok = await confirmDialog({
      title: "断开随身通知推送？",
      description: "将移除已绑定的通知推送地址。",
      confirmLabel: "断开",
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
      toast.success("通知平台已接受测试通知");
    },
    {
      errorToast: (err) =>
        formatUserError(err, "发送测试通知失败，请稍后重试。"),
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
          {"绑定通知推送"}
        </Button>
      }
      description="绑定飞书、钉钉、企业微信群机器人、Server酱或自定义 Webhook，自动推送任务完成、审批与定时摘要（Bark 手机推送建议直接添加至上方「移动端推送设备」）。"
      settingItem="notifications.push-webhooks connected-accounts.notify-webhook"
      title="群机器人与随身推送"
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
              {"重试"}
            </Button>
          }
          error={status.error}
          fallbackDescription="暂时无法读取通知推送状态，请稍后重试。"
          title="通知推送状态读取失败"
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
                  {"已绑定"}
                </StatusPill>
                <StatusPill tone="neutral">{notifyWh.urlHint}</StatusPill>
              </ItemTitle>
              <ItemDescription>
                {"自动推送任务完成、审批与定时摘要"}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="flex flex-wrap justify-end gap-2">
              <Button
                data-testid="test-notify-webhook-btn"
                disabled={disconnectNotifyAction.state === "pending"}
                feedback={{
                  pending: "推送中…",
                  success: "已推送",
                  error: "失败",
                }}
                onClick={() => void testNotify.run()}
                size="sm"
                state={testNotify.state}
                variant="outline"
              >
                {"测试推送"}
              </Button>
              <Button
                disabled={disconnectNotifyAction.state === "pending"}
                onClick={() => setNotifyOpen(true)}
                size="sm"
                type="button"
                variant="outline"
              >
                {"更换推送"}
              </Button>
              <Button
                aria-label="断开通知推送"
                feedback={{
                  pending: "断开中…",
                  success: "已断开",
                  error: "断开失败",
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
          {
            "尚未绑定群机器人或随身推送 Webhook。点击右上角「绑定通知推送」接入飞书、钉钉、企业微信、Server酱或自定义 Webhook。"
          }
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
  const queryClient = useQueryClient();
  const status = useQuery(personalSourcesStatusQueryOptions());

  const simulateInboundWebhook = useAsyncAction(
    async () => {
      const path = status.data?.inboundWebhook?.path;
      if (!path) throw new Error("入站事件接收地址尚未就绪");
      await simulateInboundEvent(path);
      await queryClient.invalidateQueries({
        queryKey: personalSourcesKeys.all,
      });
      toast.success("已触发模拟入站事件！可在个人动态巡检中查看捕获结果");
    },
    {
      errorToast: (err) =>
        formatUserError(err, "触发模拟事件失败，请稍后重试。"),
    },
  );

  const rotateInboundTokenMutation = useMutation(
    rotateInboundTokenMutationOptions(queryClient),
  );
  const rotateInboundToken = useAsyncAction(
    async () => {
      await rotateInboundTokenMutation.mutateAsync();
      toast.success("已生成新的入站接收密钥");
    },
    {
      errorToast: (err) =>
        formatUserError(err, "重新生成密钥失败，请稍后重试。"),
    },
  );

  const inboundWh = status.data?.inboundWebhook ?? null;

  return (
    <PageSection
      description="专属个人外部事件入站接收地址，含私密密钥；适合快速接入脚本或第三方轻量事件通知。"
      settingItem="notifications.personal-inbound"
      title="个人入站事件触发器"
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
              {"重试"}
            </Button>
          }
          error={status.error}
          fallbackDescription="暂时无法读取入站触发器状态，请稍后重试。"
          title="个人入站触发器状态读取失败"
        />
      ) : inboundWh ? (
        <PageRows>
          <Item data-testid="personal-inbound-card" size="sm">
            <ItemMedia variant="icon">
              <IconBolt className="size-4" />
            </ItemMedia>
            <ItemContent>
              <ItemTitle>{"个人入站接收地址"}</ItemTitle>
              <ItemDescription>
                {inboundWh.lastSummary
                  ? `最近入站事件：${inboundWh.lastSummary}`
                  : "入站接收地址含私密密钥，可通过右侧按钮复制、模拟事件或重置密钥。"}
              </ItemDescription>
            </ItemContent>
            <ItemActions className="flex flex-wrap justify-end gap-2">
              <Button
                data-testid="copy-inbound-webhook-btn"
                onClick={() => {
                  const fullUrl = `${window.location.origin}${inboundWh.path}`;
                  void writeClipboard(fullUrl).catch(() => {});
                  toast.success("已复制入站接收地址");
                }}
                size="sm"
                variant="outline"
              >
                <IconCopy className="mr-1 size-3.5" />
                {"复制入站地址"}
              </Button>
              <Button
                data-testid="test-inbound-webhook-btn"
                feedback={{
                  pending: "触发中…",
                  success: "已触发",
                  error: "失败",
                }}
                onClick={() => void simulateInboundWebhook.run()}
                size="sm"
                state={simulateInboundWebhook.state}
                title="发送一条模拟外部事件到入站接收地址"
                variant="outline"
              >
                <IconBolt className="mr-1 size-3.5 text-amber-500" />
                {"模拟入站事件"}
              </Button>
              <Button
                aria-label="重置入站接收密钥"
                data-testid="rotate-inbound-webhook-btn"
                onClick={() => void rotateInboundToken.run()}
                size="icon-sm"
                title="重置入站接收密钥"
                variant="ghost"
              >
                <IconRefresh className="size-3.5" />
              </Button>
            </ItemActions>
          </Item>
        </PageRows>
      ) : (
        <PageEmpty>{"个人入站接收地址尚未初始化，请稍后刷新重试。"}</PageEmpty>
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
  const verb = replacing ? "已更新" : "已连接";
  if (kind === "calendar") {
    const label = status.calendar?.label?.trim();
    return `${verb}个人日历${label ? `（${label}）` : ""}，请继续刚才的日程操作。`;
  }
  if (kind === "email") {
    const email = status.email?.email?.trim();
    return `${verb}电子邮箱${email ? `（${email}）` : ""}，请继续刚才的邮件操作。`;
  }
  const label = status.notifyWebhook?.label?.trim();
  const action = replacing ? "已更新随身通知推送配置" : "已绑定随身通知推送";
  return `${action}${label ? `（${label}）` : ""}，请继续刚才的通知操作。`;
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
  const defaultTimeZone = () =>
    Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai";
  const [label, setLabel] = useState("我的日程");
  const [icsUrl, setIcsUrl] = useState("");
  const [icsText, setIcsText] = useState("");
  const [timeZone, setTimeZone] = useState(defaultTimeZone);

  const queryClient = useQueryClient();
  const save = useMutation(connectCalendarMutationOptions(queryClient));
  const { reset: resetSave } = save;
  const saveState = useMutationFeedback(save);

  useEffect(() => {
    if (!open) {
      setLabel("我的日程");
      setIcsUrl("");
      setIcsText("");
      setTimeZone(
        Intl.DateTimeFormat().resolvedOptions().timeZone || "Asia/Shanghai",
      );
      resetSave();
    }
  }, [open, resetSave]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLabel("我的日程");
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
        label: label.trim() || "我的日历",
        icsUrl: icsUrl.trim() || undefined,
        icsText: icsText.trim() || undefined,
        timeZone,
      },
      {
        onSuccess: (data) => {
          onSaved?.(data);
          toast.success("日历已连接");
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, { fallback: "连接日历失败，请检查后重试。" }),
      },
    );
  };

  const valid = Boolean(
    icsUrl.trim() || icsText.trim().includes("BEGIN:VCALENDAR"),
  );

  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "粘贴 iCloud / Google / Outlook / 飞书日历的私密 ICS/WebCal 订阅链接，或直接粘贴 .ics 日历内容。"
      }
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="calendar-save-btn"
            disabled={!valid}
            feedback={{
              pending: "验证中…",
              success: "已连接",
              error: "失败",
            }}
            state={saveState}
            type="submit"
          >
            {"保存并连接"}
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
      title={"连接个人日历（ICS 只读）"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="calendar-label-input">{"日历名称"}</FieldLabel>
          <Input
            data-testid="calendar-label-input"
            id="calendar-label-input"
            onChange={(e) => setLabel(e.target.value)}
            placeholder="工作与个人日程"
            value={label}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="calendar-url-input">
            {"ICS / WebCal 订阅地址"}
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
            placeholder="https://calendar.google.com/calendar/ical/.../basic.ics 或 webcal://..."
            value={icsUrl}
          />
        </Field>
        <Field>
          <FieldLabel htmlFor="calendar-timezone-input">
            {"日历时区（无时区日程采用此设置）"}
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
            {"或直接粘贴 ICS 日历内容"}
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
            configureSmtp ? "收信与发信连接已验证" : "邮箱收件箱已连接",
          );
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, { fallback: "连接邮箱失败，请检查后重试。" }),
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
      description={
        "使用邮箱后台的应用专用密码或客户端授权码，密码会加密保存。收件箱读取邮件标题、发件人和时间，不读取正文或附件。"
      }
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="email-save-btn"
            disabled={!valid}
            feedback={{
              pending: "验证中…",
              success: "已连接",
              error: "连接失败",
            }}
            state={saveState}
            type="submit"
          >
            {"验证并连接"}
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
      title={"连接电子邮箱"}
    >
      <FieldGroup>
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: "qq", label: "QQ 邮箱", domain: "qq.com" },
            { key: "163", label: "163 邮箱", domain: "163.com" },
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
          <FieldLabel htmlFor="email-address-input">{"邮箱地址"}</FieldLabel>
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
              {"IMAP 服务器 (SSL)"}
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
            <FieldLabel htmlFor="email-port-input">{"端口"}</FieldLabel>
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
            {"应用专用密码 / 授权码"}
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
          配置并验证 SMTP 发信连接
        </label>
        {configureSmtp ? (
          <FieldGroup>
            <FieldDescription>
              验证时只登录发信服务器，不发送邮件。
            </FieldDescription>
            <div className="grid grid-cols-[minmax(0,1fr)_10rem] gap-2">
              <Field>
                <FieldLabel htmlFor="email-smtp-host-input">
                  SMTP 发信服务器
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
                <FieldLabel htmlFor="email-smtp-port-input">端口</FieldLabel>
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
              <FieldLabel htmlFor="email-smtp-user-input">SMTP 用户名</FieldLabel>
              <Input
                autoComplete="username"
                data-testid="email-smtp-user-input"
                id="email-smtp-user-input"
                onChange={(e) => setSmtpUser(e.target.value)}
                placeholder={email || "默认使用邮箱地址"}
                value={smtpUser}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="email-smtp-password-input">
                SMTP 专用密码 / 授权码（可选）
              </FieldLabel>
              <SecretInput
                data-testid="email-smtp-password-input"
                id="email-smtp-password-input"
                onChange={(e) => setSmtpPassword(e.target.value)}
                placeholder="留空使用上面的收信密码"
                value={smtpPassword}
              />
            </Field>
          </FieldGroup>
        ) : (
          <FieldDescription>
            本次只验证收件箱；需要发信时，可在这里填写 SMTP 参数并验证连接。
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
  const [label, setLabel] = useState("我的随身通知");
  const [url, setUrl] = useState("");

  const queryClient = useQueryClient();
  const save = useMutation(bindNotifyWebhookMutationOptions(queryClient));
  const { reset: resetSave } = save;
  const saveState = useMutationFeedback(save);

  useEffect(() => {
    if (!open) {
      setLabel("我的随身通知");
      setUrl("");
      resetSave();
    }
  }, [open, resetSave]);

  const handleOpenChange = (next: boolean) => {
    if (!next) {
      setLabel("我的随身通知");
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
          toast.success("随身通知推送已绑定");
          handleOpenChange(false);
        },
        onError: (error: Error) =>
          toast.fromError(error, {
            fallback: "绑定通知推送失败，请检查后重试。",
          }),
      },
    );
  };

  const valid = Boolean(url.trim().startsWith("https://"));

  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "填入飞书群机器人、钉钉群机器人、企业微信机器人、Bark (iOS)、Server酱或任意自定义 JSON Webhook 链接。"
      }
      footer={
        <>
          <Button
            onClick={() => handleOpenChange(false)}
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            data-testid="notify-save-btn"
            disabled={!valid}
            feedback={{
              pending: "保存中…",
              success: "已绑定",
              error: "失败",
            }}
            state={saveState}
            type="submit"
          >
            {"保存并启用"}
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
      title={"绑定随身通知推送 Webhook"}
    >
      <FieldGroup>
        <FieldDescription>
          {"自动识别飞书 / 钉钉 / 企业微信 / Bark / Server酱 消息格式"}
        </FieldDescription>
        <Field>
          <FieldLabel htmlFor="notify-label-input">{"通知渠道名称"}</FieldLabel>
          <Input
            data-testid="notify-label-input"
            id="notify-label-input"
            onChange={(e) => setLabel(e.target.value)}
            placeholder="飞书提醒 / Bark 手机推送"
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
            placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/... 或 https://api.day.app/..."
            value={url}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}
