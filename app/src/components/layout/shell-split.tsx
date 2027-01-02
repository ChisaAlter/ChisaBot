import { type ReactNode, useCallback, useEffect, useRef } from "react";
import {
  Group,
  type Layout,
  type LayoutChangedMeta,
  Panel,
  type PanelImperativeHandle,
  type PanelSize,
  Separator,
} from "react-resizable-panels";
import { useT } from "@/lib/i18n";
import { KeptVisibleContext } from "@/lib/kept-visible";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";
import { cn } from "@/lib/utils";

export const SHELL_WIDTHS_STORAGE_KEY = "chisabot:shell-split-widths:v1";
export const LEFT_RAIL_MIN_PX = 220;
export const LEFT_RAIL_MAX_PX = 380;
export const LEFT_RAIL_DEFAULT_PX = 248;
export const RIGHT_RAIL_MIN_PX = 280;
export const RIGHT_RAIL_MAX_PX = 520;
export const RIGHT_RAIL_DEFAULT_PX = 280;
export const STAGE_MIN_WIDTH_PX = 360;

export type ShellWidths = {
  left: number;
  right: number;
};

function validWidthOrDefault(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max
  ) {
    return fallback;
  }
  return Math.round(value);
}

export function parseShellWidths(raw: string | null): ShellWidths {
  const defaults: ShellWidths = {
    left: LEFT_RAIL_DEFAULT_PX,
    right: RIGHT_RAIL_DEFAULT_PX,
  };
  if (!raw) return defaults;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return defaults;
    }
    const record = parsed as Record<string, unknown>;
    return {
      left: validWidthOrDefault(
        record.left,
        LEFT_RAIL_MIN_PX,
        LEFT_RAIL_MAX_PX,
        LEFT_RAIL_DEFAULT_PX,
      ),
      right: validWidthOrDefault(
        record.right,
        RIGHT_RAIL_MIN_PX,
        RIGHT_RAIL_MAX_PX,
        RIGHT_RAIL_DEFAULT_PX,
      ),
    };
  } catch {
    return defaults;
  }
}

export function readShellWidths(): ShellWidths {
  return parseShellWidths(readStoredPreference(SHELL_WIDTHS_STORAGE_KEY));
}

export function writeShellWidths(widths: ShellWidths): void {
  writeStoredPreference(
    SHELL_WIDTHS_STORAGE_KEY,
    JSON.stringify({
      left: validWidthOrDefault(
        widths.left,
        LEFT_RAIL_MIN_PX,
        LEFT_RAIL_MAX_PX,
        LEFT_RAIL_DEFAULT_PX,
      ),
      right: validWidthOrDefault(
        widths.right,
        RIGHT_RAIL_MIN_PX,
        RIGHT_RAIL_MAX_PX,
        RIGHT_RAIL_DEFAULT_PX,
      ),
    }),
  );
}

/**
 * 主框架左右分栏（react-resizable-panels Group/Panel/Separator 薄封装）。
 * 左栏 220–380px、右栏 280–520px 由 Panel min/max 原生约束，拖动全程不触发 React 重渲；
 * 松手 / 键盘调整后经 onLayoutChanged 一次性写入 localStorage。
 */
export function ShellSplit({
  scope,
  sidebar,
  children,
  right,
  rightHidden = false,
  leftCollapsed,
  rightCollapsed,
  mobile,
}: {
  scope: string;
  sidebar: ReactNode;
  children: ReactNode;
  right?: ReactNode;
  rightHidden?: boolean;
  leftCollapsed: boolean;
  rightCollapsed: boolean;
  mobile: boolean;
}) {
  const t = useT();
  const initialRef = useRef<ShellWidths | null>(null);
  if (initialRef.current === null) initialRef.current = readShellWidths();
  const initial = initialRef.current;

  const leftPanelRef = useRef<PanelImperativeHandle | null>(null);
  const rightPanelRef = useRef<PanelImperativeHandle | null>(null);
  const leftLastWidthRef = useRef(initial.left);
  const rightLastWidthRef = useRef(initial.right);
  const flagsRef = useRef({ leftCollapsed, rightCollapsed, rightHidden });
  flagsRef.current = { leftCollapsed, rightCollapsed, rightHidden };

  const persistWidths = useCallback(() => {
    const stored = readShellWidths();
    const flags = flagsRef.current;
    const next: ShellWidths = {
      left:
        !flags.rightHidden &&
        !flags.leftCollapsed &&
        leftLastWidthRef.current >= LEFT_RAIL_MIN_PX &&
        leftLastWidthRef.current <= LEFT_RAIL_MAX_PX
          ? Math.round(leftLastWidthRef.current)
          : stored.left,
      right:
        !flags.rightCollapsed &&
        rightLastWidthRef.current >= RIGHT_RAIL_MIN_PX &&
        rightLastWidthRef.current <= RIGHT_RAIL_MAX_PX
          ? Math.round(rightLastWidthRef.current)
          : stored.right,
    };
    writeShellWidths(next);
  }, []);

  const pinFrameRef = useRef<number | null>(null);
  const scheduleLeftPin = useCallback(() => {
    if (pinFrameRef.current !== null) return;
    pinFrameRef.current = requestAnimationFrame(() => {
      pinFrameRef.current = null;
      const handle = leftPanelRef.current;
      if (!handle) return;
      const target = leftLastWidthRef.current;
      if (Math.abs(handle.getSize().inPixels - target) <= 1) return;
      handle.resize(target);
    });
  }, []);

  const onLeftResize = useCallback(
    (size: PanelSize) => {
      if (flagsRef.current.rightHidden) {
        if (
          !flagsRef.current.leftCollapsed &&
          Math.abs(size.inPixels - leftLastWidthRef.current) > 1
        ) {
          scheduleLeftPin();
        }
        return;
      }
      if (
        !flagsRef.current.leftCollapsed &&
        size.inPixels >= LEFT_RAIL_MIN_PX &&
        size.inPixels <= LEFT_RAIL_MAX_PX
      ) {
        leftLastWidthRef.current = size.inPixels;
      }
    },
    [scheduleLeftPin],
  );

  const onRightResize = useCallback((size: PanelSize) => {
    if (
      !flagsRef.current.rightCollapsed &&
      size.inPixels >= RIGHT_RAIL_MIN_PX &&
      size.inPixels <= RIGHT_RAIL_MAX_PX
    ) {
      rightLastWidthRef.current = size.inPixels;
    }
  }, []);

  const onLayoutChanged = useCallback(
    (_layout: Layout, _meta: LayoutChangedMeta) => {
      persistWidths();
    },
    [persistWidths],
  );

  useEffect(() => {
    // 等 Panel min/max 约束在 Group 内完成重注册后再写入目标像素宽，避免在旧约束下被钳到 minSize。
    const frame = requestAnimationFrame(() => {
      const handle = leftPanelRef.current;
      if (!handle) return;
      handle.resize(leftCollapsed ? 0 : leftLastWidthRef.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [leftCollapsed]);

  useEffect(() => {
    if (rightHidden) return;
    const frame = requestAnimationFrame(() => {
      const handle = rightPanelRef.current;
      if (!handle) return;
      handle.resize(rightCollapsed ? 0 : rightLastWidthRef.current);
    });
    return () => cancelAnimationFrame(frame);
  }, [rightCollapsed, rightHidden]);

  useEffect(
    () => () => {
      if (pinFrameRef.current !== null) {
        cancelAnimationFrame(pinFrameRef.current);
        pinFrameRef.current = null;
      }
    },
    [],
  );

  const leftResizeEnabled = scope === "app" && !leftCollapsed;
  const rightResizeEnabled = !rightCollapsed;
  const appCards = scope === "app" && !mobile;

  return (
    <Group
      id="shell-split-group"
      className="glass-body a-body shell-split-group flex min-h-0 min-w-0 flex-1"
      data-app-cards={appCards ? "true" : undefined}
      data-scope={scope}
      orientation="horizontal"
      onLayoutChanged={onLayoutChanged}
      style={{ flex: 1, minHeight: 0, minWidth: 0 }}
    >
      <Panel
        id="shell-left-panel"
        className="shell-left-panel"
        defaultSize={initial.left}
        disabled={scope !== "app"}
        groupResizeBehavior="preserve-pixel-size"
        maxSize={
          leftCollapsed
            ? 0
            : scope === "app"
              ? LEFT_RAIL_MAX_PX
              : LEFT_RAIL_DEFAULT_PX
        }
        minSize={
          leftCollapsed
            ? 0
            : scope === "app"
              ? LEFT_RAIL_MIN_PX
              : LEFT_RAIL_DEFAULT_PX
        }
        onResize={onLeftResize}
        panelRef={leftPanelRef}
        style={{ overflow: "hidden" }}
      >
        {sidebar}
      </Panel>
      <Separator
        aria-label={t("sidebar.botList")}
        className="shell-split-separator no-drag"
        disabled={!leftResizeEnabled}
        id="left-rail-resize-handle"
      />
      <Panel
        id="shell-stage-panel"
        className="shell-stage-panel"
        minSize={mobile ? 0 : STAGE_MIN_WIDTH_PX}
        style={{ overflow: appCards ? "visible" : "hidden" }}
      >
        {appCards ? (
          <div
            aria-hidden="true"
            className="shell-stage-card"
            data-surface="panel"
          />
        ) : null}
        <div className="shell-stage-content">{children}</div>
      </Panel>
      {right ? (
        <>
          <Separator
            aria-label={t("panelRail.resizeAria")}
            className="shell-split-separator no-drag"
            disabled={!rightResizeEnabled}
            id="right-rail-resize-handle"
          />
          <Panel
            id="shell-right-panel"
            className="shell-right-panel"
            defaultSize={initial.right}
            groupResizeBehavior="preserve-pixel-size"
            maxSize={rightCollapsed ? 0 : RIGHT_RAIL_MAX_PX}
            minSize={rightCollapsed ? 0 : RIGHT_RAIL_MIN_PX}
            onResize={onRightResize}
            panelRef={rightPanelRef}
            style={{ overflow: appCards ? "visible" : "hidden" }}
          >
            <div
              className={cn("shell-right-card", rightHidden && "hidden")}
              data-right-hidden={rightHidden ? "true" : undefined}
              data-surface={appCards ? "panel" : undefined}
            >
              <KeptVisibleContext value={!rightHidden}>
                {right}
              </KeptVisibleContext>
            </div>
          </Panel>
        </>
      ) : null}
    </Group>
  );
}
