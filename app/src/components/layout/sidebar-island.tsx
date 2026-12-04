import { IconChevronDown } from "@tabler/icons-react";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import { AccountDock } from "@/components/layout/account-menu";
import { BrandMark } from "@/components/layout/brand-mark";
import { ROSTER_ID, type ShellScope } from "@/components/layout/glass-topbar";
import { RailParked } from "@/components/layout/rail-sidebar";
import { RosterToggle } from "@/components/layout/roster-toggle";
import { isImeEscape } from "@/components/ui/sidebar";
import { useDocumentEvent, useExternalConnection, useTimeout } from "@/hooks";
import "./mini-rail.css";

const HOVER_LEAVE_DELAY_MS = 140;
const PORTAL_OVERLAY_SELECTOR =
  '[data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], [data-slot="dialog-content"], [data-slot="dialog-overlay"], [data-slot="popover-content"], [data-slot="select-content"]';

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
  onChildOverlayChange: (key: string, open: boolean) => void;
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
  const parked = useContext(RailParked);
  const [prevParked, setPrevParked] = useState(parked);
  const [peekState, setPeekState] = useState<SidebarPeekState>("closed");
  const [leaveToken, setLeaveToken] = useState(0);
  const openChildKeysRef = useRef(new Set<string>());
  const wrapRef = useRef<HTMLElement>(null);
  if (prevParked !== parked) {
    setPrevParked(parked);
    if (parked && peekState !== "closed") {
      setPeekState("closed");
      setLeaveToken(0);
    }
  }
  useExternalConnection(parked, () => {
    openChildKeysRef.current.clear();
  });
  const effectivePeekState: SidebarPeekState = parked ? "closed" : peekState;
  const peekOpen = isSidebarPeekOpen(effectivePeekState);
  const resolvedTitle = peekTitle ?? "快速切换";

  const closePeek = useCallback(() => {
    setLeaveToken(0);
    setPeekState((prev) => reduceSidebarPeek(prev, { type: "DISMISS" }));
  }, []);

  const handleChildOverlayChange = useCallback((key: string, open: boolean) => {
    const keys = openChildKeysRef.current;
    if (open) keys.add(key);
    else keys.delete(key);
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
          childMenuOpen: openChildKeysRef.current.size > 0,
        }),
      );
    },
    leaveToken > 0 && effectivePeekState === "hover-open"
      ? HOVER_LEAVE_DELAY_MS
      : null,
    leaveToken,
  );

  useDocumentEvent(
    "keydown",
    peekOpen
      ? (event) => {
          if (event.key !== "Escape" || isImeEscape(event)) return;
          if (openChildKeysRef.current.size > 0) return;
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
      data-peek-state={effectivePeekState}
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
            onChildOverlayChange: handleChildOverlayChange,
          })}
        </div>
        <AccountDock
          menuSide="right"
          onAction={closePeek}
          onOpenChange={(open) => handleChildOverlayChange("__account__", open)}
        />
      </div>
    </nav>
  );
}
