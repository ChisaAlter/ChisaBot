import {
  IconChecklist,
  IconDeviceDesktop,
  IconLayoutGrid,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconPlus,
  IconRefresh,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import {
  type AnimationEvent as ReactAnimationEvent,
  Component,
  type ErrorInfo,
  memo,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ToggleTip } from "@/components/layout/glass-topbar";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { lazyPart } from "@/components/ui/lazy-part";
import { useSegmentedKeys } from "@/components/ui/segmented";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetTitle,
} from "@/components/ui/sheet";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorCard } from "@/components/ui/skyglass";
import {
  useDeferWhileResizing,
  useExternalConnection,
  useTimeout,
  useWindowEvent,
} from "@/hooks";
import { useCurrentBotChat } from "@/lib/agents/bot-chat-context";
import { agentListQueryOptions } from "@/lib/agents/queries";
import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import { setBotUi } from "@/lib/chat/ui-memory";
import { matchesHotkey } from "@/lib/hotkeys/hotkeys";
import { KeptVisibleContext, useKeptVisible } from "@/lib/kept-visible";
import {
  lastHistoryEventWasPop,
  type OverlayCloseReason,
  overlayHistoryMode,
  useBackDismiss,
} from "@/lib/overlay-back";
import { usePanelBot } from "@/lib/panels/active-bot";
import {
  openPanelSheet,
  PANEL_RAIL_HOTKEY,
  PANEL_RAIL_HOTKEY_LABEL,
  panelSheetOpenSource,
  setPanelRailOpen,
  setPanelSheetOpen,
  showRailFor,
  togglePanelRail,
  usePanelRailOpen,
  usePanelSheetOpen,
  useWideForRail,
} from "@/lib/panels/rail-open";
import { closeRailSheet } from "@/lib/panels/rail-sheet-close";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";
import { usePresenceFlag } from "@/lib/presence-flag";
import { cn } from "@/lib/utils";
import { useLivePanels } from "./live-panels-query";
import {
  RailTasksActiveContext,
  RailTasksSummaryContext,
  useRailTasksSummary,
} from "./rail-tasks-summary";

const WIDTH_KEY = "chisabot-panel-rail-width";
const MIN_WIDTH = 320;
const MAX_WIDTH = 600;
const DEFAULT_WIDTH = 380;
/** 常驻栏两侧的内边距合计：卡片宽度 = 栏宽 − 它（拖动期两格一起写）。 */
const CARD_INSET = 24;
const PANEL_CARD_CLASS =
  "glass-card glass-rail-inner rail-card flex h-full min-h-0 flex-col";

export type PanelPreset = {
  label: string;
  prompt: string;
};

/** 右栏面板推荐预设（CB-094，DESIGN.md §114）：空态和栏头「＋」共用，支持按页轮换。 */
export const PANEL_PRESETS: readonly PanelPreset[] = [
  {
    label: "☀️ 今日晨报看板",
    prompt:
      "请帮我创建一个「今日晨报与待办概览」右侧实时面板，汇总天气、今日日程与待办事项",
  },
  {
    label: "📈 BTC 与黄金行情",
    prompt:
      "请帮我创建一个「比特币与黄金实时价格」右侧面板，每 15 分钟自动刷新",
  },
  {
    label: "🌤️ 天气与汇率",
    prompt: "请帮我创建一个「城市实时天气与主要汇率」右侧面板",
  },
  {
    label: "🖥️ 服务器状态监控",
    prompt: "请帮我创建一个「服务器 CPU / 内存 / 磁盘负载」右侧实时监控面板",
  },
  {
    label: "📰 科技热点速览",
    prompt:
      "请帮我创建一个「今日 AI 与科技头条」右侧面板，每小时自动刷新最新要闻",
  },
  {
    label: "📦 GitHub 仓库动态",
    prompt: "请帮我创建一个「GitHub 关注仓库最新提交与 Issue」右侧面板",
  },
  {
    label: "⏱️ 倒计时与纪念日",
    prompt: "请帮我创建一个「重要截止日与项目里程碑倒计时」右侧面板",
  },
  {
    label: "📬 邮件与日程摘要",
    prompt: "请帮我创建一个「今日未读重要邮件与接下来日程」右侧实时面板",
  },
  {
    label: "💹 美股与指数看板",
    prompt: "请帮我创建一个「纳斯达克、标普 500 与热门科技股行情」右侧面板",
  },
];

export function panelPresetBatch(
  batchIndex: number,
  pageSize = 3,
): PanelPreset[] {
  const total = PANEL_PRESETS.length;
  if (total === 0 || pageSize <= 0) return [];
  const batches = Math.ceil(total / pageSize);
  const normalized = ((batchIndex % batches) + batches) % batches;
  const start = normalized * pageSize;
  return PANEL_PRESETS.slice(start, start + pageSize);
}

function clampRailWidth(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, raw)));
}

function storedWidth() {
  const raw = Number(readStoredPreference(WIDTH_KEY));
  return clampRailWidth(raw) ?? DEFAULT_WIDTH;
}

/**
 * The right-hand column: the current Bot's live panels (and its computer). Resizable from its left
 * edge; the width is kept in localStorage.
 */
export function PanelRail({ className }: { className?: string }) {
  const [width, setWidth] = useState(storedWidth);
  const [dragging, setDragging] = useState(false);
  const open = usePanelRailOpen();
  const start = useRef<{ x: number; width: number } | null>(null);
  const railRef = useRef<HTMLElement | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  /** 拖动期真正生效的宽度：指针事件只改它和 DOM，不动 state（见下）。 */
  const liveWidth = useRef(width);

  /*
   * 拖动期不经过 React。面板栏里挂着实时面板、计算机卡和它们各自的轮询 / 查询，
   * 每帧 setWidth 会把整栏 reconciliation 一遍，正好和聊天列「重新换行 + 贴底」抢同一帧；而宽度真的
   * 要改的只有两格 inline style（栏 = width，卡 = width − 24）。这里直接写 DOM，松手才 setWidth +
   * 落盘：一次拖动从 ~60–120 次渲染降到 2 次（开始那一下的 dragging 覆盖层 + 松手）。
   *
   * 不会被 React 覆盖回去：state 在拖动期不变，React 按自己上一次渲染的值 diff inline style，不会重写。
   */
  const applyWidth = (next: number) => {
    liveWidth.current = next;
    if (railRef.current) railRef.current.style.width = `${next}px`;
    if (cardRef.current) cardRef.current.style.width = `${next - CARD_INSET}px`;
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    start.current = { x: event.clientX, width };
    liveWidth.current = width;
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    const next = Math.round(
      Math.min(
        MAX_WIDTH,
        Math.max(
          MIN_WIDTH,
          start.current.width + start.current.x - event.clientX,
        ),
      ),
    );
    if (next !== liveWidth.current) applyWidth(next);
  };
  /*
   * 右栏宽度和展开 / 收起按机器人记（DESIGN.md §88）：换了机器人，在绘制之前换成它上次的样子；
   * 没记过的机器人用全局最后一次的宽度。
   */
  const { botId: widthBot } = usePanelBot();
  const widthBotRef = useRef(widthBot);
  widthBotRef.current = widthBot;
  useLayoutEffect(() => {
    const remembered = showRailFor(widthBot);
    const next =
      (remembered !== undefined ? clampRailWidth(remembered) : null) ??
      storedWidth();
    liveWidth.current = next;
    setWidth(next);
  }, [widthBot]);
  const keepWidth = (w: number) => {
    writeStoredPreference(WIDTH_KEY, String(w));
    setBotUi(widthBotRef.current, { railWidth: w });
  };

  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    setDragging(false);
    // 拖动期只写了 DOM：到这里才把最终宽度交给 React + localStorage / 按机器人记的那份。
    const next = liveWidth.current;
    setWidth(next);
    keepWidth(next);
  };

  const wide = useWideForRail();
  const wideBodyReady = useDeferWhileResizing(wide);
  const sheetOpen = usePanelSheetOpen();
  const onScreen = useKeptVisible();

  // Ctrl+Alt+B（⌘⌥B）收起 / 展开面板卡。只在面板栏可见且宽度（≥1280px）足够时生效。
  useWindowEvent(
    "keydown",
    onScreen
      ? (event) => {
          if (!matchesHotkey(event, PANEL_RAIL_HOTKEY)) return;
          if (!window.matchMedia("(min-width: 1280px)").matches) return;
          event.preventDefault();
          togglePanelRail();
        }
      : null,
  );

  const railVisible = (wide ? open : sheetOpen) && onScreen;
  // 宽窗展开/收起改由单次布局落位 + 卡片纯 GPU 滑移完成（避免 260ms width/padding 逐帧挤压重排聊天区）。
  const [railMotion, setRailMotion] = useState<"idle" | "opening" | "closing">(
    "idle",
  );
  const [prevWideOpen, setPrevWideOpen] = useState({ wide, open });
  if (prevWideOpen.wide !== wide || prevWideOpen.open !== open) {
    const nextMotion: "idle" | "opening" | "closing" =
      prevWideOpen.wide && wide && prevWideOpen.open !== open
        ? open
          ? "opening"
          : "closing"
        : "idle";
    setPrevWideOpen({ wide, open });
    if (railMotion !== nextMotion) setRailMotion(nextMotion);
  }
  useTimeout(
    () => setRailMotion("idle"),
    railMotion === "opening" ? 260 : railMotion === "closing" ? 220 : null,
    `${railMotion}:${open}:${wide}`,
  );
  const handleCardAnimationEnd = useCallback(
    (event: ReactAnimationEvent<HTMLElement>) => {
      if (event.target !== event.currentTarget) return;
      if (
        event.animationName === "rail-card-enter" ||
        event.animationName === "rail-card-exit"
      ) {
        setRailMotion("idle");
      }
    },
    [],
  );
  // 窄窗口（< 1280px）且右栏可见时全程保持 body[data-has-narrow-rail]：以前绑在条件渲染的 .rail-tab.is-narrow 上，
  // 开关面板抽屉会反复卸载/重挂该属性，改写 [data-testid="chat-transcript"] 的 padding-right，
  // 抑制浏览器 overflow-anchor 并触发整列重折行与回跳下滑。精简模式或设置页（!onScreen）下移除，保持消息列居中对称。
  usePresenceFlag("has-narrow-rail", "body", !wide && onScreen);
  // 谁打开的抽屉：关掉后把焦点还给它。右边缘把手打开时它自己已被卸载，这里会是 null，回落到把手。
  const sheetOpener = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!sheetOpen || !onScreen || wide) return;
    const active = document.activeElement;
    sheetOpener.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
  }, [sheetOpen, onScreen, wide]);
  const sheetFinalFocus = useCallback(
    () => panelSheetFinalFocus(sheetOpener.current),
    [],
  );
  // 关掉抽屉后窗口又变宽：抽屉的状态不带过去。
  useExternalConnection(wide, () => {
    setPanelSheetOpen(false);
  });
  // 右栏整体藏起（精简模式 / 设置 / 管理）：清掉窄窗抽屉展开态，避免切回标准模式时旧抽屉幽灵弹出；
  // 不动计算机 watch 记忆。
  useExternalConnection(!onScreen, () => {
    setPanelSheetOpen(false);
  });

  /*
   * 右栏 = 「面板 | 计算机」两个标签（DESIGN.md §23）。计算机是否打开仍由聊天页的 `watch` 参数决定，
   * 这里只负责：它一打开就把右栏亮出来（宽窗口展开面板卡，窄窗口拉出抽屉）。收起只是把右栏藏起来，
   * 不动计算机——标签记忆（§88.2）和地址里的 `watch` 都留着，展开时还在「计算机」；和 Ctrl+Alt+B、
   * 缩窗口收抽屉、划手势关抽屉同一条规则。只有抽屉上的「返回」才算关掉计算机（rail-sheet-close）。
   */
  const chat = useCurrentBotChat();
  const computerOn = Boolean(chat?.canComputer && chat.computerOpen);
  /*
   * 窄屏抽屉的状态模型（CB-098 QA 第三轮）：
   *  - 抽屉只占一条历史记录（overlay-back 的标记）；抽屉里切标签一律 replace。
   *  - popstate 是唯一真相：返回 = 关抽屉 + 清掉计算机的记忆，这条路径不写地址、不压标记。
   *  - 只有带着 `watch=true` 新进入页面（深链接 / 刷新）才以 `restore` 打开抽屉（不压标记）。
   */
  const firstComputerRun = useRef(true);
  useExternalConnection(`${computerOn}:${wide}`, () => {
    const first = firstComputerRun.current;
    firstComputerRun.current = false;
    if (!onScreen || !computerOn) return;
    if (wide) {
      setPanelRailOpen(true);
      return;
    }
    // 返回把地址带回 `watch=true`：在离开，不是要看计算机，不拉抽屉。
    if (lastHistoryEventWasPop()) return;
    openPanelSheet(first && overlayHistoryMode() ? "restore" : "user");
  });
  const latestChat = useRef(chat);
  latestChat.current = chat;
  /*
   * 机器人刚建了一张面板（新 id、正在搭建）：右栏切到「面板」并亮出来，像 Hark 一样让人看着它搭起来。
   * 第一次加载时已有的卡片不算。
   */
  const railBotId = widthBot;
  // 只观察共享缓存以检测新建面板（轮询节奏统一由当前可见且停在「面板」标签的 PanelRailBody / LivePanelList 控制）。
  const live = useLivePanels(railBotId, { active: false });
  const seenPanels = useRef<{ bot?: string; ids: Set<string> } | null>(null);
  const liveItemsKey = live.data
    ? live.data.map((p) => `${p.id}:${p.status}`).join("\0")
    : null;
  useExternalConnection(
    liveItemsKey !== null && railBotId
      ? `${railBotId}\x01${wide}\x01${liveItemsKey}`
      : null,
    () => {
      const items = live.data;
      if (!items || !railBotId) return;
      const seen = seenPanels.current;
      if (!seen || seen.bot !== railBotId) {
        seenPanels.current = {
          bot: railBotId,
          ids: new Set(items.map((p) => p.id)),
        };
        return;
      }
      const fresh = items.filter((p) => !seen.ids.has(p.id));
      for (const p of items) seen.ids.add(p.id);
      if (!onScreen) return;
      if (!fresh.some((p) => p.status === "building")) return;
      const current = latestChat.current;
      if (current?.canComputer && current.computerOpen)
        current.toggleComputer();
      if (wide) setPanelRailOpen(true);
      else openPanelSheet("user");
    },
  );
  const closeComputer = useCallback(() => {
    const current = latestChat.current;
    if (current?.canComputer && current.computerOpen) current.toggleComputer();
  }, []);
  const collapseWide = useCallback(() => {
    setPanelRailOpen(false);
  }, []);
  const closeSheet = useCallback(
    // onCollapse 被直接绑到 onClick 上时拿到的是 MouseEvent——只有显式 "back" 才算返回关闭。
    (reason?: OverlayCloseReason) => {
      closeRailSheet(reason === "back" ? "back" : "user", {
        agentId: latestChat.current?.agentId,
        closeComputer,
        closeSheet: () => setPanelSheetOpen(false),
      });
    },
    [closeComputer],
  );
  // 返回键 / 浏览器返回先关面板抽屉（CB-098）；右栏被隐藏时不拦截返回栈。
  useBackDismiss(
    !wide && sheetOpen && onScreen,
    closeSheet,
    panelSheetOpenSource(),
  );
  // 抽屉和常驻栏用同一张卡片、同一个内容宽度；24px 是常驻栏左右的留边。
  const cardWidth = width - CARD_INSET;
  const panelBody = (
    <PanelRailErrorBoundary resetKey={railBotId ?? ""}>
      <PanelRailBody
        active={railVisible}
        controlsId={wide ? "chisabot-panel-rail" : "chisabot-panel-sheet"}
        drawer={!wide}
        onCollapse={wide ? collapseWide : closeSheet}
        showHotkey={wide}
        width={width}
      />
    </PanelRailErrorBoundary>
  );

  if (!wide) {
    // 窄窗口（< 1280px）：没有右侧栏的位置，面板改成右边缘把手 + 滑出的抽屉，未展开时显示入口。
    return (
      <>
        {sheetOpen ? null : (
          <PanelRailHandle
            className="rail-tab is-narrow"
            controlsId="chisabot-panel-sheet"
            label="打开面板"
            onOpen={() => openPanelSheet("user")}
          />
        )}
        <Sheet
          onOpenChange={(next) =>
            next ? openPanelSheet("user") : closeSheet("user")
          }
          open={sheetOpen && onScreen}
        >
          <SheetContent
            className={cn(PANEL_CARD_CLASS, "rail-sheet")}
            id="chisabot-panel-sheet"
            finalFocus={sheetFinalFocus}
            initialFocus={panelSheetInitialFocus}
            showCloseButton={false}
            side="right"
            style={{ width: cardWidth }}
          >
            <SheetTitle className="sr-only">
              {computerOn ? "计算机" : "自定义面板"}
            </SheetTitle>
            <SheetDescription className="sr-only">
              {"当前机器人的自定义面板和计算机"}
            </SheetDescription>
            {panelBody}
          </SheetContent>
        </Sheet>
      </>
    );
  }

  const keepLayoutBox = open || railMotion === "closing";

  return (
    <>
      {!open ? (
        <PanelRailHandle
          className="rail-tab hidden xl:flex"
          controlsId="chisabot-panel-rail"
          keys={PANEL_RAIL_HOTKEY_LABEL}
          label="展开面板"
          onOpen={() => setPanelRailOpen(true)}
        />
      ) : null}
      <aside
        aria-hidden={open ? undefined : true}
        aria-label={"自定义面板栏"}
        className={cn(
          "glass-rail relative hidden h-full min-h-0 shrink-0 flex-col pr-4 pb-4 pl-2 xl:flex",
          dragging && "select-none is-dragging",
          !open && "is-collapsed",
          className,
        )}
        data-rail-motion={railMotion !== "idle" ? railMotion : undefined}
        data-state={open ? "expanded" : "collapsed"}
        id="chisabot-panel-rail"
        inert={!open}
        ref={railRef}
        style={
          keepLayoutBox
            ? { width }
            : { width: 0, paddingLeft: 0, paddingRight: 0 }
        }
      >
        {/* biome-ignore lint/a11y/useSemanticElements: a draggable splitter has no native element. */}
        <div
          aria-label={"拖动调整面板栏宽度"}
          aria-orientation="vertical"
          aria-valuemax={MAX_WIDTH}
          aria-valuemin={MIN_WIDTH}
          aria-valuenow={width}
          className={cn("glass-rail-handle", dragging && "is-dragging")}
          onDoubleClick={() => {
            setWidth(DEFAULT_WIDTH);
            keepWidth(DEFAULT_WIDTH);
          }}
          onKeyDown={(event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            const next = Math.min(
              MAX_WIDTH,
              Math.max(
                MIN_WIDTH,
                width + (event.key === "ArrowLeft" ? 20 : -20),
              ),
            );
            setWidth(next);
            keepWidth(next);
          }}
          onPointerCancel={onPointerUp}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          role="separator"
          tabIndex={0}
        />
        {dragging ? (
          <div className="fixed inset-0 z-40 cursor-col-resize" />
        ) : null}
        {/* DESIGN-v4：面板栏是一张独立的玻璃卡；标题和收起在卡片自己的头部里。 */}
        <section
          className={PANEL_CARD_CLASS}
          data-surface="panel"
          onAnimationEnd={handleCardAnimationEnd}
          ref={cardRef}
          style={{ width: cardWidth }}
        >
          {wideBodyReady ? panelBody : null}
        </section>
      </aside>
    </>
  );
}

/**
 * 面板卡收起后留在右边缘的小把手（宽屏常驻把手与窄屏抽屉把手共用）：
 * 仅在收起时挂载，且仅被动读取缓存角标，绝不在折叠态或隐藏态启动后台轮询。
 */
function PanelRailHandle({
  controlsId,
  keys,
  label,
  className,
  onOpen,
}: {
  controlsId: string;
  keys?: string;
  label: string;
  className: string;
  onOpen: () => void;
}) {
  const summary = useRailTasksSummary(false);
  const count = summary.badgeCount;
  const tone = summary.approvalCount > 0 ? "warning" : "info";
  return (
    <ToggleTip keys={keys} label={label} side="left">
      <button
        aria-controls={controlsId}
        aria-expanded={false}
        aria-label={label}
        className={className}
        data-surface="control"
        onClick={onOpen}
        type="button"
      >
        <IconLayoutSidebarRightExpand className="size-4" />
        <span className="rail-tab-t">{"面板"}</span>
        {count > 0 ? (
          <span
            aria-label={`${count} 项待处理`}
            className="rail-tabs-count rail-handle-count"
            data-tone={tone}
            role="img"
          >
            {count > 99 ? "99+" : count}
          </span>
        ) : null}
      </button>
    </ToggleTip>
  );
}

type PanelRailErrorBoundaryState = { hasError: boolean };

/** 局部隔离右栏面板/任务/计算机渲染异常，避免单个卡片数据结构问题拖垮整页外壳。 */
class PanelRailErrorBoundary extends Component<
  { children: ReactNode; resetKey?: string },
  PanelRailErrorBoundaryState
> {
  override state: PanelRailErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): PanelRailErrorBoundaryState {
    return { hasError: true };
  }

  override componentDidUpdate(prevProps: { resetKey?: string }) {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    const stackSummary = (info.componentStack ?? "")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 4)
      .join(" > ");
    console.error("[PanelRailErrorBoundary]", {
      name: error.name || "Error",
      message: error.message.slice(0, 200),
      componentStack: stackSummary,
    });
  }

  override render() {
    if (this.state.hasError) {
      return (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
          data-testid="rail-error-fallback"
          role="alert"
        >
          <p className="text-[13px] text-[var(--ink-2)]">
            {"右栏暂时无法显示"}
          </p>
          <button
            className="rounded-full border border-border/60 bg-background/70 px-3 py-1.5 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
            onClick={() => this.setState({ hasError: false })}
            type="button"
          >
            {"重试"}
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

const PanelRailBody = memo(function PanelRailBody({
  active,
  onCollapse,
  controlsId,
  showHotkey,
  width,
  drawer,
}: {
  /** 右栏当前处于可见展开态（折叠、抽屉关闭或隐藏在设置页后为 false，暂停后台轮询）。 */
  active: boolean;
  onCollapse: () => void;
  controlsId: string;
  showHotkey: boolean;
  /** 右栏实测宽度（栏宽，不是卡片内容宽）：看板据此决定能不能并排。 */
  width: number;
  /** 窄窗口抽屉：面板看板永远单列。 */
  drawer: boolean;
}) {
  const { botId } = usePanelBot();
  // CB-100c：机器人名单还在加载时不说「还没有可用的机器人」（首屏会闪一下这句假话）。
  const rosterPending = useQuery(agentListQueryOptions()).isPending;
  const chat = useCurrentBotChat();
  const canComputer = Boolean(chat?.canComputer);
  const [innerTab, setInnerTab] = useState<"panels" | "tasks">(() =>
    readStoredPreference("chisabot-panel-rail-subtab") === "tasks"
      ? "tasks"
      : "panels",
  );
  const tab: RailTab =
    canComputer && chat?.computerOpen ? "computer" : innerTab;
  const tasksSummary = useRailTasksSummary(active);
  const liveList = useLivePanels(botId, {
    active: active && tab === "panels",
  });
  // 没有面板时不加载卡片渲染（json-render、图表……，按需块）；一旦有过就一直挂着，
  // 删掉最后一张后「撤销」还要靠 LivePanelList 里的 mutation。
  const hasLive = (liveList.data?.length ?? 0) > 0;
  const [liveMounted, setLiveMounted] = useState(hasLive);
  if (hasLive && !liveMounted) setLiveMounted(true);
  // 「任务」卡片连同其 43 KB 样式表与详情弹窗仅在打开任务标签时按需加载，避免拖重全站首屏外壳。
  const [tasksMounted, setTasksMounted] = useState(tab === "tasks");
  if (tab === "tasks" && !tasksMounted) setTasksMounted(true);

  /*
   * 右栏顶部选项卡：「面板 | 任务 | 计算机（按需）」。
   * - 「面板」只放自定义实时面板（live_panels，DESIGN.md §29/§43）；
   * - 「任务」放任务中心与工作流的实时进度及待确认审批；
   * - 「计算机」放远程桌面与操作流。
   */
  return (
    <>
      <header className="rail-head">
        <RailSwitch
          canComputer={canComputer && Boolean(chat)}
          needsYou={Boolean(chat?.needsYou) && tab !== "computer"}
          onChange={(next) => {
            if (next === "computer") {
              if (canComputer && chat && !chat.computerOpen) {
                chat.toggleComputer();
              }
              return;
            }
            setInnerTab(next);
            writeStoredPreference("chisabot-panel-rail-subtab", next);
            if (canComputer && chat?.computerOpen) {
              chat.toggleComputer();
            }
          }}
          tab={tab}
          tasksCount={tasksSummary.badgeCount}
          tasksCountTone={tasksSummary.approvalCount > 0 ? "warning" : "info"}
          tasksNeedsYou={tasksSummary.approvalCount > 0 && tab !== "tasks"}
        />
        <div className="rail-head-actions">
          {tab === "panels" && botId ? (
            <RailAddPanelMenu
              drawer={drawer}
              onCloseDrawer={drawer ? onCollapse : undefined}
            />
          ) : null}
          <span aria-hidden className="rail-head-div" />
          <ToggleTip
            keys={showHotkey ? PANEL_RAIL_HOTKEY_LABEL : undefined}
            label={drawer ? "关闭面板" : "收起右栏"}
            side="bottom"
          >
            <button
              aria-controls={controlsId}
              aria-expanded={true}
              aria-label={drawer ? "关闭面板" : "收起右栏"}
              className="rail-head-icon"
              data-testid={drawer ? "panel-sheet-close" : "panel-rail-close"}
              onClick={onCollapse}
              type="button"
            >
              <IconLayoutSidebarRightCollapse className="size-[18px]" />
            </button>
          </ToggleTip>
        </div>
      </header>

      <div
        aria-hidden={tab !== "panels" || undefined}
        className="rail-pane flex min-h-0 flex-1 flex-col gap-[10px]"
        data-active={tab === "panels"}
        hidden={tab !== "panels"}
      >
        <div className="glass-rail-scroll relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          {!botId ? (
            <RailNote>
              {rosterPending ? "正在加载机器人…" : "还没有可用的机器人。"}
            </RailNote>
          ) : liveList.isPending && !liveMounted && !hasLive ? (
            <div
              aria-busy="true"
              className="flex flex-col gap-3 p-1"
              data-testid="rail-panels-skeleton"
              role="status"
            >
              <Skeleton className="h-28 w-full rounded-2xl" />
              <Skeleton className="h-20 w-full rounded-2xl" />
            </div>
          ) : liveList.isError && !liveMounted && !hasLive ? (
            <ErrorCard
              action={
                <Button
                  className="mt-2"
                  data-testid="rail-panels-retry"
                  disabled={liveList.isFetching}
                  onClick={() => void liveList.refetch()}
                  size="sm"
                  type="button"
                  variant="outline"
                >
                  {liveList.isFetching ? "重试中…" : "重试"}
                </Button>
              }
              className="m-1"
              description={"刷新一下再试；不会影响聊天和已有对话。"}
              detail={
                liveList.error instanceof Error
                  ? liveList.error.message
                  : undefined
              }
              title={"面板暂时无法加载"}
            />
          ) : (
            <>
              {liveMounted || hasLive ? (
                <LivePanelList
                  active={active && tab === "panels"}
                  botId={botId}
                  drawer={drawer}
                  width={width}
                />
              ) : null}
              {liveList.isSuccess && (liveList.data?.length ?? 0) === 0 ? (
                <div className="rail-empty flex flex-col items-center gap-3">
                  <span aria-hidden className="rail-empty-emblem">
                    <IconLayoutGrid className="size-5" stroke={1.65} />
                  </span>
                  <div className="rail-empty-title">{"实时工作台空闲中"}</div>
                  <p className="rail-empty-desc">
                    {
                      "在对话里说一句，比如「帮我做一个比特币价格面板」，机器人会做好放在这里并按时刷新。"
                    }
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5">
                    {panelPresetBatch(0).map((preset) => (
                      <button
                        className="rail-empty-preset ch-press"
                        data-testid={`rail-empty-preset-${preset.label.slice(0, 2)}`}
                        key={preset.label}
                        onClick={() => {
                          dispatchComposerPrefill(preset.prompt);
                          if (drawer) onCollapse();
                        }}
                        type="button"
                      >
                        {preset.label}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </>
          )}
        </div>
      </div>

      <div
        aria-hidden={tab !== "tasks" || undefined}
        className="rail-pane flex min-h-0 flex-1 flex-col gap-[10px]"
        data-active={tab === "tasks"}
        hidden={tab !== "tasks"}
      >
        <div className="glass-rail-scroll relative flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
          <RailTasksActiveContext.Provider value={active && tab === "tasks"}>
            <RailTasksSummaryContext.Provider value={tasksSummary}>
              {tasksMounted ? <TasksRailCard /> : null}
            </RailTasksSummaryContext.Provider>
          </RailTasksActiveContext.Provider>
        </div>
      </div>

      {canComputer && chat ? (
        <RailComputerPane
          active={active && tab === "computer"}
          agentId={chat.agentId}
          fallbackName={chat.fallbackName}
        />
      ) : null}
    </>
  );
});

/** 抽屉顶栏里能拿 Tab 焦点的控件（按 DOM 顺序取第一个）。 */
export const PANEL_SHEET_HEAD_FOCUSABLE =
  '.rail-head :is(button:not(:disabled), a[href], [tabindex]):not([tabindex^="-"]):not([hidden])';

/**
 * 面板抽屉打开时把焦点给谁（P2-2，FIX-PLAN §3 4e）。
 *
 * 和 Base UI 默认（`createDefaultInitialFocus`：触屏给抽屉本身，其余给第一个可 Tab 的元素）落点相同，
 * 但默认实现要把整只抽屉里每个候选元素都 getComputedStyle 一遍判断可见性，抽屉刚挂上时这是一次
 * 90–300ms 的强制样式重算（4x 降速）。抽屉里第一个可 Tab 的元素永远在顶栏（分段切换 / 新建 / 关闭），
 * 顶栏始终可见，所以直接按 DOM 顺序取；万一取不到再交回默认逻辑。
 */
export function panelSheetInitialFocus(
  openType: string,
): HTMLElement | boolean | null {
  const sheet = document.getElementById("chisabot-panel-sheet");
  if (openType === "touch") return sheet;
  return sheet?.querySelector<HTMLElement>(PANEL_SHEET_HEAD_FOCUSABLE) ?? true;
}

/**
 * 面板抽屉关闭后焦点落到哪里。打开时抽屉把右边缘的「打开面板」把手卸载了，Base UI 默认想还给的
 * 触发元素已经不在文档里，焦点就掉到 BODY。这里：打开者还在、且不在抽屉里 → 还给它；
 * 否则还给关闭后重新挂上的把手；都没有再交回 Base UI 默认逻辑。
 */
export function panelSheetFinalFocus(
  opener: HTMLElement | null,
): HTMLElement | boolean {
  if (opener?.isConnected && !opener.closest("#chisabot-panel-sheet")) {
    return opener;
  }
  return (
    document.querySelector<HTMLElement>(
      'button[aria-controls="chisabot-panel-sheet"]',
    ) ?? true
  );
}

type RailTab = "panels" | "tasks" | "computer";

/** 右栏顶部的「面板 | 任务 | 计算机」分段切换（sg-segmented，与设置页同一套）。 */
function RailSwitch({
  tab,
  canComputer,
  onChange,
  needsYou,
  tasksNeedsYou,
  tasksCount,
  tasksCountTone = "warning",
}: {
  tab: RailTab;
  canComputer: boolean;
  onChange: (tab: RailTab) => void;
  needsYou: boolean;
  tasksNeedsYou?: boolean;
  tasksCount?: number;
  tasksCountTone?: "warning" | "info";
}) {
  const values: readonly RailTab[] = canComputer
    ? ["panels", "tasks", "computer"]
    : ["panels", "tasks"];
  // 键盘约定走共用的 `useSegmentedKeys`（2026-10-20）：以前这里手写了一份，方向键换了项但焦点留在原处。
  const keys = useSegmentedKeys<RailTab>({
    value: tab,
    values,
    onChange,
  });
  const item = (
    value: RailTab,
    label: string,
    icon: React.ReactNode,
    dot?: boolean,
    count?: number,
    countTone: "warning" | "info" = "warning",
  ) => (
    // biome-ignore lint/a11y/useSemanticElements: 自绘 ARIA 控件（分段 / 分组 / 列表），样式与 roving-tabindex 键盘约定见 ui/segmented.tsx，原生元素换不了
    <button
      aria-checked={tab === value}
      className="sg-segmented-item rail-tabs-item"
      data-testid={`rail-tab-${value}`}
      onClick={() => onChange(value)}
      role="radio"
      tabIndex={keys.itemTabIndex(value)}
      type="button"
    >
      {icon}
      {label}
      {count !== undefined && count > 0 ? (
        <span
          aria-label={`${count} 项待处理`}
          className="rail-tabs-count"
          data-tone={countTone}
          role="img"
        >
          {count > 99 ? "99+" : count}
        </span>
      ) : dot ? (
        <span aria-label={"需要你"} className="rail-tabs-dot" role="img" />
      ) : null}
    </button>
  );
  return (
    <div
      aria-label={"右栏内容"}
      className="sg-segmented rail-tabs"
      data-count={values.length}
      data-surface="inset"
      data-tab={tab}
      {...keys.groupProps}
      ref={keys.groupRef}
      role="radiogroup"
    >
      <span aria-hidden className="rail-tabs-thumb" />
      {item("panels", "面板", <IconLayoutGrid className="size-[15px]" />)}
      {item(
        "tasks",
        "任务",
        <IconChecklist className="size-[15px]" />,
        tasksNeedsYou,
        tab === "tasks" ? undefined : tasksCount,
        tasksCountTone,
      )}
      {canComputer
        ? item(
            "computer",
            "计算机",
            <IconDeviceDesktop className="size-[15px]" />,
            needsYou,
          )
        : null}
    </div>
  );
}

/**
 * 「计算机」标签的内容。第一次切过来才挂载，之后切回「面板」只是隐藏、不卸载：接管状态、
 * 展开的大屏、活动列表都还在；隐藏时画面不可见，截图轮询会自己停（useElementVisible）。
 * 换了机器人就换一份。
 */
function RailComputerPane({
  active,
  agentId,
  fallbackName,
}: {
  active: boolean;
  agentId: string;
  fallbackName?: string;
}) {
  const agents = useQuery(agentListQueryOptions());
  const name = agents.data?.find((a) => a.id === agentId)?.name ?? fallbackName;
  const [mountedFor, setMountedFor] = useState<string | null>(
    active ? agentId : null,
  );
  if (active && mountedFor !== agentId) setMountedFor(agentId);
  if (mountedFor !== agentId) return null;
  return (
    <div
      aria-hidden={!active || undefined}
      className="rail-pane glass-rail-scroll flex min-h-0 flex-1 flex-col overflow-y-auto"
      data-active={active}
      hidden={!active}
    >
      <KeptVisibleContext.Provider value={active}>
        <ComputerViewPanel agentId={agentId} name={name} variant="rail" />
      </KeptVisibleContext.Provider>
    </div>
  );
}

/**
 * 电脑面板（远程桌面、VNC、预览……）只在打开电脑页时才用到，按需加载，别压在每个页面的首屏外壳里
 * （DESIGN.md §41.5）。
 */
const ComputerViewPanel = lazyPart<{
  agentId: string;
  name?: string;
  variant?: "pane" | "rail";
}>(
  () =>
    import("@/components/computer/computer-panel").then(
      (m) => m.ComputerViewPanel,
    ),
  <Skeleton className="h-40 w-full" />,
);

/** 实时面板卡片（json-render 渲染、图表、菜单）同理：数据在 live-panels-query 里先取，卡片按需加载。 */
const LivePanelList = lazyPart<{
  active?: boolean;
  botId: string;
  width?: number;
  drawer?: boolean;
}>(
  () => import("./live-panels").then((m) => m.LivePanelList),
  <Skeleton className="h-24 w-full" />,
);

/** 右栏「任务」卡及其 43 KB 样式表：角标由 rail-tasks-summary 轻量查询驱动，卡片本体打开「任务」标签时再下载。 */
const TasksRailCard = lazyPart(
  () => import("./tasks-rail-card").then((m) => m.TasksRailCard),
  <Skeleton className="h-28 w-full rounded-2xl" />,
);

function RailNote({ children }: { children: React.ReactNode }) {
  return (
    <p
      className="glass-card p-4 text-muted-foreground text-sm"
      data-surface="inset"
    >
      {children}
    </p>
  );
}

/**
 * 右栏头部的「＋」新建面板入口（CB-094，DESIGN.md §114）：
 * 已有面板以后也能随时挑一个预设填进聊天输入框（chisabot-prefill，不自动发送），点「换一批」轮换预设。
 */
function RailAddPanelMenu({
  drawer,
  onCloseDrawer,
}: {
  drawer: boolean;
  onCloseDrawer?: () => void;
}) {
  const [batch, setBatch] = useState(0);
  const presets = panelPresetBatch(batch);
  const prefill = (prompt: string) => {
    dispatchComposerPrefill(prompt);
    if (drawer && onCloseDrawer) onCloseDrawer();
  };
  return (
    <DropdownMenu>
      <ToggleTip label={"新建面板"} side="bottom">
        <DropdownMenuTrigger
          render={
            <button
              aria-label={"新建面板"}
              className="rail-head-icon ch-content-enter"
              data-testid="rail-add-panel-btn"
              type="button"
            />
          }
        >
          <IconPlus className="size-[18px]" />
        </DropdownMenuTrigger>
      </ToggleTip>
      <DropdownMenuContent align="end" className="glass-pop w-[256px] p-1.5">
        <div className="flex items-center justify-between px-2.5 py-1 text-xs text-muted-foreground">
          <span>{"新建右侧面板（填入输入框）"}</span>
          <button
            aria-label={"换一批预设"}
            className="ch-press inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground/80 transition-colors duration-100 hover:bg-muted"
            data-testid="rail-preset-shuffle"
            onClick={(event) => {
              event.preventDefault();
              event.stopPropagation();
              setBatch((n) => n + 1);
            }}
            type="button"
          >
            <IconRefresh className="size-3" />
            {"换一批"}
          </button>
        </div>
        <DropdownMenuSeparator className="glass-sep" />
        <div className="ch-view-enter" key={batch}>
          {presets.map((preset) => (
            <DropdownMenuItem
              className="glass-mi"
              data-testid={`rail-add-preset-${preset.label.slice(0, 2)}`}
              key={preset.label}
              onClick={() => prefill(preset.prompt)}
            >
              <span className="min-w-0 flex-1 truncate">{preset.label}</span>
            </DropdownMenuItem>
          ))}
        </div>
        <DropdownMenuSeparator className="glass-sep" />
        <DropdownMenuItem
          className="glass-mi text-muted-foreground"
          data-testid="rail-add-custom"
          onClick={() => prefill("请帮我创建一个右侧实时面板：")}
        >
          <span className="min-w-0 flex-1 truncate">{"✍️ 自定义面板要求…"}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
