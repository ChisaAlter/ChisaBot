"use strict";
(() => {
  const form = document.getElementById("qaForm");
  const input = document.getElementById("qaInput");
  const shortcutBadge = document.getElementById("qaShortcut");
  const closeBtn = document.getElementById("qaClose");
  const clipboardSub = document.getElementById("qaClipboardSub");
  const items = Array.from(document.querySelectorAll(".qa-item"));

  const DEFAULT_CLIPBOARD_SUB =
    "一键读取当前复制的报错、代码或段落挂入聊天框分析";

  let activeIndex = 0;
  let keyboardSelected = false;

  function setActive(index, { fromKeyboard = false } = {}) {
    if (!items.length) return;
    const next = ((index % items.length) + items.length) % items.length;
    activeIndex = next;
    keyboardSelected = fromKeyboard;
    items.forEach((btn, idx) => {
      const selected = idx === next;
      btn.classList.toggle("is-active", selected);
      btn.setAttribute("aria-selected", String(selected));
    });
  }

  function applyState(state) {
    if (!state || typeof state !== "object") return;
    if (shortcutBadge && typeof state.shortcutLabel === "string") {
      shortcutBadge.textContent = state.shortcutLabel || "已关闭";
    }
    if (clipboardSub) {
      const preview =
        typeof state.clipboardPreview === "string"
          ? state.clipboardPreview.trim()
          : "";
      clipboardSub.textContent = preview
        ? `当前剪贴板：${preview}`
        : DEFAULT_CLIPBOARD_SUB;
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
      if (keyboardSelected && items[activeIndex]) {
        submitAction(items[activeIndex].dataset.action || "");
      } else {
        submitTypedPrompt();
      }
    });
  }

  if (input) {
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
    btn.addEventListener("click", () => {
      submitAction(btn.dataset.action || "");
    });
  });

  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      hideBar();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActive(activeIndex + 1, { fromKeyboard: true });
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActive(activeIndex - 1, { fromKeyboard: true });
      return;
    }
    if (event.key === "Enter" && document.activeElement !== input) {
      event.preventDefault();
      const target = items[activeIndex];
      if (target) submitAction(target.dataset.action || "");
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
