"use strict";
/**
 * 主窗口的 preload。主窗口载入的是服务器上的 ChisaBot 网页本身。
 *
 *  - 网页（且只在已登录的那台服务器的顶层页面）里注入 window.chisabotPC：本机桥，只开放网页做不到的本机事情；
 *    主进程对每次调用再核对来源（主窗口 + 顶层框架 + 服务器 origin），放松安全的改动弹本机确认窗。
 *  - 网页的外观（深色 / 时间天空）转告主进程，本机窗口跟着网页走。
 *  - 主窗口断网时显示的本机离线页（file://）拿到和其它本机页面一样的 window.chisa（少量通道）。
 */
const { contextBridge, ipcRenderer } = require("electron");

const isLocalPage = location.protocol === "file:";

/** 无边框主窗口的窗口控制：网页顶栏 / 离线页右上角的 小窗 · 最小化 · 最大化 · 关闭。 */
function exposeWindowControls() {
  contextBridge.exposeInMainWorld("chisabotWindow", {
    platform: process.platform,
    settingsWindow: !isLocalPage && process.argv.includes("--chisabot-settings"),
    openSettings: (href) => ipcRenderer.invoke("window:open-settings", href),
    openWorkspace: (href) => ipcRenderer.invoke("window:open-workspace", href),
    prefillChat: (text, sourceLabel) =>
      ipcRenderer.invoke("window:prefill-chat", { text, sourceLabel }),
    onNavigate(callback) {
      const listener = (_event, href) => callback(href);
      ipcRenderer.on("window:navigate", listener);
      return () => ipcRenderer.removeListener("window:navigate", listener);
    },
    minimize: () => ipcRenderer.send("window:minimize"),
    toggleMaximize: () => ipcRenderer.send("window:toggle-maximize"),
    close: () => ipcRenderer.send("window:close"),
    isMaximized: () => ipcRenderer.invoke("window:is-maximized"),
    onMaximizedChange(callback) {
      const listener = (_event, value) => callback(Boolean(value));
      const stateListener = (_event, state) => {
        if (state && typeof state.maximized === "boolean")
          callback(state.maximized);
      };
      ipcRenderer.on("window:maximized", listener);
      ipcRenderer.on("window:state", stateListener);
      return () => {
        ipcRenderer.removeListener("window:maximized", listener);
        ipcRenderer.removeListener("window:state", stateListener);
      };
    },
    // 小窗模式（DESIGN.md §36）：手机比例的竖长小窗 ↔ 原来的大小和位置。
    toggleCompact: () => ipcRenderer.send("window:toggle-compact"),
    isCompact: () => ipcRenderer.invoke("window:is-compact"),
    onCompactChange(callback) {
      const listener = (_event, value) => callback(Boolean(value));
      const stateListener = (_event, state) => {
        if (state && typeof state.compact === "boolean")
          callback(state.compact);
      };
      ipcRenderer.on("window:compact", listener);
      ipcRenderer.on("window:state", stateListener);
      return () => {
        ipcRenderer.removeListener("window:compact", listener);
        ipcRenderer.removeListener("window:state", stateListener);
      };
    },
    onStateChange(callback) {
      const listener = (_event, state) => {
        if (!state || typeof state !== "object") return;
        callback({
          maximized:
            typeof state.maximized === "boolean" ? state.maximized : undefined,
          compact:
            typeof state.compact === "boolean" ? state.compact : undefined,
          transitioning: state.transitioning === true,
        });
      };
      ipcRenderer.on("window:state", listener);
      return () => ipcRenderer.removeListener("window:state", listener);
    },
  });
}

if (isLocalPage) {
  exposeWindowControls();
  const CHANNELS = new Set([
    "state:get",
    "paused:set",
    "chat:retry",
    "launcher:open",
    "quick-ask:clear-pending",
  ]);
  contextBridge.exposeInMainWorld("chisa", {
    invoke(channel, payload) {
      if (!CHANNELS.has(channel))
        return Promise.reject(new Error(`未知操作 ${channel}`));
      return ipcRenderer.invoke(channel, payload);
    },
    onState(callback) {
      const listener = (_event, kind) => callback(kind);
      ipcRenderer.on("state:changed", listener);
      return () => ipcRenderer.removeListener("state:changed", listener);
    },
  });
} else {
  (() => {
    if (window.top !== window) return;
    let origin = "";
    if (Array.isArray(process.argv)) {
      const prefix = "--chisabot-origin=";
      const arg = process.argv.find(
        (item) => typeof item === "string" && item.startsWith(prefix),
      );
      if (arg) {
        try {
          origin = new URL(arg.slice(prefix.length)).origin;
        } catch {
          origin = "";
        }
      }
    }
    if (origin && location.origin === origin && window.top === window) {
      exposeWindowControls();
      const bool = (v) => (typeof v === "boolean" ? v : undefined);
      contextBridge.exposeInMainWorld("chisabotPC", {
        state: () => ipcRenderer.invoke("pc:state"),
        setLocal: (patch) =>
          ipcRenderer.invoke("pc:set", {
            localPaused: bool(patch?.localPaused),
            forceLocalApproval: bool(patch?.forceLocalApproval),
            autoStart: bool(patch?.autoStart),
            startHidden: bool(patch?.startHidden),
            autoUpdate: bool(patch?.autoUpdate),
            hardwareAcceleration: bool(patch?.hardwareAcceleration),
            spellcheck: bool(patch?.spellcheck),
            timezone:
              typeof patch?.timezone === "string" ? patch.timezone : undefined,
            allowedEgressDomains: Array.isArray(patch?.allowedEgressDomains)
              ? patch.allowedEgressDomains
              : undefined,
            quickAskEnabled: bool(patch?.quickAskEnabled),
            quickAskShortcut:
              typeof patch?.quickAskShortcut === "string"
                ? patch.quickAskShortcut
                : undefined,
          }),
        checkUpdate: () => ipcRenderer.invoke("pc:check-update"),
        installUpdate: () => ipcRenderer.invoke("pc:install-update"),
        pickFolders: () => ipcRenderer.invoke("pc:pick-folders"),
        // 已登录但这台电脑没登记 / 令牌失效时，用当前会话重新登记（和托盘「重新登记这台电脑」同一条路径）。
        enroll: () => ipcRenderer.invoke("pc:enroll"),
        reconnect: () => ipcRenderer.invoke("pc:reconnect"),
        logout: () => ipcRenderer.invoke("pc:logout"),
        focusWindow: () => ipcRenderer.invoke("pc:focus-window"),
        setStreamingActive: (active) =>
          ipcRenderer.invoke("pc:streaming-active", active === true),
        consumeDeepLink: () => ipcRenderer.invoke("pc:consume-deep-link"),
        consumeQuickAskPrompt: () =>
          ipcRenderer.invoke("pc:consume-quick-ask-prompt"),
        diagnosticsExport: () => ipcRenderer.invoke("pc:diagnostics-export"),
        browserProfiles: () => ipcRenderer.invoke("pc:browser-profiles"),
        securityAudit: () => ipcRenderer.invoke("pc:security-audit"),
        hardenPermissions: () => ipcRenderer.invoke("pc:harden-permissions"),
        listProfiles: () => ipcRenderer.invoke("pc:profiles-list"),
        switchProfile: (profileId) =>
          ipcRenderer.invoke("pc:profiles-switch", {
            profileId: typeof profileId === "string" ? profileId : "",
          }),
        deleteProfile: (profileId) =>
          ipcRenderer.invoke("pc:profiles-delete", {
            profileId: typeof profileId === "string" ? profileId : "",
          }),
        openLauncher: (mode) =>
          ipcRenderer.invoke("pc:open-launcher", {
            mode: typeof mode === "string" ? mode : undefined,
          }),
        openVpsWizard: (opts) =>
          ipcRenderer.invoke("pc:open-vps-wizard", {
            fromLocal: opts?.fromLocal === true,
          }),
        openLocalDataDir: () => ipcRenderer.invoke("pc:open-local-data-dir"),
        migrationSummary: () => ipcRenderer.invoke("pc:migration-summary"),
        runMigration: (input) =>
          ipcRenderer.invoke("pc:migration-run", {
            targetProfileId:
              typeof input?.targetProfileId === "string"
                ? input.targetProfileId
                : "",
            selection:
              input?.selection && typeof input.selection === "object"
                ? input.selection
                : {},
          }),
        onDeepLink(callback) {
          const listener = (_event, link) => callback(link);
          ipcRenderer.on("pc:deep-link", listener);
          return () => ipcRenderer.removeListener("pc:deep-link", listener);
        },
        onQuickAskPrompt(callback) {
          const listener = (_event, payload) => callback(payload);
          ipcRenderer.on("pc:quick-ask-prompt", listener);
          return () =>
            ipcRenderer.removeListener("pc:quick-ask-prompt", listener);
        },
        onChange(callback) {
          const listener = () => callback();
          ipcRenderer.on("state:changed", listener);
          return () => ipcRenderer.removeListener("state:changed", listener);
        },
        onUpdateProgress(callback) {
          const listener = (_event, payload) => callback(payload);
          ipcRenderer.on("pc:update-progress", listener);
          return () =>
            ipcRenderer.removeListener("pc:update-progress", listener);
        },
        onMigrationProgress(callback) {
          const listener = (_event, payload) => callback(payload);
          ipcRenderer.on("pc:migration-progress", listener);
          return () =>
            ipcRenderer.removeListener("pc:migration-progress", listener);
        },
      });
      contextBridge.exposeInMainWorld("chisabotVoiceAudio", {
        getPreferredConstraints: () =>
          ipcRenderer.invoke("voice-audio:preferred-constraints"),
      });
      contextBridge.exposeInMainWorld("chisabotClipboard", {
        writeText: (text) =>
          typeof text === "string"
            ? ipcRenderer
                .invoke("clipboard:write-text", text)
                .then(() => undefined)
            : Promise.reject(new Error("剪贴板文本必须是字符串")),
        readText: () => ipcRenderer.invoke("clipboard:read-text"),
      });

      // 外观：网页在 <html> 上维护 .dark + data-theme + data-material + data-canvas + data-sky，
      // 统一经 pc:appearance 上报 { dark, theme, material, canvas, sky }（保留旧 sky 布尔兼容字段）。
      let lastAppearanceKey = "";
      const report = () => {
        const root = document.documentElement;
        const skyAttr = root.getAttribute("data-sky");
        const canvasAttr = root.getAttribute("data-canvas");
        const sky =
          skyAttr === "live" ||
          skyAttr === "time" ||
          (skyAttr === null && canvasAttr === "sky");
        const payload = {
          dark: root.classList.contains("dark"),
          theme: root.getAttribute("data-theme") || "sky",
          material: root.getAttribute("data-material") || "glass",
          canvas: canvasAttr || "pure",
          sky,
        };
        const nextKey = `${payload.dark ? 1 : 0}|${payload.theme}|${payload.material}|${payload.canvas}|${payload.sky ? 1 : 0}`;
        if (nextKey === lastAppearanceKey) return;
        lastAppearanceKey = nextKey;
        ipcRenderer.invoke("pc:appearance", payload).catch(() => {
          if (lastAppearanceKey === nextKey) lastAppearanceKey = "";
        });
      };
      let timer = null;
      const schedule = () => {
        clearTimeout(timer);
        timer = setTimeout(report, 200);
      };
      window.addEventListener("DOMContentLoaded", () => {
        report();
        new MutationObserver(schedule).observe(document.documentElement, {
          attributes: true,
          attributeFilter: [
            "class",
            "data-theme",
            "data-material",
            "data-canvas",
            "data-sky",
          ],
        });
      });
      window.addEventListener("storage", schedule);
    }
  })();
}
