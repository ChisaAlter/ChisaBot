"use strict";
(() => {
  const SVG_NS = "http://www.w3.org/2000/svg";
  const form = document.getElementById("qaForm");
  const input = document.getElementById("qaInput");
  const shortcutBadge = document.getElementById("qaShortcut");
  const closeBtn = document.getElementById("qaClose");
  const listEl = document.getElementById("qaList");
  const offlineNote = document.getElementById("qaOfflineNote");

  const sharedActions = Array.isArray(window.QUICK_ASK_ACTIONS)
    ? window.QUICK_ASK_ACTIONS
    : [];
  const PRIVACY_SAFE_CLIPBOARD_SUB =
    "仅在提交时读取剪贴板，不在浮窗预览原文";

  /** 与 Web 端 Tabler 线性图标视觉一致的 SVG 路径定义。 */
  const ICON_SHAPES = {
    sun: [
      { tag: "circle", attrs: { cx: "12", cy: "12", r: "4" } },
      {
        tag: "path",
        attrs: {
          d: "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
        },
      },
    ],
    bolt: [
      {
        tag: "path",
        attrs: { d: "M13 2L3 14h9l-1 8 10-12h-9l1-8z" },
      },
    ],
    "message-reply": [
      {
        tag: "path",
        attrs: {
          d: "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z",
        },
      },
    ],
    clipboard: [
      {
        tag: "rect",
        attrs: { x: "8", y: "2", width: "8", height: "4", rx: "1", ry: "1" },
      },
      {
        tag: "path",
        attrs: {
          d: "M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2",
        },
      },
    ],
    calendar: [
      {
        tag: "rect",
        attrs: { x: "3", y: "4", width: "18", height: "18", rx: "2", ry: "2" },
      },
      { tag: "line", attrs: { x1: "16", y1: "2", x2: "16", y2: "6" } },
      { tag: "line", attrs: { x1: "8", y1: "2", x2: "8", y2: "6" } },
      { tag: "line", attrs: { x1: "3", y1: "10", x2: "21", y2: "10" } },
    ],
    mail: [
      {
        tag: "rect",
        attrs: { x: "3", y: "5", width: "18", height: "14", rx: "2" },
      },
      { tag: "path", attrs: { d: "M3 7l9 6l9-6" } },
    ],
    plug: [
      {
        tag: "path",
        attrs: {
          d: "M7 12l5 5l-1.5 1.5a3.536 3.536 0 1 1-5-5L7 12z",
        },
      },
      {
        tag: "path",
        attrs: {
          d: "M17 12l-5-5l1.5-1.5a3.536 3.536 0 1 1 5 5L17 12z",
        },
      },
      { tag: "path", attrs: { d: "M3 21l2.5-2.5" } },
      { tag: "path", attrs: { d: "M18.5 5.5L21 3" } },
      { tag: "path", attrs: { d: "M10 11l-2 2" } },
      { tag: "path", attrs: { d: "M13 14l-2 2" } },
    ],
    wand: [
      {
        tag: "path",
        attrs: {
          d: "M6 21l15-15l-3-3L3 18l3 3z",
        },
      },
      { tag: "path", attrs: { d: "M15 6l3 3" } },
      {
        tag: "path",
        attrs: {
          d: "M9 3a2 2 0 0 0 2 2a2 2 0 0 0-2 2a2 2 0 0 0-2-2a2 2 0 0 0 2-2",
        },
      },
      {
        tag: "path",
        attrs: {
          d: "M19 13a2 2 0 0 0 2 2a2 2 0 0 0-2 2a2 2 0 0 0-2-2a2 2 0 0 0 2-2",
        },
      },
    ],
    command: [
      {
        tag: "path",
        attrs: {
          d: "M7 9a2 2 0 1 1 2-2v10a2 2 0 1 1-2-2h10a2 2 0 1 1-2 2V7a2 2 0 1 1 2 2H7z",
        },
      },
    ],
  };

  function createIconSvg(iconKey) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("fill", "none");
    svg.setAttribute("stroke", "currentColor");
    svg.setAttribute("stroke-width", "1.8");
    svg.setAttribute("stroke-linecap", "round");
    svg.setAttribute("stroke-linejoin", "round");
    const shapes = ICON_SHAPES[iconKey] || ICON_SHAPES.command;
    for (const shape of shapes) {
      const node = document.createElementNS(SVG_NS, shape.tag);
      for (const [k, v] of Object.entries(shape.attrs)) {
        node.setAttribute(k, v);
      }
      svg.appendChild(node);
    }
    return svg;
  }

  const items = [];

  function renderActionItems() {
    if (!listEl) return;
    listEl.textContent = "";
    items.length = 0;

    sharedActions.forEach((action, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.id = `qa-opt-${action.id || idx}`;
      btn.className = idx === 0 ? "qa-item is-active" : "qa-item";
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", String(idx === 0));
      btn.dataset.action = action.id;

      const iconWrap = document.createElement("span");
      iconWrap.className = "qa-item-icon";
      iconWrap.setAttribute("aria-hidden", "true");
      iconWrap.appendChild(createIconSvg(action.iconKey));

      const body = document.createElement("span");
      body.className = "qa-item-body";

      const title = document.createElement("span");
      title.className = "qa-item-title";
      title.textContent = action.title;

      const sub = document.createElement("span");
      sub.className = "qa-item-sub";
      if (action.id === "clipboard") {
        sub.id = "qaClipboardSub";
        sub.textContent = PRIVACY_SAFE_CLIPBOARD_SUB;
      } else {
        sub.textContent = action.sub;
      }

      body.appendChild(title);
      body.appendChild(sub);
      btn.appendChild(iconWrap);
      btn.appendChild(body);
      listEl.appendChild(btn);
      items.push(btn);
    });
  }

  renderActionItems();

  let activeIndex = 0;
  let keyboardSelected = false;
  let isComposing = false;

  function setActive(index, { fromKeyboard = false } = {}) {
    if (!items.length) {
      input?.removeAttribute("aria-activedescendant");
      return;
    }
    const next = ((index % items.length) + items.length) % items.length;
    activeIndex = next;
    keyboardSelected = fromKeyboard;
    items.forEach((btn, idx) => {
      const selected = idx === next;
      btn.classList.toggle("is-active", selected);
      btn.setAttribute("aria-selected", String(selected));
      if (selected && fromKeyboard && typeof btn.scrollIntoView === "function") {
        btn.scrollIntoView({ block: "nearest" });
      }
    });
    const activeBtn = items[next];
    if (input && activeBtn?.id) {
      input.setAttribute("aria-activedescendant", activeBtn.id);
    }
  }

  setActive(0);

  function applyState(state) {
    if (!state || typeof state !== "object") return;
    if (shortcutBadge && typeof state.shortcutLabel === "string") {
      shortcutBadge.textContent = state.shortcutLabel || "已关闭";
    }
    if (offlineNote && typeof state.chatReady === "boolean") {
      offlineNote.classList.toggle("hidden", state.chatReady);
    }
  }

  function hideBar() {
    window.chisa?.invoke("quick-ask:hide").catch(() => {});
  }

  function submitAction(actionId) {
    const text = input ? input.value.trim() : "";
    if (input) input.value = "";
    keyboardSelected = false;
    setActive(0);
    window.chisa
      ?.invoke("quick-ask:submit", {
        actionId,
        text,
      })
      .catch(() => {});
  }

  function submitTypedPrompt() {
    const text = input ? input.value.trim() : "";
    if (!text) {
      const activeItem = items[activeIndex];
      if (activeItem) submitAction(activeItem.dataset.action || "");
      return;
    }
    if (input) input.value = "";
    keyboardSelected = false;
    setActive(0);
    window.chisa
      ?.invoke("quick-ask:submit", { text, mode: "prefill" })
      .catch(() => {});
  }

  if (form) {
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (isComposing) return;
      if (keyboardSelected && items[activeIndex]) {
        submitAction(items[activeIndex].dataset.action || "");
      } else {
        submitTypedPrompt();
      }
    });
  }

  if (input) {
    input.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    input.addEventListener("compositionend", () => {
      isComposing = false;
    });
    input.addEventListener("input", () => {
      keyboardSelected = false;
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener("click", () => hideBar());
  }

  items.forEach((btn, idx) => {
    btn.addEventListener("mouseenter", () => {
      setActive(idx, { fromKeyboard: false });
    });
    btn.addEventListener("focus", () => {
      setActive(idx, { fromKeyboard: false });
    });
    btn.addEventListener("click", () => {
      submitAction(btn.dataset.action || "");
    });
  });

  function moveActiveByKeyboard(nextIndex) {
    const focusOnItem = items.includes(document.activeElement);
    setActive(nextIndex, { fromKeyboard: true });
    if (focusOnItem && items[activeIndex]) {
      items[activeIndex].focus();
    }
  }

  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      hideBar();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActiveByKeyboard(activeIndex + 1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActiveByKeyboard(activeIndex - 1);
      return;
    }
    if (event.key === "Home" && document.activeElement !== input) {
      event.preventDefault();
      moveActiveByKeyboard(0);
      return;
    }
    if (event.key === "End" && document.activeElement !== input) {
      event.preventDefault();
      moveActiveByKeyboard(items.length - 1);
    }
  });

  function refreshState() {
    window.chisa
      ?.invoke("quick-ask:state")
      .then((state) => applyState(state))
      .catch(() => {});
  }

  if (window.chisa) {
    refreshState();
    window.chisa.onQuickAskOpen?.((state) => {
      applyState(state);
      keyboardSelected = false;
      setActive(0);
      if (input) {
        input.value = "";
        input.focus();
      }
    });
    window.chisa.onState?.(() => refreshState());
  }
})();
