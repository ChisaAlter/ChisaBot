import {
  IconBolt,
  IconEye,
  IconEyeOff,
  IconKey,
  IconPlus,
  IconRefresh,
  IconTrash,
} from "@tabler/icons-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import {
  PageEmpty,
  PageRows,
  PageSection,
  PageSkeleton,
} from "@/components/layout/page-shell";
import {
  SecretInput,
  SettingsDialog,
  SettingsTabs,
  StatusPill,
} from "@/components/settings/settings-primitives";
import { useAsyncAction } from "@/components/ui/async-action";
import { Button } from "@/components/ui/button";
import { confirmDialog } from "@/components/ui/confirm";
import { CopyButton } from "@/components/ui/copy-button";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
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
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { agoText } from "@/lib/im";
import { useRetainedValue } from "@/lib/motion";
import { formatUserError } from "@/lib/user-error";
import {
  createWebhookRule,
  deleteWebhookRule,
  rotateWebhookSecret,
  toggleWebhookRule,
  WEBHOOK_RUN_STATUS_LABELS,
  WEBHOOK_RUN_STATUSES,
  WEBHOOK_TRIGGER_KINDS,
  WEBHOOK_VENDOR_META,
  type WebhookRuleView,
  type WebhookRunStatus,
  type WebhookTriggerKind,
  webhookKeys,
  webhookRunsQueryOptions,
  webhooksQueryOptions,
} from "@/lib/webhooks";

/**
 * 多 Webhook 规则与 7 态执行流水管理面板（挂载于 `/settings/schedules`）。
 *
 * - 支持全部 5 厂商签名族（Standard/Bearer、GitHub、Linear、Sentry、PagerDuty）；
 * - 一次性密钥弹窗默认遮罩，支持显示/隐藏切换与复制，关闭后立即清空组件内密钥 state；
 * - 停用或删除规则时提示自动取消的排队任务数；
 * - 7 态执行流水（queued/running/completed/failed/interrupted/cancelled/skipped）实时筛选。
 */

function statusPillTone(
  status: WebhookRunStatus,
): "ok" | "accent" | "danger" | "neutral" {
  switch (status) {
    case "completed":
      return "ok";
    case "running":
    case "queued":
      return "accent";
    case "failed":
    case "interrupted":
      return "danger";
    case "cancelled":
    case "skipped":
      return "neutral";
  }
}

function fullIngressUrl(ingressPath: string): string {
  if (typeof window === "undefined") return ingressPath;
  return `${window.location.origin}${ingressPath}`;
}

function OneTimeSecretDialog({
  payload,
  onClose,
}: {
  payload: { title: string; ingressPath: string; secret: string } | null;
  onClose: () => void;
}) {
  const [revealed, setRevealed] = useState(false);
  const retainedPayload = useRetainedValue(payload);

  const handleOpenChange = (open: boolean) => {
    if (!open) {
      setRevealed(false);
      onClose();
    }
  };

  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        retainedPayload
          ? `规则「${retainedPayload.title}」的签名密钥仅在此刻展示一次，关闭弹窗后将无法再次查看。`
          : undefined
      }
      footer={
        <Button
          data-testid="webhook-secret-close"
          onClick={() => handleOpenChange(false)}
          size="sm"
          type="button"
        >
          {"我已妥善保存并关闭"}
        </Button>
      }
      onOpenChange={handleOpenChange}
      open={Boolean(payload)}
      testId="webhook-secret-dialog"
      title={"保存一次性 Webhook 签名密钥"}
    >
      {retainedPayload ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="font-medium text-muted-foreground text-xs">
              {"入站请求地址（POST）"}
            </div>
            <div className="flex items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs">
                {fullIngressUrl(retainedPayload.ingressPath)}
              </code>
              <CopyButton
                size="sm"
                value={fullIngressUrl(retainedPayload.ingressPath)}
                variant="outline"
              >
                {"复制地址"}
              </CopyButton>
            </div>
          </div>

          <div className="space-y-1">
            <div className="font-medium text-muted-foreground text-xs">
              {"一次性签名密钥（Signing Secret）"}
            </div>
            <div className="flex items-center gap-2">
              <code
                className="min-w-0 flex-1 break-all rounded-md border bg-muted/40 px-2.5 py-1.5 font-mono text-xs"
                data-private=""
                data-testid="webhook-one-time-secret"
              >
                {revealed
                  ? retainedPayload.secret
                  : "•".repeat(Math.min(retainedPayload.secret.length, 32))}
              </code>
              <Button
                aria-label={revealed ? "隐藏密钥" : "显示密钥"}
                data-testid="webhook-secret-toggle"
                onClick={() => setRevealed((prev) => !prev)}
                size="sm"
                type="button"
                variant="outline"
              >
                {revealed ? (
                  <IconEyeOff className="size-4" />
                ) : (
                  <IconEye className="size-4" />
                )}
                {revealed ? "隐藏" : "显示"}
              </Button>
              <CopyButton
                size="sm"
                value={retainedPayload.secret}
                variant="outline"
              >
                {"复制密钥"}
              </CopyButton>
            </div>
          </div>
        </div>
      ) : null}
    </SettingsDialog>
  );
}

function CreateWebhookDialog({
  open,
  onOpenChange,
  bots,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bots: readonly { id: string; name: string }[];
  onCreated: (result: { rule: WebhookRuleView; secret: string | null }) => void;
}) {
  const [title, setTitle] = useState("");
  const [agentId, setAgentId] = useState(() => bots[0]?.id ?? "");
  const [kind, setKind] = useState<WebhookTriggerKind>("webhook");
  const [repository, setRepository] = useState("");
  const [eventTypesRaw, setEventTypesRaw] = useState("");
  const [secret, setSecret] = useState("");
  const [instruction, setInstruction] = useState("");

  const effectiveAgentId = agentId || bots[0]?.id || "";
  const vendor = WEBHOOK_VENDOR_META[kind];

  const resetDraft = () => {
    setTitle("");
    setKind("webhook");
    setRepository("");
    setEventTypesRaw("");
    setSecret("");
    setInstruction("");
  };

  const createAction = useAsyncAction(
    async () => {
      if (!effectiveAgentId) {
        throw new Error("请先创建一个机器人后再添加 Webhook 规则。");
      }
      const eventTypes = eventTypesRaw
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const created = await createWebhookRule({
        title: title.trim(),
        agentId: effectiveAgentId,
        kind,
        instruction: instruction.trim(),
        ...(kind === "github" && repository.trim()
          ? { repository: repository.trim() }
          : {}),
        ...(eventTypes.length > 0 ? { eventTypes } : {}),
        ...(!vendor.generatedSecret && secret.trim()
          ? { secret: secret.trim() }
          : {}),
      });
      resetDraft();
      onOpenChange(false);
      onCreated(created);
    },
    {
      errorToast: (error) =>
        formatUserError(error, "创建规则失败，请检查后重试。"),
    },
  );

  const canSubmit =
    Boolean(title.trim()) &&
    Boolean(effectiveAgentId) &&
    Boolean(instruction.trim());
  const dirty = Boolean(
    open &&
      (title.trim() ||
        repository.trim() ||
        eventTypesRaw.trim() ||
        secret.trim() ||
        instruction.trim()),
  );

  return (
    <SettingsDialog
      className="max-w-lg"
      description={
        "外部系统推送签名事件后，自动唤醒指定机器人执行任务并记录流水。"
      }
      dirty={dirty}
      footer={
        <>
          <Button
            onClick={() => {
              resetDraft();
              onOpenChange(false);
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!canSubmit}
            feedback="save"
            size="sm"
            state={createAction.state}
            type="submit"
          >
            {"创建规则"}
          </Button>
        </>
      }
      onOpenChange={(next) => {
        if (!next) resetDraft();
        onOpenChange(next);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (canSubmit && createAction.state !== "pending") {
          void createAction.run();
        }
      }}
      open={open}
      title={"新建入站 Webhook 规则"}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="webhook-create-title">{"规则名称"}</FieldLabel>
          <Input
            id="webhook-create-title"
            onChange={(event) => setTitle(event.target.value)}
            placeholder="例如：生产告警自动排查"
            value={title}
          />
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="webhook-create-vendor">{"签名协议族"}</FieldLabel>
            <Select
              onValueChange={(value) => {
                if (
                  typeof value === "string" &&
                  (WEBHOOK_TRIGGER_KINDS as readonly string[]).includes(value)
                ) {
                  setKind(value as WebhookTriggerKind);
                }
              }}
              value={kind}
            >
              <SelectTrigger id="webhook-create-vendor">
                <SelectValue>{vendor.label}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {WEBHOOK_TRIGGER_KINDS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {WEBHOOK_VENDOR_META[item].label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{vendor.note}</FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="webhook-create-bot">{"执行机器人"}</FieldLabel>
            <Select
              onValueChange={(value) => {
                if (typeof value === "string" && value) setAgentId(value);
              }}
              value={effectiveAgentId}
            >
              <SelectTrigger id="webhook-create-bot">
                <SelectValue>
                  {bots.find((b) => b.id === effectiveAgentId)?.name ??
                    "选择机器人"}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {bots.map((bot) => (
                  <SelectItem key={bot.id} value={bot.id}>
                    {bot.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>

        {kind === "github" ? (
          <Field>
            <FieldLabel htmlFor="webhook-create-repo">
              {"限定 GitHub 仓库（可选）"}
            </FieldLabel>
            <Input
              className="font-mono"
              id="webhook-create-repo"
              onChange={(event) => setRepository(event.target.value)}
              placeholder="owner/repo"
              spellCheck={false}
              value={repository}
            />
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="webhook-create-events">
            {"事件类型过滤（可选，逗号分隔）"}
          </FieldLabel>
          <Input
            className="font-mono"
            id="webhook-create-events"
            onChange={(event) => setEventTypesRaw(event.target.value)}
            placeholder="例如：issues.opened, pull_request.opened（留空接收全部）"
            spellCheck={false}
            value={eventTypesRaw}
          />
        </Field>

        {!vendor.generatedSecret ? (
          <Field>
            <FieldLabel htmlFor="webhook-create-secret">
              {`厂商签名密钥（${vendor.signatureHeader}，可稍后补充）`}
            </FieldLabel>
            <SecretInput
              autoComplete="new-password"
              className="font-mono"
              id="webhook-create-secret"
              onChange={(event) => setSecret(event.target.value)}
              placeholder="粘贴第三方平台生成的签名密钥"
              value={secret}
            />
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="webhook-create-instruction">
            {"触发后执行指令"}
          </FieldLabel>
          <Textarea
            id="webhook-create-instruction"
            onChange={(event) => setInstruction(event.target.value)}
            placeholder="例如：汇总告警堆栈、检查相关提交并给出修复建议。"
            rows={3}
            value={instruction}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

function PasteVendorSecretDialog({
  rule,
  onClose,
  onSaved,
}: {
  rule: WebhookRuleView | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [pasted, setPasted] = useState("");
  const retainedRule = useRetainedValue(rule);
  const saveAction = useAsyncAction(
    async () => {
      if (!rule || !pasted.trim()) throw new Error("请粘贴厂商签名密钥。");
      await rotateWebhookSecret(rule.id, pasted.trim());
      setPasted("");
      onClose();
      onSaved();
    },
    {
      errorToast: (error) =>
        formatUserError(error, "更新签名密钥失败，请重试。"),
    },
  );

  return (
    <SettingsDialog
      className="max-w-md"
      description={
        retainedRule
          ? `粘贴 ${WEBHOOK_VENDOR_META[retainedRule.kind].label} 提供的最新签名密钥，旧密钥会立即失效。`
          : undefined
      }
      dirty={Boolean(rule && pasted.trim())}
      footer={
        <>
          <Button
            onClick={() => {
              setPasted("");
              onClose();
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {"取消"}
          </Button>
          <Button
            disabled={!pasted.trim()}
            feedback="save"
            size="sm"
            state={saveAction.state}
            type="submit"
          >
            {"保存密钥"}
          </Button>
        </>
      }
      onOpenChange={(open) => {
        if (!open) {
          setPasted("");
          saveAction.reset();
          onClose();
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (pasted.trim() && saveAction.state !== "pending") {
          void saveAction.run();
        }
      }}
      open={Boolean(rule)}
      title={
        retainedRule
          ? `更新「${retainedRule.title}」的厂商密钥`
          : "更新厂商密钥"
      }
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="webhook-paste-secret">{"新签名密钥"}</FieldLabel>
          <SecretInput
            autoComplete="new-password"
            className="font-mono"
            id="webhook-paste-secret"
            onChange={(event) => setPasted(event.target.value)}
            placeholder="粘贴厂商签名密钥"
            value={pasted}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

/** 多 Webhook 规则与 7 态执行流水管理面板。 */
export function WebhooksPanel() {
  const queryClient = useQueryClient();
  const rulesQuery = useQuery(webhooksQueryOptions());
  const botsQuery = useQuery(agentListQueryOptions());
  const [selectedStatus, setSelectedStatus] = useState<
    WebhookRunStatus | "all"
  >("all");
  const [selectedRuleId, setSelectedRuleId] = useState<string>("all");
  const [createOpen, setCreateOpen] = useState(false);
  const [oneTimeSecret, setOneTimeSecret] = useState<{
    title: string;
    ingressPath: string;
    secret: string;
  } | null>(null);
  const [pasteTarget, setPasteTarget] = useState<WebhookRuleView | null>(null);
  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(new Set());

  const markBusy = (id: string) =>
    setBusyIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  const unmarkBusy = (id: string) =>
    setBusyIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });

  const runsQuery = useQuery(
    webhookRunsQueryOptions({
      ...(selectedRuleId !== "all" ? { triggerId: selectedRuleId } : {}),
      ...(selectedStatus !== "all" ? { status: selectedStatus } : {}),
      limit: 50,
    }),
  );

  const refreshAll = async () => {
    await queryClient.invalidateQueries({ queryKey: webhookKeys.all });
  };

  const botNameById = new Map(
    (botsQuery.data ?? []).map((bot) => [bot.id, bot.name]),
  );

  async function handleToggle(rule: WebhookRuleView, enabled: boolean) {
    markBusy(rule.id);
    try {
      const res = await toggleWebhookRule(rule.id, enabled);
      await refreshAll();
      toast.success(
        enabled
          ? `已启用「${rule.title}」`
          : res.cancelledRuns > 0
            ? `已停用「${rule.title}」，并自动取消 ${res.cancelledRuns} 条排队任务`
            : `已停用「${rule.title}」`,
      );
    } catch (error) {
      toast.fromError(error, { fallback: "切换状态失败，请稍后重试。" });
    } finally {
      unmarkBusy(rule.id);
    }
  }

  async function handleRotate(rule: WebhookRuleView) {
    const meta = WEBHOOK_VENDOR_META[rule.kind];
    if (!meta.generatedSecret) {
      setPasteTarget(rule);
      return;
    }
    const ok = await confirmDialog({
      title: `重置「${rule.title}」的签名密钥？`,
      description:
        "重置后旧密钥立即失效，新密钥仅显示一次，请同步更新调用方配置。",
      confirmLabel: "立即重置",
      destructive: true,
    });
    if (!ok) return;
    markBusy(rule.id);
    try {
      const rotated = await rotateWebhookSecret(rule.id);
      await refreshAll();
      if (rotated.secret) {
        setOneTimeSecret({
          title: rule.title,
          ingressPath: rotated.rule.ingressPath,
          secret: rotated.secret,
        });
      }
      toast.success(`已重置「${rule.title}」的签名密钥。`);
    } catch (error) {
      toast.fromError(error, { fallback: "重置密钥失败，请稍后重试。" });
    } finally {
      unmarkBusy(rule.id);
    }
  }

  async function handleDelete(rule: WebhookRuleView) {
    const ok = await confirmDialog({
      title: `删除 Webhook 规则「${rule.title}」？`,
      description:
        "删除后该入站地址立即失效，密钥同步吊销，尚未执行的排队事件会自动取消。",
      confirmLabel: "删除规则",
      destructive: true,
    });
    if (!ok) return;
    markBusy(rule.id);
    try {
      const res = await deleteWebhookRule(rule.id);
      if (selectedRuleId === rule.id) setSelectedRuleId("all");
      await refreshAll();
      toast.success(
        res.cancelledRuns > 0
          ? `已删除「${rule.title}」，并取消 ${res.cancelledRuns} 条排队任务`
          : `已删除「${rule.title}」`,
      );
    } catch (error) {
      toast.fromError(error, { fallback: "删除规则失败，请稍后重试。" });
    } finally {
      unmarkBusy(rule.id);
    }
  }

  const rules = rulesQuery.data?.rules ?? [];
  const quota = rulesQuery.data?.quota;
  const runs = runsQuery.data?.runs ?? [];
  const counts = runsQuery.data?.counts;

  return (
    <PageSection
      action={
        <div className="flex flex-wrap items-center gap-2">
          {quota ? (
            <span className="text-muted-foreground text-xs">
              {`配额 ${quota.used} / ${quota.limit}`}
            </span>
          ) : null}
          <Button
            data-testid="webhook-create-btn"
            onClick={() => setCreateOpen(true)}
            size="sm"
            type="button"
            variant="outline"
          >
            <IconPlus className="size-4" />
            {"新建 Webhook"}
          </Button>
        </div>
      }
      description="统一管理 Standard Webhooks / GitHub / Linear / Sentry / PagerDuty 签名入站规则与 7 态执行流水。停用或删除规则会自动取消排队中的事件。"
      settingItem="notifications.webhooks schedules.webhooks"
      title="入站 Webhook"
    >
      <div className="space-y-4" data-testid="webhooks-panel">
        {/* 规则列表 */}
        {rulesQuery.isPending ? (
          <PageSkeleton rows={2} />
        ) : rulesQuery.isError ? (
          <ErrorCard
            action={
              <Button
                onClick={() => void rulesQuery.refetch()}
                size="sm"
                variant="outline"
              >
                {"重试"}
              </Button>
            }
            error={rulesQuery.error}
            fallbackDescription="暂时无法读取规则列表，请稍后重试。"
            title="无法加载 Webhook 规则"
          />
        ) : rules.length === 0 ? (
          <PageEmpty>
            {
              "还没有配置入站 Webhook 规则。点击右上角「新建 Webhook」创建一条签名规则。"
            }
          </PageEmpty>
        ) : (
          <PageRows data-testid="webhook-rule-list">
            {rules.map((rule, index) => {
              const vendor = WEBHOOK_VENDOR_META[rule.kind];
              const ingressUrl = fullIngressUrl(rule.ingressPath);
              const busy = busyIds.has(rule.id);
              return (
                <div key={rule.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item data-testid="webhook-rule-card" size="sm">
                    <ItemMedia variant="icon">
                      <IconBolt className="size-4" />
                    </ItemMedia>
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-2">
                        <span>{rule.title}</span>
                        <StatusPill tone="neutral">{vendor.label}</StatusPill>
                        <StatusPill tone="neutral">
                          {botNameById.get(rule.agentId) ?? rule.agentId}
                        </StatusPill>
                        {!rule.hasSecret ? (
                          <StatusPill tone="warn">{"待配置签名密钥"}</StatusPill>
                        ) : null}
                      </ItemTitle>
                      <ItemDescription className="line-clamp-2">
                        {rule.instruction}
                      </ItemDescription>
                    </ItemContent>
                    <ItemActions className="shrink-0">
                      <Switch
                        aria-label={
                          rule.enabled
                            ? `停用「${rule.title}」`
                            : `启用「${rule.title}」`
                        }
                        checked={rule.enabled}
                        disabled={busy}
                        onCheckedChange={(checked) =>
                          void handleToggle(rule, checked)
                        }
                      />
                      <Button
                        disabled={busy}
                        onClick={() => void handleRotate(rule)}
                        size="sm"
                        type="button"
                        variant="outline"
                      >
                        <IconKey className="size-3.5" />
                        {vendor.generatedSecret ? "重置密钥" : "更新密钥"}
                      </Button>
                      <Button
                        aria-label={`删除「${rule.title}」`}
                        disabled={busy}
                        onClick={() => void handleDelete(rule)}
                        size="icon-sm"
                        type="button"
                        variant="ghost"
                      >
                        <IconTrash className="size-4" />
                      </Button>
                    </ItemActions>
                    <ItemFooter className="flex w-full flex-col items-stretch gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <code
                          className="min-w-0 flex-1 truncate rounded bg-muted/50 px-2 py-1 font-mono text-[11px]"
                          data-private=""
                        >
                          {ingressUrl}
                        </code>
                        <CopyButton size="sm" value={ingressUrl} variant="outline">
                          {"复制地址"}
                        </CopyButton>
                      </div>
                      {rule.repository || rule.eventTypes.length > 0 ? (
                        <div className="flex flex-wrap gap-1.5">
                          {rule.repository ? (
                            <StatusPill tone="neutral">
                              {`repo: ${rule.repository}`}
                            </StatusPill>
                          ) : null}
                          {rule.eventTypes.map((ev) => (
                            <StatusPill key={ev} tone="neutral">
                              {ev}
                            </StatusPill>
                          ))}
                        </div>
                      ) : null}
                    </ItemFooter>
                  </Item>
                </div>
              );
            })}
          </PageRows>
        )}

        {/* 7 态执行流水 */}
        <div className="space-y-3 pt-2" data-testid="webhook-runs-section">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-medium text-sm">{"执行流水（7 态）"}</h3>
            <div className="flex flex-wrap items-center gap-2">
              {rules.length > 0 ? (
                <Select
                  onValueChange={(value) => {
                    if (typeof value === "string" && value) {
                      setSelectedRuleId(value);
                    }
                  }}
                  value={selectedRuleId}
                >
                  <SelectTrigger aria-label="按规则筛选" className="h-8 w-44">
                    <SelectValue>
                      {selectedRuleId === "all"
                        ? "全部规则"
                        : (rules.find((r) => r.id === selectedRuleId)?.title ??
                          "全部规则")}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{"全部规则"}</SelectItem>
                    {rules.map((r) => (
                      <SelectItem key={r.id} value={r.id}>
                        {r.title}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
              <Button
                disabled={runsQuery.isFetching}
                onClick={() => void runsQuery.refetch()}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconRefresh className="size-3.5" />
                {"刷新"}
              </Button>
            </div>
          </div>

          <div data-testid="webhook-status-filters">
            <div className="sm:hidden">
              <Select
                onValueChange={(next) => {
                  if (next) setSelectedStatus(next as WebhookRunStatus | "all");
                }}
                value={selectedStatus}
              >
                <SelectTrigger aria-label="按执行状态筛选" className="h-9 w-full">
                  <SelectValue>
                    {selectedStatus === "all"
                      ? "全部状态"
                      : `${WEBHOOK_RUN_STATUS_LABELS[selectedStatus]} (${counts?.[selectedStatus] ?? 0})`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{"全部状态"}</SelectItem>
                  {WEBHOOK_RUN_STATUSES.map((status) => (
                    <SelectItem key={status} value={status}>
                      {`${WEBHOOK_RUN_STATUS_LABELS[status]} (${counts?.[status] ?? 0})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="hidden sm:block">
              <SettingsTabs
                ariaLabel="按执行状态筛选"
                items={[
                  { id: "all", label: "全部" },
                  ...WEBHOOK_RUN_STATUSES.map((status) => ({
                    id: status,
                    label: `${WEBHOOK_RUN_STATUS_LABELS[status]} (${counts?.[status] ?? 0})`,
                  })),
                ]}
                onChange={(next) => setSelectedStatus(next as WebhookRunStatus | "all")}
                value={selectedStatus}
              />
            </div>
          </div>

          {runsQuery.isPending ? (
            <PageRows>
              <PageSkeleton rows={2} />
            </PageRows>
          ) : runsQuery.isError ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  onClick={() => void runsQuery.refetch()}
                  size="sm"
                  variant="outline"
                >
                  {"重试"}
                </Button>
              }
              error={runsQuery.error}
              fallbackDescription="暂时无法读取执行流水，请稍后重试。"
              title="执行流水暂时无法读取"
            />
          ) : runs.length === 0 ? (
            <PageEmpty>{"暂无匹配的 Webhook 执行记录。"}</PageEmpty>
          ) : (
            <PageRows data-testid="webhook-run-list">
              {runs.map((run, index) => (
                <div key={run.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-2">
                        <StatusPill tone={statusPillTone(run.status)}>
                          {WEBHOOK_RUN_STATUS_LABELS[run.status]}
                        </StatusPill>
                        <span>{run.ruleTitle}</span>
                        <span className="font-mono text-xs text-muted-foreground">
                          {`${run.source} · ${run.eventType}`}
                        </span>
                      </ItemTitle>
                      {run.error ? (
                        <ItemDescription className="text-destructive">
                          {run.error}
                        </ItemDescription>
                      ) : run.replyPreview ? (
                        <ItemDescription className="line-clamp-2">
                          {run.replyPreview}
                        </ItemDescription>
                      ) : null}
                    </ItemContent>
                    <ItemActions className="shrink-0 text-xs text-muted-foreground">
                      {agoText(run.createdAt)}
                    </ItemActions>
                  </Item>
                </div>
              ))}
            </PageRows>
          )}
        </div>
      </div>

      <CreateWebhookDialog
        bots={(botsQuery.data ?? []).map((b) => ({ id: b.id, name: b.name }))}
        onCreated={(created) => {
          void refreshAll();
          if (created.secret) {
            setOneTimeSecret({
              title: created.rule.title,
              ingressPath: created.rule.ingressPath,
              secret: created.secret,
            });
          } else {
            toast.success(`已创建规则「${created.rule.title}」。`);
          }
        }}
        onOpenChange={setCreateOpen}
        open={createOpen}
      />

      <OneTimeSecretDialog
        onClose={() => setOneTimeSecret(null)}
        payload={oneTimeSecret}
      />

      <PasteVendorSecretDialog
        onClose={() => setPasteTarget(null)}
        onSaved={() => {
          toast.success("签名密钥已更新。");
          void refreshAll();
        }}
        rule={pasteTarget}
      />
    </PageSection>
  );
}
