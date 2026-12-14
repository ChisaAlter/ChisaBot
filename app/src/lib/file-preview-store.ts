import {
  createContext,
  createElement,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
} from "react";
import { parseWorkspaceDownloadUrl } from "@/lib/chat/workspace-links";
import { extensionOf } from "@/lib/rich-previews/extract";
import { canonicalChatFilePath, isDocxFile } from "@/lib/rich-previews/files";

/** 代码与纯文本在线预览体积上限（384 KiB），超出部分截断并给出完整文件下载入口。 */
export const FILE_PREVIEW_TEXT_MAX_BYTES = 384 * 1024;

export type FilePreviewKind =
  | "pdf"
  | "docx"
  | "image"
  | "html"
  | "markdown"
  | "code"
  | "text";

export interface FilePreviewItemInput {
  url: string;
  name?: string | undefined;
  size?: number | null | undefined;
  mimeType?: string | undefined;
  metaSuffix?: string | null | undefined;
  canonicalPath?: string | undefined;
}

export interface FilePreviewTab {
  id: string;
  url: string;
  canonicalKey: string;
  canonicalPath?: string | undefined;
  name: string;
  ext: string;
  kind: FilePreviewKind;
  size: number | null;
  mimeType?: string | undefined;
  metaSuffix?: string | null | undefined;
}

export interface FilePreviewScopeState {
  tabs: readonly FilePreviewTab[];
  activeId: string | null;
}

export interface FilePreviewHostOptions {
  /** 当宿主收到打开/聚焦文件预览请求时同步触发（用于与机器人设置抽屉互斥切换）。 */
  onOpen?: (() => void) | undefined;
}

type RegisteredHostEntry = {
  id: number;
  scopeKey: string;
  onOpen?: (() => void) | undefined;
};

const EMPTY_STATE: FilePreviewScopeState = Object.freeze({
  tabs: Object.freeze([]),
  activeId: null,
});

const RELATIVE_BASE_ORIGIN = "https://chisabot.invalid";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

const CODE_EXTS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "json",
  "yaml",
  "yml",
  "toml",
  "sh",
  "bash",
  "zsh",
  "css",
  "scss",
  "sql",
  "xml",
]);

const PLAIN_TEXT_EXTS = new Set([
  "txt",
  "log",
  "csv",
  "tsv",
  "ini",
  "conf",
  "env",
  "rst",
]);

const MARKDOWN_EXTS = new Set(["md", "markdown", "mdx"]);
const HTML_EXTS = new Set(["html", "htm"]);

function decodeLastSegment(url: string): string {
  const clean = url.split("#")[0]?.split("?")[0] ?? "";
  const raw = clean.split("/").pop() ?? "";
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isSameOriginPreviewUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    try {
      const parsed = new URL(trimmed, RELATIVE_BASE_ORIGIN);
      return parsed.origin === RELATIVE_BASE_ORIGIN;
    } catch {
      return false;
    }
  }
  if (!/^https?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    const currentOrigin =
      typeof window !== "undefined" ? window.location?.origin : undefined;
    return Boolean(
      currentOrigin &&
        currentOrigin !== "null" &&
        parsed.origin === currentOrigin,
    );
  } catch {
    return false;
  }
}

export function toSameOriginRelativeUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const currentOrigin =
        typeof window !== "undefined" ? window.location?.origin : undefined;
      if (
        currentOrigin &&
        currentOrigin !== "null" &&
        parsed.origin === currentOrigin
      ) {
        return `${parsed.pathname}${parsed.search}`;
      }
    } catch {
      // 保留原值
    }
  }
  return trimmed;
}

export function detectFilePreviewKind(input: {
  name?: string | undefined;
  url: string;
  mimeType?: string | undefined;
}): { kind: FilePreviewKind; ext: string; name: string } | null {
  if (!isSameOriginPreviewUrl(input.url)) return null;
  const ws = parseWorkspaceDownloadUrl(input.url);
  const resolvedName =
    input.name?.trim() ||
    ws?.fileName ||
    decodeLastSegment(input.url) ||
    "未命名文件";
  const mime = input.mimeType?.trim().toLowerCase() ?? "";
  const ext = (
    extensionOf(resolvedName) ||
    (mime.split("/")[1] ?? "").replace(/^x-/, "").slice(0, 8)
  ).toLowerCase();

  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", ext: ext || "pdf", name: resolvedName };
  }
  if (isDocxFile(ext, mime || undefined)) {
    return { kind: "docx", ext: ext || "docx", name: resolvedName };
  }
  if (/^image\/(png|jpeg|gif|webp)$/.test(mime) || IMAGE_EXTS.has(ext)) {
    return { kind: "image", ext, name: resolvedName };
  }
  if (MARKDOWN_EXTS.has(ext) || mime === "text/markdown") {
    return { kind: "markdown", ext: ext || "md", name: resolvedName };
  }
  if (HTML_EXTS.has(ext) || mime === "text/html") {
    return { kind: "html", ext: ext || "html", name: resolvedName };
  }
  if (
    CODE_EXTS.has(ext) ||
    mime === "application/json" ||
    mime === "application/xml"
  ) {
    return { kind: "code", ext, name: resolvedName };
  }
  if (PLAIN_TEXT_EXTS.has(ext) || mime.startsWith("text/")) {
    return { kind: "text", ext, name: resolvedName };
  }
  return null;
}

export function isPreviewableFile(input: {
  url: string;
  name?: string | undefined;
  mimeType?: string | undefined;
}): boolean {
  return detectFilePreviewKind(input) !== null;
}

function normalizeCanonicalPathValue(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  if (trimmed.startsWith("/workspace/")) {
    return `/workspace/${trimmed.slice("/workspace/".length).replace(/^\/+/, "")}`;
  }
  return trimmed;
}

/**
 * 计算预览标签的去重规范键与规范路径：
 * - `/api/chat-files/<id>` 忽略 `?download=1` 等查询参数；
 * - `/api/computers/<bot>/files/download?path=...` 统一按 `botId + /workspace/<relativePath>` 归一；
 * - 显式传入的 `canonicalPath` 同步参与别名去重；
 * - 其余同源地址去掉 hash 与 `download` 查询参数。
 */
export function normalizePreviewCanonicalKey(input: {
  url: string;
  canonicalPath?: string | undefined;
}): {
  canonicalKey: string;
  normalizedUrl: string;
  canonicalPath?: string | undefined;
} {
  const ws = parseWorkspaceDownloadUrl(input.url);
  if (ws) {
    const explicitPath = input.canonicalPath
      ? normalizeCanonicalPathValue(input.canonicalPath)
      : ws.workspacePath;
    return {
      canonicalKey: `workspace:${ws.botId}:${explicitPath || ws.workspacePath}`,
      normalizedUrl: ws.canonicalUrl,
      canonicalPath: explicitPath || ws.workspacePath,
    };
  }

  const chatPath = canonicalChatFilePath(input.url);
  if (chatPath) {
    const explicitPath = input.canonicalPath
      ? normalizeCanonicalPathValue(input.canonicalPath)
      : undefined;
    return {
      canonicalKey: `chat-file:${chatPath}`,
      normalizedUrl: chatPath,
      canonicalPath: explicitPath,
    };
  }

  const relativeUrl = toSameOriginRelativeUrl(input.url);
  let normalizedUrl = relativeUrl;
  try {
    const parsed = new URL(relativeUrl, RELATIVE_BASE_ORIGIN);
    if (parsed.origin === RELATIVE_BASE_ORIGIN) {
      parsed.hash = "";
      parsed.searchParams.delete("download");
      const qs = parsed.searchParams.toString();
      normalizedUrl = `${parsed.pathname}${qs ? `?${qs}` : ""}`;
    }
  } catch {
    normalizedUrl = relativeUrl.split("#")[0] ?? relativeUrl;
  }

  const explicitPath = input.canonicalPath
    ? normalizeCanonicalPathValue(input.canonicalPath)
    : undefined;
  return {
    canonicalKey: explicitPath ? `path:${explicitPath}` : `url:${normalizedUrl}`,
    normalizedUrl,
    canonicalPath: explicitPath,
  };
}

/**
 * 应用生命周期内的多标签文件预览状态与侧边宿主探针（不持久化文件内容或写入 localStorage）。
 */
export class FilePreviewStore {
  private states = new Map<string, FilePreviewScopeState>();
  private hosts: RegisteredHostEntry[] = [];
  private nextHostId = 1;
  private listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private emit(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  get(scopeKey: string | null | undefined): FilePreviewScopeState {
    if (!scopeKey) return EMPTY_STATE;
    return this.states.get(scopeKey) ?? EMPTY_STATE;
  }

  /** 注册当前处于可见激活态的侧边预览宿主；卸载或隐藏时调用返回函数注销。 */
  registerHost(
    scopeKey: string,
    options?: FilePreviewHostOptions,
  ): () => void {
    const entry: RegisteredHostEntry = {
      id: this.nextHostId++,
      scopeKey,
      onOpen: options?.onOpen,
    };
    this.hosts.push(entry);
    this.emit();
    return () => {
      const idx = this.hosts.findIndex((item) => item.id === entry.id);
      if (idx >= 0) {
        this.hosts.splice(idx, 1);
        this.emit();
      }
    };
  }

  hasHost(scopeKey?: string | null): boolean {
    if (scopeKey) {
      return this.hosts.some((entry) => entry.scopeKey === scopeKey);
    }
    return this.hosts.length > 0;
  }

  getActiveHostKey(preferredScopeKey?: string | null): string | null {
    if (preferredScopeKey && this.hasHost(preferredScopeKey)) {
      return preferredScopeKey;
    }
    const latest = this.hosts[this.hosts.length - 1];
    return latest ? latest.scopeKey : null;
  }

  private notifyHostOpen(scopeKey: string): void {
    for (let i = this.hosts.length - 1; i >= 0; i -= 1) {
      const host = this.hosts[i];
      if (host && host.scopeKey === scopeKey) {
        host.onOpen?.();
        break;
      }
    }
  }

  private setScopeState(scopeKey: string, next: FilePreviewScopeState): void {
    const prev = this.get(scopeKey);
    if (prev.tabs === next.tabs && prev.activeId === next.activeId) return;
    this.states.set(scopeKey, next);
    this.emit();
  }

  /**
   * 在指定作用域中打开或聚焦文件标签；按规范化 URL 与 `canonicalPath` 自动去重聚焦。
   * 返回激活后的标签（不可预览地址返回 `null`）。
   */
  open(
    scopeKey: string,
    input: FilePreviewItemInput,
  ): FilePreviewTab | null {
    const detected = detectFilePreviewKind({
      url: input.url,
      name: input.name,
      mimeType: input.mimeType,
    });
    if (!detected) return null;

    const { canonicalKey, normalizedUrl, canonicalPath } =
      normalizePreviewCanonicalKey({
        url: input.url,
        canonicalPath: input.canonicalPath,
      });

    const prev = this.get(scopeKey);
    const existing = prev.tabs.find(
      (tab) =>
        tab.canonicalKey === canonicalKey ||
        (canonicalPath !== undefined &&
          tab.canonicalPath !== undefined &&
          tab.canonicalPath === canonicalPath),
    );

    if (existing) {
      const updatedSize =
        typeof input.size === "number" ? input.size : existing.size;
      const updatedMime = input.mimeType ?? existing.mimeType;
      const updatedMeta = input.metaSuffix ?? existing.metaSuffix;
      const updatedPath = canonicalPath ?? existing.canonicalPath;
      const needsPatch =
        updatedSize !== existing.size ||
        updatedMime !== existing.mimeType ||
        updatedMeta !== existing.metaSuffix ||
        updatedPath !== existing.canonicalPath;
      const nextTabs = needsPatch
        ? prev.tabs.map((tab) =>
            tab.id === existing.id
              ? {
                  ...tab,
                  size: updatedSize,
                  mimeType: updatedMime,
                  metaSuffix: updatedMeta,
                  canonicalPath: updatedPath,
                }
              : tab,
          )
        : prev.tabs;
      this.setScopeState(scopeKey, {
        tabs: nextTabs,
        activeId: existing.id,
      });
      this.notifyHostOpen(scopeKey);
      return (
        nextTabs.find((tab) => tab.id === existing.id) ?? existing
      );
    }

    const tab: FilePreviewTab = {
      id: `file:${canonicalKey}`,
      url: normalizedUrl,
      canonicalKey,
      canonicalPath,
      name: detected.name,
      ext: detected.ext,
      kind: detected.kind,
      size: typeof input.size === "number" ? input.size : null,
      mimeType: input.mimeType,
      metaSuffix: input.metaSuffix,
    };

    this.setScopeState(scopeKey, {
      tabs: [...prev.tabs, tab],
      activeId: tab.id,
    });
    this.notifyHostOpen(scopeKey);
    return tab;
  }

  /** 解析别名路径后二次对齐 `canonicalPath`：若与既有标签指向同一规范路径则自动合并去重。 */
  resolveCanonicalPath(
    scopeKey: string,
    tabIdOrUrl: string,
    canonicalPath: string,
  ): void {
    const normalizedPath = normalizeCanonicalPathValue(canonicalPath);
    if (!normalizedPath) return;
    const prev = this.get(scopeKey);
    const current = prev.tabs.find(
      (tab) => tab.id === tabIdOrUrl || tab.url === tabIdOrUrl,
    );
    if (!current || current.canonicalPath === normalizedPath) return;

    const duplicate = prev.tabs.find(
      (tab) =>
        tab.id !== current.id && tab.canonicalPath === normalizedPath,
    );
    if (duplicate) {
      const nextTabs = prev.tabs.filter((tab) => tab.id !== current.id);
      this.setScopeState(scopeKey, {
        tabs: nextTabs,
        activeId:
          prev.activeId === current.id ? duplicate.id : prev.activeId,
      });
      return;
    }

    this.setScopeState(scopeKey, {
      tabs: prev.tabs.map((tab) =>
        tab.id === current.id
          ? { ...tab, canonicalPath: normalizedPath }
          : tab,
      ),
      activeId: prev.activeId,
    });
  }

  selectTab(scopeKey: string, tabId: string): void {
    const prev = this.get(scopeKey);
    if (!prev.tabs.some((tab) => tab.id === tabId)) return;
    if (prev.activeId === tabId) return;
    this.setScopeState(scopeKey, {
      tabs: prev.tabs,
      activeId: tabId,
    });
  }

  closeTab(scopeKey: string, tabId: string): void {
    const prev = this.get(scopeKey);
    const index = prev.tabs.findIndex((tab) => tab.id === tabId);
    if (index < 0) return;
    const remaining = prev.tabs.filter((tab) => tab.id !== tabId);
    const nextActiveId =
      prev.activeId === tabId
        ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null)
        : prev.activeId;
    this.setScopeState(scopeKey, {
      tabs: remaining,
      activeId: nextActiveId,
    });
  }

  closeAll(scopeKey: string): void {
    const prev = this.get(scopeKey);
    if (prev.tabs.length === 0 && prev.activeId === null) return;
    this.setScopeState(scopeKey, EMPTY_STATE);
  }

  clear(): void {
    const hadAny = this.states.size > 0 || this.hosts.length > 0;
    this.states.clear();
    this.hosts = [];
    if (hadAny) this.emit();
  }
}

export const filePreviewStore = new FilePreviewStore();

/** 仅供测试清理模块级预览状态与宿主注册。 */
export function resetFilePreviewStoreForTest(): void {
  filePreviewStore.clear();
}

export const FilePreviewScopeContext = createContext<{
  scopeKey: string;
  store: FilePreviewStore;
} | null>(null);

function isBlockedByUnrelatedModalDialog(
  sourceElement?: Element | null,
): boolean {
  if (!sourceElement || typeof sourceElement.closest !== "function") {
    return false;
  }
  if (sourceElement.closest("[data-file-preview-drawer]")) {
    return false;
  }
  const dialogAncestor = sourceElement.closest(
    '[role="dialog"], [data-slot="dialog-content"], [data-slot="sheet-content"]',
  );
  if (!dialogAncestor) return false;
  return !dialogAncestor.querySelector("[data-file-preview-drawer]");
}

/**
 * 探测当前页面是否挂载了可用侧边预览宿主并在宿主中打开文件标签。
 * 若当前无侧边宿主（如机器人资料页）或点击发生在独立模态弹窗内，则返回 `false`，由调用方平滑回退既有 `Dialog` 预览。
 */
export function tryOpenInFilePreviewHost(
  input: FilePreviewItemInput,
  options?: {
    sourceElement?: Element | null | undefined;
    preferredScopeKey?: string | null | undefined;
    store?: FilePreviewStore | undefined;
  },
): boolean {
  if (isBlockedByUnrelatedModalDialog(options?.sourceElement)) {
    return false;
  }
  const targetStore = options?.store ?? filePreviewStore;
  const hostKey = targetStore.getActiveHostKey(options?.preferredScopeKey);
  if (!hostKey) return false;
  return targetStore.open(hostKey, input) !== null;
}

/** 在聊天页等承载 `DetailPanel` 的宿主中登记当前可见的作用域。 */
export function useRegisterFilePreviewHost(
  scopeKey: string | null | false | undefined,
  options?: FilePreviewHostOptions,
  customStore?: FilePreviewStore,
): void {
  const store = customStore ?? filePreviewStore;
  const onOpenRef = useRef(options?.onOpen);
  onOpenRef.current = options?.onOpen;

  useLayoutEffect(() => {
    if (!scopeKey) return;
    return store.registerHost(scopeKey, {
      onOpen: () => onOpenRef.current?.(),
    });
  }, [scopeKey, store]);
}

export function FilePreviewHost({
  scopeKey,
  active = true,
  onOpen,
  store,
  children,
}: {
  scopeKey: string;
  active?: boolean | undefined;
  onOpen?: (() => void) | undefined;
  store?: FilePreviewStore | undefined;
  children: ReactNode;
}) {
  const resolvedStore = store ?? filePreviewStore;
  useRegisterFilePreviewHost(
    active ? scopeKey : null,
    { onOpen },
    resolvedStore,
  );
  return createElement(
    FilePreviewScopeContext.Provider,
    { value: { scopeKey, store: resolvedStore } },
    children,
  );
}

export function useFilePreviewState(
  scopeKey: string | null | undefined,
  customStore?: FilePreviewStore,
) {
  const context = useContext(FilePreviewScopeContext);
  const store = customStore ?? context?.store ?? filePreviewStore;
  const resolvedKey = scopeKey ?? context?.scopeKey ?? null;

  const getSnapshot = useCallback(
    () => store.get(resolvedKey),
    [resolvedKey, store],
  );
  const state = useSyncExternalStore(
    store.subscribe,
    getSnapshot,
    getSnapshot,
  );

  const openFile = useCallback(
    (input: FilePreviewItemInput) =>
      resolvedKey ? store.open(resolvedKey, input) : null,
    [resolvedKey, store],
  );
  const resolveCanonicalPath = useCallback(
    (tabIdOrUrl: string, canonicalPath: string) => {
      if (resolvedKey) {
        store.resolveCanonicalPath(resolvedKey, tabIdOrUrl, canonicalPath);
      }
    },
    [resolvedKey, store],
  );
  const selectTab = useCallback(
    (tabId: string) => {
      if (resolvedKey) store.selectTab(resolvedKey, tabId);
    },
    [resolvedKey, store],
  );
  const closeTab = useCallback(
    (tabId: string) => {
      if (resolvedKey) store.closeTab(resolvedKey, tabId);
    },
    [resolvedKey, store],
  );
  const closeAll = useCallback(() => {
    if (resolvedKey) store.closeAll(resolvedKey);
  }, [resolvedKey, store]);

  return {
    state,
    openFile,
    resolveCanonicalPath,
    selectTab,
    closeTab,
    closeAll,
  };
}

export function useFilePreviewOpener(customStore?: FilePreviewStore) {
  const context = useContext(FilePreviewScopeContext);
  const store = customStore ?? context?.store ?? filePreviewStore;
  const preferredScopeKey = context?.scopeKey ?? null;

  return useCallback(
    (input: FilePreviewItemInput, sourceElement?: Element | null): boolean =>
      tryOpenInFilePreviewHost(input, {
        sourceElement,
        preferredScopeKey,
        store,
      }),
    [preferredScopeKey, store],
  );
}
