import { IconChevronRight } from "@tabler/icons-react";
import {
  type FocusEventHandler,
  type ReactNode,
  useCallback,
  useId,
  useState,
  useSyncExternalStore,
} from "react";
import { setWorkUi, workUi } from "@/lib/chat/ui-memory";
import { cn } from "@/lib/utils";
import "./turn-timeline.css";

/**
 * 模块级过程时间线展开态存储（防流式重渲染合拢，并支持页脚「过程」双向受控联动）。
 * 同时写穿 `ui-memory` 的 `workUi(turnKey).open`，保持跨频道切换与刷新一致。
 */
const MAX_STORED_KEYS = 400;
const openStore = new Map<string, boolean>();
const storeListeners = new Map<string, Set<() => void>>();

function notifyTimelineKey(turnKey: string): void {
  const listeners = storeListeners.get(turnKey);
  if (!listeners) return;
  for (const listener of listeners) {
    listener();
  }
}

export function getTimelineOpen(turnKey: string): boolean {
  if (!turnKey) return false;
  const cached = openStore.get(turnKey);
  if (cached !== undefined) return cached;
  return workUi(turnKey)?.open === true;
}

export function setTimelineOpen(turnKey: string, open: boolean): void {
  if (!turnKey) return;
  const prev = getTimelineOpen(turnKey);
  openStore.delete(turnKey);
  openStore.set(turnKey, open);
  while (openStore.size > MAX_STORED_KEYS) {
    const oldest = openStore.keys().next().value;
    if (oldest === undefined) break;
    openStore.delete(oldest);
  }
  setWorkUi(turnKey, { open });
  if (prev !== open) {
    notifyTimelineKey(turnKey);
  }
}

export function toggleTimelineOpen(turnKey: string): boolean {
  const next = !getTimelineOpen(turnKey);
  setTimelineOpen(turnKey, next);
  return next;
}

function subscribeTimelineKey(
  turnKey: string,
  listener: () => void,
): () => void {
  if (!turnKey) return () => {};
  let listeners = storeListeners.get(turnKey);
  if (!listeners) {
    listeners = new Set();
    storeListeners.set(turnKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners?.delete(listener);
    if (listeners && listeners.size === 0) {
      storeListeners.delete(turnKey);
    }
  };
}

/** 订阅指定 `turnKey` 的模块级展开态（供 `TurnTimeline` 与页脚「过程」按钮双向同步）。 */
export function useTimelineOpen(turnKey: string): readonly [
  boolean,
  (next: boolean | ((prev: boolean) => boolean)) => void,
] {
  const open = useSyncExternalStore(
    useCallback(
      (onStoreChange) => subscribeTimelineKey(turnKey, onStoreChange),
      [turnKey],
    ),
    () => getTimelineOpen(turnKey),
    () => false,
  );
  const setOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const current = getTimelineOpen(turnKey);
      const resolved = typeof next === "function" ? next(current) : next;
      setTimelineOpen(turnKey, resolved);
    },
    [turnKey],
  );
  return [open, setOpen] as const;
}

/**
 * 按需挂载守卫：在第一次展开前返回 `false`（未展开零详情 DOM），展开后保持已绘制态。
 * 零 `useEffect`，直接以 React 派生状态追踪。
 */
export function useDrawnOnceOpened(open: boolean, resetKey?: string): boolean {
  const [state, setState] = useState<{ key: string | undefined; drawn: boolean }>(
    () => ({ key: resetKey, drawn: open }),
  );
  if (state.key !== resetKey) {
    setState({ key: resetKey, drawn: open });
    return open;
  }
  if (open && !state.drawn) {
    setState({ key: resetKey, drawn: true });
    return true;
  }
  return state.drawn;
}

export type TimelineAnchorState =
  | "done"
  | "running"
  | "branch"
  | "failed"
  | "waiting"
  | "neutral";

export type TurnTimelineNodeProps = {
  /** 左轨轴线锚点状态（完成绿点 / 进行中无位移光环脉动 / 并行菱形 / 失败 / 等待）。 */
  state?: TimelineAnchorState;
  /** 节点标题行（可选）。 */
  title?: ReactNode;
  /** 节点右侧元数据（如耗时、步骤数、状态徽标）。 */
  meta?: ReactNode;
  /** 节点主体内容（单层 inset 槽、思考正文、浏览器帧、子代理结果等）。 */
  children?: ReactNode;
  className?: string;
  testId?: string;
};

/** 单轨时间线内的一个步骤 / 富节点，自动在 `1.5px` 连续左竖轨上渲染精确对齐的 `8×8px` 轴线状态锚点。 */
export function TurnTimelineNode({
  state = "done",
  title,
  meta,
  children,
  className,
  testId,
}: TurnTimelineNodeProps) {
  return (
    <div
      className={cn("tl-node", className)}
      data-node-state={state}
      data-testid={testId}
    >
      <span
        aria-hidden="true"
        className={cn(
          "tl-rail-anchor",
          state === "running" && "is-running",
          state === "branch" && "is-branch",
          state === "failed" && "is-failed",
          state === "waiting" && "is-waiting",
          state === "neutral" && "is-neutral",
        )}
      />
      {title !== undefined || meta !== undefined ? (
        <div className="tl-node-head">
          {title}
          {meta ? <span className="tl-node-meta">{meta}</span> : null}
        </div>
      ) : null}
      {children}
    </div>
  );
}

export type TurnTimelineProps = {
  /** 稳定回合键（用于模块级展开态持久化，防流式重渲染合拢）。 */
  turnKey: string;
  /** Trigger 单行摘要文案（流式态自动呈现柔和微光 shimmer，流式→完成 0px 跳动）。 */
  summary: ReactNode;
  /** 无障碍按钮名称（不传时由浏览器读 Trigger 文本）。 */
  ariaLabel?: string;
  /** 是否仍在流式/运行中。 */
  streaming?: boolean;
  /** 摘要行状态点语义色调。 */
  tone?: "default" | "failed" | "warn" | "branch";
  /** 可选轻预览片段（仅在折叠运行态单行末尾柔和补充）。 */
  preview?: string;
  /** 右侧轻元数据（如「2 步失败 · 12 秒」）。 */
  meta?: ReactNode;
  /** 头部右侧可选额外操作槽（始终与 30px 摘要行严格同行）。 */
  headerEnd?: ReactNode;
  /** 外部受控展开态（供页脚「过程」按钮联动）；未传时由模块级 `turnKey` 存储驱动。 */
  open?: boolean;
  /** 外部受控回调；传入后仍会同步写入模块级存储，保持多处一致。 */
  onOpenChange?: (open: boolean) => void;
  /** 未展开时是否彻底不挂载详情 DOM（默认 true，由 `useDrawnOnceOpened` 守卫）。 */
  lazyBody?: boolean;
  /** 收起后是否卸载展开体 DOM（默认 false；如仅在展开态需要读取 testId 时可为 true）。 */
  unmountWhenClosed?: boolean;
  /** 触发按钮 `data-testid`。 */
  triggerTestId?: string;
  /** 展开体 `data-testid`。 */
  bodyTestId?: string;
  /** 触发按钮额外类名（兼容既有样式/测试选择器）。 */
  triggerClassName?: string;
  /** 展开体额外类名。 */
  bodyClassName?: string;
  /** 兼容无回答回合的窄屏提示属性。 */
  unanswered?: boolean;
  onTriggerFocus?: FocusEventHandler<HTMLButtonElement>;
  onTriggerBlur?: FocusEventHandler<HTMLButtonElement>;
  className?: string;
  testId?: string;
  children?: ReactNode;
};

/**
 * 全站唯一 AI 过程时间线引擎（`TurnTimeline`）：
 * - Trigger 恒定 `height: 30px`，已完成回合默认收起，流式→完成 `0px` 高度跳动；
 * - 展开体走 `grid-template-rows: 0fr ⇄ 1fr`（`180ms ease-out`），配合 `1.5px` 连续左竖轨与轴线锚点；
 * - 内置 `useDrawnOnceOpened`（未展开零详情 DOM）与模块级展开态存储，并支持外部受控展开。
 */
export function TurnTimeline({
  turnKey,
  summary,
  ariaLabel,
  streaming = false,
  tone = "default",
  preview,
  meta,
  headerEnd,
  open: controlledOpen,
  onOpenChange,
  lazyBody = true,
  unmountWhenClosed = false,
  triggerTestId,
  bodyTestId,
  triggerClassName,
  bodyClassName,
  unanswered = false,
  onTriggerFocus,
  onTriggerBlur,
  className,
  testId = "turn-timeline",
  children,
}: TurnTimelineProps) {
  const [storedOpen, setStoredOpen] = useTimelineOpen(turnKey);
  const collapseId = useId();
  const isOpen = controlledOpen ?? storedOpen;
  const drawn = useDrawnOnceOpened(isOpen, turnKey);
  const shouldRenderBody = unmountWhenClosed
    ? isOpen
    : lazyBody
      ? drawn
      : true;

  const handleToggle = () => {
    const next = !isOpen;
    setStoredOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      className={cn("turn-timeline", className)}
      data-open={isOpen ? "true" : "false"}
      data-state={streaming ? "live" : "done"}
      data-streaming={streaming ? "true" : "false"}
      data-testid={testId}
      data-tone={tone !== "default" ? tone : undefined}
    >
      <div className="tl-header-row">
        <button
          aria-controls={collapseId}
          aria-expanded={isOpen}
          aria-label={ariaLabel}
          className={cn("tl-trigger", triggerClassName)}
          data-state={streaming ? "live" : "done"}
          data-surface="bare"
          data-testid={triggerTestId}
          data-unanswered={!streaming && unanswered ? "" : undefined}
          onBlur={onTriggerBlur}
          onClick={handleToggle}
          onFocus={onTriggerFocus}
          type="button"
        >
          <span aria-hidden="true" className="tl-status-dot" />
          <span className="tl-summary-label">{summary}</span>
          {preview ? (
            <span aria-hidden="true" className="tl-preview">
              {preview}
            </span>
          ) : null}
          {meta ? (
            <span aria-hidden={streaming || undefined} className="tl-meta">
              {meta}
            </span>
          ) : null}
          <IconChevronRight aria-hidden="true" className="tl-chevron" />
        </button>
        {headerEnd ? <div className="shrink-0">{headerEnd}</div> : null}
      </div>
      <div
        aria-hidden={!isOpen || undefined}
        className="tl-collapse"
        data-open={isOpen ? "true" : "false"}
        id={collapseId}
        inert={!isOpen || undefined}
      >
        <div className="tl-collapse-inner">
          {shouldRenderBody ? (
            <div
              className={cn("tl-body", bodyClassName)}
              data-testid={isOpen ? bodyTestId : undefined}
            >
              {children}
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}
