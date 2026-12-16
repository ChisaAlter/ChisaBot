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
import type {
  AgentEnvironmentSummary,
  DeviceAgentPatch,
} from "@/lib/local-agents";
import {
  AGENT_PROFILES,
  type AgentProfile,
  ISOLATION_INFO,
  ISOLATIONS,
  type Isolation,
  PROFILE_INFO,
} from "../../../../shared/local-agents";

type EditableAgentProfile = Exclude<AgentProfile, "full">;

const EDITABLE_PROFILES: readonly EditableAgentProfile[] =
  AGENT_PROFILES.filter(
    (p): p is EditableAgentProfile => p !== "full",
  );

function normalizeEditableProfile(
  profile: AgentProfile,
): EditableAgentProfile {
  return profile === "full" ? "workspace" : profile;
}

type BoundaryField =
  | "profile"
  | "isolation"
  | "network"
  | "memberAccess"
  | "workspaceRoots";

type BoundaryDraft = {
  profile: EditableAgentProfile;
  isolation: Isolation;
  network: boolean;
  memberAccess: boolean;
  rootsText: string;
};

function buildBoundaryDraft(settings: {
  profile: AgentProfile;
  isolation: Isolation;
  network: boolean;
  workspaceRoots: string[];
  memberAccess: boolean;
}): BoundaryDraft {
  return {
    profile: normalizeEditableProfile(settings.profile),
    isolation: settings.isolation,
    network: settings.network,
    memberAccess: settings.memberAccess,
    rootsText: settings.workspaceRoots.join("\n"),
  };
}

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
  const serverDraft = buildBoundaryDraft(envState.settings);
  const serverKey = [
    env.id,
    serverDraft.profile,
    serverDraft.isolation,
    serverDraft.network ? "1" : "0",
    serverDraft.memberAccess ? "1" : "0",
    serverDraft.rootsText,
  ].join("\0");

  const [editor, setEditor] = useState<{
    draft: BoundaryDraft;
    dirty: ReadonlySet<BoundaryField>;
  }>(() => ({
    draft: serverDraft,
    dirty: new Set(),
  }));
  const [prevSync, setPrevSync] = useState({ envId: env.id, serverKey });

  if (prevSync.envId !== env.id) {
    setPrevSync({ envId: env.id, serverKey });
    setEditor({ draft: serverDraft, dirty: new Set() });
  } else if (prevSync.serverKey !== serverKey) {
    setPrevSync({ envId: env.id, serverKey });
    setEditor((prev) => ({
      draft: {
        profile: prev.dirty.has("profile")
          ? prev.draft.profile
          : serverDraft.profile,
        isolation: prev.dirty.has("isolation")
          ? prev.draft.isolation
          : serverDraft.isolation,
        network: prev.dirty.has("network")
          ? prev.draft.network
          : serverDraft.network,
        memberAccess: prev.dirty.has("memberAccess")
          ? prev.draft.memberAccess
          : serverDraft.memberAccess,
        rootsText: prev.dirty.has("workspaceRoots")
          ? prev.draft.rootsText
          : serverDraft.rootsText,
      },
      dirty: prev.dirty,
    }));
  }

  const { draft, dirty } = editor;
  const updateField = <K extends keyof BoundaryDraft>(
    field: BoundaryField,
    key: K,
    value: BoundaryDraft[K],
  ) => {
    setEditor((prev) => {
      const nextDirty = new Set(prev.dirty);
      nextDirty.add(field);
      return {
        draft: { ...prev.draft, [key]: value },
        dirty: nextDirty,
      };
    });
  };
  const saving = saveEnvironmentSettingsMutation.isPending;
  const controlsDisabled = readOnly || saving;

  const handleSave = async () => {
    if (saving) return;
    const patch: DeviceAgentPatch = {};
    const submitted = { ...draft };
    const legacyFullNeedsCoercion = envState.settings.profile === "full";
    if (dirty.has("profile") || legacyFullNeedsCoercion) {
      patch.profile = submitted.profile;
    }
    if (dirty.has("isolation")) {
      patch.isolation = submitted.isolation;
    }
    if (dirty.has("network")) {
      patch.network = submitted.network;
    }
    if (env.kind === "server" && dirty.has("memberAccess")) {
      patch.memberAccess = submitted.memberAccess;
    }
    if (dirty.has("workspaceRoots")) {
      patch.workspaceRoots = submitted.rootsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    }
    if (Object.keys(patch).length === 0) {
      toast.info("没有需要保存的修改");
      return;
    }
    try {
      const savedSettings = await saveEnvironmentSettingsMutation.mutateAsync({
        envId: env.id,
        patch,
      });
      const committed = buildBoundaryDraft(savedSettings);
      setEditor((prev) => {
        const nextDirty = new Set(prev.dirty);
        const nextDraft = { ...prev.draft };
        if (
          patch.profile !== undefined &&
          prev.draft.profile === submitted.profile
        ) {
          nextDraft.profile = committed.profile;
          nextDirty.delete("profile");
        }
        if (
          patch.isolation !== undefined &&
          prev.draft.isolation === submitted.isolation
        ) {
          nextDraft.isolation = committed.isolation;
          nextDirty.delete("isolation");
        }
        if (
          patch.network !== undefined &&
          prev.draft.network === submitted.network
        ) {
          nextDraft.network = committed.network;
          nextDirty.delete("network");
        }
        if (
          patch.memberAccess !== undefined &&
          prev.draft.memberAccess === submitted.memberAccess
        ) {
          nextDraft.memberAccess = committed.memberAccess;
          nextDirty.delete("memberAccess");
        }
        if (
          patch.workspaceRoots !== undefined &&
          prev.draft.rootsText === submitted.rootsText
        ) {
          nextDraft.rootsText = committed.rootsText;
          nextDirty.delete("workspaceRoots");
        }
        return { draft: nextDraft, dirty: nextDirty };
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
            disabled={controlsDisabled}
            onValueChange={(v) =>
              v &&
              updateField("profile", "profile", v as EditableAgentProfile)
            }
            value={draft.profile}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {PROFILE_INFO[draft.profile]?.label ?? draft.profile}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {EDITABLE_PROFILES.map((p) => (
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
            disabled={controlsDisabled}
            onValueChange={(v) =>
              v && updateField("isolation", "isolation", v as Isolation)
            }
            value={draft.isolation}
          >
            <SelectTrigger className="w-full" size="sm">
              <SelectValue>
                {ISOLATION_INFO[draft.isolation]?.label ?? draft.isolation}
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
            checked={draft.network}
            disabled={controlsDisabled}
            onCheckedChange={(v) =>
              updateField("network", "network", Boolean(v))
            }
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
            checked={draft.memberAccess}
            disabled={controlsDisabled}
            onCheckedChange={(v) =>
              updateField("memberAccess", "memberAccess", Boolean(v))
            }
          />
        </div>
      ) : null}

      <div className="flex flex-col gap-1">
        <div className="text-xs font-medium text-[var(--ink-3)]">
          {"允许智能体访问的工作目录（每行一个绝对路径）"}
        </div>
        {envState.envRoots.length > 0 ? (
          <div className="rounded-xl border border-[var(--line)] bg-[var(--stage-bg)] px-3 py-2 text-[11px] text-[var(--ink-3)]">
            <div className="font-medium text-[var(--ink-2)]">
              {"环境变量预设目录（自动继承生效，无需重复写入下方）"}
            </div>
            <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[11px] text-[var(--ink-2)]">
              {envState.envRoots.map((root) => (
                <code
                  className="rounded bg-[var(--inset-soft)] px-1.5 py-0.5"
                  key={root}
                >
                  {root}
                </code>
              ))}
            </div>
          </div>
        ) : null}
        <Textarea
          className="min-h-[72px] font-mono text-xs"
          disabled={controlsDisabled}
          onChange={(e) =>
            updateField("workspaceRoots", "rootsText", e.target.value)
          }
          placeholder={
            env.platform === "win32"
              ? "例如：C:\\Projects\\MyApp"
              : "例如：/srv/workspaces/my-app"
          }
          value={draft.rootsText}
        />
      </div>
    </div>
  );
}
