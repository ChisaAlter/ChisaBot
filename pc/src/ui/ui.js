"use strict";
/*
 * 本机窗口共用（DESIGN.md §16.5）：
 *  - 外观跟网页一致：深色 / 浅色取 PC 主窗口里网页的设置（主进程转来，没有时跟随系统），
 *    网页开着「实时动态天象」（live）时用同一个 computeSky 算天空（sky.js 由网页源码生成）；
 *  - 异步按钮状态机（DESIGN.md §2：最少 300ms 进行中，成功 1.5s、失败 2s 后复位）。
 */
const Appearance = (() => {
  if (
    typeof window === "undefined" ||
    typeof document === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return { set() {} };
  }
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  let current = {
    dark: null,
    theme: "sky",
    material: "glass",
    canvas: "pure",
    sky: false,
  };
  function apply() {
    const dark =
      current.dark === null || current.dark === undefined
        ? media.matches
        : !!current.dark;
    const rootEl = document.documentElement;
    rootEl.classList.toggle("dark", dark);
    rootEl.style.colorScheme = dark ? "dark" : "light";
    if (typeof current.theme === "string" && current.theme)
      rootEl.setAttribute("data-theme", current.theme);
    if (typeof current.material === "string" && current.material)
      rootEl.setAttribute("data-material", current.material);
    if (typeof current.canvas === "string" && current.canvas)
      rootEl.setAttribute("data-canvas", current.canvas);
    const body = document.body.style;
    const root = rootEl.style;
    if (current.sky === false || typeof computeSky !== "function") {
      for (const k of [
        "--sky-1",
        "--sky-2",
        "--sky-3",
        "--sky-4",
        "--sky-cloud",
        "--sky-glow",
        "--sky-glow-x",
        "--sky-glow-y",
        "--sky-stars",
      ])
        body.removeProperty(k);
      root.removeProperty("--sky-lift");
      root.removeProperty("--sky-muted");
      return;
    }
    const now = new Date();
    const sky = computeSky(
      now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60,
      dark,
    );
    for (const k in sky.body) body.setProperty(k, sky.body[k]);
    for (const k in sky.root) root.setProperty(k, sky.root[k]);
  }
  let skyTimer = null;
  function stopSkyTimer() {
    if (skyTimer !== null) {
      clearInterval(skyTimer);
      skyTimer = null;
    }
  }
  function syncSkyTimer() {
    const active =
      current.sky !== false &&
      typeof computeSky === "function" &&
      !document.hidden;
    if (!active) {
      stopSkyTimer();
      return;
    }
    if (skyTimer === null) {
      skyTimer = setInterval(apply, 60000);
    }
  }
  media.addEventListener("change", apply);
  document.addEventListener("visibilitychange", () => {
    syncSkyTimer();
    if (!document.hidden) apply();
  });
  window.addEventListener("beforeunload", stopSkyTimer);
  apply();
  syncSkyTimer();
  return {
    set(next) {
      if (next) current = { ...current, ...next };
      apply();
      syncSkyTimer();
    },
  };
})();

if (typeof window !== "undefined" && window.chisa) {
  window.chisa
    .invoke("state:get")
    .then((state) => Appearance.set(state?.appearance))
    .catch(() => {});
  window.chisa.onState(() =>
    window.chisa
      .invoke("state:get")
      .then((state) => Appearance.set(state?.appearance))
      .catch(() => {}),
  );
}

const asyncButtonTimers = new WeakMap();
const ASYNC_BUTTON_STATES = ["idle", "pending", "success", "error"];

function asyncButton(button, labels) {
  const prevTimer = asyncButtonTimers.get(button);
  if (prevTimer) {
    clearTimeout(prevTimer);
    asyncButtonTimers.delete(button);
  }
  const existingIdle = button.querySelector?.(":scope > .s-idle");
  const idle = existingIdle ? existingIdle.innerHTML : button.innerHTML;
  button.dataset.async = "";
  button.innerHTML =
    `<span class="s-idle" aria-hidden="false">${idle}</span>` +
    `<span class="s-pending" aria-hidden="true"><i class="spin" aria-hidden="true"></i>${labels.pending}</span>` +
    `<span class="s-success" aria-hidden="true"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12l5 5L20 7"/></svg>${labels.success}</span>` +
    `<span class="s-error" aria-hidden="true"><svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>${labels.error}</span>`;
  const spans = Object.fromEntries(
    ASYNC_BUTTON_STATES.map((state) => [
      state,
      button.querySelector?.(`.s-${state}`) || null,
    ]),
  );
  const setState = (next) => {
    button.dataset.state = next;
    for (const state of ASYNC_BUTTON_STATES) {
      const span = spans[state];
      if (span) {
        span.setAttribute("aria-hidden", state === next ? "false" : "true");
      }
    }
  };
  const clearResetTimer = () => {
    const activeTimer = asyncButtonTimers.get(button);
    if (activeTimer) {
      clearTimeout(activeTimer);
      asyncButtonTimers.delete(button);
    }
  };
  const scheduleIdle = (delayMs) => {
    clearResetTimer();
    const timer = setTimeout(() => {
      asyncButtonTimers.delete(button);
      setState("idle");
    }, delayMs);
    asyncButtonTimers.set(button, timer);
  };
  setState("idle");
  return async function run(fn, { keepSuccess = false } = {}) {
    if (button.dataset.state === "pending") return undefined;
    clearResetTimer();
    setState("pending");
    button.setAttribute("aria-busy", "true");
    const started = Date.now();
    const settle = () =>
      new Promise((r) =>
        setTimeout(r, Math.max(0, 300 - (Date.now() - started))),
      );
    try {
      const value = await fn();
      await settle();
      setState("success");
      if (!keepSuccess) scheduleIdle(1500);
      return value;
    } catch (error) {
      await settle();
      setState("error");
      scheduleIdle(2000);
      throw error;
    } finally {
      button.removeAttribute("aria-busy");
    }
  };
}

function cleanError(error) {
  const text = error?.message ? error.message : String(error);
  return text.replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
}

/**
 * 弹窗按内容定高（DESIGN.md §91.3）：按自然高度量出对话框内容，报给主进程（dialog:fit）。
 * 主进程等这一次报上来才显示窗口，所以不会先露出旧高度再跳。
 */
function measureDialog() {
  document.body.classList.add("is-measuring");
  const height = document.querySelector("main").getBoundingClientRect().height;
  document.body.classList.remove("is-measuring");
  return Math.ceil(height);
}
function fitDialog(channel) {
  if (!window.chisa) return;
  const run = () =>
    window.chisa
      .invoke(channel || "dialog:fit", { height: measureDialog() })
      .catch(() => {});
  if (document.fonts && document.fonts.status !== "loaded")
    document.fonts.ready.then(run);
  else run();
}

/**
 * 关联表单控件与就近错误提示：同步 aria-invalid、错误节点可见性与 aria-describedby，
 * 且保留控件原有的 aria-describedby 提示 ID（如 serverHint）。
 */
function setFieldError(input, errorEl, message, options = {}) {
  const {
    hintEl = null,
    baseDescribedBy = null,
    hideHintOnError = false,
  } = options;
  const text = typeof message === "string" ? message.trim() : "";
  const hasError = text.length > 0;

  if (errorEl) {
    errorEl.textContent = hasError ? text : "";
    errorEl.classList.toggle("hidden", !hasError);
  }
  if (hintEl && hideHintOnError) {
    hintEl.classList.toggle("hidden", hasError);
  }
  if (!input) return hasError;

  const existing = (input.getAttribute("aria-describedby") || "")
    .split(/\s+/)
    .filter(Boolean);
  const baseIds = Array.isArray(baseDescribedBy)
    ? baseDescribedBy
    : typeof baseDescribedBy === "string"
      ? baseDescribedBy.split(/\s+/)
      : [];
  const tokens = [];
  for (const id of [...baseIds, ...existing]) {
    if (id && !tokens.includes(id)) tokens.push(id);
  }

  const errorId = errorEl?.id || "";
  if (hasError) {
    input.setAttribute("aria-invalid", "true");
    if (errorId && !tokens.includes(errorId)) {
      tokens.push(errorId);
    }
  } else {
    input.removeAttribute("aria-invalid");
    if (errorId) {
      const idx = tokens.indexOf(errorId);
      if (idx >= 0) tokens.splice(idx, 1);
    }
  }

  if (tokens.length > 0) {
    input.setAttribute("aria-describedby", tokens.join(" "));
  } else {
    input.removeAttribute("aria-describedby");
  }
  return hasError;
}

/**
 * 为 role="tablist" 绑定流动 tabindex（roving tabindex）、左右方向键与 Home/End 键盘切换，
 * 并自动同步 aria-selected、.is-active 与 aria-controls 对应的 tabpanel 可见性。
 */
function initTablist(tablist, options = {}) {
  if (!tablist) return null;
  const tabs = Array.from(tablist.querySelectorAll('[role="tab"]'));
  if (tabs.length === 0) return null;
  const { onChange } = options;
  const doc = tablist.ownerDocument || document;

  const isDisabled = (tab) =>
    Boolean(tab.disabled || tab.getAttribute("aria-disabled") === "true");

  function resolveIndex(target) {
    if (typeof target === "number") return target;
    return tabs.indexOf(target);
  }

  function applyState(activeIndex, { focus = false, notify = true } = {}) {
    if (activeIndex < 0 || activeIndex >= tabs.length) return;
    if (isDisabled(tabs[activeIndex])) return;

    tabs.forEach((tab, i) => {
      const selected = i === activeIndex;
      tab.setAttribute("aria-selected", String(selected));
      tab.setAttribute("tabindex", selected ? "0" : "-1");
      tab.classList.toggle("is-active", selected);
      const panelId = tab.getAttribute("aria-controls");
      if (panelId && typeof doc.getElementById === "function") {
        const panel = doc.getElementById(panelId);
        if (panel) {
          panel.classList.toggle("hidden", !selected);
        }
      }
    });

    const activeTab = tabs[activeIndex];
    if (focus && typeof activeTab.focus === "function") {
      activeTab.focus();
    }
    if (notify && typeof onChange === "function") {
      onChange(activeTab, activeIndex);
    }
  }

  function findNextEnabled(start, delta) {
    const len = tabs.length;
    for (let step = 1; step <= len; step += 1) {
      const candidate = (start + delta * step + len) % len;
      if (!isDisabled(tabs[candidate])) return candidate;
    }
    return start;
  }

  function findEdgeEnabled(fromEnd) {
    if (fromEnd) {
      for (let i = tabs.length - 1; i >= 0; i -= 1) {
        if (!isDisabled(tabs[i])) return i;
      }
      return 0;
    }
    for (let i = 0; i < tabs.length; i += 1) {
      if (!isDisabled(tabs[i])) return i;
    }
    return 0;
  }

  const clickHandlers = tabs.map((tab, index) => {
    const handler = () => applyState(index, { focus: false, notify: true });
    tab.addEventListener("click", handler);
    return { tab, handler };
  });

  const onKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const currentIndex = tabs.indexOf(event.target);
    if (currentIndex < 0) return;

    let nextIndex = -1;
    if (event.key === "ArrowRight") {
      nextIndex = findNextEnabled(currentIndex, 1);
    } else if (event.key === "ArrowLeft") {
      nextIndex = findNextEnabled(currentIndex, -1);
    } else if (event.key === "Home") {
      nextIndex = findEdgeEnabled(false);
    } else if (event.key === "End") {
      nextIndex = findEdgeEnabled(true);
    } else {
      return;
    }

    event.preventDefault();
    applyState(nextIndex, { focus: true, notify: true });
  };
  tablist.addEventListener("keydown", onKeyDown);

  const initialIndex = Math.max(
    0,
    tabs.findIndex(
      (tab) => tab.getAttribute("aria-selected") === "true" && !isDisabled(tab),
    ),
  );
  applyState(initialIndex, { focus: false, notify: false });

  return {
    select(target, opts = {}) {
      const idx = resolveIndex(target);
      applyState(idx, {
        focus: Boolean(opts.focus),
        notify: opts.notify !== false,
      });
    },
    destroy() {
      tablist.removeEventListener("keydown", onKeyDown);
      for (const { tab, handler } of clickHandlers) {
        tab.removeEventListener("click", handler);
      }
    },
  };
}

/**
 * 更新 role="progressbar" 的 aria-valuenow，并可选同步填充条宽度与百分比文本。
 */
function setProgress(trackEl, value, options = {}) {
  if (!trackEl) return 0;
  const attrMin = Number(trackEl.getAttribute("aria-valuemin"));
  const attrMax = Number(trackEl.getAttribute("aria-valuemax"));
  const min = Number.isFinite(options.min)
    ? options.min
    : Number.isFinite(attrMin)
      ? attrMin
      : 0;
  const max = Number.isFinite(options.max)
    ? options.max
    : Number.isFinite(attrMax) && attrMax > min
      ? attrMax
      : 100;
  const raw = Number(value);
  const clamped = Number.isFinite(raw)
    ? Math.max(min, Math.min(max, raw))
    : min;
  const rounded = Math.round(clamped);

  trackEl.setAttribute("aria-valuenow", String(rounded));
  if (options.valueText !== undefined) {
    if (options.valueText) {
      trackEl.setAttribute("aria-valuetext", String(options.valueText));
    } else {
      trackEl.removeAttribute("aria-valuetext");
    }
  }

  const pct = max > min ? Math.round(((clamped - min) / (max - min)) * 100) : 0;
  if (options.fillEl) {
    options.fillEl.style.width = `${pct}%`;
  }
  if (options.labelEl) {
    options.labelEl.textContent = `${pct}%`;
  }
  return rounded;
}

Object.assign(globalThis, {
  asyncButton,
  cleanError,
  fitDialog,
  setFieldError,
  initTablist,
  setProgress,
});
