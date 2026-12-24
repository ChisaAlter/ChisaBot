import { IconSearch, IconX } from "@tabler/icons-react";
import { useContext, useRef, useState } from "react";
import { RailParked } from "@/components/layout/rail-sidebar";
import { useExternalConnection } from "@/hooks";
import { isComposing } from "@/lib/composing";
import { useT } from "@/lib/i18n";
import {
  onSidebarSearchFocusRequest,
  setSidebarSearch,
  takeSidebarSearchFocus,
  useSidebarSearch,
} from "@/lib/sidebar-search";
import {
  clearSearchActive,
  moveSearchActive,
  openSearchActive,
  SEARCH_RESULTS_ID,
} from "@/lib/sidebar-search-nav";

const MAC = /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);

/**
 * 左栏卡片顶部的「搜索会话」（DESIGN-v4）：输入框和结果在同一张卡片上。
 * 32px 高（与 caption / add 图标按钮同高），宽度跟着卡片，聚焦只加深边框 + 轻阴影，不改变尺寸、不推动任何元素。
 * Ctrl K 由外壳统一处理（展开左栏 → 聚焦这里）。Esc 清空并离开。
 * ↑ / ↓ 在结果里移动高亮、Enter 打开（CB-106，lib/sidebar-search-nav.ts）；焦点一直留在输入框。
 */
export function SidebarSearchField() {
  const t = useT();
  const c = RAIL_CLASSES;
  const search = useSidebarSearch();
  const searching = search.trim().length > 0;
  const input = useRef<HTMLInputElement>(null);
  const [open, setOpen] = useState(false);
  const [activeId, setActiveId] = useState<string | undefined>(undefined);
  const [prevSearch, setPrevSearch] = useState(search);
  if (search !== prevSearch) {
    setPrevSearch(search);
    setActiveId(undefined);
  }
  // 换了关键词，结果列表就换了：提交后清掉旧高亮。
  useExternalConnection(`search:${search}`, () => {
    clearSearchActive();
  });
  // 左栏藏着（在设置里留着）时不接聚焦请求：设置里按 Ctrl K 是先记下请求再回聊天，等左栏露出来这里才接，
  // 和以前左栏重新挂上时一样（藏着的输入框聚焦不了，先接了请求就丢了）。
  const parked = useContext(RailParked);
  useExternalConnection(!parked, () => {
    const focus = () => {
      if (!takeSidebarSearchFocus()) return;
      setOpen(true);
      // 左栏刚展开时输入框还在过渡里，下一帧再聚焦，光标不会落空。
      requestAnimationFrame(() => {
        input.current?.focus();
        input.current?.select();
      });
    };
    focus();
    return onSidebarSearchFocusRequest(focus);
  });
  return (
    <div
      className="side-search-wrap side-search-row"
      data-open={open || searching}
    >
      <label className={c.root} data-surface="inset">
        <IconSearch aria-hidden className={c.ico} />
        <input
          aria-activedescendant={searching && activeId ? activeId : undefined}
          aria-autocomplete="list"
          aria-controls={searching ? SEARCH_RESULTS_ID : undefined}
          aria-expanded={searching}
          aria-label={t("sidebar.searchChats")}
          className={c.input}
          dir="auto"
          onBlur={() => setOpen(false)}
          onFocus={() => setOpen(true)}
          onChange={(event) => setSidebarSearch(event.target.value)}
          onKeyDown={(event) => {
            if (isComposing(event)) {
              // CB-106 r2：组字时的 Esc 是输入法在取消候选词，不是要关抽屉（360 宽左栏是抽屉）。
              if (event.key === "Escape") event.stopPropagation();
              return;
            }
            if (
              searching &&
              (event.key === "ArrowDown" || event.key === "ArrowUp")
            ) {
              event.preventDefault();
              setActiveId(moveSearchActive(event.key === "ArrowDown" ? 1 : -1));
              return;
            }
            if (searching && event.key === "Enter") {
              if (openSearchActive()) {
                event.preventDefault();
                clearSearchActive();
                setActiveId(undefined);
              }
              return;
            }
            if (event.key === "Escape") {
              setSidebarSearch("");
              event.currentTarget.blur();
            }
          }}
          placeholder={t("sidebar.searchChats")}
          ref={input}
          role="combobox"
          value={search}
        />
        {search ? (
          <button
            aria-label={t("sidebar.clearSearch")}
            className={c.clear}
            onClick={() => setSidebarSearch("")}
            type="button"
          >
            <IconX className="size-3.5" />
          </button>
        ) : (
          <kbd aria-hidden className={c.kbd}>
            {MAC ? "⌘K" : "Ctrl K"}
          </kbd>
        )}
      </label>
    </div>
  );
}

const RAIL_CLASSES = {
  root: "side-search",
  ico: "side-search-ico",
  input: "side-search-input",
  clear: "side-search-clear",
  kbd: "side-search-kbd",
};
