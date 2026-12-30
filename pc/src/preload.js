"use strict";
/* 本机页面（登录页、审批弹窗、本机确认、离线页）的桥。主进程还会核对每次调用来自 src/ui/ 下的本机页面。 */
const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = new Set([
  "state:get",
  "login:probe",
  "login:submit",
  "login:forget",
  "login:open",
  "mode:start-local",
  "profiles:list",
  "profiles:switch",
  "profiles:delete",
  "vps:open-wizard",
  "vps:pick-key-file",
  "vps:preflight",
  "vps:deploy-start",
  "vps:deploy-cancel",
  "vps:manual-command",
  "vps:save-profile",
  "migration:summary",
  "migration:run",
  "paused:set",
  "chat:retry",
  "launcher:retry",
  "approval:current",
  "approval:decide",
  "confirm:current",
  "confirm:answer",
  "update:current",
  "update:answer",
  "update:download-latest",
  "update:retry",
  "update:rollback",
  "dialog:fit",
  "window:local",
  "quick-ask:state",
  "quick-ask:hide",
  "quick-ask:submit",
  "quick-ask:clear-pending",
]);

contextBridge.exposeInMainWorld("chisabotClipboard", {
  writeText: (text) =>
    typeof text === "string"
      ? ipcRenderer.invoke("clipboard:write-text", text).then(() => undefined)
      : Promise.reject(new Error("剪贴板文本必须是字符串")),
  readText: () => ipcRenderer.invoke("clipboard:read-text"),
});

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
  onUpdateState(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("update:state", listener);
    return () => ipcRenderer.removeListener("update:state", listener);
  },
  onWindowMaximized(callback) {
    const listener = (_event, value) => callback(Boolean(value));
    ipcRenderer.on("window:local-maximized", listener);
    return () => ipcRenderer.removeListener("window:local-maximized", listener);
  },
  onLocalStatus(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("local:status", listener);
    return () => ipcRenderer.removeListener("local:status", listener);
  },
  onVpsDeployEvent(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("vps:deploy-event", listener);
    return () => ipcRenderer.removeListener("vps:deploy-event", listener);
  },
  onMigrationProgress(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("migration:progress", listener);
    return () => ipcRenderer.removeListener("migration:progress", listener);
  },
  onQuickAskOpen(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on("quick-ask:open", listener);
    return () => ipcRenderer.removeListener("quick-ask:open", listener);
  },
});
