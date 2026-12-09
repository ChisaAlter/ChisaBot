"use strict";
/**
 * Windows 外壳快捷方式扫描与图标缓存刷新控制器（src/shell-refresh.js 的主进程编排）。
 */
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

async function scanShortcutsAsync(shellRefresh, { desktopDir, appData }) {
  const roots = [];
  if (desktopDir) roots.push([desktopDir, 0]);
  if (appData) {
    roots.push([
      path.win32.join(
        appData,
        "Microsoft",
        "Windows",
        "Start Menu",
        "Programs",
      ),
      1,
    ]);
    roots.push([
      path.win32.join(
        appData,
        "Microsoft",
        "Internet Explorer",
        "Quick Launch",
        "User Pinned",
        "TaskBar",
      ),
      0,
    ]);
  }
  const dirEntries = new Map();
  const dirPaths = new Set();

  async function walk(dir, depth) {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = [];
    const subdirs = [];
    for (const entry of entries) {
      names.push(entry.name);
      if (depth > 0 && entry.isDirectory()) {
        const full = path.win32.join(dir, entry.name);
        dirPaths.add(full);
        subdirs.push(full);
      }
    }
    dirEntries.set(dir, names);
    if (subdirs.length > 0) {
      await Promise.all(subdirs.map((sub) => walk(sub, depth - 1)));
    }
  }

  await Promise.all(roots.map(([dir, depth]) => walk(dir, depth)));
  return shellRefresh.scanShortcuts({
    desktopDir,
    appData,
    readdir: (dir) => dirEntries.get(dir) || [],
    isDir: (p) => dirPaths.has(p),
  });
}

function dedupeWinPaths(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = path.win32.normalize(String(item)).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function createShellShortcutsController(ctx) {
  const { app, shell } = ctx.electron;
  const { shellRefresh } = ctx.deps;

  async function refreshShellIfChanged() {
    if (process.platform !== "win32" || !app.isPackaged) return;
    const last = ctx.config.peek().shellHash || "";
    const icon = shellRefresh.findIcon({
      resourcesPath: process.resourcesPath,
    });
    const desktopDir = app.getPath("desktop");
    const defaultCandidates = shellRefresh.shortcutCandidates({
      desktopDir,
      appData: process.env.APPDATA,
      shortcutName:
        ctx.pkg.build?.nsis?.shortcutName || ctx.pkg.productName || "ChisaBot",
    });
    const scannedCandidates = await scanShortcutsAsync(shellRefresh, {
      desktopDir,
      appData: process.env.APPDATA,
    });
    const candidates = dedupeWinPaths([
      ...defaultCandidates,
      ...scannedCandidates,
    ]);
    const existingPairs = await Promise.all(
      candidates.map(async (link) => [
        link,
        await fsp.access(link).then(
          () => true,
          () => false,
        ),
      ]),
    );
    const existingLinks = [];
    const existingSet = new Set();
    for (const [link, ok] of existingPairs) {
      if (ok) {
        existingLinks.push(link);
        existingSet.add(path.win32.normalize(link).toLowerCase());
      }
    }
    const fastExists = (p) => {
      const key = path.win32.normalize(String(p)).toLowerCase();
      if (existingSet.has(key)) return true;
      return fs.existsSync(p);
    };
    const changed = shellRefresh.needsShellRefresh({
      current: ctx.SHELL_HASH,
      last,
    });
    if (
      !changed &&
      !shellRefresh.staleShortcuts({
        shell,
        exists: fastExists,
        execPath: process.execPath,
        icon,
        candidates: existingLinks,
      }).length
    ) {
      return;
    }
    let result = { updated: [], cacheRefreshed: false };
    try {
      result = shellRefresh.refreshShell({
        shell,
        exists: fastExists,
        execPath: process.execPath,
        icon,
        appUserModelId: ctx.APP_USER_MODEL_ID,
        candidates: existingLinks,
        systemRoot: process.env.SystemRoot || process.env.windir,
        osRelease: os.release(),
        run: (cmd, args) => {
          const child = spawn(cmd, args, {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
          });
          child.on("error", () => {});
          child.unref();
        },
        log: (line) =>
          ctx.config.appendAudit({
            at: new Date().toISOString(),
            actor: "本机",
            operation: "shell_refresh",
            outcome: "warn",
            summary: line.slice(0, 300),
          }),
      });
    } finally {
      ctx.config.set({ shellHash: ctx.SHELL_HASH });
    }
    ctx.config.appendAudit({
      at: new Date().toISOString(),
      actor: "本机",
      operation: "shell_refresh",
      outcome: "succeeded",
      summary: `外壳已更新（${ctx.SHELL_HASH}）：快捷方式 ${result.updated.length} 个${result.cacheRefreshed ? "，已刷新图标缓存" : ""}`,
    });
  }

  return { refreshShellIfChanged };
}

module.exports = { createShellShortcutsController };
