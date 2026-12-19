import { useCallback, useSyncExternalStore } from "react";
import { beginResizing } from "@/lib/resize-state";

export type DesktopWindowStatePayload = {
  maximized?: boolean;
  compact?: boolean;
  transitioning?: boolean;
};

/**
 * ChisaBot 无边框窗口的窗口控制（DESIGN.md §18）。
 *
 * PC 客户端的主窗口没有系统标题栏：网页自己的顶栏就是标题栏（拖动区 + 最小化 / 最大化 / 关闭）。
 * 桥由 Electron 的 web-preload 只在已登录服务器的顶层页面里注入；普通浏览器里 `window.chisabotWindow`
 * 不存在，顶栏、圆角、内边距都和以前一样。
 */
export type DesktopWindowBridge = {
  platform: string;
  settingsWindow?: boolean;
  openSettings?(href: string): Promise<boolean>;
  openWorkspace?(href: string): Promise<boolean>;
  prefillChat?(text: string, sourceLabel?: string): Promise<boolean>;
  onNavigate?(callback: (href: string) => void): () => void;
  minimize(): void;
  toggleMaximize(): void;
  close(): void;
  isMaximized(): Promise<boolean>;
  onMaximizedChange(callback: (maximized: boolean) => void): () => void;
  /**
   * 小窗模式（DESIGN.md §36）：手机比例的竖长小窗 ↔ 原来的大小和位置。PC 0.1.3 起才有；
   * 旧客户端没有这三个方法，网页就不显示小窗按钮（快捷键 Ctrl+Shift+M 由主进程处理，也要新客户端）。
   */
  toggleCompact?(): void;
  isCompact?(): Promise<boolean>;
  onCompactChange?(callback: (compact: boolean) => void): () => void;
  /** 合并推送 maximized + compact 状态，避免小窗切换期间分两次 IPC 与双重重渲。 */
  onStateChange?(
    callback: (state: DesktopWindowStatePayload) => void,
  ): () => void;
};

export type DesktopWindowSnapshot = {
  bridge: DesktopWindowBridge;
  maximized: boolean;
  compact: boolean;
};

declare global {
  interface Window {
    chisabotWindow?: DesktopWindowBridge;
  }
}

export function desktopWindow(): DesktopWindowBridge | null {
  return typeof window !== "undefined" && window.chisabotWindow
    ? window.chisabotWindow
    : null;
}

/** 这台 PC 客户端支持小窗模式吗（旧客户端没有）。 */
const PREFERENCES_PATH = /^\/(settings|admin)(\/|$)/;
const AUTH_PATH = /^\/(sign|login)(\/|$)/;

/**
 * Decide whether a desktop navigation should cross to the other window.
 * Auth routes stay in the current window; preference routes belong to the
 * settings window and everything else belongs to the main workspace window.
 */
export function resolveCrossWindowNavigation(
  isSettingsWindow: boolean,
  pathname: string,
): "settings" | "workspace" | null {
  if (AUTH_PATH.test(pathname)) return null;
  const isPreferences = PREFERENCES_PATH.test(pathname);
  if (isSettingsWindow === isPreferences) return null;
  return isPreferences ? "settings" : "workspace";
}

export function canCompact(bridge: DesktopWindowBridge | null): boolean {
  return Boolean(
    bridge &&
      !bridge.settingsWindow &&
      typeof bridge.toggleCompact === "function" &&
      typeof bridge.isCompact === "function",
  );
}

/*
 * 模块级单例外部存储：DesktopStrip（__root.tsx）与 GlassTopBar 共用同一份 IPC 订阅与一次 <html> 属性同步，
 * 彻底消除双份监听与双写 DOM。最后一个消费方卸载时自动拆除全部订阅。
 */
/** 小窗切换期间的过渡抑制窗口（ms），确保单次原子 setBounds 首帧跨断点即享过渡与动画抑制。 */
const COMPACT_TRANSITION_SETTLE_MS = 220;

const subscribers = new Set<() => void>();
let activeBridge: DesktopWindowBridge | null = null;
let activeSnapshot: DesktopWindowSnapshot | null = null;
let fallbackBridge: DesktopWindowBridge | null = null;
let fallbackSnapshot: DesktopWindowSnapshot | null = null;
let teardownActive: (() => void) | null = null;
let sessionSeq = 0;

/**
 * 标记即将发生小窗竖屏↔横屏切换：
 * 同步预挂 `html[data-resizing]`，令单次原子 `setBounds` 首帧跨断点即享过渡/动画抑制。
 */
export function beginCompactTransition() {
  beginResizing(COMPACT_TRANSITION_SETTLE_MS);
}

/** 点击顶栏小窗按钮时统一入口：先同步预挂过渡护栏，再通知主进程原子切窗。 */
export function triggerCompactToggle(bridge: DesktopWindowBridge | null) {
  if (!bridge || !canCompact(bridge)) return;
  beginCompactTransition();
  bridge.toggleCompact?.();
}

/** 点击最大化/还原或双击顶栏时统一入口：先同步预挂过渡护栏，再通知主进程切窗。 */
export function triggerMaximizeToggle(bridge: DesktopWindowBridge | null) {
  if (!bridge) return;
  beginCompactTransition();
  bridge.toggleMaximize();
}

function notifySubscribers() {
  for (const listener of [...subscribers]) listener();
}

function writeDocumentFlags(
  root: HTMLElement,
  maximized: boolean,
  compact: boolean,
) {
  const maxStr = maximized ? "true" : "false";
  const compactStr = compact ? "true" : "false";
  if (root.dataset.maximized !== maxStr) root.dataset.maximized = maxStr;
  if (root.dataset.compact !== compactStr) root.dataset.compact = compactStr;
}

function stopActiveBridge() {
  sessionSeq += 1;
  const teardown = teardownActive;
  teardownActive = null;
  activeBridge = null;
  activeSnapshot = null;
  teardown?.();
}

function startActiveBridge(bridge: DesktopWindowBridge) {
  if (activeBridge === bridge && teardownActive) return;
  stopActiveBridge();
  const seq = sessionSeq;
  activeBridge = bridge;
  let maximizedNow = false;
  let compactNow = false;
  activeSnapshot = { bridge, maximized: false, compact: false };

  const root = document.documentElement;
  root.dataset.desktop = bridge.platform || "win32";
  const syncFocus = () => {
    root.toggleAttribute("data-window-inactive", !document.hasFocus());
  };
  syncFocus();
  window.addEventListener("focus", syncFocus);
  window.addEventListener("blur", syncFocus);
  writeDocumentFlags(root, maximizedNow, compactNow);

  const updateState = (nextMax: boolean, nextCompact: boolean) => {
    const changed = nextMax !== maximizedNow || nextCompact !== compactNow;
    maximizedNow = nextMax;
    compactNow = nextCompact;
    writeDocumentFlags(root, maximizedNow, compactNow);
    if (changed) {
      activeSnapshot = { bridge, maximized: maximizedNow, compact: compactNow };
      notifySubscribers();
    }
  };

  void bridge
    .isMaximized()
    .then((value) => {
      if (seq !== sessionSeq) return;
      updateState(Boolean(value), compactNow);
    })
    .catch(() => {});

  let offMax = () => {};
  let offCompact = () => {};
  let offState = () => {};

  if (canCompact(bridge)) {
    void bridge
      .isCompact?.()
      .then((value) => {
        if (seq !== sessionSeq) return;
        updateState(maximizedNow, Boolean(value));
      })
      .catch(() => {});
  }

  if (typeof bridge.onStateChange === "function") {
    offState = bridge.onStateChange((state) => {
      if (seq !== sessionSeq) return;
      const nextMax =
        typeof state.maximized === "boolean" ? state.maximized : maximizedNow;
      const nextCompact =
        typeof state.compact === "boolean" ? state.compact : compactNow;
      const isCompactToggle =
        state.transitioning === true || nextCompact !== compactNow;
      if (isCompactToggle) {
        beginCompactTransition();
      }
      updateState(nextMax, nextCompact);
    });
  } else {
    offMax = bridge.onMaximizedChange((value) => {
      if (seq !== sessionSeq) return;
      updateState(Boolean(value), compactNow);
    });
    if (canCompact(bridge)) {
      offCompact =
        bridge.onCompactChange?.((value) => {
          if (seq !== sessionSeq) return;
          const nextCompact = Boolean(value);
          if (nextCompact !== compactNow) beginCompactTransition();
          updateState(maximizedNow, nextCompact);
        }) ?? offCompact;
    }
  }

  teardownActive = () => {
    window.removeEventListener("focus", syncFocus);
    window.removeEventListener("blur", syncFocus);
    root.removeAttribute("data-window-inactive");
    offState();
    offMax();
    offCompact();
  };
}

function getSnapshotFor(
  bridge: DesktopWindowBridge | null,
): DesktopWindowSnapshot | null {
  if (!bridge) return null;
  if (activeBridge === bridge && activeSnapshot) return activeSnapshot;
  if (fallbackBridge !== bridge || !fallbackSnapshot) {
    fallbackBridge = bridge;
    fallbackSnapshot = { bridge, maximized: false, compact: false };
  }
  return fallbackSnapshot;
}

/**
 * 在 PC 客户端里返回 { bridge, maximized, compact }，并把 `data-desktop` / `data-maximized` / `data-compact`
 * 写到 <html> 上，让样式表按窗口状态调整（小窗时标题按钮变窄等）；在浏览器里返回 null，什么都不改。
 * 多个组件同时调用时共享唯一一份 IPC 订阅。
 */
export function useDesktopWindow(): DesktopWindowSnapshot | null {
  const bridge = desktopWindow();
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!bridge) return () => {};
      subscribers.add(listener);
      startActiveBridge(bridge);
      return () => {
        subscribers.delete(listener);
        if (subscribers.size === 0) {
          stopActiveBridge();
        }
      };
    },
    [bridge],
  );
  const getSnapshot = useCallback(() => getSnapshotFor(bridge), [bridge]);
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}
