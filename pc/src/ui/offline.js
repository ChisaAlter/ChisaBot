"use strict";
(async () => {
  const $ = (id) => document.getElementById(id);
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
  const render = async () => {
    const state = await window.chisa.invoke("state:get");
    $("server").textContent = state.serverUrl || "";
    const paused = state.local.localPaused;
    $("status").textContent = state.statusText;
    $("status").className = `badge ${paused ? "is-danger" : state.status === "online" ? "is-ok" : "is-warn"}`;
    $("pause").textContent = paused ? "解除" : "紧急停止";
    $("pause").className = `btn sm ${paused ? "outline" : "destructive"}`;
    $("pauseText").textContent = paused ? "紧急停止中：拒绝一切远程操作。解除需要再确认一次。" : "拒绝一切远程操作；断网时也有效。";
    renderPendingQuickAsk(state.pendingQuickAsk);
    return state;
  };
  let state = await render();
  window.chisa.onState(async () => (state = await render()));
  const params = new URLSearchParams(location.search);
  const errorText = (params.get("error") || state?.offlineInfo?.reason || "").trim();
  if (errorText) $("detail").textContent = errorText;
  const retry = asyncButton($("retry"), { pending: "正在连接…", success: "已连接", error: "仍然连不上" });
  $("retry").addEventListener("click", () => retry(() => window.chisa.invoke("chat:retry")).catch(() => {}));
  $("openLauncher")?.addEventListener("click", () => window.chisa.invoke("launcher:open").catch(() => {}));
  $("clearPendingQuickAsk")?.addEventListener("click", () =>
    window.chisa
      .invoke("quick-ask:clear-pending")
      .then(render)
      .catch(() => {}),
  );
  $("pause").addEventListener("click", () => window.chisa.invoke("paused:set", !state.local.localPaused).then(render));
})();
