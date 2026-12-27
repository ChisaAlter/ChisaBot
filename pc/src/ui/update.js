"use strict";

function formatMegabytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return mb.toFixed(0);
  return mb.toFixed(1);
}

function formatTransferRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return "";
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
}

function formatDownloadDetail(info) {
  const parts = [];
  const transferred = Number(info?.transferred);
  const total = Number(info?.total);
  if (
    Number.isFinite(transferred) &&
    transferred >= 0 &&
    Number.isFinite(total) &&
    total > 0
  ) {
    parts.push(`${formatMegabytes(transferred)} / ${formatMegabytes(total)} MB`);
  }
  const speed = formatTransferRate(Number(info?.bytesPerSecond));
  if (speed) parts.push(speed);
  return parts.join(" · ");
}

function normalizeDeploymentMode(mode) {
  if (mode === "local" || mode === "cloud-ssh" || mode === "cloud-https") {
    return mode;
  }
  return "cloud-https";
}

function readyImpactSubtitle(deploymentMode, { version, fullInstall }) {
  const prefix = version ? `ChisaBot ${version}` : "新版本";
  if (fullInstall) {
    if (deploymentMode === "local") {
      return `${prefix} 将卸载旧版并全新安装（登录与数据均保留），期间本机机器人会短暂暂停，装好打开后自动恢复`;
    }
    if (deploymentMode === "cloud-ssh") {
      return `${prefix} 将卸载旧版并全新安装（登录与数据均保留），装好后 SSH 隧道自动重连，云端机器人全程继续运行`;
    }
    return `${prefix} 将卸载旧版并全新安装（登录与数据均保留），云端机器人全程继续运行，装好后自动打开`;
  }
  if (deploymentMode === "local") {
    return `${prefix} 已准备就绪。重启期间本机机器人会短暂暂停，重启完成后自动恢复`;
  }
  if (deploymentMode === "cloud-ssh") {
    return `${prefix} 已准备就绪。重启后 SSH 隧道将自动重连，云端机器人全程继续运行`;
  }
  return `${prefix} 已准备就绪，重启后自动安装，你的机器人全程继续运行`;
}

/**
 * 把更新器状态映射为更新页面的唯一展示模型（纯函数，单测可直接校验）。
 */
function deriveUpdateView(info) {
  const status = info?.status || "idle";
  const version = typeof info?.version === "string" ? info.version.trim() : "";
  const currentVersion = typeof info?.currentVersion === "string" ? info.currentVersion.trim() : "";
  const fullInstall = Boolean(info?.fullInstall);
  const deploymentMode = normalizeDeploymentMode(info?.deploymentMode);
  const rawPercent = Number(info?.percent);
  const percent = Number.isFinite(rawPercent) ? Math.max(0, Math.min(100, rawPercent)) : 0;
  const rounded = Math.round(percent);
  const downloadUrl = typeof info?.downloadUrl === "string" ? info.downloadUrl.trim() : "";

  if (status === "checking") {
    return {
      status,
      action: "正在检查更新",
      brand: "ChisaBot",
      subtitle: "正在检查新版本，当前运行不受影响",
      progressMode: "indeterminate",
      percent: 0,
      percentText: "正在检查…",
      actionKind: "none",
      primaryLabel: "",
      fullInstall,
      deploymentMode,
      downloadUrl,
    };
  }

  if (status === "available") {
    if (info?.manualInstall) {
      const disabledMessage =
        typeof info?.disabledMessage === "string"
          ? info.disabledMessage.trim()
          : "";
      return {
        status,
        action: "发现新版本",
        brand: "ChisaBot",
        subtitle: disabledMessage
          ? disabledMessage
          : version
            ? `ChisaBot ${version} 需要手动下载安装`
            : "新版本需要手动下载安装",
        progressMode: "hidden",
        percent: 0,
        percentText: "",
        actionKind: "manual",
        primaryLabel: "手动下载安装",
        fullInstall,
        manualInstall: true,
        deploymentMode,
        downloadUrl,
      };
    }
    return {
      status,
      action: "正在更新",
      brand: "ChisaBot",
      subtitle: "正在后台准备下载，当前运行不受影响",
      progressMode: "indeterminate",
      percent: 0,
      percentText: "正在准备下载…",
      actionKind: "none",
      primaryLabel: "",
      fullInstall,
      deploymentMode,
      downloadUrl,
    };
  }

  if (status === "downloading") {
    if (info?.connecting === true) {
      return {
        status,
        action: "正在更新",
        brand: "ChisaBot",
        subtitle: "正在后台下载更新，当前运行不受影响",
        progressMode: "indeterminate",
        percent: 0,
        percentText: "正在连接下载…",
        actionKind: "none",
        primaryLabel: "",
        fullInstall,
        deploymentMode,
        downloadUrl,
      };
    }
    const detail = formatDownloadDetail(info);
    return {
      status,
      action: "正在更新",
      brand: "ChisaBot",
      subtitle: "正在后台下载更新，当前运行不受影响",
      progressMode: "determinate",
      percent,
      percentText: detail ? `${rounded}% · ${detail}` : `${rounded}%`,
      actionKind: "none",
      primaryLabel: "",
      fullInstall,
      deploymentMode,
      downloadUrl,
    };
  }

  if (status === "verifying") {
    return {
      status,
      action: "正在校验更新",
      brand: "ChisaBot",
      subtitle: "正在校验安装包签名，当前运行不受影响",
      progressMode: "determinate",
      percent: 100,
      percentText: "100%",
      actionKind: "none",
      primaryLabel: "",
      fullInstall,
      deploymentMode,
      downloadUrl,
    };
  }

  if (status === "downloaded") {
    if (fullInstall) {
      // 外壳（图标、安装组件、Electron）变了：不是普通的覆盖更新，要卸载旧版再全新安装（数据保留）。
      return {
        status,
        action: "此更新需要重新安装，以更新图标/组件",
        brand: "",
        subtitle: readyImpactSubtitle(deploymentMode, {
          version,
          fullInstall: true,
        }),
        progressMode: "determinate",
        percent: 100,
        percentText: "100%",
        actionKind: "ready",
        primaryLabel: "重新安装",
        fullInstall: true,
        deploymentMode,
        downloadUrl,
      };
    }
    return {
      status,
      action: "更新已就绪",
      brand: "ChisaBot",
      subtitle: readyImpactSubtitle(deploymentMode, {
        version,
        fullInstall: false,
      }),
      progressMode: "determinate",
      percent: 100,
      percentText: "100%",
      actionKind: "ready",
      primaryLabel: "立即重启",
      fullInstall: false,
      deploymentMode,
      downloadUrl,
    };
  }

  if (status === "error") {
    return {
      status,
      action: "更新未完成",
      brand: "ChisaBot",
      subtitle: info?.error ? String(info.error) : "下载或校验未成功，可重试或直接下载最新版本。",
      progressMode: "hidden",
      percent: 0,
      percentText: "",
      actionKind: "error",
      primaryLabel: "重新检查",
      fullInstall: false,
      deploymentMode,
      downloadUrl,
    };
  }

  const disabledMessage =
    typeof info?.disabledMessage === "string" ? info.disabledMessage.trim() : "";
  return {
    status,
    action: "已是最新版本",
    brand: "ChisaBot",
    subtitle: disabledMessage
      ? disabledMessage
      : currentVersion
        ? `当前已运行 ChisaBot ${currentVersion} 最新版本`
        : "当前已是最新版本",
    progressMode: "hidden",
    percent: 100,
    percentText: "",
    actionKind: "idle",
    primaryLabel: "知道了",
    fullInstall: false,
    deploymentMode,
    downloadUrl,
  };
}

if (typeof document !== "undefined") {
  (async () => {
    const $ = (id) => document.getElementById(id);
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    let restartRunner = null;
    let boundActionMode = null;
    let focusedReadyOnce = false;
    let lastStatus = null;

    function pulseCopy() {
      if (reducedMotion.matches) return;
      for (const el of [$("title"), $("subtitle")]) {
        if (!el || typeof el.animate !== "function") continue;
        el.animate(
          [
            { opacity: 0.45, transform: "translateY(3px)" },
            { opacity: 1, transform: "none" },
          ],
          { duration: 200, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
        );
      }
    }

    function ensureRestartRunner(actionMode) {
      const btn = $("restart");
      if (!btn) return null;
      if (restartRunner && boundActionMode === actionMode) return restartRunner;
      boundActionMode = actionMode;
      const isManual = actionMode === "manual";
      const isFull = actionMode === "full";
      btn.textContent = isManual
        ? "手动下载安装"
        : isFull
          ? "重新安装"
          : "立即重启";
      restartRunner = asyncButton(
        btn,
        isManual
          ? { pending: "正在打开…", success: "已打开下载页", error: "打开失败" }
          : isFull
            ? { pending: "正在准备…", success: "正在重新安装", error: "安装失败" }
            : { pending: "正在重启…", success: "正在安装", error: "重启失败" },
      );
      return restartRunner;
    }

    function render(info) {
      if (!info) return;
      const view = deriveUpdateView(info);
      const isInitialRender = lastStatus === null;
      const statusChanged = lastStatus !== null && lastStatus !== view.status;
      lastStatus = view.status;
      $("title-action").textContent = view.action;
      const brandEl = $("title-brand");
      brandEl.textContent = view.brand;
      brandEl.classList.toggle("hidden", !view.brand);
      $("subtitle").textContent = view.subtitle;
      if (statusChanged) pulseCopy();
      if (statusChanged || isInitialRender) {
        const heading = view.brand ? `${view.action} ${view.brand}` : view.action;
        const announcement = view.subtitle ? `${heading}：${view.subtitle}` : heading;
        if (view.status === "error") {
          announceStatus($("updateErrorLive"), announcement);
        } else {
          announceStatus($("updateStatusLive"), announcement);
        }
      }

      const progressEl = $("progress");
      const fillEl = $("progress-fill");
      const percentEl = $("percent");
      if (view.progressMode === "hidden") {
        progressEl.classList.add("hidden");
        percentEl.classList.add("hidden");
      } else {
        progressEl.classList.remove("hidden");
        progressEl.dataset.mode = view.progressMode;
        if (view.progressMode === "indeterminate") {
          progressEl.removeAttribute("aria-valuenow");
          fillEl.style.transform = "";
        } else {
          progressEl.setAttribute("aria-valuenow", String(Math.round(view.percent)));
          fillEl.style.transform = `scaleX(${(view.percent / 100).toFixed(4)})`;
        }
        percentEl.classList.toggle("hidden", !view.percentText);
        percentEl.textContent = view.percentText;
      }

      const actionsWrapEl = $("actions-wrap");
      const laterEl = $("later");
      const rollbackEl = $("rollback");
      const restartEl = $("restart");
      const retryEl = $("retry");
      const closeOkEl = $("close-ok");

      const rollbackInfo =
        info?.rollback?.available === true ? info.rollback : null;
      const showRollback = Boolean(rollbackInfo);
      const showActions = view.actionKind !== "none" || showRollback;
      const showReady = view.actionKind === "ready";
      const showManual = view.actionKind === "manual";
      const showPrimary = showReady || showManual;
      const showError = view.actionKind === "error";
      const showIdle = view.actionKind === "idle";
      if (actionsWrapEl) {
        actionsWrapEl.dataset.open = showActions ? "true" : "false";
        actionsWrapEl.inert = !showActions;
        actionsWrapEl.setAttribute("aria-hidden", String(!showActions));
      }
      laterEl.classList.toggle("hidden", !showPrimary);
      if (rollbackEl) {
        rollbackEl.classList.toggle("hidden", !showRollback);
        if (showRollback && !rollbackEl.dataset.busy) {
          rollbackEl.textContent =
            rollbackInfo.compatible === false ? "查看回退提示" : "重启回退";
        }
      }
      restartEl.classList.toggle("hidden", !showPrimary);
      retryEl.classList.toggle("hidden", !showError);
      closeOkEl.classList.toggle("hidden", !showIdle);

      if (showPrimary) {
        const mode = showManual ? "manual" : view.fullInstall ? "full" : "normal";
        ensureRestartRunner(mode);
        if (!focusedReadyOnce) {
          focusedReadyOnce = true;
          restartEl.focus();
        }
      } else {
        focusedReadyOnce = false;
      }

      const downloadEl = $("download-latest");
      if (downloadEl) downloadEl.classList.toggle("hidden", !view.downloadUrl);
    }

    const retryRunner = asyncButton($("retry"), {
      pending: "检查中…",
      success: "已检查",
      error: "检查失败",
    });

    $("restart").addEventListener("click", () => {
      const mode = boundActionMode || "normal";
      const runner = ensureRestartRunner(mode);
      if (!runner) return;
      const payload =
        mode === "manual" ? { manualInstall: true } : { restart: true };
      runner(() => window.chisa.invoke("update:answer", payload), {
        keepSuccess: mode !== "manual",
      }).catch(() => {});
    });
    $("rollback").addEventListener("click", async () => {
      const button = $("rollback");
      if (!button || button.dataset.busy) return;
      const idleLabel = button.textContent;
      button.dataset.busy = "true";
      button.disabled = true;
      button.textContent = "正在核验…";
      const resetAfter = (label) => {
        button.textContent = label;
        button.dataset.busy = "resetting";
        setTimeout(() => {
          if (button.dataset.busy !== "resetting") return;
          button.textContent = idleLabel;
          button.disabled = false;
          delete button.dataset.busy;
        }, 1800);
      };
      try {
        const result = await window.chisa.invoke("update:rollback");
        if (result?.ok) {
          button.textContent = "正在回退";
          return;
        }
        if (result?.cancelled) {
          button.textContent = idleLabel;
          button.disabled = false;
          delete button.dataset.busy;
          return;
        }
        resetAfter("回退未执行");
      } catch {
        resetAfter("回退失败");
      }
    });
    $("later").addEventListener("click", () => window.chisa.invoke("update:answer", { restart: false }));
    $("retry").addEventListener("click", () => {
      retryRunner(() => window.chisa.invoke("update:retry")).catch(() => {});
    });
    $("close-ok").addEventListener("click", () => window.close());
    $("download-latest").addEventListener("click", () => {
      window.chisa.invoke("update:download-latest").catch(() => {});
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") window.chisa.invoke("update:answer", { restart: false });
    });

    window.chisa.onUpdateState?.(render);
    const initial = await window.chisa.invoke("update:current");
    if (!initial) return window.close();
    render(initial);
  })();
}

if (typeof module !== "undefined") module.exports = { deriveUpdateView };
