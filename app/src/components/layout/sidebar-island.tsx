import { IconChevronDown } from "@tabler/icons-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useRef,
  useState,
} from "react";
import { AccountDock } from "@/components/layout/account-menu";
import { BrandMark } from "@/components/layout/brand-mark";
import { ROSTER_ID, type ShellScope } from "@/components/layout/glass-topbar";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { isImeEscape } from "@/components/ui/sidebar";
import { useDocumentEvent, useTimeout } from "@/hooks";
import "./mini-rail.css";

const HOVER_LEAVE_DELAY_MS = 140;
const PORTAL_OVERLAY_SELECTOR =
  '[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="dialog-content"], [data-slot="popover-content"], [data-slot="select-content"]';

export type SidebarPeekState = "closed" | "hover-open" | "pinned-open";

export type SidebarPeekEvent =
  | { type: "POINTER_ENTER" }
  | { type: "POINTER_LEAVE_TIMEOUT"; childMenuOpen: boolean }
  | { type: "TOGGLE_CLICK" }
  | { type: "DISMISS" };

export function reduceSidebarPeek(
  state: SidebarPeekState,
  event: SidebarPeekEvent,
): SidebarPeekState {
  switch (event.type) {
    case "POINTER_ENTER":
      return state === "closed" ? "hover-open" : state;
    case "POINTER_LEAVE_TIMEOUT":
      if (state !== "hover-open") return state;
      return event.childMenuOpen ? "pinned-open" : "closed";
    case "TOGGLE_CLICK":
      return state === "pinned-open" ? "closed" : "pinned-open";
    case "DISMISS":
      return "closed";
  }
}

export function isSidebarPeekOpen(state: SidebarPeekState): boolean {
  return state !== "closed";
}

export type SidebarIslandPeekContext = {
  closePeek: () => void;
  onChildMenuOpenChange: (open: boolean) => void;
};

/**
 * 收起态左上角浮岛：集成品牌字标、展开开关、快捷操作与快速切换抽屉。
 * 悬停打开并在指针移出 140ms 后收起；若子菜单正开着则自动升格为钉住，点击开关也可钉住/关闭。
 */
export function SidebarIsland({
  scope,
  ariaLabel,
  actions,
  peekTriggerContent,
  peekTitle,
  peekContent,
}: {
  scope: ShellScope;
  ariaLabel: string;
  actions?: ReactNode;
  peekTriggerContent: ReactNode;
  peekTitle?: string;
  peekContent: (ctx: SidebarIslandPeekContext) => ReactNode;
}) {
  const [peekState, setPeekState] = useState<SidebarPeekState>("closed");
  const [leaveToken, setLeaveToken] = useState(0);
  const childMenuOpenRef = useRef(false);
  const wrapRef = useRef<HTMLElement>(null);
  const peekOpen = isSidebarPeekOpen(peekState);
  const resolvedTitle = peekTitle ?? "快速切换";

  const closePeek = useCallback(() => {
    setLeaveToken(0);
    setPeekState((prev) => reduceSidebarPeek(prev, { type: "DISMISS" }));
  }, []);

  const handleChildMenuOpenChange = useCallback((open: boolean) => {
    childMenuOpenRef.current = open;
  }, []);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    setLeaveToken(0);
    setPeekState((prev) => reduceSidebarPeek(prev, { type: "POINTER_ENTER" }));
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch") return;
    setLeaveToken((prev) => prev + 1);
  };

  const handleTriggerClick = () => {
    setLeaveToken(0);
    setPeekState((prev) => reduceSidebarPeek(prev, { type: "TOGGLE_CLICK" }));
  };

  useTimeout(
    () => {
      setLeaveToken(0);
      setPeekState((prev) =>
        reduceSidebarPeek(prev, {
          type: "POINTER_LEAVE_TIMEOUT",
          childMenuOpen: childMenuOpenRef.current,
        }),
      );
    },
    leaveToken > 0 && peekState === "hover-open" ? HOVER_LEAVE_DELAY_MS : null,
    leaveToken,
  );

  useDocumentEvent(
    "keydown",
    peekOpen
      ? (event) => {
          if (event.key !== "Escape" || isImeEscape(event)) return;
          if (childMenuOpenRef.current) return;
          event.preventDefault();
          closePeek();
        }
      : null,
  );

  useDocumentEvent(
    "pointerdown",
    peekOpen
      ? (event) => {
          const target = event.target;
          if (!(target instanceof Node)) return;
          if (wrapRef.current?.contains(target)) return;
          const el = target instanceof Element ? target : target.parentElement;
          if (el?.closest(PORTAL_OVERLAY_SELECTOR)) return;
          closePeek();
        }
      : null,
    true,
  );

  return (
    <nav
      aria-label={ariaLabel}
      className="glass-mini"
      data-peek-state={peekState}
      id={ROSTER_ID}
      ref={wrapRef}
    >
      <div className="glass-mini-island" data-surface="panel">
        <span className="glass-brand">
          <BrandMark />
        </span>
        <span aria-hidden className="glass-mini-vdiv" />
        <RosterToggle className="glass-mini-toggle" scope={scope} />
        {actions}
        <button
          aria-expanded={peekOpen}
          aria-label={resolvedTitle}
          className="glass-mini-peek-trigger"
          data-testid="sidebar-island-peek-trigger"
          onClick={handleTriggerClick}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          type="button"
        >
          {peekTriggerContent}
          <IconChevronDown aria-hidden className="glass-mini-peek-chev" />
        </button>
      </div>
      <div
        className="glass-mini-peek"
        data-open={peekOpen ? "true" : undefined}
        data-state={peekOpen ? "open" : "closed"}
        data-surface="elevated"
        inert={peekOpen ? undefined : true}
        onPointerEnter={handlePointerEnter}
        onPointerLeave={handlePointerLeave}
      >
        <div className="glass-mini-peek-head">{resolvedTitle}</div>
        <div className="glass-mini-peek-body glass-side-scroll">
          {peekContent({
            closePeek,
            onChildMenuOpenChange: handleChildMenuOpenChange,
          })}
        </div>
        <AccountDock
          menuSide="right"
          onOpenChange={handleChildMenuOpenChange}
        />
      </div>
    </nav>
  );
}
