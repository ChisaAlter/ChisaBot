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
import { type MessageKey, t, useT } from "@/lib/i18n";
import { agoText } from "@/lib/im";
import { useRetainedValue } from "@/lib/motion";
import { formatUserError } from "@/lib/user-error";
import {
  createWebhookRule,
  deleteWebhookRule,
  rotateWebhookSecret,
  toggleWebhookRule,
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

function vendorLabel(kind: WebhookTriggerKind): string {
  return t(`webhooks.vendor.${kind}.label` as MessageKey);
}

function vendorNote(kind: WebhookTriggerKind): string {
  return t(`webhooks.vendor.${kind}.note` as MessageKey);
}

function runStatusLabel(status: WebhookRunStatus): string {
  return t(`webhooks.status.${status}` as MessageKey);
}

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
  const t = useT();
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
          ? t("webhooks.secretDialogDesc", { title: retainedPayload.title })
          : undefined
      }
      footer={
        <Button
          data-testid="webhook-secret-close"
          onClick={() => handleOpenChange(false)}
          size="sm"
          type="button"
        >
          {t("webhooks.savedClose")}
        </Button>
      }
      onOpenChange={handleOpenChange}
      open={Boolean(payload)}
      testId="webhook-secret-dialog"
      title={t("webhooks.secretDialogTitle")}
    >
      {retainedPayload ? (
        <div className="space-y-3">
          <div className="space-y-1">
            <div className="font-medium text-muted-foreground text-xs">
              {t("webhooks.ingressAddress")}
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
                {t("webhooks.copyAddress")}
              </CopyButton>
            </div>
          </div>

          <div className="space-y-1">
            <div className="font-medium text-muted-foreground text-xs">
              {t("webhooks.oneTimeSecret")}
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
                aria-label={
                  revealed
                    ? t("webhooks.hideSecretAria")
                    : t("webhooks.showSecretAria")
                }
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
                {revealed ? t("webhooks.hide") : t("webhooks.show")}
              </Button>
              <CopyButton
                size="sm"
                value={retainedPayload.secret}
                variant="outline"
              >
                {t("webhooks.copySecret")}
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
  const t = useT();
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
        throw new Error(t("webhooks.needBot"));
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
        formatUserError(error, t("webhooks.createFailed")),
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
      description={t("webhooks.createDialogDesc")}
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
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!canSubmit}
            feedback="save"
            size="sm"
            state={createAction.state}
            type="submit"
          >
            {t("webhooks.createRule")}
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
      title={t("webhooks.createDialogTitle")}
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="webhook-create-title">{t("webhooks.ruleName")}</FieldLabel>
          <Input
            id="webhook-create-title"
            onChange={(event) => setTitle(event.target.value)}
            placeholder={t("webhooks.ruleNamePlaceholder")}
            value={title}
          />
        </Field>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Field>
            <FieldLabel htmlFor="webhook-create-vendor">{t("webhooks.vendorFamily")}</FieldLabel>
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
                <SelectValue>{vendorLabel(kind)}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {WEBHOOK_TRIGGER_KINDS.map((item) => (
                  <SelectItem key={item} value={item}>
                    {vendorLabel(item)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>{vendorNote(kind)}</FieldDescription>
          </Field>

          <Field>
            <FieldLabel htmlFor="webhook-create-bot">{t("webhooks.botLabel")}</FieldLabel>
            <Select
              onValueChange={(value) => {
                if (typeof value === "string" && value) setAgentId(value);
              }}
              value={effectiveAgentId}
            >
              <SelectTrigger id="webhook-create-bot">
                <SelectValue>
                  {bots.find((b) => b.id === effectiveAgentId)?.name ??
                    t("webhooks.selectBot")}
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
              {t("webhooks.repoLabel")}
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
            {t("webhooks.eventsLabel")}
          </FieldLabel>
          <Input
            className="font-mono"
            id="webhook-create-events"
            onChange={(event) => setEventTypesRaw(event.target.value)}
            placeholder={t("webhooks.eventsPlaceholder")}
            spellCheck={false}
            value={eventTypesRaw}
          />
        </Field>

        {!vendor.generatedSecret ? (
          <Field>
            <FieldLabel htmlFor="webhook-create-secret">
              {t("webhooks.vendorSecretLabel", { header: vendor.signatureHeader })}
            </FieldLabel>
            <SecretInput
              autoComplete="new-password"
              className="font-mono"
              id="webhook-create-secret"
              onChange={(event) => setSecret(event.target.value)}
              placeholder={t("webhooks.vendorSecretPlaceholder")}
              value={secret}
            />
          </Field>
        ) : null}

        <Field>
          <FieldLabel htmlFor="webhook-create-instruction">
            {t("webhooks.instructionLabel")}
          </FieldLabel>
          <Textarea
            id="webhook-create-instruction"
            onChange={(event) => setInstruction(event.target.value)}
            placeholder={t("webhooks.instructionPlaceholder")}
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
  const t = useT();
  const [pasted, setPasted] = useState("");
  const retainedRule = useRetainedValue(rule);
  const saveAction = useAsyncAction(
    async () => {
      if (!rule || !pasted.trim()) throw new Error(t("webhooks.pasteSecretRequired"));
      await rotateWebhookSecret(rule.id, pasted.trim());
      setPasted("");
      onClose();
      onSaved();
    },
    {
      errorToast: (error) =>
        formatUserError(error, t("webhooks.updateSecretFailed")),
    },
  );

  return (
    <SettingsDialog
      className="max-w-md"
      description={
        retainedRule
          ? t("webhooks.pasteSecretDesc", {
              vendor: vendorLabel(retainedRule.kind),
            })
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
            {t("common.cancel")}
          </Button>
          <Button
            disabled={!pasted.trim()}
            feedback="save"
            size="sm"
            state={saveAction.state}
            type="submit"
          >
            {t("webhooks.saveSecret")}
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
          ? t("webhooks.updateVendorSecretTitle", { title: retainedRule.title })
          : t("webhooks.updateVendorSecret")
      }
    >
      <FieldGroup>
        <Field>
          <FieldLabel htmlFor="webhook-paste-secret">{t("webhooks.newSecretLabel")}</FieldLabel>
          <SecretInput
            autoComplete="new-password"
            className="font-mono"
            id="webhook-paste-secret"
            onChange={(event) => setPasted(event.target.value)}
            placeholder={t("webhooks.pasteSecretPlaceholder")}
            value={pasted}
          />
        </Field>
      </FieldGroup>
    </SettingsDialog>
  );
}

/** 多 Webhook 规则与 7 态执行流水管理面板。 */
export function WebhooksPanel() {
  const t = useT();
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
          ? t("webhooks.enabledToast", { title: rule.title })
          : res.cancelledRuns > 0
            ? t("webhooks.disabledCancelledToast", {
                title: rule.title,
                count: res.cancelledRuns,
              })
            : t("webhooks.disabledToast", { title: rule.title }),
      );
    } catch (error) {
      toast.fromError(error, { fallback: t("webhooks.toggleFailed") });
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
      title: t("webhooks.resetTitle", { title: rule.title }),
      description: t("webhooks.resetDesc"),
      confirmLabel: t("webhooks.resetConfirm"),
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
      toast.success(t("webhooks.resetToast", { title: rule.title }));
    } catch (error) {
      toast.fromError(error, { fallback: t("webhooks.resetFailed") });
    } finally {
      unmarkBusy(rule.id);
    }
  }

  async function handleDelete(rule: WebhookRuleView) {
    const ok = await confirmDialog({
      title: t("webhooks.deleteTitle", { title: rule.title }),
      description: t("webhooks.deleteDesc"),
      confirmLabel: t("webhooks.deleteConfirm"),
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
          ? t("webhooks.deletedCancelledToast", {
              title: rule.title,
              count: res.cancelledRuns,
            })
          : t("webhooks.deletedToast", { title: rule.title }),
      );
    } catch (error) {
      toast.fromError(error, { fallback: t("webhooks.deleteFailed") });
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
              {t("webhooks.quota", { used: quota.used, limit: quota.limit })}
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
            {t("webhooks.newWebhook")}
          </Button>
        </div>
      }
      description={t("webhooks.sectionDesc")}
      settingItem="notifications.webhooks schedules.webhooks"
      title={t("webhooks.sectionTitle")}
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
                {t("common.retry")}
              </Button>
            }
            error={rulesQuery.error}
            fallbackDescription={t("webhooks.rulesLoadFailedDesc")}
            title={t("webhooks.rulesLoadFailedTitle")}
          />
        ) : rules.length === 0 ? (
          <PageEmpty>
            {t("webhooks.rulesEmpty")}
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
                        <StatusPill tone="neutral">{vendorLabel(rule.kind)}</StatusPill>
                        <StatusPill tone="neutral">
                          {botNameById.get(rule.agentId) ?? rule.agentId}
                        </StatusPill>
                        {!rule.hasSecret ? (
                          <StatusPill tone="warn">{t("webhooks.secretPending")}</StatusPill>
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
                            ? t("webhooks.disableAria", { title: rule.title })
                            : t("webhooks.enableAria", { title: rule.title })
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
                        {vendor.generatedSecret
                          ? t("webhooks.resetSecret")
                          : t("webhooks.updateSecret")}
                      </Button>
                      <Button
                        aria-label={t("webhooks.deleteAria", { title: rule.title })}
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
                          {t("webhooks.copyAddress")}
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
            <h3 className="font-medium text-sm">{t("webhooks.runsTitle")}</h3>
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
                  <SelectTrigger aria-label={t("webhooks.filterByRuleAria")} className="h-8 w-44">
                    <SelectValue>
                      {selectedRuleId === "all"
                        ? t("webhooks.allRules")
                        : (rules.find((r) => r.id === selectedRuleId)?.title ??
                          t("webhooks.allRules"))}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t("webhooks.allRules")}</SelectItem>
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
                {t("webhooks.refresh")}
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
                <SelectTrigger aria-label={t("webhooks.filterByStatusAria")} className="h-9 w-full">
                  <SelectValue>
                    {selectedStatus === "all"
                      ? t("webhooks.allStatuses")
                      : `${runStatusLabel(selectedStatus)} (${counts?.[selectedStatus] ?? 0})`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t("webhooks.allStatuses")}</SelectItem>
                  {WEBHOOK_RUN_STATUSES.map((status) => (
                    <SelectItem key={status} value={status}>
                      {`${runStatusLabel(status)} (${counts?.[status] ?? 0})`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div className="hidden sm:block">
              <SettingsTabs
                ariaLabel={t("webhooks.filterByStatusAria")}
                items={[
                  { id: "all", label: t("webhooks.all") },
                  ...WEBHOOK_RUN_STATUSES.map((status) => ({
                    id: status,
                    label: `${runStatusLabel(status)} (${counts?.[status] ?? 0})`,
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
                  {t("common.retry")}
                </Button>
              }
              error={runsQuery.error}
              fallbackDescription={t("webhooks.runsLoadFailedDesc")}
              title={t("webhooks.runsLoadFailedTitle")}
            />
          ) : runs.length === 0 ? (
            <PageEmpty>{t("webhooks.runsEmpty")}</PageEmpty>
          ) : (
            <PageRows data-testid="webhook-run-list">
              {runs.map((run, index) => (
                <div key={run.id}>
                  {index > 0 ? <Separator /> : null}
                  <Item size="sm">
                    <ItemContent>
                      <ItemTitle className="flex flex-wrap items-center gap-2">
                        <StatusPill tone={statusPillTone(run.status)}>
                          {runStatusLabel(run.status)}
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
            toast.success(t("webhooks.createdToast", { title: created.rule.title }));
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
          toast.success(t("webhooks.secretUpdated"));
          void refreshAll();
        }}
        rule={pasteTarget}
      />
    </PageSection>
  );
}
