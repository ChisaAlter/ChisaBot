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

const liveRegionTimers = new WeakMap();

/**
 * 安全更新持久挂载的 ARIA live region（遵循 ARIA22 / ARIA19）：
 * - 重复播报相同文案时先清空并在下一轮任务重新写入，确保读屏器再次触发播报；
 * - 取消同一节点上尚未触发的旧定时器，避免状态抖动或旧文案覆盖新文案。
 */
function announceStatus(regionEl, message, options = {}) {
  if (!regionEl) return "";
  const prevTimer = liveRegionTimers.get(regionEl);
  if (prevTimer) {
    clearTimeout(prevTimer);
    liveRegionTimers.delete(regionEl);
  }
  if (options.politeness) {
    regionEl.setAttribute("aria-live", options.politeness);
  }
  const text = typeof message === "string" ? message.trim() : "";
  if (!text) {
    regionEl.textContent = "";
    return "";
  }
  const forceRepeat = options.force !== false && regionEl.textContent === text;
  if (forceRepeat) {
    regionEl.textContent = "";
    const timer = setTimeout(() => {
      liveRegionTimers.delete(regionEl);
      regionEl.textContent = text;
    }, 0);
    liveRegionTimers.set(regionEl, timer);
  } else {
    regionEl.textContent = text;
  }
  return text;
}

function isElementVisibleForFocus(el) {
  if (!el || el.disabled) return false;
  if (el.hidden) return false;
  if (el.classList?.contains?.("hidden")) return false;
  if (typeof el.getAttribute === "function") {
    if (el.getAttribute("aria-hidden") === "true") return false;
    if (el.getAttribute("aria-disabled") === "true") return false;
  }
  if (typeof el.closest === "function" && el.closest(".hidden, [hidden]")) {
    return false;
  }
  return true;
}

function isNativelyFocusable(el) {
  const tag = String(el?.tagName || "").toUpperCase();
  if (tag === "BUTTON" || tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") {
    return true;
  }
  if (tag === "A" && typeof el.hasAttribute === "function" && el.hasAttribute("href")) {
    return true;
  }
  if (typeof el?.getAttribute === "function") {
    const ti = el.getAttribute("tabindex");
    if (ti !== null && ti !== "") return true;
  }
  return false;
}

/**
 * 视图或步骤切换后将键盘焦点稳定移至可见目标（遵循 WCAG 2.4.3 / G59）：
 * - 依次尝试 preferredSelector、容器内首个可见可聚焦元素、标题或容器自身；
 * - 对非原生可聚焦元素自动补写 tabindex="-1"，防止焦点跌落到 document.body。
 */
function focusViewTarget(containerEl, preferredSelector = "") {
  if (!containerEl) return null;
  const doc = containerEl.ownerDocument || document;
  const selectors = Array.isArray(preferredSelector)
    ? preferredSelector
    : preferredSelector
      ? [preferredSelector]
      : [];

  let target = null;
  for (const sel of selectors) {
    if (!sel) continue;
    let candidate = null;
    if (typeof sel === "object") {
      candidate = sel;
    } else if (typeof containerEl.querySelector === "function") {
      candidate = containerEl.querySelector(sel);
    }
    if (!candidate && typeof sel === "string" && sel.startsWith("#") && typeof doc.getElementById === "function") {
      candidate = doc.getElementById(sel.slice(1));
    }
    if (!candidate && typeof sel === "string" && typeof doc.querySelector === "function") {
      candidate = doc.querySelector(sel);
    }
    if (isElementVisibleForFocus(candidate)) {
      target = candidate;
      break;
    }
  }

  if (!target && typeof containerEl.querySelectorAll === "function") {
    const focusables = Array.from(
      containerEl.querySelectorAll(
        'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
      ),
    );
    target = focusables.find((el) => isElementVisibleForFocus(el)) || null;
  }

  if (!target && typeof containerEl.querySelector === "function") {
    const heading = containerEl.querySelector("h1, h2, h3, .info-box-title, .t-h1, .t-h2");
    if (isElementVisibleForFocus(heading)) {
      target = heading;
    }
  }

  if (!target && isElementVisibleForFocus(containerEl)) {
    target = containerEl;
  }
  if (!target) return null;

  if (!isNativelyFocusable(target) && typeof target.setAttribute === "function") {
    target.setAttribute("tabindex", "-1");
  }
  if (typeof target.focus === "function") {
    target.focus();
  }
  return target;
}

/**
 * 为 role="combobox" + role="grid" 弹出层提供完整键盘导航与 aria-activedescendant 同步
 * （遵循 WCAG 4.1.2 / 2.1.1 / G108 / G202 / G90，无嵌套可聚焦按钮）：
 * - 支持 ArrowDown / ArrowUp / ArrowLeft / ArrowRight / Home / End / Enter / Delete / Escape；
 * - 删除行后保持焦点在输入框并自动把 aria-activedescendant 移到相邻行或收起弹出层。
 */
function initGridCombobox(options = {}) {
  const {
    input,
    grid,
    toggleBtn = null,
    getRowCount = () => 0,
    getColCount = () => 2,
    getCellId = (row, col) => `${grid?.id || "grid"}-cell-${row}-${col}`,
    isOpen = () => Boolean(grid && !grid.hidden),
    onOpen = () => {},
    onClose = () => {},
    onActivate = () => {},
    onDelete = null,
    onActiveChange = null,
  } = options;
  if (!input || !grid) return null;

  if (grid.id) {
    input.setAttribute("aria-controls", grid.id);
  }
  input.setAttribute("aria-haspopup", "grid");

  let activeRow = -1;
  let activeCol = 0;

  function syncDom() {
    const open = Boolean(isOpen());
    input.setAttribute("aria-expanded", String(open));
    if (toggleBtn) {
      toggleBtn.setAttribute("aria-expanded", String(open));
    }

    const rowCount = Math.max(0, Number(getRowCount()) || 0);
    const colCount = Math.max(1, Number(getColCount()) || 1);
    if (!open || rowCount === 0 || activeRow < 0) {
      activeRow = -1;
      activeCol = 0;
      input.removeAttribute("aria-activedescendant");
    } else {
      activeRow = Math.min(activeRow, rowCount - 1);
      activeCol = Math.max(0, Math.min(activeCol, colCount - 1));
      const activeId = getCellId(activeRow, activeCol);
      if (activeId) {
        input.setAttribute("aria-activedescendant", activeId);
      } else {
        input.removeAttribute("aria-activedescendant");
      }
    }

    const activeId = input.getAttribute("aria-activedescendant") || "";
    if (typeof grid.querySelectorAll === "function") {
      const rows = Array.from(grid.querySelectorAll('[role="row"]'));
      rows.forEach((rowEl, rowIdx) => {
        rowEl.setAttribute("aria-selected", String(open && rowIdx === activeRow));
      });
      const cells = Array.from(grid.querySelectorAll('[role="gridcell"]'));
      for (const cellEl of cells) {
        const isActive = Boolean(activeId && cellEl.id === activeId);
        cellEl.classList?.toggle?.("is-active-cell", isActive);
      }
    }

    if (typeof onActiveChange === "function") {
      onActiveChange({ row: activeRow, col: activeCol, activeId, open });
    }
  }

  function setActive(row, col = 0) {
    const rowCount = Math.max(0, Number(getRowCount()) || 0);
    const colCount = Math.max(1, Number(getColCount()) || 1);
    if (rowCount === 0 || row < 0) {
      activeRow = -1;
      activeCol = 0;
    } else {
      activeRow = Math.min(row, rowCount - 1);
      activeCol = Math.max(0, Math.min(col, colCount - 1));
    }
    syncDom();
  }

  function clearActive() {
    activeRow = -1;
    activeCol = 0;
    syncDom();
  }

  function syncAfterRowRemoval(removedRow, remainingCount) {
    const count = Math.max(0, Number(remainingCount) || 0);
    if (count === 0) {
      activeRow = -1;
      activeCol = 0;
      onClose();
      syncDom();
    } else {
      const nextRow = Math.min(Math.max(0, removedRow), count - 1);
      activeRow = nextRow;
      activeCol = 0;
      syncDom();
    }
    if (typeof input.focus === "function") {
      input.focus();
    }
  }

  const onKeyDown = (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const rowCount = Math.max(0, Number(getRowCount()) || 0);
    const colCount = Math.max(1, Number(getColCount()) || 1);
    const open = Boolean(isOpen());

    if (event.key === "ArrowDown") {
      if (rowCount === 0) return;
      event.preventDefault();
      if (!open) {
        onOpen();
        setActive(0, 0);
      } else {
        setActive(activeRow < 0 ? 0 : Math.min(rowCount - 1, activeRow + 1), activeCol);
      }
      return;
    }

    if (!open) return;

    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (activeRow <= 0) {
        clearActive();
      } else {
        setActive(activeRow - 1, activeCol);
      }
      return;
    }

    if (event.key === "ArrowRight") {
      if (activeRow < 0 || activeCol >= colCount - 1) return;
      event.preventDefault();
      setActive(activeRow, activeCol + 1);
      return;
    }

    if (event.key === "ArrowLeft") {
      if (activeRow < 0 || activeCol <= 0) return;
      event.preventDefault();
      setActive(activeRow, activeCol - 1);
      return;
    }

    if (event.key === "Home") {
      if (rowCount === 0) return;
      event.preventDefault();
      setActive(0, 0);
      return;
    }

    if (event.key === "End") {
      if (rowCount === 0) return;
      event.preventDefault();
      setActive(rowCount - 1, 0);
      return;
    }

    if (event.key === "Enter") {
      if (activeRow < 0) return;
      event.preventDefault();
      onActivate(activeRow, activeCol);
      return;
    }

    if (event.key === "Delete") {
      if (activeRow < 0 || typeof onDelete !== "function") return;
      event.preventDefault();
      onDelete(activeRow, activeCol);
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      activeRow = -1;
      activeCol = 0;
      onClose();
      syncDom();
      if (typeof input.focus === "function") {
        input.focus();
      }
    }
  };

  input.addEventListener("keydown", onKeyDown);
  syncDom();

  return {
    setActive,
    clearActive,
    sync: syncDom,
    syncAfterRowRemoval,
    getState() {
      return {
        row: activeRow,
        col: activeCol,
        activeId: input.getAttribute("aria-activedescendant") || "",
        open: Boolean(isOpen()),
      };
    },
    destroy() {
      input.removeEventListener("keydown", onKeyDown);
    },
  };
}

Object.assign(globalThis, {
  asyncButton,
  cleanError,
  fitDialog,
  setFieldError,
  initTablist,
  setProgress,
  announceStatus,
  focusViewTarget,
  initGridCombobox,
});
