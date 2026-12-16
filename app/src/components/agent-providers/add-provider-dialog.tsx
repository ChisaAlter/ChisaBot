import { IconSearch } from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { SettingsTabs } from "@/components/settings/settings-primitives";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import {
  type AcpRegistryEntry,
  type AgentInstanceView,
  type AgentProviderPreset,
  acpRegistryQueryOptions,
  createAgentInstance,
} from "@/lib/local-agents";
import { DriverIcon } from "./driver-icon";
import { CREATABLE_PROVIDER_PRESETS } from "./instance-draft";
export function nextUniqueProviderSlug(
  baseSlug: string,
  existingSlugs: readonly string[],
): string {
  const taken = new Set(
    existingSlugs.map((slug) => slug.trim().toLowerCase()).filter(Boolean),
  );
  const base = baseSlug.trim().toLowerCase();
  if (!taken.has(base)) return baseSlug;
  let suffix = 2;
  while (taken.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseSlug}-${suffix}`;
}

export function AddProviderDialog({
  open,
  onOpenChange,
  environmentId,
  existingSlugs,
  onClaimFocusEpoch,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  environmentId: string;
  existingSlugs: readonly string[];
  onClaimFocusEpoch: () => number;
  onCreated: (instance: AgentInstanceView, focusEpoch: number) => void;
}) {
  const [tab, setTab] = useState<"presets" | "acp">("presets");
  const [search, setSearch] = useState("");
  const [creatingKey, setCreatingKey] = useState<string | null>(null);

  const acpQuery = useQuery({
    ...acpRegistryQueryOptions(search),
    enabled: open && tab === "acp",
  });

  const handleAddPreset = async (preset: AgentProviderPreset) => {
    if (!environmentId || creatingKey) return;
    const opEpoch = onClaimFocusEpoch();
    setCreatingKey(preset.key);
    try {
      const created = await createAgentInstance({
        environmentId,
        driver: preset.driver,
        name: preset.name,
        slug: nextUniqueProviderSlug(preset.slug, existingSlugs),
        description: preset.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: preset.config,
      });
      toast.success(
        `已添加「${created.name}」（默认禁用，确认路径与认证后再启用）`,
      );
      onCreated(created, opEpoch);
      onOpenChange(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "添加提供方失败");
    } finally {
      setCreatingKey(null);
    }
  };

  const handleAddAcpEntry = async (entry: AcpRegistryEntry) => {
    if (!environmentId || creatingKey) return;
    const opEpoch = onClaimFocusEpoch();
    setCreatingKey(entry.id);
    try {
      const created = await createAgentInstance({
        environmentId,
        driver: "acp",
        name: entry.name,
        slug: nextUniqueProviderSlug(entry.id, existingSlugs),
        description: entry.description,
        enabled: false,
        allowAsCore: false,
        allowAsSubagent: true,
        exposeAsTool: false,
        config: {
          acpSource: "registry",
          acpAgentId: entry.id,
          acpLauncher: entry.launcher,
          acpPackage: entry.packageSpec,
          commandPath: entry.launcher === "binary" ? entry.id : null,
          extraArgs: entry.args,
        },
        envVars: (entry.envHints ?? []).map((envName) => ({
          name: envName,
          value: "",
          sensitive: true,
        })),
      });
      toast.success(
        `已从 ACP Registry 添加「${created.name}」（默认禁用，确认参数与认证后再启用）`,
      );
      onCreated(created, opEpoch);
      onOpenChange(false);
    } catch (error) {
      toast.error(
        error instanceof Error ? error.message : "添加 ACP 智能体失败",
      );
    } finally {
      setCreatingKey(null);
    }
  };

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-h-[82svh] overflow-hidden sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle>{"添加智能体提供方"}</DialogTitle>
          <DialogDescription>
            {
              "选择常用编程智能体（支持同一提供方添加多个独立账号实例），或从扩展智能体目录搜索接入。"
            }
          </DialogDescription>
        </DialogHeader>

        <SettingsTabs
          ariaLabel="提供方来源"
          items={[
            { id: "presets" as const, label: "内置提供方预设" },
            { id: "acp" as const, label: "扩展智能体目录" },
          ]}
          onChange={setTab}
          value={tab}
        />

        {tab === "presets" ? (
          <div className="grid max-h-[52svh] grid-cols-1 gap-2 overflow-y-auto pr-1 sm:grid-cols-2">
            {CREATABLE_PROVIDER_PRESETS.map((preset) => (
              <button
                className="flex flex-col items-start gap-1.5 rounded-xl border border-border/70 bg-card/60 p-3.5 text-left transition-colors hover:border-primary/50 hover:bg-muted/40 disabled:opacity-50"
                disabled={Boolean(creatingKey)}
                key={preset.key}
                onClick={() => void handleAddPreset(preset)}
                type="button"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <DriverIcon
                      driver={preset.driver}
                      framed
                      size="sm"
                      slug={preset.slug}
                    />
                    <span className="text-sm font-medium">{preset.name}</span>
                  </div>
                  <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
                    {preset.vendor}
                  </span>
                </div>
                <p className="line-clamp-2 text-xs text-muted-foreground">
                  {preset.description}
                </p>
              </button>
            ))}
          </div>
        ) : (
          <div className="flex max-h-[52svh] flex-col gap-3 overflow-hidden">
            <div className="relative">
              <IconSearch className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
              <Input
                className="pl-9"
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索扩展智能体（如 codebuddy、devin、goose、qwen…）"
                value={search}
              />
            </div>
            <div className="flex flex-1 flex-col gap-2 overflow-y-auto pr-1">
              {acpQuery.isPending ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {"正在检索扩展智能体目录…"}
                </div>
              ) : acpQuery.isError ? (
                <div
                  className="flex flex-col items-center gap-2 py-6 text-center text-xs text-[var(--sem-danger)]"
                  role="alert"
                >
                  <span>
                    {acpQuery.error instanceof Error
                      ? acpQuery.error.message
                      : "加载扩展智能体目录失败，请重试。"}
                  </span>
                  <Button
                    disabled={acpQuery.isFetching}
                    onClick={() => void acpQuery.refetch()}
                    size="xs"
                    type="button"
                    variant="outline"
                  >
                    {acpQuery.isFetching ? "重试中…" : "重试"}
                  </Button>
                </div>
              ) : (acpQuery.data?.entries ?? []).length === 0 ? (
                <div className="py-6 text-center text-xs text-muted-foreground">
                  {"没有找到匹配的扩展智能体。"}
                </div>
              ) : (
                (acpQuery.data?.entries ?? []).map((entry) => (
                  <div
                    className="flex items-center justify-between gap-3 rounded-xl border border-border/70 bg-card/60 p-3"
                    key={entry.id}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-medium">
                          {entry.name}
                        </span>
                        {entry.version ? (
                          <span className="font-mono text-[11px] text-muted-foreground">
                            {`v${entry.version}`}
                          </span>
                        ) : null}
                        <span className="rounded bg-muted px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                          {entry.launcher}
                        </span>
                      </div>
                      <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">
                        {entry.description}
                      </p>
                    </div>
                    <Button
                      disabled={Boolean(creatingKey)}
                      onClick={() => void handleAddAcpEntry(entry)}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      {creatingKey === entry.id ? "添加中…" : "添加"}
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
