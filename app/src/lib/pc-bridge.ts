import { queryOptions } from "@tanstack/react-query";
import { useState } from "react";
import { useExternalConnection } from "@/hooks/use-external-connection";
import { objectConnectionKey } from "@/lib/connection-key";

/**
 * ChisaBot 桌面客户端的本机桥。
 *
 * PC 客户端的主窗口就是这个网页本身，所以「设备」页面同时是 PC 的本机设置页。只有网页做不到的本机事情
 * 才走这座桥：本机紧急停止、高风险操作的本机确认、开机自启、文件夹选择器、退出登录。桥由 Electron 的
 * preload 只在「已登录的那台服务器」的页面里注入；主进程对每次调用再核对来源，并且任何「放松安全」的改动
 * （解除紧急停止、关闭本机确认、退出登录）都会在 PC 上弹出本机确认窗，网页无法替用户点。
 * 在普通浏览器里 `window.chisabotPC` 不存在，所有本机界面都不渲染。
 */

export type PcLocalState = {
  version: string;
  platform: string;
  hostname: string;
  serverUrl: string;
  deviceId: string;
  agentState: "online" | "connecting" | "offline" | "revoked" | "stopped";
  statusText: string;
  /** 本机有没有设备令牌（0.1.1 起）。false = 已登录但这台电脑还没登记成设备。旧客户端没有这个字段。 */
  enrolled?: boolean;
  /** 需要「登记这台电脑」：没登记 / 令牌无效 / 被撤销（0.1.1 起）。 */
  needsEnroll?: boolean;
  /** 节点这次连接走的路线：「直连」或「HTTP 代理 127.0.0.1:7890」（0.1.6 起，系统代理）。 */
  networkRoute?: string;
  tokenProtected: boolean;
  /** 本机令牌加密后端（如 dpapi / keychain / keyring / basic_text / none）。 */
  encryptionBackend?: string;
  localPaused: boolean;
  forceLocalApproval: boolean;
  autoStart: boolean;
  startHidden: boolean;
  hardwareAcceleration?: boolean;
  spellcheck?: boolean;
  /** 自动更新（docs/online-update.md §PC）。旧客户端没有这个字段，网页就不显示更新设置。 */
  autoUpdate?: boolean;
  /** 是否启用全局随手问快捷键。 */
  quickAskEnabled?: boolean;
  /** 全局随手问快捷键（Electron accelerator，如 CommandOrControl+Shift+Space）。 */
  quickAskShortcut?: string;
  /** 面向当前平台的快捷键展示文本（如 Ctrl+Shift+Space / Cmd+Shift+Space）。 */
  quickAskShortcutLabel?: string;
  /** 主进程全局快捷键注册状态与冲突诊断。 */
  quickAskShortcutStatus?: PcQuickAskShortcutStatus;
  update?: PcUpdateState;
  /** 桌面端内置本地前端状态（0.1.154 起，DESIGN.md §137）。 */
  webUi?: {
    hasLocalBundle: boolean;
    mode: "local" | "remote";
    bundledVersion: string;
    serverVersion?: string;
  };
  /** 当前激活的环境配置 ID（如 "local" 或 "vps:<id>"）。 */
  activeProfileId?: string;
  /** 当前运行模式：本地模式 / 云端 VPS HTTPS / 云端 VPS SSH 隧道。 */
  deploymentKind?: "local" | "cloud-https" | "cloud-ssh";
  /** 当前环境的显示名称。 */
  profileName?: string;
  /** 嵌入式本地服务端运行状态。 */
  localServer?: {
    status: "stopped" | "starting" | "migrating" | "ready" | "error";
    port?: number;
    dataDir?: string;
    diskBytes?: number;
    error?: string;
  };
  /** 云端 VPS SSH 隧道状态。 */
  sshTunnel?: {
    state:
      | "disconnected"
      | "connecting"
      | "connected"
      | "reconnecting"
      | "error";
    host?: string;
    localPort?: number;
    error?: string;
  };
};

export type PcEnvironmentProfile = {
  id: string;
  kind: "local" | "cloud-https" | "cloud-ssh";
  name: string;
  serverUrl?: string;
  username?: string;
  sshHost?: string;
  sshPort?: number;
  sshUsername?: string;
  preferredLocalPort?: number;
  deviceId?: string;
  lastUsedAt?: string;
  isActive: boolean;
};

export type LocalMigrationSummary = {
  bots: Array<{
    id: string;
    name: string;
    title?: string;
    skillCount: number;
    memoryCount: number;
    scheduleCount: number;
  }>;
  modelConfigured: boolean;
  modelProvider?: string;
  modelName?: string;
  pooledKeyCount: number;
  hasUserInstructions: boolean;
};

export type LocalMigrationSelection = {
  migrateModel: boolean;
  migrateInstructions: boolean;
  bots: Array<{
    botId: string;
    name?: string;
    selectedSkillSlugs?: string[];
    selectedMemoryIndices?: number[];
    selectedScheduleIndices?: number[];
  }>;
};

export type LocalMigrationProgressEvent = {
  phase: string;
  itemId?: string;
  label: string;
  status: "running" | "done" | "error";
  error?: string;
  completed: number;
  total: number;
};

export type LocalMigrationResult = {
  ok: boolean;
  migratedModel: boolean;
  migratedInstructions: boolean;
  bots: Array<{
    botId: string;
    ok: boolean;
    importedBotId?: string;
    error?: string;
  }>;
  errors: string[];
};

export type PcUpdateState = {
  /** 打包后的安装版才能自动更新；开发运行 / 免安装版为 false。 */
  supported: boolean;
  /** verifying：下载好了，正在校验更新包签名（docs/pc-update-signing.md），通过才变成 downloaded。 */
  status:
    | "idle"
    | "checking"
    | "available"
    | "downloading"
    | "verifying"
    | "downloaded"
    | "none"
    | "error";
  /** 发现 / 下载好的新版本号。 */
  version?: string;
  /** 下载进度 0–100。 */
  percent?: number;
  connecting?: boolean;
  transferred?: number;
  total?: number;
  bytesPerSecond?: number;
  checkedAt?: string;
  error?: string;
  /** 这个构建是否启用更新验签（内置了更新公钥）。false = 自建版没配公钥，只校验 sha512；旧客户端不报这一项。 */
  signing?: boolean;
  /** 实际在用的更新源 URL。 */
  feedUrl?: string;
  /** 检查通过的源上版本比本机还低 = 源已失效（遗弃 / 手改残留）。url 是被判定失效的那个源。 */
  feedStale?: { url: string; version: string };
  /** 自动更新受限或签名校验降级时为 true，需引导用户手动下载安装。 */
  manualInstall?: boolean;
};

export type PcSecurityAuditFile = {
  name: "config.json" | "audit.jsonl";
  exists: boolean;
  mode: number | null;
  secure: boolean;
  isSymlink: boolean;
};

export type PcSecurityAudit = {
  platform: string;
  tokenProtected: boolean;
  encryptionBackend: string;
  files: PcSecurityAuditFile[];
};

export type PcQuickAskShortcutStatus = {
  enabled: boolean;
  shortcut: string;
  shortcutLabel: string;
  registeredShortcut: string;
  status: "registered" | "disabled" | "conflict" | "invalid" | "unavailable";
  conflict: boolean;
  error: string;
  attemptedShortcut?: string;
};

export type PcQuickAskPrompt = {
  text: string;
  mode: "prefill" | "quote" | "brief";
  sourceLabel?: string;
};

export type PcLocalPatch = Partial<
  Pick<
    PcLocalState,
    | "localPaused"
    | "forceLocalApproval"
    | "autoStart"
    | "startHidden"
    | "hardwareAcceleration"
    | "spellcheck"
    | "autoUpdate"
    | "quickAskEnabled"
    | "quickAskShortcut"
  >
>;

export type PcDeepLink =
  | { kind: "agent"; agentId: string; pathname: string }
  | { kind: "channel"; channelId: string; agentId?: string; pathname: string };

export type PcBridge = {
  state(): Promise<PcLocalState>;
  /** 收紧（开启紧急停止 / 开启本机确认）立即生效；放松要在 PC 上本机确认，用户取消时返回的状态不变。 */
  setLocal(patch: PcLocalPatch): Promise<PcLocalState>;
  /** 系统文件夹选择器；返回选中的绝对路径（取消 = 空数组）。 */
  pickFolders(): Promise<string[]>;
  /** 退出登录并作废这台电脑的设备令牌（本机确认后），回到设置向导。 */
  logout(): Promise<boolean>;
  /**
   * 用当前登录会话把这台电脑（重新）登记成设备（0.1.1 起，旧客户端没有）。被撤销过的设备会先在 PC 上弹本机确认。
   * status：enrolled / already（令牌仍有效，重新连接）/ login（会话过期）/ offline / failed / cancelled。
   */
  enroll?(): Promise<{ status: string; message: string; state: PcLocalState }>;
  /** 跳过重连等待，立刻重新连接服务器（没登记时先补登记；0.1.6 起）。 */
  reconnect?(): Promise<{
    status: string;
    message: string;
    state: PcLocalState;
  }>;
  /** 立即检查更新（返回最新的更新状态）。 */
  checkUpdate?(): Promise<PcUpdateState>;
  /** 新版本已下载时，退出并安装（会先在本机弹确认窗）。 */
  installUpdate?(): Promise<boolean>;
  /** 响应通知点击等场景，把主窗口从托盘/最小化恢复并置顶聚焦。 */
  focusWindow?(): Promise<boolean>;
  /** 通知桌面主进程当前是否有流式输出（用于动态调节后台节流策略）。 */
  setStreamingActive?(active: boolean): Promise<boolean>;
  /** 拉取窗口就绪前缓冲的 chisabot:// 深链（消费即清空）。 */
  consumeDeepLink?(): Promise<PcDeepLink | null>;
  /** 拉取窗口就绪前缓冲的原生随手问提交内容（消费即清空）。 */
  consumeQuickAskPrompt?(): Promise<PcQuickAskPrompt | null>;
  /** 导出 PC 主进程环形诊断日志（已自动脱敏）。 */
  diagnosticsExport?(): Promise<Record<string, unknown>>;
  /** 列出本机发现的 Chrome / Edge 浏览器配置列表。 */
  browserProfiles?(): Promise<Array<Record<string, unknown>>>;
  /** 本机安全自检（配置目录与敏感文件权限、令牌加密后端）。 */
  securityAudit?(): Promise<PcSecurityAudit>;
  /** 一键收敛本机配置目录与 config.json / audit.jsonl 权限。 */
  hardenPermissions?(): Promise<PcSecurityAudit>;
  /** 列出所有已保存的环境配置（含本地模式与云端 VPS）。 */
  listProfiles?(): Promise<{
    activeProfileId: string;
    profiles: PcEnvironmentProfile[];
  }>;
  /** 切换到指定运行环境（本地模式或已保存的云端 VPS）。 */
  switchProfile?(profileId: string): Promise<{ ok: boolean; error?: string }>;
  /** 删除已保存的非活动云端环境配置。 */
  deleteProfile?(profileId: string): Promise<{ ok: boolean; error?: string }>;
  /** 打开桌面端启动器（选择运行模式、连接已有服务器或部署 VPS）。 */
  openLauncher?(mode?: "choose" | "cloud" | "vps"): Promise<boolean>;
  /** 打开 VPS 一键部署向导窗口。 */
  openVpsWizard?(opts?: { fromLocal?: boolean }): Promise<boolean>;
  /** 在系统文件管理器中打开本地模式数据目录。 */
  openLocalDataDir?(): Promise<boolean>;
  /** 读取本地模式可迁移的配置与机器人摘要。 */
  migrationSummary?(): Promise<LocalMigrationSummary>;
  /** 将勾选的本地配置与机器人迁移到目标云端 VPS。 */
  runMigration?(input: {
    targetProfileId: string;
    selection: LocalMigrationSelection;
  }): Promise<LocalMigrationResult>;
  /** 订阅本地到云端迁移的实时进度事件。 */
  onMigrationProgress?(
    callback: (ev: LocalMigrationProgressEvent) => void,
  ): () => void;
  /** 监听主进程转发的 chisabot:// 深链导航事件。 */
  onDeepLink?(callback: (link: PcDeepLink) => void): () => void;
  /** 监听原生随手问悬浮条投递到主聊天窗口的提问载荷。 */
  onQuickAskPrompt?(callback: (payload: PcQuickAskPrompt) => void): () => void;
  onChange(callback: () => void): () => void;
  onUpdateProgress?(
    callback: (update: Partial<PcUpdateState>) => void,
  ): () => void;
};

declare global {
  interface Window {
    chisabotPC?: PcBridge;
  }
}

export function pcBridge(): PcBridge | null {
  return typeof window !== "undefined" && window.chisabotPC
    ? window.chisabotPC
    : null;
}

/** 在 PC 客户端里返回本机状态（随托盘 / 节点状态变化刷新）；在浏览器里始终是 null。 */
export function usePcLocal(): [
  PcLocalState | null,
  (next: PcLocalState) => void,
] {
  const [state, setState] = useState<PcLocalState | null>(null);
  const bridge = pcBridge();
  useExternalConnection(objectConnectionKey(bridge), (_key, signal) => {
    if (!bridge) return;
    const load = () =>
      bridge
        .state()
        .then((next) => {
          if (!signal.aborted) setState(next);
        })
        .catch(() => {});
    void load();
    const offChange = bridge.onChange(() => void load());
    const offProgress = bridge.onUpdateProgress?.((update) => {
      if (signal.aborted || !update || typeof update !== "object") return;
      setState((prev) => {
        if (!prev?.update) return prev;
        const nextStatus = update.status ?? prev.update.status;
        const downloading = nextStatus === "downloading";
        const merged: PcUpdateState = {
          ...prev.update,
          ...update,
          status: nextStatus,
          ...(update.version
            ? { version: update.version }
            : { version: prev.update.version }),
          ...(update.error
            ? { error: update.error }
            : {
                error:
                  downloading || update.error === ""
                    ? undefined
                    : prev.update.error,
              }),
        };
        if (!downloading) {
          delete merged.transferred;
          delete merged.total;
          delete merged.bytesPerSecond;
        }
        return { ...prev, update: merged };
      });
    });
    return () => {
      offChange();
      offProgress?.();
    };
  });
  return [state, setState];
}

export const pcBridgeKeys = {
  all: ["pc"] as const,
  profilesAll: () => ["pc", "profiles"] as const,
  profiles: (activeProfileId: string) =>
    ["pc", "profiles", activeProfileId] as const,
  migrationSummary: () => ["pc", "migration-summary"] as const,
  securityAudit: () => ["pc", "security-audit"] as const,
};

export function pcProfilesQueryOptions(
  bridge: PcBridge | null,
  activeProfileId: string,
) {
  return queryOptions({
    queryKey: pcBridgeKeys.profiles(activeProfileId),
    queryFn: async () => {
      if (!bridge?.listProfiles) {
        return {
          activeProfileId,
          profiles: [] as PcEnvironmentProfile[],
        };
      }
      return bridge.listProfiles();
    },
  });
}

export function pcMigrationSummaryQueryOptions(bridge: PcBridge) {
  return queryOptions({
    queryKey: pcBridgeKeys.migrationSummary(),
    staleTime: 0,
    queryFn: async (): Promise<LocalMigrationSummary> => {
      if (!bridge.migrationSummary) {
        throw new Error("当前桌面客户端暂不支持数据迁移。");
      }
      return bridge.migrationSummary();
    },
  });
}

export function pcSecurityAuditQueryOptions(bridge: PcBridge | null) {
  return queryOptions({
    queryKey: pcBridgeKeys.securityAudit(),
    queryFn: async (): Promise<PcSecurityAudit> => {
      if (!bridge?.securityAudit) {
        throw new Error("当前桌面端不支持安全自检");
      }
      return bridge.securityAudit();
    },
  });
}
