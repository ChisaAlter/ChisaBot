import {
  defaultSettings,
  normalizeSettings,
  SETTINGS_KEY,
} from "../background/storage";
import type {
  CompanionLocalSettings,
  SelectionToolbarOutboundMessage,
} from "../types/protocol";
import {
  computeToolbarPosition,
  extractHostname,
  isPasswordInputElement,
  isSelectionToolbarAllowed,
  normalizeSelectionText,
  type SelectionQuickAction,
} from "./selection-toolbar-logic";

/**
 * 划词快捷工具栏 Content Script（Closed Shadow DOM 完全隔离宿主页面样式）。
 *
 * 视觉对齐已批准的 ChisaBot Side Panel 设计稿：
 * - 选中非空文本时，在选区上方（贴顶时自动翻转至下方）浮现浅色磨砂圆角胶囊：
 *   [✨ 总结] [解释] [翻译] [追问] | [×]
 * - 支持单击 × 暂时关闭，或打开小菜单「在此站点禁用」/「全局关闭」；
 * - 严格遵守 blockedDomains、非 HTTP(S) 禁入、密码框禁入，以及 Bot 接管 HUD 激活时自动退让。
 */

const TOOLBAR_MOUNT_FLAG = "__CHISABOT_SELECTION_TOOLBAR_INSTALLED__";
const HOST_ID = "chisabot-selection-toolbar-root";
const HUD_HOST_ID = "chisabot-companion-hud-root";

const TOOLBAR_STYLES = `
:host {
  all: initial !important;
  display: block !important;
  position: fixed !important;
  inset: 0 !important;
  z-index: 2147483646 !important;
  pointer-events: none !important;
}

.cb-sel-wrap {
  position: fixed;
  z-index: 2147483646;
  pointer-events: auto;
  font-family: "Inter", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
  transition: opacity 120ms ease, transform 120ms ease;
}

.cb-sel-wrap[data-visible="false"] {
  opacity: 0;
  pointer-events: none;
  transform: translateY(4px);
}

.cb-sel-pill {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 4px 6px;
  border-radius: 9999px;
  background: rgba(255, 255, 255, 0.94);
  backdrop-filter: blur(18px) saturate(160%);
  -webkit-backdrop-filter: blur(18px) saturate(160%);
  border: 1px solid rgba(148, 163, 184, 0.32);
  box-shadow:
    0 8px 24px -4px rgba(15, 23, 42, 0.14),
    0 2px 6px rgba(15, 23, 42, 0.06);
  color: #131b2e;
  user-select: none;
}

.cb-sel-btn {
  appearance: none;
  border: 0;
  outline: none;
  -webkit-tap-highlight-color: transparent;
  background: transparent;
  color: #131b2e;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 16px;
  padding: 5px 10px;
  border-radius: 9999px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  white-space: nowrap;
  transition: background 120ms ease, color 120ms ease;
}

.cb-sel-btn:hover {
  background: rgba(219, 225, 255, 0.65);
  color: #004ac6;
}

.cb-sel-btn:active {
  transform: scale(0.97);
}

.cb-sel-sparkle {
  color: #004ac6;
  font-size: 13px;
  line-height: 1;
}

.cb-sel-divider {
  width: 1px;
  height: 16px;
  background: rgba(148, 163, 184, 0.36);
  margin: 0 2px;
  flex-shrink: 0;
}

.cb-sel-icon-btn {
  appearance: none;
  border: 0;
  outline: none;
  -webkit-tap-highlight-color: transparent;
  background: transparent;
  color: #515f74;
  width: 24px;
  height: 24px;
  border-radius: 9999px;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 14px;
  line-height: 1;
  transition: background 120ms ease, color 120ms ease;
}

.cb-sel-icon-btn:hover {
  background: rgba(226, 231, 255, 0.72);
  color: #131b2e;
}

.cb-sel-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  min-width: 156px;
  padding: 5px;
  border-radius: 12px;
  background: rgba(255, 255, 255, 0.96);
  backdrop-filter: blur(20px);
  -webkit-backdrop-filter: blur(20px);
  border: 1px solid rgba(148, 163, 184, 0.32);
  box-shadow: 0 10px 28px -4px rgba(15, 23, 42, 0.16);
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.cb-sel-menu[hidden] {
  display: none;
}

.cb-sel-menu-item {
  appearance: none;
  border: 0;
  outline: none;
  -webkit-tap-highlight-color: transparent;
  background: transparent;
  color: #131b2e;
  font-family: inherit;
  font-size: 12px;
  line-height: 18px;
  text-align: left;
  padding: 6px 10px;
  border-radius: 8px;
  cursor: pointer;
  white-space: nowrap;
}

.cb-sel-menu-item:hover {
  background: rgba(219, 225, 255, 0.6);
  color: #004ac6;
}

button:focus,
button:focus-visible {
  outline: none;
}

@media (prefers-color-scheme: dark) {
  .cb-sel-pill,
  .cb-sel-menu {
    background: rgba(15, 23, 42, 0.92);
    border-color: rgba(148, 163, 184, 0.28);
    color: #f1f5f9;
  }
  .cb-sel-btn,
  .cb-sel-menu-item {
    color: #e2e8f0;
  }
  .cb-sel-btn:hover,
  .cb-sel-menu-item:hover {
    background: rgba(59, 130, 246, 0.22);
    color: #93c5fd;
  }
  .cb-sel-sparkle {
    color: #60a5fa;
  }
  .cb-sel-icon-btn {
    color: #94a3b8;
  }
  .cb-sel-icon-btn:hover {
    background: rgba(148, 163, 184, 0.18);
    color: #f8fafc;
  }
}
`;

function sendToBackground(message: SelectionToolbarOutboundMessage): void {
  try {
    void chrome.runtime.sendMessage(message).catch(() => {});
  } catch {
    // 扩展重载或上下文失效时忽略
  }
}

function isHudCurrentlyActive(): boolean {
  const hudHost = document.getElementById(HUD_HOST_ID);
  if (!hudHost) return false;
  return hudHost.getAttribute("data-chisabot-hud-active") === "true";
}

function installSelectionToolbar(): void {
  const win = globalThis as unknown as Record<string, unknown>;
  if (win[TOOLBAR_MOUNT_FLAG]) return;
  win[TOOLBAR_MOUNT_FLAG] = true;

  let settings: CompanionLocalSettings = defaultSettings();
  let hostEl: HTMLDivElement | null = null;
  let wrapEl: HTMLDivElement | null = null;
  let hideMenuEl: HTMLDivElement | null = null;
  let currentSelectionText = "";
  let hideTimer: ReturnType<typeof setTimeout> | null = null;

  function loadSettings(): void {
    try {
      void chrome.storage.local
        .get(SETTINGS_KEY)
        .then((data) => {
          settings = normalizeSettings(data[SETTINGS_KEY]);
          if (!isAllowedNow()) {
            hideToolbar();
          }
        })
        .catch(() => {});
    } catch {
      // 忽略存储不可用情况
    }
  }

  function isAllowedNow(): boolean {
    return isSelectionToolbarAllowed({
      url: window.location.href,
      selectionToolbarEnabled: settings.selectionToolbarEnabled,
      blockedDomains: settings.blockedDomains,
      disabledDomains: settings.selectionToolbarDisabledDomains,
      hudActive: isHudCurrentlyActive(),
    });
  }

  function ensureMounted(): void {
    if (hostEl && document.documentElement.contains(hostEl)) return;
    hostEl = document.createElement("div");
    hostEl.id = HOST_ID;
    hostEl.setAttribute("data-chisabot-selection-toolbar", "true");
    const shadow = hostEl.attachShadow({ mode: "closed" });

    const styleEl = document.createElement("style");
    styleEl.textContent = TOOLBAR_STYLES;

    wrapEl = document.createElement("div");
    wrapEl.className = "cb-sel-wrap";
    wrapEl.setAttribute("data-visible", "false");
    wrapEl.setAttribute("role", "toolbar");
    wrapEl.setAttribute("aria-label", "ChisaBot 划词快捷操作");

    // 防止点击工具栏按钮时先清空网页选区
    wrapEl.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });

    const pillEl = document.createElement("div");
    pillEl.className = "cb-sel-pill";

    const actions: Array<{
      id: SelectionQuickAction;
      label: string;
      primary?: boolean;
    }> = [
      { id: "summarize_selection", label: "总结", primary: true },
      { id: "explain_selection", label: "解释" },
      { id: "translate_selection", label: "翻译" },
      { id: "ask_selection", label: "追问" },
    ];

    for (const item of actions) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "cb-sel-btn";
      if (item.primary) {
        const sparkle = document.createElement("span");
        sparkle.className = "cb-sel-sparkle";
        sparkle.setAttribute("aria-hidden", "true");
        sparkle.textContent = "✦";
        btn.append(sparkle);
      }
      const label = document.createElement("span");
      label.textContent = item.label;
      btn.append(label);
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        const text = currentSelectionText;
        hideToolbar();
        if (!text) return;
        sendToBackground({
          type: "SELECTION_TOOLBAR_ACTION",
          action: item.id,
          selectionText: text,
          pageUrl: window.location.href,
          pageTitle: document.title || window.location.hostname,
        });
      });
      pillEl.append(btn);
    }

    const divider = document.createElement("span");
    divider.className = "cb-sel-divider";
    divider.setAttribute("aria-hidden", "true");

    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "cb-sel-icon-btn";
    moreBtn.title = "更多隐藏选项";
    moreBtn.setAttribute("aria-label", "更多隐藏选项");
    moreBtn.textContent = "⋯";
    moreBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      if (hideMenuEl) {
        hideMenuEl.hidden = !hideMenuEl.hidden;
      }
    });

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "cb-sel-icon-btn";
    closeBtn.title = "暂时隐藏";
    closeBtn.setAttribute("aria-label", "隐藏划词工具栏");
    closeBtn.textContent = "×";
    closeBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      hideToolbar();
    });

    hideMenuEl = document.createElement("div");
    hideMenuEl.className = "cb-sel-menu";
    hideMenuEl.hidden = true;

    const disableSiteBtn = document.createElement("button");
    disableSiteBtn.type = "button";
    disableSiteBtn.className = "cb-sel-menu-item";
    disableSiteBtn.textContent = "在当前站点禁用划词栏";
    disableSiteBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      const domain = extractHostname(window.location.href);
      if (
        domain &&
        !settings.selectionToolbarDisabledDomains.includes(domain)
      ) {
        settings = {
          ...settings,
          selectionToolbarDisabledDomains: [
            ...settings.selectionToolbarDisabledDomains,
            domain,
          ],
        };
      }
      hideToolbar();
      if (domain) {
        sendToBackground({
          type: "SELECTION_TOOLBAR_DISABLE",
          scope: "domain",
          domain,
        });
      }
    });

    const disableGlobalBtn = document.createElement("button");
    disableGlobalBtn.type = "button";
    disableGlobalBtn.className = "cb-sel-menu-item";
    disableGlobalBtn.textContent = "全局关闭划词工具栏";
    disableGlobalBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      settings = { ...settings, selectionToolbarEnabled: false };
      hideToolbar();
      sendToBackground({
        type: "SELECTION_TOOLBAR_DISABLE",
        scope: "global",
      });
    });

    hideMenuEl.append(disableSiteBtn, disableGlobalBtn);
    pillEl.append(divider, moreBtn, closeBtn);
    wrapEl.append(pillEl, hideMenuEl);
    shadow.append(styleEl, wrapEl);
    (document.documentElement || document.body).appendChild(hostEl);
  }

  function hideToolbar(): void {
    currentSelectionText = "";
    if (hideMenuEl) hideMenuEl.hidden = true;
    if (wrapEl) {
      wrapEl.setAttribute("data-visible", "false");
    }
  }

  function isEventInsideToolbar(event: Event): boolean {
    if (!hostEl) return false;
    if (event.target === hostEl) return true;
    if (typeof event.composedPath === "function") {
      return event.composedPath().includes(hostEl);
    }
    return false;
  }

  function evaluateSelection(): void {
    if (!isAllowedNow()) {
      hideToolbar();
      return;
    }

    if (isPasswordInputElement(document.activeElement)) {
      hideToolbar();
      return;
    }

    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      hideToolbar();
      return;
    }

    if (
      isPasswordInputElement(selection.anchorNode) ||
      isPasswordInputElement(selection.focusNode)
    ) {
      hideToolbar();
      return;
    }

    const normalized = normalizeSelectionText(selection.toString());
    if (!normalized) {
      hideToolbar();
      return;
    }

    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideToolbar();
      return;
    }

    ensureMounted();
    if (!wrapEl) return;

    currentSelectionText = normalized;
    if (hideMenuEl) hideMenuEl.hidden = true;

    const measuredWidth = wrapEl.offsetWidth || 268;
    const measuredHeight = wrapEl.offsetHeight || 36;
    const pos = computeToolbarPosition({
      selectionRect: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
      },
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
      toolbarWidth: measuredWidth,
      toolbarHeight: measuredHeight,
    });

    wrapEl.style.top = `${pos.top}px`;
    wrapEl.style.left = `${pos.left}px`;
    wrapEl.setAttribute("data-visible", "true");
  }

  function scheduleEvaluate(): void {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      evaluateSelection();
    }, 30);
  }

  document.addEventListener("mouseup", (event) => {
    if (isEventInsideToolbar(event)) return;
    scheduleEvaluate();
  });

  document.addEventListener("keyup", (event) => {
    if (event.key === "Escape") {
      hideToolbar();
      return;
    }
    if (isEventInsideToolbar(event)) return;
    scheduleEvaluate();
  });

  document.addEventListener("mousedown", (event) => {
    if (isEventInsideToolbar(event)) return;
    if (wrapEl?.getAttribute("data-visible") === "true") {
      hideToolbar();
    }
  });

  const hideIfVisible = () => {
    if (wrapEl?.getAttribute("data-visible") === "true") {
      hideToolbar();
    }
  };

  window.addEventListener("scroll", hideIfVisible, {
    passive: true,
    capture: true,
  });
  window.addEventListener("resize", hideIfVisible, { passive: true });
  window.addEventListener("popstate", hideIfVisible);
  window.addEventListener("hashchange", hideIfVisible);

  try {
    chrome.storage.onChanged?.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[SETTINGS_KEY]) return;
      settings = normalizeSettings(changes[SETTINGS_KEY].newValue);
      if (!isAllowedNow()) {
        hideToolbar();
      }
    });
  } catch {
    // 忽略测试环境无 storage.onChanged
  }

  loadSettings();
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  installSelectionToolbar();
}
