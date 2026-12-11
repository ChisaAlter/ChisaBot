import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  type DeploymentCapabilities,
  deploymentCapabilitiesQueryOptions,
} from "@/lib/deployment/queries";
import {
  type PcEnvironmentProfile,
  type PcLocalState,
  pcBridge,
  usePcLocal,
} from "@/lib/pc-bridge";

export type DeploymentKind = "local" | "cloud-https" | "cloud-ssh";

/**
 * 即使桌面端 `listProfiles()` 尚未包含 `local` 条目（例如旧云端配置），也在前端兜底提供
 * 「本地模式」入口，确保用户始终可一键切换至本地模式。
 */
export function mergeWithLocalFallbackProfile(
  profiles: readonly PcEnvironmentProfile[],
  deploymentKind: DeploymentKind | undefined,
  canSwitch: boolean,
): PcEnvironmentProfile[] {
  if (!canSwitch) return [...profiles];
  const hasLocal = profiles.some(
    (item) => item.id === "local" || item.kind === "local",
  );
  if (hasLocal) return [...profiles];
  return [
    {
      id: "local",
      kind: "local",
      name: "本地模式",
      isActive: deploymentKind === "local",
    },
    ...profiles,
  ];
}

export type RuntimeModeKind =
  | "local"
  | "cloud-https"
  | "cloud-ssh"
  | "mismatch"
  | "unknown";

export type RuntimeModeTone = "ok" | "accent" | "warn" | "neutral";

export type ResolvedRuntimeMode = {
  kind: RuntimeModeKind;
  tone: RuntimeModeTone;
  /** 仅当桌面壳与后端均未冲突且确认为本地模式时为 true。 */
  isLocal: boolean;
  isCloud: boolean;
  isMismatch: boolean;
  /** 是否在主界面顶栏与侧边栏展示运行模式指示器。 */
  visible: boolean;
  /** 顶栏紧凑药丸文案（本地 / 云端 / 模式异常）。 */
  shortLabel: string;
  /** 完整模式名称。 */
  fullLabel: string;
  /** 侧边栏单行展示的精简目标地址（如 ayase.cn:8443 / 127.0.0.1:18431）。 */
  endpointLabel: string;
  /** 侧边栏状态条主标题。 */
  sidebarLabel: string;
  /** 底栏账号静默微标与菜单右侧简短提示（如 本地 / ayase.cn:8443 / SSH · vps.example / 模式异常）。 */
  tinyLabel: string;
  /** 悬停完整说明与冲突诊断。 */
  tooltip: string;
  /** 仅在 isMismatch === true 时提供的冲突原因说明。 */
  mismatchDetail?: string;
};

/** 从完整服务器 URL 提取适合侧栏与药丸提示的简洁主机名（含非默认端口）。 */
export function formatRuntimeEndpointHost(
  rawUrl: string | null | undefined,
): string {
  const trimmed = rawUrl?.trim() ?? "";
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.host || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  }
}

function shellKindLabel(
  kind: PcLocalState["deploymentKind"] | undefined,
): string {
  if (kind === "local") return "本地模式";
  if (kind === "cloud-ssh") return "云端模式（SSH 隧道）";
  if (kind === "cloud-https") return "云端模式（HTTPS）";
  return "未知环境";
}

function backendModeLabel(
  mode: DeploymentCapabilities["deploymentMode"] | undefined,
): string {
  if (mode === "desktop-local") return "本机嵌入式服务";
  if (mode === "server") return "云端服务端";
  return "未知服务端";
}

export function resolveRuntimeMode(input: {
  hasPcBridge: boolean;
  pcLocal: PcLocalState | null | undefined;
  capabilities: DeploymentCapabilities | null | undefined;
  locationHost?: string | null;
}): ResolvedRuntimeMode {
  const { hasPcBridge, pcLocal, capabilities } = input;
  const locationHost = input.locationHost?.trim() ?? "";
  const shellKind = pcLocal?.deploymentKind;
  const serverMode = capabilities?.deploymentMode;

  const shellKnown = shellKind !== undefined;
  const serverKnown = serverMode !== undefined;

  // 1. 桌面壳与实际后端运行模式发生冲突：高优先级告警，防止用户误以为在本地却连着云端（或反之）。
  if (shellKnown && serverKnown) {
    const shellIsLocal = shellKind === "local";
    const serverIsLocal = serverMode === "desktop-local";
    if (shellIsLocal !== serverIsLocal) {
      const host =
        formatRuntimeEndpointHost(pcLocal?.serverUrl) ||
        pcLocal?.sshTunnel?.host?.trim() ||
        locationHost;
      const mismatchDetail = shellIsLocal
        ? `桌面端显示为「${shellKindLabel(shellKind)}」，但当前实际连接的是「${backendModeLabel(serverMode)}」${host ? `（${host}）` : ""}。请前往「运行环境」核查并重新切换。`
        : `桌面端显示为「${shellKindLabel(shellKind)}」，但当前实际连接的是「${backendModeLabel(serverMode)}」。请前往「运行环境」核查并重新切换。`;
      return {
        kind: "mismatch",
        tone: "warn",
        isLocal: false,
        isCloud: false,
        isMismatch: true,
        visible: true,
        shortLabel: "模式异常",
        fullLabel: "运行模式异常",
        endpointLabel: host || "状态不一致",
        sidebarLabel: "运行模式异常",
        tinyLabel: "模式异常",
        tooltip: mismatchDetail,
        mismatchDetail,
      };
    }
  }

  // 2. 桌面壳已知时以桌面壳为准，否则回退到后端 /api/capabilities 的 deploymentMode。
  let kind: RuntimeModeKind = "unknown";
  if (shellKind) {
    kind = shellKind;
  } else if (serverMode === "desktop-local") {
    kind = "local";
  } else if (serverMode === "server") {
    kind = "cloud-https";
  }

  if (kind === "unknown") {
    return {
      kind: "unknown",
      tone: "neutral",
      isLocal: false,
      isCloud: false,
      isMismatch: false,
      visible: false,
      shortLabel: "",
      fullLabel: "",
      endpointLabel: "",
      sidebarLabel: "",
      tinyLabel: "",
      tooltip: "",
    };
  }

  if (kind === "local") {
    const port = pcLocal?.localServer?.port;
    const localAddress = port
      ? `http://127.0.0.1:${port}`
      : pcLocal?.serverUrl?.trim() || "";
    const endpointLabel = port
      ? `127.0.0.1:${port}`
      : formatRuntimeEndpointHost(localAddress) || "本机服务";
    return {
      kind: "local",
      tone: "ok",
      isLocal: true,
      isCloud: false,
      isMismatch: false,
      visible: true,
      shortLabel: "本地",
      fullLabel: "本地模式",
      endpointLabel,
      sidebarLabel: "本地模式",
      tinyLabel: "本地",
      tooltip: localAddress
        ? `本地模式 · 本机数据与服务（${localAddress}）`
        : "本地模式 · 本机数据与服务",
    };
  }

  if (kind === "cloud-ssh") {
    const host =
      pcLocal?.sshTunnel?.host?.trim() ||
      pcLocal?.profileName?.trim() ||
      "SSH 隧道";
    const localPort = pcLocal?.sshTunnel?.localPort
      ? `（本机转发 127.0.0.1:${pcLocal.sshTunnel.localPort}）`
      : "";
    return {
      kind: "cloud-ssh",
      tone: "accent",
      isLocal: false,
      isCloud: true,
      isMismatch: false,
      visible: hasPcBridge,
      shortLabel: "云端",
      fullLabel: "云端模式 · SSH 隧道",
      endpointLabel: host,
      sidebarLabel: `云端 · ${host}`,
      tinyLabel: `SSH · ${host}`,
      tooltip: `云端模式 · SSH 隧道 ${host}${localPort}`,
    };
  }

  // kind === "cloud-https"
  const rawServerUrl = pcLocal?.serverUrl?.trim() || "";
  const host =
    formatRuntimeEndpointHost(rawServerUrl) ||
    pcLocal?.profileName?.trim() ||
    locationHost ||
    "云端服务器";
  const targetDetail = rawServerUrl || host;
  return {
    kind: "cloud-https",
    tone: "accent",
    isLocal: false,
    isCloud: true,
    isMismatch: false,
    visible: hasPcBridge,
    shortLabel: "云端",
    fullLabel: "云端模式",
    endpointLabel: host,
    sidebarLabel: `云端 · ${host}`,
    tinyLabel: host,
    tooltip: `云端模式 · ${targetDetail}`,
  };
}

/**
 * 统一订阅当前运行模式（合并桌面壳 `window.chisabotPC` 与后端 `/api/capabilities`）：
 * - 在桌面端始终清晰区分「本地 / 云端 / 模式异常」；
 * - 在普通浏览器中仅当直连本地嵌入式服务端（`desktop-local`）时显示「本地」。
 */
export function useRuntimeMode(): ResolvedRuntimeMode {
  const bridge = pcBridge();
  const [pcLocal] = usePcLocal();
  const { data: capabilities } = useQuery(deploymentCapabilitiesQueryOptions());
  const locationHost =
    typeof window !== "undefined" ? window.location.host : "";

  return useMemo(
    () =>
      resolveRuntimeMode({
        hasPcBridge: Boolean(bridge),
        pcLocal,
        capabilities,
        locationHost,
      }),
    [bridge, pcLocal, capabilities, locationHost],
  );
}
