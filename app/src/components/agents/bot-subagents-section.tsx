import {
  IconCpu,
  IconDeviceDesktop,
  IconExternalLink,
  IconServer,
} from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { DriverIcon } from "@/components/agent-providers/driver-icon";
import { PageRows } from "@/components/layout/page-shell";
import {
  SettingsRow,
  StatusPill,
  type StatusTone,
} from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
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
import { Skeleton } from "@/components/ui/skeleton";
import { Card } from "@/components/ui/skyglass";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { useExternalConnection } from "@/hooks";
import {
  BUILTIN_CLASSIC_TARGET_ID,
  BUILTIN_DSH_TARGET_ID,
  installAgentCoreSync,
} from "@/lib/agent-core/queries";
import { objectConnectionKey } from "@/lib/connection-key";
import {
  AGENT_DRIVER_SPECS,
  type AgentInstanceView,
  type BotAgentGrantMode,
  type BotAgentGrantState,
  type BotSubagentCatalogItem,
  instanceAllowsSubagent,
  type SaveBotAgentGrantPatch,
  SERVER_ENVIRONMENT_ID,
  saveBotAgentGrantMutationOptions,
  useBotAgentGrant,
} from "@/lib/local-agents";
import { cn } from "@/lib/utils";

const MODE_LABELS: Record<BotAgentGrantMode, string> = {
  all: "允许调用全部已启用智能体",
  selected: "仅允许调用勾选的智能体",
  none: "禁止调用子代理",
};

/**
 * 统一解析子代理目录：优先消费新版后端返回的 `grant.targets`（含 `builtin:dsh` 与 `isCurrentBotCore`），
 * 并在旧服务端缺失 `targets` 时平滑回退到 `grant.instances`，绝不生成伪 `agent_builtin` 条目。
 */
export function resolveSubagentTargets(
  data: BotAgentGrantState | undefined,
): BotSubagentCatalogItem[] {
  if (!data) return [];
  if (Array.isArray(data.targets)) {
    return data.targets.filter(
      (item) =>
        item.id !== BUILTIN_CLASSIC_TARGET_ID &&
        !(item.kind === "native" && item.id !== BUILTIN_DSH_TARGET_ID) &&
        !(item.kind === "instance" && item.driver === "builtin"),
    );
  }
  const fallbackInstances: AgentInstanceView[] = Array.isArray(data.instances)
    ? data.instances
    : [];
  return fallbackInstances
    .filter((inst) => instanceAllowsSubagent(inst) && inst.driver !== "builtin")
    .map((inst) => ({
      id: inst.id,
      slug: inst.slug,
      kind: "instance" as const,
      driver: inst.driver,
      name: inst.name,
      description: inst.description,
      environmentId: inst.environmentId,
      environmentName: inst.environmentName,
      environmentOnline: inst.environmentOnline,
      enabled: inst.enabled,
      exposeAsTool: inst.exposeAsTool,
      toolName: inst.toolName,
      version: inst.probe?.version ?? null,
      isCurrentBotCore: false,
      probe: inst.probe,
    }));
}

export function subagentHealthBadge(target: BotSubagentCatalogItem): {
  tone: StatusTone;
  label: string;
  ready: boolean;
} {
  if (!target.enabled) {
    return { tone: "neutral", label: "全局已禁用", ready: false };
  }
  if (target.kind === "native") {
    if (!target.environmentOnline) {
      return { tone: "warn", label: "DSH 暂不可用", ready: false };
    }
    return {
      tone: "ok",
      label: target.version ? `已就绪 · v${target.version.replace(/^v/, "")}` : "已就绪 · 内置内核",
      ready: true,
    };
  }
  if (!target.environmentOnline) {
    return { tone: "warn", label: "所在环境离线", ready: false };
  }
  const probe = target.probe;
  if (probe?.status === "unauthenticated") {
    return {
      tone: "warn",
      label: probe.message?.trim() || "未认证",
      ready: false,
    };
  }
  if (probe?.status === "missing") {
    return { tone: "danger", label: "未检测到命令行工具", ready: false };
  }
  if (probe?.status === "error") {
    return {
      tone: "danger",
      label: probe.message?.trim() || "检测异常",
      ready: false,
    };
  }
  if (probe?.status === "available") {
    return {
      tone: "ok",
      label: probe.authLabel?.trim()
        ? `已认证 · ${probe.authLabel.trim()}`
        : "已就绪",
      ready: true,
    };
  }
  return { tone: "ok", label: "已启用", ready: true };
}

function driverBadgeLabel(target: BotSubagentCatalogItem): string {
  if (target.driver === "dsh") return "内置内核";
  return AGENT_DRIVER_SPECS[target.driver]?.label ?? target.driver;
}

export function BotSubagentsSection({
  agentId,
  canManage,
  onNavigateAway,
  variant = "dialog",
  showManageLink,
}: {
  agentId: string;
  canManage: boolean;
  onNavigateAway?: () => void;
  /** `"card"` 用于 `/bots/$agentId` 资料页 `.bp-card`；`"dialog"` 用于 `AgentDialog` 弹窗。 */
  variant?: "card" | "dialog";
  showManageLink?: boolean;
}) {
  const queryClient = useQueryClient();
  useExternalConnection(objectConnectionKey(queryClient), () =>
    installAgentCoreSync(queryClient),
  );
  const grantQuery = useBotAgentGrant(agentId);
  const saveGrantMutation = useMutation(
    saveBotAgentGrantMutationOptions(queryClient, agentId),
  );
  const saving = saveGrantMutation.isPending;

  const renderManageLink = showManageLink ?? variant === "dialog";

  if (grantQuery.isPending) {
    const content = (
      <div className="flex flex-col gap-3 p-5">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-24 w-full" />
      </div>
    );
    return variant === "card" ? <Card className="bp-card">{content}</Card> : content;
  }

  if (grantQuery.isError || !grantQuery.data?.grant) {
    const fallback = (
      <p
        className={cn(
          "text-sm",
          variant === "card"
            ? "px-5 py-4 text-muted-foreground"
            : "text-destructive",
        )}
        role={variant === "card" ? "status" : "alert"}
      >
        {"无法加载这个机器人的子代理授权配置。"}
      </p>
    );
    return variant === "card" ? (
      <Card className="bp-card">{fallback}</Card>
    ) : (
      fallback
    );
  }

  const { grant } = grantQuery.data;
  const targets = resolveSubagentTargets(grantQuery.data);
  const enabledCount = targets.filter((item) => item.enabled).length;

  const applyPatch = async (patch: SaveBotAgentGrantPatch) => {
    if (!canManage || saving) return;
    try {
      await saveGrantMutation.mutateAsync(patch);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "保存子代理授权失败",
      );
    }
  };

  const toggleTarget = (target: BotSubagentCatalogItem, checked: boolean) => {
    const current = new Set(grant.instanceIds);
    if (checked) {
      current.add(target.id);
    } else {
      current.delete(target.id);
    }
    void applyPatch({
      mode: "selected",
      instanceIds: [...current],
    });
  };

  const targetListNode = (
    <div
      className={cn(
        "flex flex-col gap-2",
        variant === "card" && "subagent-list",
      )}
      data-testid="bot-subagents-list"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--ink-3)]">
          {grant.mode === "selected"
            ? "勾选允许此机器人派发任务的子代理"
            : "当前可用的子代理一览"}
        </span>
        <span className="text-xs text-[var(--ink-4)]">
          {`${enabledCount} / ${targets.length} 个已启用`}
        </span>
      </div>

      {targets.length === 0 ? (
        <Empty className="h-[140px] border border-dashed">
          <EmptyHeader>
            <EmptyTitle className="text-muted-foreground">
              {"尚未配置可用子代理"}
            </EmptyTitle>
            <EmptyDescription>
              {
                "前往「设置 → 智能体提供方」开启 DSH 子代理，或启用 Codex、Claude Code、Antigravity 等实例。"
              }
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="flex flex-col gap-2">
          {targets.map((target) => {
            const checked =
              grant.mode === "all"
                ? target.enabled
                : grant.instanceIds.includes(target.id);
            const health = subagentHealthBadge(target);
            const isDim = !target.enabled || !health.ready;

            return (
              <div
                className={cn(
                  "subagent-row",
                  variant === "dialog" &&
                    "flex items-center justify-between gap-3 rounded-xl border border-[var(--line)] bg-muted/40 px-3.5 py-2.5",
                  isDim && "is-dim",
                )}
                data-subagent-id={target.id}
                key={target.id}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  <DriverIcon
                    className="mt-0.5"
                    driver={target.driver}
                    framed
                    size="sm"
                    slug={target.slug}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="truncate text-[13.5px] font-semibold text-[var(--ink-1)]">
                        {target.name}
                      </span>
                      <StatusPill
                        className="h-[19px] text-[10.5px]"
                        dot
                        tone={health.tone}
                      >
                        {health.label}
                      </StatusPill>
                      {target.isCurrentBotCore ? (
                        <span
                          className="inline-flex h-[18px] items-center rounded-full bg-[var(--accent-soft)] px-1.5 text-[10.5px] font-semibold text-[var(--accent-ink)]"
                          data-testid={`subagent-self-loop-guard-${target.id}`}
                          title="该引擎同时是当前机器人的生效核心，运行时会自动拦截自我递归委派。"
                        >
                          {"当前核心 · 自动防自循环"}
                        </span>
                      ) : null}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-[var(--ink-3)]">
                      <code className="rounded bg-[var(--inset-soft)] px-1.5 py-px font-mono text-[11px] text-[var(--ink-2)]">
                        {target.toolName}
                      </code>
                      <span className="rounded bg-[var(--inset-soft)] px-1.5 py-px text-[10.5px] text-[var(--ink-3)]">
                        {driverBadgeLabel(target)}
                      </span>
                      <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--ink-3)]">
                        {target.kind === "native" ? (
                          <IconCpu className="size-3" />
                        ) : target.environmentId === SERVER_ENVIRONMENT_ID ? (
                          <IconServer className="size-3" />
                        ) : (
                          <IconDeviceDesktop className="size-3" />
                        )}
                        {target.environmentName}
                      </span>
                      {target.description ? (
                        <span className="truncate text-[var(--ink-4)]">
                          {target.description}
                        </span>
                      ) : null}
                    </div>
                  </div>
                </div>

                {grant.mode === "selected" ? (
                  <Switch
                    aria-label={`授权子代理 ${target.name}`}
                    checked={checked}
                    disabled={!canManage || saving}
                    onCheckedChange={(val) => toggleTarget(target, Boolean(val))}
                  />
                ) : (
                  <StatusPill
                    tone={target.enabled && health.ready ? "ok" : "neutral"}
                  >
                    {target.enabled ? "已挂载" : "未启用"}
                  </StatusPill>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );

  const modeSelectNode = (
    <Select
      disabled={!canManage || saving}
      items={MODE_LABELS}
      onValueChange={(val) =>
        val && void applyPatch({ mode: val as BotAgentGrantMode })
      }
      value={grant.mode}
    >
      <SelectTrigger
        aria-label={"子代理调用范围"}
        className={
          variant === "card"
            ? "bp-select w-full"
            : "w-full min-w-0 sm:w-auto sm:min-w-[195px]"
        }
        size={variant === "card" ? "default" : "sm"}
      >
        <SelectValue>{MODE_LABELS[grant.mode]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{MODE_LABELS.all}</SelectItem>
        <SelectItem value="selected">{MODE_LABELS.selected}</SelectItem>
        <SelectItem value="none">{MODE_LABELS.none}</SelectItem>
      </SelectContent>
    </Select>
  );

  const depthControlNode = (
    <div className="flex items-center gap-2">
      {grant.allowNestedSubagents ? (
        <Select
          disabled={!canManage || saving}
          onValueChange={(val) =>
            val && void applyPatch({ maxDepth: Number(val) })
          }
          value={String(grant.maxDepth)}
        >
          <SelectTrigger aria-label={"最大嵌套层级"} size="sm">
            <SelectValue>{`最多 ${grant.maxDepth} 层`}</SelectValue>
          </SelectTrigger>
          <SelectContent>
            {[1, 2, 3, 4, 5].map((d) => (
              <SelectItem key={d} value={String(d)}>
                {`最多 ${d} 层`}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <Switch
        aria-label={"允许子代理之间嵌套互调"}
        checked={grant.allowNestedSubagents}
        disabled={!canManage || saving}
        onCheckedChange={(v) =>
          void applyPatch({ allowNestedSubagents: Boolean(v) })
        }
      />
    </div>
  );

  if (variant === "card") {
    return (
      <PageRows className="bp-card" data-testid="bot-subagents-section">
        <SettingsRow
          actions={<div className="bp-model">{modeSelectNode}</div>}
          className="bp-srow"
          description={"控制该机器人能否向内置 DSH 或外部智能体实例派发任务。"}
          kind="control"
          title={"子代理调用范围"}
        />

        {grant.mode !== "none" ? (
          <>
            <Separator />
            <SettingsRow
              checked={grant.exposeNamedTools}
              className="bp-srow is-inline"
              description={
                "除通用 subagent_run 外，还将每个可用子代理暴露为独立工具（如 agent_dsh、agent_codex），方便精准选型。"
              }
              disabled={!canManage || saving}
              kind="toggle"
              onCheckedChange={(v) =>
                void applyPatch({ exposeNamedTools: Boolean(v) })
              }
              switchLabel={"挂载为独立具名工具"}
              title={"挂载为独立具名工具"}
            />

            <Separator />
            <SettingsRow
              actions={depthControlNode}
              className="bp-srow is-inline"
              description={
                "开启后，正在运行的子代理可通过本地 MCP 工具桥协同调用其他子代理（自动防循环与深度限流）。"
              }
              kind="control"
              title={"允许子代理之间嵌套互调"}
            />

            <div className="border-t border-[var(--line)]">{targetListNode}</div>
          </>
        ) : null}
      </PageRows>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="bot-subagents-section">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 flex-[1_1_14rem] max-w-[440px] text-sm text-muted-foreground">
          {
            "将已配置的智能体提供方（DSH、Codex、Claude Code、Antigravity、Codebuddy、Devin 等）挂载给这个机器人作为工具去派发任务，支持同步拿回结果或后台并行执行。"
          }
        </p>
        {renderManageLink ? (
          <Button
            nativeButton={false}
            onClick={() => onNavigateAway?.()}
            render={<Link to="/settings/agent-providers" />}
            size="xs"
            variant="outline"
          >
            <IconExternalLink className="size-3.5" />
            {"管理提供方 ↗"}
          </Button>
        ) : null}
      </div>

      <div className="flex flex-col gap-2">
        <Item variant="muted">
          <ItemContent className="flex-[1_1_12rem]">
            <ItemTitle>{"子代理调用范围"}</ItemTitle>
            <ItemDescription>
              {"控制该机器人能否把编码、分析或自动化任务委派给内置或外部子代理。"}
            </ItemDescription>
          </ItemContent>
          <ItemActions className="w-full sm:w-auto">{modeSelectNode}</ItemActions>
        </Item>

        {grant.mode !== "none" ? (
          <>
            <Item variant="muted">
              <ItemContent>
                <ItemTitle>{"挂载为独立具名工具"}</ItemTitle>
                <ItemDescription>
                  {
                    "除通用 subagent_run 外，还将每个可用子代理暴露为独立工具（如 agent_dsh、agent_codex），方便机器人按职责精准挑选。"
                  }
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  aria-label={"挂载为独立具名工具"}
                  checked={grant.exposeNamedTools}
                  disabled={!canManage || saving}
                  onCheckedChange={(v) =>
                    void applyPatch({ exposeNamedTools: Boolean(v) })
                  }
                />
              </ItemActions>
            </Item>

            <Item variant="muted">
              <ItemContent>
                <ItemTitle>{"允许子代理之间嵌套互调"}</ItemTitle>
                <ItemDescription>
                  {
                    "开启后，正在运行的外部智能体（如 Claude / Antigravity）可通过本地 MCP 工具桥调用其他子代理协同工作。"
                  }
                </ItemDescription>
              </ItemContent>
              <ItemActions className="flex items-center gap-2">
                {depthControlNode}
              </ItemActions>
            </Item>
          </>
        ) : null}
      </div>

      {grant.mode !== "none" ? targetListNode : null}
    </div>
  );
}
