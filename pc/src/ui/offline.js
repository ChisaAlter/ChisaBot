"use strict";
(async () => {
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const queryErrorText = (params.get("error") || "").trim();

  const MODE_LABELS = {
    brief: "今日晨报",
    quote: "引用追问",
    prefill: "快捷提问",
  };
  const renderPendingQuickAsk = (pending) => {
    const banner = $("pendingQuickAskBanner");
    if (!banner) return;
    const count =
      pending && typeof pending.count === "number" && pending.count > 0
        ? pending.count
        : 0;
    banner.classList.toggle("hidden", count === 0);
    if (!count) return;
    const modeLabel = MODE_LABELS[pending.mode] || MODE_LABELS.prefill;
    const titleEl = $("pendingQuickAskTitle");
    if (titleEl) {
      titleEl.textContent = `有 ${count} 条待发送的随手问（${modeLabel}）`;
    }
    const subEl = $("pendingQuickAskSub");
    if (subEl) {
      subEl.textContent = "恢复连接后将自动带入聊天框，不在本页显示原文。";
    }
  };

  const MODE_COPY = {
    local: {
      targetLabel: "当前环境",
      defaultDetail:
        "内置本地服务已停止，点击下方按钮重新启动并自动回到对话。",
      idle: "重启本地服务",
      pending: "正在重启本地服务…",
      success: "已恢复连接",
      error: "重启失败",
      retryingCaption: "正在尝试重新启动本地内置服务…",
    },
    "cloud-ssh": {
      targetLabel: "当前环境",
      defaultDetail:
        "SSH 隧道已断开，点击下方按钮重新建立连接并自动回到对话。",
      idle: "重连 SSH 隧道",
      pending: "正在重连 SSH 隧道…",
      success: "已恢复连接",
      error: "重连失败",
      retryingCaption: "正在尝试重新建立 SSH 隧道…",
    },
    default: {
      targetLabel: "服务器",
      defaultDetail: "网络断开或服务器暂时不可用。恢复后会自动重新载入。",
      idle: "重新连接",
      pending: "正在连接…",
      success: "已连接",
      error: "仍然连不上",
      retryingCaption: "正在尝试重新连接服务器…",
    },
  };

  function resolveActiveProfile(state) {
    if (!Array.isArray(state?.profiles)) return null;
    if (state.activeProfileId) {
      const byId = state.profiles.find((p) => p.id === state.activeProfileId);
      if (byId) return byId;
    }
    return state.profiles.find((p) => p.isActive) || null;
  }

  function resolveKind(state) {
    const active = resolveActiveProfile(state);
    const kind = state?.deploymentKind || active?.kind || "";
    if (kind === "local" || kind === "cloud-ssh") return kind;
    return "default";
  }

  function resolveTargetValue(state, kind) {
    const serverUrl = String(state?.serverUrl || "").trim();
    if (serverUrl) return serverUrl;
    const active = resolveActiveProfile(state);
    if (kind === "local") {
      const name = String(state?.profileName || active?.name || "本机运行").trim();
      return `${name} · 本地内置服务`;
    }
    if (kind === "cloud-ssh") {
      const host = String(
        state?.sshTunnel?.host || active?.sshHost || "",
      ).trim();
      const name = String(
        state?.profileName ||
          active?.name ||
          state?.offlineInfo?.targetName ||
          "",
      ).trim();
      if (name && host && name !== host) return `${name} · ${host}`;
      if (host) return `SSH 隧道 · ${host}`;
      if (name) return `${name} · SSH 隧道`;
      return "SSH 隧道";
    }
    return (
      String(
        state?.offlineInfo?.targetName ||
          state?.profileName ||
          active?.serverUrl ||
          "",
      ).trim() || "当前服务器"
    );
  }

  function resolveStatusBadge(state, kind, paused, isRetrying) {
    if (paused) {
      return {
        text: state?.statusText || "紧急停止中",
        cls: "badge is-danger",
      };
    }
    if (isRetrying) {
      return {
        text: kind === "local" ? "启动中" : "重连中",
        cls: "badge is-warn",
      };
    }
    if (
      kind === "local" &&
      (state?.localServer?.status === "stopped" ||
        state?.localServer?.status === "error")
    ) {
      return { text: "已停止", cls: "badge is-warn" };
    }
    if (
      kind === "cloud-ssh" &&
      (state?.sshTunnel?.state === "disconnected" ||
        state?.sshTunnel?.state === "error")
    ) {
      return { text: "已断开", cls: "badge is-warn" };
    }
    return {
      text: state?.statusText || "离线",
      cls: `badge ${state?.status === "online" ? "is-ok" : "is-warn"}`,
    };
  }

  function syncRetryButtonLabels(btn, copy) {
    if (!btn) return;
    const idleSpan = btn.querySelector?.(".s-idle");
    if (idleSpan) {
      idleSpan.textContent = copy.idle;
      const pendingSpan = btn.querySelector?.(".s-pending");
      if (pendingSpan) {
        pendingSpan.innerHTML = `<i class="spin"></i>${copy.pending}`;
      }
      const successSpan = btn.querySelector?.(".s-success");
      if (successSpan) {
        const svg = successSpan.querySelector?.("svg");
        successSpan.innerHTML = `${svg ? svg.outerHTML : ""}${copy.success}`;
      }
      const errorSpan = btn.querySelector?.(".s-error");
      if (errorSpan) {
        const svg = errorSpan.querySelector?.("svg");
        errorSpan.innerHTML = `${svg ? svg.outerHTML : ""}${copy.error}`;
      }
    } else {
      btn.textContent = copy.idle;
    }
  }

  let state = null;
  let manualPending = false;
  let fallbackNextRetryAt = Date.now() + 15000;

  function renderCountdown() {
    const captionEl = $("retryCaption");
    if (!captionEl) return;
    const kind = resolveKind(state);
    const copy = MODE_COPY[kind] || MODE_COPY.default;
    const isRetrying = manualPending || Boolean(state?.offlineInfo?.retrying);
    if (isRetrying) {
      captionEl.textContent = copy.retryingCaption;
      return;
    }
    const serverNextAt = Number(state?.offlineInfo?.nextRetryAt) || 0;
    const targetAt = serverNextAt > 0 ? serverNextAt : fallbackNextRetryAt;
    const remainingSec = Math.max(1, Math.ceil((targetAt - Date.now()) / 1000));
    const backedOff =
      Number(state?.offlineInfo?.failureCount) > 0 &&
      Number(state?.offlineInfo?.retryDelayMs) > 15000;
    captionEl.textContent = backedOff
      ? `自动重连退避中 · ${remainingSec} 秒后再次尝试`
      : `自动重连就绪 · ${remainingSec} 秒后再次尝试`;
  }

  const render = async () => {
    state = await window.chisa.invoke("state:get");
    const kind = resolveKind(state);
    const copy = MODE_COPY[kind] || MODE_COPY.default;
    const paused = Boolean(state?.local?.localPaused);
    const isRetrying = manualPending || Boolean(state?.offlineInfo?.retrying);

    if ($("targetLabel")) $("targetLabel").textContent = copy.targetLabel;
    if ($("server")) $("server").textContent = resolveTargetValue(state, kind);

    const badge = resolveStatusBadge(state, kind, paused, isRetrying);
    if ($("status")) {
      $("status").textContent = badge.text;
      $("status").className = badge.cls;
    }

    if ($("pause")) {
      $("pause").textContent = paused ? "解除" : "紧急停止";
      $("pause").className = `btn sm ${paused ? "outline" : "destructive"}`;
    }
    if ($("pauseText")) {
      $("pauseText").textContent = paused
        ? "紧急停止中：拒绝一切远程操作。解除需要再确认一次。"
        : "拒绝一切远程操作；断网时也有效。";
    }

    const reasonText = String(
      state?.offlineInfo?.reason || queryErrorText || "",
    ).trim();
    if ($("detail")) {
      $("detail").textContent = reasonText || copy.defaultDetail;
    }

    renderPendingQuickAsk(state?.pendingQuickAsk);
    syncRetryButtonLabels($("retry"), copy);
    if (Number(state?.offlineInfo?.nextRetryAt) > 0) {
      fallbackNextRetryAt = Number(state.offlineInfo.nextRetryAt);
    }
    renderCountdown();
    return state;
  };

  await render();
  const initialCopy = MODE_COPY[resolveKind(state)] || MODE_COPY.default;
  const retry = asyncButton($("retry"), {
    pending: initialCopy.pending,
    success: initialCopy.success,
    error: initialCopy.error,
  });
  syncRetryButtonLabels($("retry"), initialCopy);

  if (typeof setInterval === "function") {
    const countdownTimer = setInterval(() => {
      if (
        !manualPending &&
        !state?.offlineInfo?.retrying &&
        !(Number(state?.offlineInfo?.nextRetryAt) > 0) &&
        Date.now() >= fallbackNextRetryAt
      ) {
        fallbackNextRetryAt = Date.now() + 15000;
      }
      renderCountdown();
    }, 1000);
    window.addEventListener?.("beforeunload", () => {
      if (typeof clearInterval === "function") clearInterval(countdownTimer);
    });
  }

  window.chisa.onState(async () => {
    await render();
  });

  $("retry").addEventListener("click", () => {
    manualPending = true;
    renderCountdown();
    retry(() => window.chisa.invoke("chat:retry"))
      .catch(() => {})
      .finally(() => {
        manualPending = false;
        void render().catch(() => {});
      });
  });
  $("openLauncher")?.addEventListener("click", () =>
    window.chisa.invoke("launcher:open").catch(() => {}),
  );
  $("clearPendingQuickAsk")?.addEventListener("click", () =>
    window.chisa
      .invoke("quick-ask:clear-pending")
      .then(render)
      .catch(() => {}),
  );
  $("pause").addEventListener("click", () =>
    window.chisa
      .invoke("paused:set", !state?.local?.localPaused)
      .then(render),
  );
})();
