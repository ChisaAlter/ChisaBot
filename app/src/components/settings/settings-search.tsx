import { IconSearch, IconX } from "@tabler/icons-react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useContext, useMemo, useRef, useState } from "react";
import { RailParked } from "@/components/layout/rail-sidebar";
import { useOptionalSidebar } from "@/components/ui/sidebar";
import {
  isFocusableElementVisible,
  useExternalConnection,
  useWindowEvent,
} from "@/hooks";
import { isComposing } from "@/lib/composing";
import { useLocale, useT } from "@/lib/i18n";
import { scrollIntoViewWithin } from "@/lib/scroll-within";
import { settingsItemFind } from "@/lib/settings/i18n";
import { locateSettingItem, settingTarget } from "@/lib/settings/locate";
import {
  findEntry,
  GENERAL_SECTIONS,
  type SettingsItemReveal,
  type SettingsViewer,
} from "@/lib/settings/registry";
import {
  hitHash,
  type SettingsHit,
  searchSettings,
} from "@/lib/settings/search";
import {
  onSettingsSearchFocusRequest,
  requestSettingsSearchFocus,
  takeSettingsSearchFocus,
} from "@/lib/settings/search-focus";
import { decodeSettingsHash } from "@/lib/settings/tab-hash";
import { cn } from "@/lib/utils";

export { requestSettingsSearchFocus };

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform);

const SETTINGS_FOCUSABLE_SELECTOR = [
  'input:not([type="hidden"]):not(:disabled)',
  "button:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  'a[href]:not([aria-disabled="true"])',
  '[role="switch"]:not([aria-disabled="true"])',
  '[role="combobox"]:not(:disabled):not([aria-disabled="true"])',
  '[role="slider"]:not([aria-disabled="true"])',
  '[role="radio"]:not([aria-disabled="true"])',
  '[role="tab"]:not([aria-disabled="true"])',
  '[tabindex]:not([tabindex="-1"]):not(:disabled)',
].join(", ");

function quoteAttrValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function typingIn(target: EventTarget | null) {
  const el = target as HTMLElement | null;
  if (!el) return false;
  return el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName);
}

function findTabTrigger(doc: Document, tab: string): HTMLElement | null {
  const quoted = quoteAttrValue(tab);
  const direct =
    doc.querySelector<HTMLElement>(
      `[role="tab"][data-testid="${quoted}"], [role="tab"][data-testid$="-${quoted}"], [role="tab"][data-value="${quoted}"]`,
    ) ?? doc.getElementById(tab);
  if (direct) return direct;

  for (const candidate of doc.querySelectorAll<HTMLElement>('[role="tab"]')) {
    if (candidate.textContent?.trim() === tab) return candidate;
  }
  return null;
}

function findDisclosureTrigger(
  doc: Document,
  disclosure: string,
  scope?: HTMLElement | null,
): HTMLElement | null {
  const quoted = quoteAttrValue(disclosure);
  const byAttr =
    doc.querySelector<HTMLElement>(
      `[data-testid="${quoted}"], [data-disclosure="${quoted}"]`,
    ) ?? doc.getElementById(disclosure);
  if (byAttr) return byAttr;

  if (/[.#[\s>+~:]/.test(disclosure)) {
    try {
      const matched = doc.querySelector<HTMLElement>(disclosure);
      if (matched) return matched;
    } catch {
      // 非 CSS 选择器字符串保持忽略
    }
  }

  if (scope) {
    return scope.querySelector<HTMLElement>(
      'button[aria-expanded], [role="button"][aria-expanded], summary',
    );
  }
  return null;
}

/**
 * 执行设置项声明式 `reveal`（分页标签切换 / 折叠面板展开）。
 * 若本次刚触发了标签或折叠展开动作，返回对应的触发元素以便等待下一帧渲染后再测量与聚焦。
 */
export function applySettingItemReveal(
  doc: Document,
  reveal: SettingsItemReveal | undefined,
  scope?: HTMLElement | null,
): { triggered: boolean; disclosureTrigger: HTMLElement | null } {
  if (!reveal) return { triggered: false, disclosureTrigger: null };
  let triggered = false;
  let disclosureTrigger: HTMLElement | null = null;

  if (reveal.tab) {
    const tabTrigger = findTabTrigger(doc, reveal.tab);
    if (
      tabTrigger &&
      tabTrigger.getAttribute("aria-selected") !== "true" &&
      tabTrigger.getAttribute("data-active") !== "true"
    ) {
      tabTrigger.click();
      triggered = true;
    }
  }

  if (reveal.disclosure) {
    const toggle = findDisclosureTrigger(doc, reveal.disclosure, scope);
    if (toggle) {
      disclosureTrigger = toggle;
      if (toggle instanceof HTMLDetailsElement) {
        if (!toggle.open) {
          toggle.open = true;
          triggered = true;
        }
      } else if (toggle.tagName === "SUMMARY") {
        const details = toggle.closest("details");
        if (details && !details.open) {
          details.open = true;
          triggered = true;
        }
      } else if (toggle.getAttribute("aria-expanded") === "false") {
        toggle.click();
        triggered = true;
      }
    }
  }

  return { triggered, disclosureTrigger };
}

/**
 * 在定位到的设置行 / 区块内找到第一个可见可交互控件并将焦点无滚动移交过去。
 */
export function focusFirstSettingControl(
  target: HTMLElement,
  excludeTrigger?: HTMLElement | null,
): HTMLElement | null {
  if (
    target !== excludeTrigger &&
    target.matches(SETTINGS_FOCUSABLE_SELECTOR) &&
    isFocusableElementVisible(target)
  ) {
    target.focus({ preventScroll: true });
    return target;
  }

  const candidates = Array.from(
    target.querySelectorAll<HTMLElement>(SETTINGS_FOCUSABLE_SELECTOR),
  ).filter(isFocusableElementVisible);

  const preferred =
    (excludeTrigger
      ? candidates.find((el) => el !== excludeTrigger)
      : undefined) ??
    candidates[0] ??
    null;

  preferred?.focus({ preventScroll: true });
  return preferred;
}

/** 设置搜索的状态（DESIGN.md §97）：输入、命中、键盘选中的那一条、跳转。Ctrl/⌘ K 由 GlassShell 统一分发，本钩子保留 `/` 单键聚焦。 */
export function useSettingsSearch(viewer: SettingsViewer) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const sidebar = useOptionalSidebar();
  const locale = useLocale();
  const hits = useMemo(
    () => searchSettings(query, viewer, 12, locale),
    [query, viewer, locale],
  );
  const updateQuery = (next: string) => {
    setQuery(next);
    setActive(0);
  };

  const focusInput = (tries = 0) => {
    const input = inputRef.current;
    if (input) {
      input.focus();
      input.select();
    } else if (tries < 10) {
      requestAnimationFrame(() => focusInput(tries + 1));
    }
  };

  const parked = useContext(RailParked);
  useExternalConnection(!parked, () => {
    const handleFocus = () => {
      if (!takeSettingsSearchFocus()) return;
      focusInput();
    };
    handleFocus();
    return onSettingsSearchFocusRequest(handleFocus);
  });

  // 显式保留 `/` 单键聚焦（气泡阶段即可，Ctrl/⌘+K 已收口至 GlassShell 单一分发）。
  useWindowEvent(
    "keydown",
    parked
      ? null
      : (event) => {
          if (isComposing(event)) return;
          const slash =
            event.key === "/" &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey &&
            !typingIn(event.target);
          if (!slash) return;
          event.preventDefault();
          if (sidebar?.isMobile) sidebar.setOpenMobile(true);
          else if (sidebar && sidebar.state === "collapsed")
            sidebar.setOpen(true);
          focusInput();
        },
  );

  function go(hit: SettingsHit) {
    const hash = hitHash(hit);
    const tab = hit.item?.reveal?.tab;
    void navigate({
      to: hit.page.to,
      ...(tab ? { search: { tab } as never } : {}),
      ...(hash ? { hash } : {}),
    });
    updateQuery("");
    inputRef.current?.blur();
    if (sidebar?.isMobile) sidebar.setOpenMobile(false);
  }
  return {
    query,
    setQuery: updateQuery,
    hits,
    active,
    setActive,
    inputRef,
    go,
  };
}
export type SettingsSearch = ReturnType<typeof useSettingsSearch>;

export function SettingsSearchBox({ search }: { search: SettingsSearch }) {
  const t = useT();
  const parked = useContext(RailParked);
  const { query, setQuery, hits, active, setActive, inputRef, go } = search;
  return (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <div className="settings-search" role="search">
      <IconSearch aria-hidden className="settings-search-icon" />
      <input
        aria-activedescendant={
          !parked && query && hits[active]
            ? `settings-hit-${hits[active].id}`
            : undefined
        }
        aria-autocomplete="list"
        aria-controls={parked ? undefined : "settings-search-results"}
        aria-expanded={Boolean(query.trim())}
        aria-label={t("settings.search.aria")}
        className="settings-search-input"
        data-testid="settings-search"
        dir="auto"
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (isComposing(event)) return;
          if (event.key === "ArrowDown" && hits.length) {
            setActive((active + 1) % hits.length);
            event.preventDefault();
          } else if (event.key === "ArrowUp" && hits.length) {
            setActive((active - 1 + hits.length) % hits.length);
            event.preventDefault();
          } else if (event.key === "Enter" && hits[active]) {
            go(hits[active]);
            event.preventDefault();
          } else if (event.key === "Escape") {
            if (query) setQuery("");
            else event.currentTarget.blur();
            event.preventDefault();
          }
        }}
        placeholder={t("settings.search.placeholder")}
        ref={inputRef}
        role="combobox"
        type="text"
        value={query}
      />
      {query ? (
        <button
          aria-label={t("settings.search.clear")}
          className="settings-search-clear"
          onClick={() => {
            setQuery("");
            inputRef.current?.focus();
          }}
          type="button"
        >
          <IconX className="size-3.5" />
        </button>
      ) : (
        <kbd aria-hidden className="settings-search-kbd">
          {isMac ? "⌘K" : "Ctrl K"}
        </kbd>
      )}
    </div>
  );
}

export function SettingsSearchResults({ search }: { search: SettingsSearch }) {
  const t = useT();
  const parked = useContext(RailParked);
  const { query, hits, active, setActive, go } = search;
  if (!hits.length)
    return (
      <div
        className="settings-search-empty"
        id={parked ? undefined : "settings-search-results"}
        role="status"
      >
        <p className="settings-search-empty-t">
          {t("settings.search.emptyTitle", { query: query.trim() })}
        </p>
        <p className="settings-search-empty-s">
          {t("settings.search.emptyHint")}
        </p>
      </div>
    );
  return (
    <div
      aria-label={t("settings.search.resultsAria")}
      className="settings-search-list"
      id={parked ? undefined : "settings-search-results"}
      role="listbox"
    >
      {hits.map((hit, index) => {
        const Icon = hit.page.icon;
        return (
          <button
            aria-selected={index === active}
            className={cn(
              "nav-row settings-hit",
              index === active && "is-active",
            )}
            id={parked ? undefined : `settings-hit-${hit.id}`}
            key={hit.id}
            onClick={() => go(hit)}
            onMouseMove={() => index !== active && setActive(index)}
            role="option"
            tabIndex={-1}
            type="button"
          >
            <span className="nav-row-ico">
              <Icon className="size-[17px]" />
            </span>
            <span className="nav-row-text">
              <span className="nav-row-t">{hit.title}</span>
              <span className="nav-row-s">
                {hit.path} · {hit.description}
              </span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

/**
 * 搜索跳过去之后：按 `#find=<页.项>` 先执行声明式 `reveal`（切 Tab / 展开折叠区），
 * 再找 `[data-setting-item]` 稳定锚点（退回标题文字），滚进来、闪一下，并把焦点移交到首个可见可交互控件；
 * 普通的 `#某个id` 也一样处理。页面的数据是异步来的，所以最多等 4 秒。
 */
export function SettingsFind() {
  const locale = useLocale();
  const parked = useContext(RailParked);
  const hash = useRouterState({ select: (state) => state.location.hash });
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  useExternalConnection(
    !parked &&
      hash &&
      !(pathname === "/settings" && GENERAL_SECTIONS.some(({ id }) => id === hash))
      ? `${pathname}#${hash}#${locale}`
      : false,
    (_key, signal) => {
      const raw = decodeSettingsHash(hash);
      const entry = raw.startsWith("find=") ? findEntry(raw.slice(5)) : null;
      const itemId = entry?.item ? `${entry.page.id}.${entry.item.id}` : null;
      const text = entry?.item
        ? settingsItemFind(entry.page.id, entry.item, locale)
        : null;
      const reveal = entry?.item?.reveal;
      if (raw.startsWith("find=") && !itemId) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let revealApplied = false;
      let disclosedTrigger: HTMLElement | null = null;
      const started = Date.now();
      const locate = (): HTMLElement | null =>
        itemId
          ? locateSettingItem(document, itemId, text)
          : document.getElementById(raw);
      const attempt = () => {
        if (signal.aborted) return;
        let found = locate();
        if (!revealApplied && reveal) {
          const scope = found ? settingTarget(found) : null;
          const result = applySettingItemReveal(document, reveal, scope);
          if (result.disclosureTrigger) {
            disclosedTrigger = result.disclosureTrigger;
          }
          if (result.triggered) {
            revealApplied = true;
            timer = setTimeout(attempt, 32);
            return;
          }
          if (!reveal.disclosure || result.disclosureTrigger) {
            revealApplied = true;
          }
        }

        found = found ?? locate();
        if (!found || (reveal && !revealApplied)) {
          if (Date.now() - started < 4000) timer = setTimeout(attempt, 150);
          return;
        }

        const target = settingTarget(found);
        const reduce = window.matchMedia?.(
          "(prefers-reduced-motion: reduce)",
        ).matches;
        // 只滚设置页自己的滚动容器（§98.5）：原生 scrollIntoView 会连藏在下面的聊天一起挪。
        scrollIntoViewWithin(target, {
          block: "center",
          behavior: reduce ? "auto" : "smooth",
        });
        focusFirstSettingControl(target, disclosedTrigger);
        target.classList.remove("setting-flash");
        void target.offsetWidth;
        target.classList.add("setting-flash");
        target.setAttribute("data-setting-found", "");
        timer = setTimeout(() => {
          target.classList.remove("setting-flash");
          target.removeAttribute("data-setting-found");
        }, 2400);
      };
      timer = setTimeout(attempt, 60);
      return () => {
        if (timer) clearTimeout(timer);
      };
    },
  );
  return null;
}
