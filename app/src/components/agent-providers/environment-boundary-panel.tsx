import { IconFolderPlus } from "@tabler/icons-react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { toast } from "@/components/ui/toast";
import { saveEnvironmentSettingsMutationOptions } from "@/lib/agent-core/mutations";
import type { AgentEnvironmentSummary } from "@/lib/local-agents";
import {
  AGENT_PROFILES,
  type AgentProfile,
  ISOLATION_INFO,
  ISOLATIONS,
  type Isolation,
  PROFILE_INFO,
} from "../../../../shared/local-agents";
export function EnvironmentBoundaryPanel({
  env,
  envState,
  readOnly,
  authorizingDefaultWorkspace,
  onAuthorizeDefaultWorkspace,
}: {
  env: AgentEnvironmentSummary;
  envState: {
    settings: {
      profile: AgentProfile;
      isolation: Isolation;
      network: boolean;
      workspaceRoots: string[];
      memberAccess: boolean;
    };
    effectiveRoots: string[];
    envRoots: string[];
  };
  readOnly: boolean;
  authorizingDefaultWorkspace: boolean;
  onAuthorizeDefaultWorkspace: () => void;
}) {
  const queryClient = useQueryClient();
  const saveEnvironmentSettingsMutation = useMutation(
    saveEnvironmentSettingsMutationOptions(queryClient),
  );
  const [profile, setProfile] = useState<AgentProfile>(
    envState.settings.profile,
  );
  const [isolation, setIsolation] = useState<Isolation>(
    envState.settings.isolation,
  );
  const [network, setNetwork] = useState<boolean>(envState.settings.network);
  const [memberAccess, setMemberAccess] = useState<boolean>(
    envState.settings.memberAccess,
  );
  const [rootsText, setRootsText] = useState<string>(
    (envState.settings.workspaceRoots.length
      ? envState.settings.workspaceRoots
      : envState.effectiveRoots
    ).join("\n"),
  );
  const [prevRootsKey, setPrevRootsKey] = useState(
    envState.effectiveRoots.join("\n"),
  );
  const currentRootsKey = envState.effectiveRoots.join("\n");
  if (currentRootsKey !== prevRootsKey) {
    setPrevRootsKey(currentRootsKey);
    setRootsText(
      (envState.settings.workspaceRoots.length
        ? envState.settings.workspaceRoots
        : envState.effectiveRoots
      ).join("\n"),
    );
  }
  const saving = saveEnvironmentSettingsMutation.isPending;

  const handleSave = async () => {
    try {
      const workspaceRoots = rootsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      await saveEnvironmentSettingsMutation.mutateAsync({
        envId: env.id,
        patch: {
          profile,
          isolation,
          network,
          workspaceRoots,
          ...(env.kind === "server" ? { memberAccess } : {}),
        },
      });
      toast.success("已保存当前运行环境的工作区与隔离设置");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "保存环境设置失败");
    }
  };

  return (
    <div className="flex flex-col gap-3 rounded-2xl border border-[var(--glass-border)] bg-[var(--glass-bg)] p-4 shadow-[var(--glass-shadow-sm)]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-[1_1_14rem]">
          <div className="break-words text-sm font-semibold text-[var(--ink-1)] [overflow-wrap:anywhere]">
            {`「${env.name}」受控工作区与默认沙盒边界`}
          </div>
          <div className="text-xs text-[var(--ink-3)]">
            {env.kind === "server"
              ? "服务器本机运行外部核心与子代理时仅允许访问下列受控工作目录（也可通过环境变量 CHISABOT_SERVER_AGENT_ROOTS 预设）。"
              : "外部核心与子代理在该电脑上运行时遵循以下权限档位、隔离方式与允许访问的根目录。"}
          </div>
        </div>
        {!readOnly ? (
          <div className="flex flex-wrap items-center gap-2">
            {env.kind === "device" && envState.effectiveRoots.length === 0 ? (
              <Button
                disabled={authorizingDefaultWorkspace}
                onClick={onAuthorizeDefaultWorkspace}
                size="sm"
                type="button"
                variant="outline"
              >
                <IconFolderPlus className="size-3.5" />
                {authorizingDefaultWorkspace ? "授权中…" : "一键授权默认工作区"}
              </Button>
            ) : null}
            <Button
              disabled={saving}
              onClick={() => void handleSave()}
              size="sm"
              type="button"
            >
              {saving ? "保存中…" : "保存环境边界"}
            </Button>
          </div>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <div className="flex flex-col gap-1">
          <div className="text-xs font-medium text-[var(--ink-3)]">
            {"权限档位"}
          </div>
          <Select
            disabled={readOnly}
            onValueChange={(v) => v && setProfile(v as AgentProfile)}
            value={profile}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {PROFILE_INFO[profile]?.label ?? profile}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {AGENT_PROFILES.map((p) => (
                <SelectItem key={p} value={p}>
                  {`${PROFILE_INFO[p].label} — ${PROFILE_INFO[p].description}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex flex-col gap-1">
          <div className="text-xs font-medium text-[var(--ink-3)]">
            {"默认隔离方式"}
          </div>
          <Select
            disabled={readOnly}
            onValueChange={(v) => v && setIsolation(v as Isolation)}
            value={isolation}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {ISOLATION_INFO[isolation]?.label ?? isolation}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {ISOLATIONS.map((iso) => (
                <SelectItem key={iso} value={iso}>
                  {`${ISOLATION_INFO[iso].label} — ${ISOLATION_INFO[iso].description}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        <div className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2">
          <div>
            <div className="text-xs font-medium text-[var(--ink-1)]">
              {"允许子代理联网"}
            </div>
            <div className="text-[11px] text-[var(--ink-3)]">
              {"外部 CLI 调用云端模型通常需要联网"}
            </div>
          </div>
          <Switch
            checked={network}
            disabled={readOnly}
            onCheckedChange={(v) => setNetwork(Boolean(v))}
          />
        </div>
      </div>

      {env.kind === "server" ? (
        <div className="flex items-center justify-between rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2">
          <div>
            <div className="text-xs font-medium text-[var(--ink-1)]">
              {"允许普通用户使用服务器本机智能体"}
            </div>
            <div className="text-[11px] text-[var(--ink-3)]">
              {
                "默认关闭：普通用户看不到此运行环境，授权与执行都会被拒；管理员始终可用"
              }
            </div>
          </div>
          <Switch
            checked={memberAccess}
            disabled={readOnly}
            onCheckedChange={(v) => setMemberAccess(Boolean(v))}
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <div className="text-xs font-medium text-[var(--ink-3)]">
          {"允许智能体访问的工作目录（每行一个绝对路径）"}
        </div>
        <Textarea
          className="min-h-[72px] font-mono text-xs"
          disabled={readOnly}
          onChange={(e) => setRootsText(e.target.value)}
          placeholder={
            env.platform === "win32"
              ? "例如：C:\\Projects\\MyApp"
              : "例如：/srv/workspaces/my-app"
          }
          value={rootsText}
        />
      </div>
    </div>
  );
}
