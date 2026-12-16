import type { NativeCoreKind } from "@/lib/agent-core/queries";
import {
  AGENT_PROVIDER_PRESETS,
  type AgentDriverKind,
  type AgentInstanceView,
  type AgentProbeState,
} from "@/lib/local-agents";
import type { AgentProfile, Isolation } from "../../../../shared/local-agents";
export type RailRoleFilter = "all" | "core" | "subagent";
export type SelectedWorkbenchTarget =
  | { kind: "native"; target: NativeCoreKind; openAdvanced?: boolean }
  | { kind: "instance"; id: string };
export type DraftEnvRow = {
  id: string;
  originName: string | null;
  name: string;
  value: string;
  sensitive: boolean;
  hasExistingSecret: boolean;
  dirtySecret: boolean;
  dirty: boolean;
};
export type InstanceDraft = {
  name: string;
  slug: string;
  description: string;
  exposeAsTool: boolean;
  commandPath: string;
  homePath: string;
  shadowHomePath: string;
  extraArgsText: string;
  model: string;
  baseUrl: string;
  fixProxy: boolean;
  protocolMode: "auto" | "acp" | "cli";
  acpSource: "registry" | "local";
  acpAgentId: string;
  acpLauncher: "npx" | "uvx" | "binary" | "custom";
  acpPackage: string;
  stdinPrompt: boolean;
  outputFormat: "text" | "jsonl";
  defaultIsolation: "inherit" | Isolation;
  maxProfile: "inherit" | AgentProfile;
  requireStartApproval: boolean;
  envRows: DraftEnvRow[];
};
export type InstanceDraftScalarKey = Exclude<keyof InstanceDraft, "envRows">;
export function isCreatableProviderDriver(driver: AgentDriverKind): boolean {
  return driver !== "builtin";
}

export const CREATABLE_PROVIDER_PRESETS = AGENT_PROVIDER_PRESETS.filter(
  (preset) =>
    isCreatableProviderDriver(preset.driver) && preset.key !== "builtin",
);
export const INSTANCE_DRAFT_SCALAR_KEYS: ReadonlyArray<InstanceDraftScalarKey> =
  [
    "name",
    "slug",
    "description",
    "exposeAsTool",
    "commandPath",
    "homePath",
    "shadowHomePath",
    "extraArgsText",
    "model",
    "baseUrl",
    "fixProxy",
    "protocolMode",
    "acpSource",
    "acpAgentId",
    "acpLauncher",
    "acpPackage",
    "stdinPrompt",
    "outputFormat",
    "defaultIsolation",
    "maxProfile",
    "requireStartApproval",
  ];
export function mergeEnvRows(
  currentRows: readonly DraftEnvRow[],
  nextServerRows: readonly DraftEnvRow[],
  deletedEnvNames: ReadonlySet<string>,
): DraftEnvRow[] {
  const localByOrigin = new Map<string, DraftEnvRow>();
  for (const row of currentRows) {
    if (row.originName !== null) {
      localByOrigin.set(row.originName, row);
    }
  }
  const merged: DraftEnvRow[] = [];
  const seenServerOrigins = new Set<string>();
  for (const srvRow of nextServerRows) {
    if (deletedEnvNames.has(srvRow.name)) {
      continue;
    }
    seenServerOrigins.add(srvRow.name);
    const localMatch = localByOrigin.get(srvRow.name);
    if (localMatch?.dirty) {
      merged.push(localMatch);
    } else {
      merged.push(srvRow);
    }
  }
  for (const row of currentRows) {
    if (
      row.originName !== null &&
      row.dirty &&
      !seenServerOrigins.has(row.originName) &&
      !deletedEnvNames.has(row.originName)
    ) {
      merged.push(row);
    }
  }
  for (const row of currentRows) {
    if (row.originName === null) {
      merged.push(row);
    }
  }
  return merged;
}

export function mergeInstanceDraft(
  currentDraft: InstanceDraft,
  nextServerDraft: InstanceDraft,
  dirtyKeys: ReadonlySet<InstanceDraftScalarKey>,
  deletedEnvNames: ReadonlySet<string>,
): InstanceDraft {
  const merged: InstanceDraft = {
    ...nextServerDraft,
    envRows: mergeEnvRows(
      currentDraft.envRows,
      nextServerDraft.envRows,
      deletedEnvNames,
    ),
  };
  for (const key of INSTANCE_DRAFT_SCALAR_KEYS) {
    if (dirtyKeys.has(key)) {
      (merged as Record<string, unknown>)[key] = currentDraft[key];
    }
  }
  return merged;
}

export function parseArgsText(raw: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (let m = re.exec(raw); m !== null; m = re.exec(raw)) {
    const val = m[1] ?? m[2] ?? m[3] ?? "";
    if (val) tokens.push(val);
  }
  return tokens;
}

export function formatArgsText(args: readonly string[] | undefined): string {
  if (!args?.length) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg))
    .join(" ");
}

const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 校验环境变量草稿行：阻断非法变量名、重复变量名以及有值无名的行，
 * 避免与服务端 `encodeEnvVars` 的静默过滤产生落差。
 */
export function validateEnvRows(
  rows: readonly DraftEnvRow[],
): { ok: true } | { ok: false; message: string } {
  const seen = new Set<string>();
  for (const row of rows) {
    const cleanName = row.name.trim();
    if (!cleanName) {
      if (row.value.trim().length > 0 || (row.hasExistingSecret && !row.dirtySecret)) {
        return {
          ok: false,
          message: "存在未填写变量名的环境变量行，请补充变量名或移除该行",
        };
      }
      continue;
    }
    if (!ENV_VAR_NAME_RE.test(cleanName)) {
      return {
        ok: false,
        message: `环境变量名「${cleanName}」格式无效，仅支持字母、数字与下划线且不能以数字开头`,
      };
    }
    if (seen.has(cleanName)) {
      return {
        ok: false,
        message: `环境变量名「${cleanName}」重复，请合并或移除重复项`,
      };
    }
    seen.add(cleanName);
  }
  return { ok: true };
}

export function buildDraftFromInstance(inst: AgentInstanceView): InstanceDraft {
  const cfg = inst.config ?? {};
  return {
    name: inst.name,
    slug: inst.slug,
    description: inst.description ?? "",
    exposeAsTool: inst.exposeAsTool,
    commandPath: cfg.commandPath ?? "",
    homePath: cfg.homePath ?? "",
    shadowHomePath: cfg.shadowHomePath ?? "",
    extraArgsText: formatArgsText(cfg.extraArgs),
    model: cfg.model ?? "",
    baseUrl: cfg.baseUrl ?? "",
    fixProxy: cfg.fixProxy !== false,
    protocolMode: cfg.protocolMode ?? "auto",
    acpSource: cfg.acpSource ?? "local",
    acpAgentId: cfg.acpAgentId ?? "",
    acpLauncher: cfg.acpLauncher ?? "npx",
    acpPackage: cfg.acpPackage ?? "",
    stdinPrompt: cfg.stdinPrompt !== false,
    outputFormat: cfg.outputFormat ?? "text",
    defaultIsolation: cfg.defaultIsolation ?? "inherit",
    maxProfile: cfg.maxProfile ?? "inherit",
    requireStartApproval: cfg.requireStartApproval === true,
    envRows: (inst.envVars ?? []).map((ev, idx) => ({
      id: `${ev.name}-${idx}`,
      originName: ev.name,
      name: ev.name,
      value: ev.sensitive ? "" : ev.value,
      sensitive: ev.sensitive,
      hasExistingSecret: ev.sensitive && ev.hasValue,
      dirtySecret: false,
      dirty: false,
    })),
  };
}

export const ANTIGRAVITY_PROTOCOL_LABELS: Record<
  InstanceDraft["protocolMode"],
  string
> = {
  auto: "自动（优先原生连接）",
  acp: "仅原生协议连接",
  cli: "仅命令行模式",
};
export const RUNTIME_SOURCE_LABELS: Record<
  NonNullable<AgentProbeState["runtimeSource"]>,
  string
> = {
  managed: "托管版",
  system: "系统版",
  custom: "自定义",
};
export const RAIL_FILTER_TABS = [
  { value: "all" as const, label: "全部" },
  { value: "core" as const, label: "Bot 核心" },
  { value: "subagent" as const, label: "子代理" },
];
export function withRuntimeSource(
  text: string,
  runtimeSource: AgentProbeState["runtimeSource"],
): string {
  if (!runtimeSource) return text;
  const label = RUNTIME_SOURCE_LABELS[runtimeSource];
  if (!label || text.includes(label)) return text;
  return `${text} · ${label}`;
}

export function describeInstanceStatus(inst: AgentInstanceView): {
  text: string;
  tone: "muted" | "ok" | "warn";
} {
  if (!inst.enabled) {
    return { text: "已禁用", tone: "muted" };
  }
  if (!inst.environmentOnline) {
    return { text: "所在环境离线", tone: "warn" };
  }
  const probe = inst.probe;
  if (!probe) {
    return { text: "可用 · 待检测", tone: "muted" };
  }
  if (probe.status === "missing" || probe.status === "error") {
    const detail = probe.message ? ` · ${probe.message}` : "";
    return {
      text: `${probe.status === "missing" ? "未找到" : "异常"}${detail}`,
      tone: "warn",
    };
  }
  if (probe.status === "unauthenticated" || probe.authenticated === false) {
    const base = `未认证${probe.message ? ` · ${probe.message}` : ""}`;
    return {
      text: withRuntimeSource(base, probe.runtimeSource),
      tone: "warn",
    };
  }
  if (probe.authenticated === true) {
    const base =
      probe.authLabel && probe.authLabel !== "已认证"
        ? `已认证 · ${probe.authLabel}`
        : "已认证";
    return {
      text: withRuntimeSource(base, probe.runtimeSource),
      tone: "ok",
    };
  }
  if (probe.authLabel === "已检测") {
    return {
      text: withRuntimeSource("已检测到，未完成认证", probe.runtimeSource),
      tone: "warn",
    };
  }
  if (probe.authLabel) {
    return {
      text: withRuntimeSource(probe.authLabel, probe.runtimeSource),
      tone: "ok",
    };
  }
  return {
    text: withRuntimeSource(probe.message || "可用", probe.runtimeSource),
    tone: "ok",
  };
}

export function formatVersionTag(
  version: string | null | undefined,
): string | null {
  const trimmed = version?.trim();
  if (!trimmed) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function roleChipTone(
  variant: "core-default" | "core" | "subagent" | "muted",
): string {
  if (variant === "core-default") {
    return "bg-[var(--accent-soft)] text-[var(--accent-ink)]";
  }
  if (variant === "subagent") {
    return "bg-[var(--sem-success-soft)] text-[var(--sem-success)]";
  }
  if (variant === "core") {
    return "bg-[var(--inset)] text-[var(--ink-2)]";
  }
  return "bg-[var(--inset-soft)] text-[var(--ink-4)]";
}

export function statusDotClass(
  tone: "ok" | "warn" | "danger" | "neutral" | "muted",
) {
  if (tone === "ok") return "bg-[var(--sem-success)]";
  if (tone === "warn") return "bg-[var(--sem-warn)]";
  if (tone === "danger") return "bg-[var(--sem-danger)]";
  return "bg-[var(--ink-4)]";
}
