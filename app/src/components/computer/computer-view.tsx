import {
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconDeviceDesktop,
  IconEye,
  IconLock,
  IconPlayerStopFilled,
  IconSparkles,
  IconWorld,
  IconX,
} from "@tabler/icons-react";
import { motion } from "motion/react";
import {
  type CSSProperties,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/components/ui/status-badge";
import {
  useExternalConnection,
  useModalFocusContainment,
  useTimeout,
  useWindowEvent,
} from "@/hooks";
import { syncStartLinks } from "@/lib/browser-bookmarks";
import { dispatchComposerPrefill } from "@/lib/chat/quote-event";
import {
  browserPresenceCardLabel,
  browserPresenceFootLabel,
  browserPresenceKind,
} from "@/lib/computers/browser-presence";
import { CONTROL_UNREACHABLE_ZH, supplySecret } from "@/lib/computers/control";
import {
  describeDemonstrationAction,
  type RecordedDemonstrationAction,
  type StopDemonstrationResult,
  startDemonstration,
  stopDemonstration,
} from "@/lib/computers/demonstration";
import {
  readPageFrame,
  readScreenshot,
  registerLiveCastLocal,
  registerScreenshotPoller,
  SCREEN_LIVE_CAST_ZH,
  SCREEN_USER_CONTROL_ZH,
  type Screenshot,
  setComputerControlBlock,
} from "@/lib/computers/screen";
import {
  applyScreenshotPollResult,
  nextScreenshotPollDelay,
  screenshotPollBlocked,
} from "@/lib/computers/screenshot-poll";
import { humanTab, useBrowserTabs } from "@/lib/computers/tabs";
import { useComputerControl } from "@/lib/computers/use-control";
import { useComputerStatus } from "@/lib/computers/use-status";
import {
  DURATION_MS,
  EASE_IN,
  EASE_OUT,
  prefersReducedMotion,
  usePresenceMount,
} from "@/lib/motion";
import { presenceRef } from "@/lib/presence-flag";
import { ChannelAvatar } from "../channels/avatar";
import { BookmarkStar, BookmarksBar } from "./bookmarks-bar";
import { TabStrip } from "./browser-tabs";
import { ComputerControlButton } from "./computer-controls";
import { LiveScreen, type LiveScreenController } from "./live-screen";
import { useElementVisible, usePageVisible } from "./preview-visibility";
import { useTakeoverFit } from "./takeover-fit";

/** Explicit blank-browser URLs use placeholder artwork; missing URL fields are treated as real pages. */
function isBlankBrowser(shot: Screenshot): boolean {
  if (shot.url === undefined) return false;
  // 服务端在空白页上画了起始页：那就是一张有内容的画面，直接显示，不再盖「浏览器空闲」卡片。
  if (shot.startPage) return false;
  const url = shot.url.trim();
  return url === "" || url === "about:blank";
}

/** The part of a URL worth putting on screen; the whole thing is rarely readable at this size. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/**
 * What each finished turn opened, and the frame it ended on, kept outside any component.
 *
 * MODULE SCOPE, BECAUSE THE TILE DOES NOT SURVIVE. A transcript re-renders freely and remounts the
 * tiles in it, and anything held in component state goes with it: the fresh mount has no page yet,
 * behaves for one render like a live turn, and reaches for the live screen. Keyed on the tool call,
 * which is the identity of the turn rather than of the component drawing it.
 *
 * Bounded, because a long conversation is a lot of screenshots. Oldest out first, and a turn whose
 * frame has been dropped falls back to naming its page.
 */
type RememberedTurn = {
  page?: { url?: string; title?: string };
  frame?: { base64: string; url: string };
  /** Whether the server has already been asked, so a turn with no frame is not asked again. */
  asked?: boolean;
};
const REMEMBERED_TURNS = new Map<string, RememberedTurn>();
const MAX_REMEMBERED_TURNS = 40;

function rememberTurn(toolCallId: string, patch: RememberedTurn): void {
  const existing = REMEMBERED_TURNS.get(toolCallId) ?? {};
  /*
   * A FRAME IS WRITTEN ONCE, which is what the server's own insert says and what this has to agree
   * with. Letting a later write win is exactly what went wrong: the tile restored the right frame and
   * then replaced it, one render later, with a screenshot of whatever the Bot had open by then.
   */
  const merged: RememberedTurn = { ...existing, ...patch };
  if (existing.frame) merged.frame = existing.frame;
  REMEMBERED_TURNS.delete(toolCallId);
  REMEMBERED_TURNS.set(toolCallId, merged);
  while (REMEMBERED_TURNS.size > MAX_REMEMBERED_TURNS) {
    const oldest = REMEMBERED_TURNS.keys().next().value;
    if (oldest === undefined) break;
    REMEMBERED_TURNS.delete(oldest);
  }
}

/** Default browser viewport ratio, reserved before the first screenshot arrives. */
const DEFAULT_ASPECT_RATIO = 1280 / 800;

/** Minimum readable inline screen size. */
const DEFAULT_MIN_WIDTH = 320;
const DEFAULT_MIN_HEIGHT = 200;

/** Preload without failing the poll loop when a frame cannot be decoded early. */
async function preloadFrame(base64: string): Promise<void> {
  try {
    const image = new Image();
    image.src = `data:image/png;base64,${base64}`;
    await image.decode();
  } catch {
    // Let the visible image element handle decode failures.
  }
}

/** Identical frames in a row that mean the page has stopped changing. */
const SETTLED_FRAMES = 3;

/** Hard cap for post-action polling on pages that never settle. */
const SETTLE_TIMEOUT_MS = 30_000;

/** Short confirmation window after a secret is sent to the page. */
const SECRET_CONFIRM_MS = 6_000;

/**
 * What the frame says when there is no picture in it.
 *
 * Shared by the card and the full-size view because it is the same fact at either size, and because
 * the full-size view is now reachable with nothing to draw: the wheel lives down there, so a person
 * whose Bot is looking at a blank browser — or whose screen cannot be read at all — has to be able
 * to open it and be told why it is empty, rather than find a disabled frame and no way in.
 */
function NothingToSee({
  problem,
  blankBrowser,
  settled,
  page,
  onRetry,
  castingElsewhere = false,
  takenOver = false,
}: {
  problem: string | null;
  blankBrowser: boolean;
  /** Whether this is a turn that has finished, rather than the browser as it is now. */
  settled?: boolean;
  /** The page that turn opened, named when there is no picture of it. */
  page?: { url?: string; title?: string } | undefined;
  /** 截图失败时手动再拉一帧（轮询也会继续；这是给人不想干等的按钮）。 */
  onRetry?: (() => void) | undefined;
  /**
   * The big screen is open somewhere (this window or another one), so the card's screenshot is
   * yielding to the live cast. That is not a failure: no warning icon, no Retry, and the words say
   * what is actually happening. Before this, the card showed the same ⚠️「暂时看不到屏幕」 as a real
   * outage, which is what made a working computer look broken (2026-10-22).
   */
  castingElsewhere?: boolean;
  /** CB-103：让路是因为有人接管着；文案换成「接管中」。 */
  takenOver?: boolean;
}) {
  return (
    <span className="computer-idle absolute inset-0 flex flex-col items-center justify-center gap-1 p-4 text-center text-muted-foreground text-sm">
      {settled ? (
        <>
          {/*
            What this turn had open, named rather than drawn.

            The picture is gone: nothing stored it, and fetching one now would show a different page.
            Naming the page is the honest version of the same sentence, and it stays true however
            many times the Bot has browsed since.

            GATED ON THE TURN BEING OVER, not on whether a live frame happens to be in hand. A tile
            that was live a moment ago keeps its last screenshot in state after it settles, and this
            used to check for that: with one held and no frame stored, it fell through to "Waiting
            for the assistant's screen…" and waited there for ever, because the poll that would have
            ended the wait stops the moment a turn settles.
          */}
          {page?.url ? (
            <>
              <span className="font-medium">{page.title || "一个页面"}</span>
              <span className="break-all">{hostOf(page.url)}</span>
              <span>{"在此轮次中打开。屏幕已在此之后移动。"}</span>
            </>
          ) : (
            /*
             * A turn that ended without getting anywhere: refused by a boundary, stopped, or failed.
             * Saying "opened during this turn" here would describe something that did not happen.
             */
            <span>{"此轮次未打开页面。"}</span>
          )}
        </>
      ) : castingElsewhere ? (
        <>
          <IconDeviceDesktop className="computer-idle-ic" />
          <span className="computer-idle-t">
            {takenOver ? "接管中" : "大屏正在直播"}
          </span>
          <span className="computer-idle-s">
            {takenOver
              ? SCREEN_USER_CONTROL_ZH
              : "同一块屏幕正在大屏里实时显示；关掉大屏后，这里会自动接回画面。"}
          </span>
        </>
      ) : problem ? (
        <>
          <IconAlertTriangle className="computer-idle-ic is-warn" />
          <span className="computer-idle-t">{"暂时看不到屏幕"}</span>
          <span className="computer-idle-s">{problem}</span>
          {onRetry ? (
            <button
              type="button"
              className="lg-btn sm lg-surface mt-2"
              data-surface="elevated"
              onClick={(event) => {
                event.stopPropagation();
                onRetry();
              }}
            >
              {"重试"}
            </button>
          ) : null}
        </>
      ) : blankBrowser ? (
        /*
         * 空白浏览器是常态（每次服务更新后浏览器都会重开），以前这里只有一行灰字压在深色底上，
         * 看起来就是「黑屏」。现在明确说这是「空闲」，并告诉人接管后可以自己打开网址。
         */
        <>
          <IconWorld className="computer-idle-ic" />
          <span className="computer-idle-t">{"浏览器空闲"}</span>
          <span className="computer-idle-s">
            {"机器人还没有打开网页。接管后可以在地址栏输入网址。"}
          </span>
        </>
      ) : (
        <span className="computer-idle-s">{"正在等待助手的屏幕…"}</span>
      )}
    </span>
  );
}

type Props = {
  /** Which computer to watch. One shared computer unless each Bot has been given its own. */
  computerId: string;
  /** Off by default so idle Bot screens do not poll indefinitely. */
  active?: boolean;
  intervalMs?: number;
  /** Width divided by height. Overridable for a Bot whose computer is not the default shape. */
  aspectRatio?: number;
  minWidth?: number;
  minHeight?: number;
  /** Whose screen this is, drawn as a small badge over the frame. Absent, no badge is drawn. */
  name?: string;
  /**
   * The page this turn left the browser on, for a turn that has finished.
   *
   * A conversation is a record, and a record must not change its mind. Without this, reopening a
   * conversation made every past turn fetch the screen as it is now, so an answer about Hacker News
   * from an hour ago sat under a picture of whatever the Bot has open today. The frame was live, the
   * caption was not, and the turn read as though it had browsed somewhere it never went.
   */
  page?: { url?: string; title?: string };
  /**
   * Whether the turn this tile belongs to has ended.
   *
   * SEPARATE FROM HAVING A PAGE. A navigation that was refused, failed or stopped ends without one,
   * and a tile that decided history by "do I have a page" left exactly those turns polling the live
   * screen for ever, under an answer that had nothing to do with what was on it.
   */
  finished?: boolean;
  /**
   * The tool call this tile belongs to, which is what a kept frame is filed under.
   *
   * Without it the tile can still name the page; with it, it can show the page. Optional because the
   * side panel is not a turn and has nothing to remember.
   */
  toolCallId?: string;
  /** 右栏「计算机」：画面上面显示一条标签（DESIGN §95）。对话里的小卡片不显示。 */
  browserChrome?: boolean;
  /** CB-101：预览因为大屏直播让路时告诉外面，右栏状态行据此说清楚。 */
  onLiveCastChange?: (casting: boolean) => void;
};

export function ComputerView({
  computerId,
  active = true,
  intervalMs = 1000,
  aspectRatio = DEFAULT_ASPECT_RATIO,
  minWidth = DEFAULT_MIN_WIDTH,
  minHeight = DEFAULT_MIN_HEIGHT,
  name,
  page,
  finished,
  toolCallId,
  browserChrome = false,
  onLiveCastChange,
}: Props) {
  const [shot, setShot] = useState<Screenshot | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  /** The card's screenshot is yielding to a live cast (this window's big screen or another window's). */
  const [castingElsewhere, setCastingElsewhere] = useState(false);
  useExternalConnection(`cast:${castingElsewhere}`, () => {
    onLiveCastChange?.(castingElsewhere);
  });
  const [expanded, setExpanded] = useState(false);
  const [streamProblem, setStreamProblem] = useState<string | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  /**
   * A finished turn is history, and history is not polled.
   *
   * While a turn runs, the frames are that turn's own and freeze where it left them, which is right.
   * Reopening the conversation later is the case this guards: the component mounts with no frame,
   * and fetching one would put today's page under yesterday's answer. It shows the page that turn
   * actually left open instead, which is the thing being remembered.
   *
   * `page` is what marks a turn as settled history rather than one still going, so a caller that
   * knows nothing about the page keeps the old behaviour and nothing regresses.
   *
   * DELIBERATELY NOT "AND WE HAVE NO FRAME YET". That is what this said first, and it undid itself:
   * restoring the kept frame set the frame, which made the turn stop counting as history, which
   * restarted the polling this exists to prevent, which replaced the restored picture with the live
   * one. The turn being over is the fact; whether a picture has arrived yet is not.
   */
  if (toolCallId && page?.url) rememberTurn(toolCallId, { page });
  const knownPage =
    page?.url !== undefined
      ? page
      : toolCallId
        ? REMEMBERED_TURNS.get(toolCallId)?.page
        : undefined;
  const keptFrame = toolCallId
    ? (REMEMBERED_TURNS.get(toolCallId)?.frame ?? null)
    : null;
  /** Bumped when a frame arrives, because the store it lands in is not React state. */
  const [, setFrameArrived] = useState(0);

  const settled = !active && (finished || Boolean(knownPage));
  const {
    control,
    state: controlState,
    busy: changingControl,
    change: changeControl,
    refresh: refreshControl,
  } = useComputerControl(computerId, !settled);
  /**
   * 状态行还在 = 机器人这一轮真的在用电脑（或刚停手 linger）。空闲时不要再说「在用浏览器」。
   * DOG-05：和顶栏 useComputerStatus 同一信号。
   */
  const computerStatus = useComputerStatus(settled ? undefined : computerId);
  const botActive = computerStatus !== null;
  /** Held only until it is sent. Never lifted into a URL, a log, or anything that outlives this form. */
  const [secret, setSecret] = useState("");
  const [secretProblem, setSecretProblem] = useState<string | null>(null);
  const [sendingSecret, setSendingSecret] = useState(false);
  const pageVisible = usePageVisible();
  const [previewRef, previewIntersecting] = useElementVisible<HTMLElement>();
  const driving = control?.holder === "human" && !control.transitioning;
  /** Read by the polling loop without restarting it on control changes. */
  const drivingRef = useRef(false);
  drivingRef.current = driving;

  /** Secret prompts keep the screen live even though the human does not hold the wheel. */
  const secretPending = Boolean(control?.secretWanted);
  const secretPendingRef = useRef(false);
  secretPendingRef.current = secretPending;
  // Held in a ref so a slow response cannot overwrite a newer frame after the component moved on.
  const generation = useRef(0);
  /** Force a short watch window after non-Bot actions such as secret entry. */
  const watchUntil = useRef(0);

  const visualVisible = pageVisible && (expanded || previewIntersecting);
  const liveController = useRef<LiveScreenController | null>(null);
  const [watchOnly, setWatchOnly] = useState(false);
  const tabsView = useBrowserTabs(computerId, false);
  const activeTab = tabsView?.tabs.find((tab) => tab.id === tabsView.activeId);
  // 起始页上的常用网站 = 收藏夹：右栏画面出现、打开大屏时推一次给这个机器人的浏览器。
  useExternalConnection(
    browserChrome || expanded ? computerId || null : null,
    (id) => {
      syncStartLinks(id);
    },
  );
  const openBookmark = async (url: string, inNewTab: boolean) => {
    if (inNewTab) {
      const opened = await humanTab(computerId, "new");
      if (!opened.ok) return;
    }
    liveController.current?.openUrl(url);
  };

  /*
   * The frame this turn's page was showing, fetched once and then kept.
   *
   * A READ, AND ONLY A READ. The tile used to capture the frame itself once the turn went inactive,
   * and it kept filing the wrong picture: a reopened turn and one that has just finished look
   * identical from in here, the same computer is driven by other conversations between the two, and
   * a resumed computer starts blank. The frame is now taken on the server the moment the navigation
   * succeeds, which is the one moment the screen is certainly showing the page that was asked for,
   * so there is nothing left here to race.
   */
  useExternalConnection(
    toolCallId && settled ? `${computerId}\0${toolCallId}` : null,
    (_activeKey, signal) => {
      if (!toolCallId) return;
      const remembered = REMEMBERED_TURNS.get(toolCallId);
      /*
       * Asked once per turn once we have an answer — or after a few empty replies. A single empty
       * stamp (CR-P2-02) raced the server's keepFrameOf write and left the turn on the named-page
       * placeholder forever. Bounded retries cover that race; after that we remember empty so old
       * turns without frames do not refetch on every remount.
       */
      if (remembered?.frame || remembered?.asked) return;
      const delays = [0, 400, 1200];

      void (async () => {
        for (const delay of delays) {
          if (delay > 0) {
            await new Promise<void>((resolve) => {
              const id = setTimeout(resolve, delay);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(id);
                  resolve();
                },
                { once: true },
              );
            });
          }
          if (signal.aborted) return;
          const stored = await readPageFrame(computerId, toolCallId);
          if (signal.aborted) return;
          if (stored) {
            rememberTurn(toolCallId, {
              asked: true,
              frame: { base64: stored.frame, url: stored.url },
            });
            setFrameArrived((n) => n + 1);
            return;
          }
        }
        if (signal.aborted) return;
        rememberTurn(toolCallId, { asked: true });
      })();
    },
  );

  const takeoverPresence = usePresenceMount(expanded, DURATION_MS.exit);
  const blankBrowser = !settled && shot ? isBlankBrowser(shot) : false;
  const drawn = settled
    ? keptFrame
    : shot
      ? { base64: shot.base64, url: shot.url ?? "" }
      : null;
  const showScreen = drawn !== null && !blankBrowser;
  const showLiveScreen =
    !settled && (takeoverPresence.mounted || showScreen || driving);
  // 大屏退出淡出动画期间 `<LiveScreen>` 的 WebSocket 仍在挂载推流，轮询必须等其彻底卸载再恢复，
  // 并在卸载后短暂让渡 350ms 给 agent-computer 释放 CDP screencast，避免一关大屏就踩出 503。
  const liveScreenMounted = takeoverPresence.mounted && showLiveScreen;
  const wasLiveScreenRef = useRef(liveScreenMounted);
  const justClosedLiveScreen = wasLiveScreenRef.current && !liveScreenMounted;
  wasLiveScreenRef.current = liveScreenMounted;

  useExternalConnection(
    liveScreenMounted ? `live-cast:${computerId}` : null,
    () => registerLiveCastLocal(computerId),
  );
  const controlBlock =
    !settled &&
    (controlState === "live" ||
      controlState === "user_control" ||
      controlState === "unreachable")
      ? controlState
      : null;
  useExternalConnection(
    controlBlock ? `ctrl-block:${computerId}\0${controlBlock}` : null,
    () => {
      setComputerControlBlock(computerId, controlBlock);
      return () => setComputerControlBlock(computerId, null);
    },
  );

  useExternalConnection(
    !settled && visualVisible
      ? [
          computerId,
          active,
          intervalMs,
          secretPending,
          retryKey,
          expanded,
          liveScreenMounted,
          driving,
          controlState,
        ].join("\0")
      : null,
    () => {
      /*
       * 大屏展开（含退出动画未结束）时 LiveScreen 走 websocket 出图。HTTP /screenshot 再轮询会跟流抢电脑，
       * 控制台 503 刷屏，而画布仍像健康直播（狗粮 0.1.39 → 0.1.40）。彻底卸载后再拉卡片帧。
       */
      const blocked = screenshotPollBlocked({
        expanded: expanded || liveScreenMounted,
        driving,
        controlState,
        controlEnabled: !settled,
      });
      if (blocked === "expanded") return;
      // CB-103：先拿到接管状态再取图；还没读到就等下一次状态变化（连接键会更新）。
      if (blocked === "pending") return;
      if (blocked === "unreachable") {
        setShot(null);
        setCastingElsewhere(false);
        setProblem(CONTROL_UNREACHABLE_ZH);
        return;
      }
      /*
       * CB-103：有人接管着（不管是这张卡的大屏还是右栏 / 别的窗口），画面都在直播里。这时再拉 HTTP
       * 截图只会被让路拒绝，控制台多一条红字。直接显示「直播中」占位，交还后 driving 变回 false，
       * 连接重新运行，卡片自己接回截图。
       */
      if (blocked === "user_control") {
        setShot(null);
        setProblem(null);
        setCastingElsewhere(true);
        return;
      }
      // 远端窗口正在通过 LiveScreen 推流时，useComputerControl 已在每秒轮询 /control；
      // 停发 /screenshot，待 controlState 离开 "live" 时连接自动重建并无缝接回截图。
      if (controlState === "live") {
        setShot(null);
        setProblem(SCREEN_LIVE_CAST_ZH);
        setCastingElsewhere(true);
        return;
      }
      const unregisterPoller = registerScreenshotPoller(computerId);
      const mine = ++generation.current;
      let timer: ReturnType<typeof setTimeout>;
      // Consecutive identical frames observed during post-action settling.
      let unchanged = 0;
      let lastFrame = "";
      let failStreak = 0;
      const graceStartedAt = Date.now();

      /** Continue while active, human-driven, secret-pending, or not yet visually settled. */
      const shouldContinue = () => {
        if (active) return true;
        if (drivingRef.current) return true;
        if (secretPendingRef.current) return true;
        if (Date.now() < watchUntil.current) return true;
        if (Date.now() - graceStartedAt > SETTLE_TIMEOUT_MS) return false;
        return unchanged < SETTLED_FRAMES;
      };

      // Always fetch at least one frame; only repeated refreshes are conditional.
      const tick = async () => {
        let liveCastBusy = false;
        try {
          const result = await readScreenshot(computerId);
          if (generation.current !== mine) return;
          // 接管中的让路（409 user_control）也按直播处理：慢速探、不报警告。
          liveCastBusy =
            result.liveCast === true || result.userControl === true;

          const next = applyScreenshotPollResult(result);
          if (!next.shot) {
            // DOG-05：清掉陈旧帧，占位「暂时看不到屏幕」，不要把上一张当直播。
            failStreak += 1;
            setShot(null);
            setProblem(next.problem);
            // 直播占着 CDP 是「大屏正在放」，不是「看不到屏幕」：换一张不带警告的卡。
            setCastingElsewhere(liveCastBusy);
          } else {
            failStreak = 0;
            setCastingElsewhere(false);
            // Exact byte comparison is the settling signal.
            unchanged = next.shot.base64 === lastFrame ? unchanged + 1 : 0;
            lastFrame = next.shot.base64;
            // Decode before swapping to avoid blanking the visible image during data URL changes.
            await preloadFrame(next.shot.base64);
            if (generation.current !== mine) return;
            setShot(next.shot);
            setProblem(null);
          }
        } catch (error) {
          // 已被新一轮取代的探测，出错也与它无关了；当前这轮照常抛出。
          if (generation.current === mine) throw error;
        } finally {
          if (generation.current === mine) {
            // 不变式：**只要还显示着「暂时看不到屏幕」，就必须继续重试**。底栏文案承诺「稍后会自动重试」，
            // 而停下来等用户点「重试」的话，大屏关掉、电脑恢复之后卡片都不会自己回来（线上卡死状态）。
            // 所以「慢」是允许的，「停」不是：liveCast 固定 10s 探一次，连续失败按退避上限 30s 探。
            const recovering = liveCastBusy || failStreak > 0;
            if (shouldContinue() || recovering) {
              timer = setTimeout(
                tick,
                nextScreenshotPollDelay(failStreak, intervalMs, {
                  liveCast: liveCastBusy,
                }),
              );
            }
          }
        }
      };

      if (justClosedLiveScreen) {
        timer = setTimeout(tick, 350);
      } else {
        void tick();
      }
      return () => {
        generation.current++;
        clearTimeout(timer);
        unregisterPoller();
      };
    },
  );

  /*
   * 交还之后收起大屏。交还就是「我弄完了」，留着一个只读的大屏还要再点一次关闭，
   * 用户会以为交还没生效。
   */
  const [wasDriving, setWasDriving] = useState(driving);
  if (driving !== wasDriving) {
    setWasDriving(driving);
    if (wasDriving && !driving && !control?.transitioning) setExpanded(false);
  }

  // Input forwarding lives in LiveScreen on the socket.
  // Escape is bound to the window so it works regardless of overlay focus.
  useWindowEvent(
    "keydown",
    expanded
      ? (event) => {
          if (event.key !== "Escape") return;
          // 收藏夹的菜单 / 管理面板先处理了这次 Esc（只关它自己）。
          if (event.defaultPrevented) return;
          // 关掉大屏 = 我弄完了：手里有控制权就顺手交还（Hark 的做法）。以前 Esc 只关窗口、控制权
          // 还留在人手里，机器人下一步全部卡在「等待交还」，而人已经看不到交还按钮了。
          if (driving && !settled) void changeControl?.("release");
          setExpanded(false);
        }
      : null,
  );

  // blankBrowser / drawn / showScreen / takeoverPresence / showLiveScreen 已在上方前置，用于协调 LiveScreen 推流与轮询避让。
  const presence = browserPresenceKind({
    control,
    botActive,
    screenUnavailable:
      !settled && !castingElsewhere && Boolean(problem) && !shot,
  });
  const cardPresence = browserPresenceCardLabel(presence);
  const footPresence = browserPresenceFootLabel(presence);

  /*
   * Sized from the ratio, never from the payload, so the frame is identical while a screen is
   * loading, once it arrives, and while the browser has nothing open. A blank browser used to
   * collapse to a strip of text; that made the panel change shape the moment a page opened, and a
   * surface whose whole job is showing a screen kept surprising the layout around it.
   */
  const frameStyle = { aspectRatio, minWidth, minHeight };
  /**
   * Whether the wheel in somebody's hands is the wheel THIS tile is showing.
   *
   * A person can take control mid-navigation, and the turn then settles under them. `driving` stays
   * true, because it is true: they are driving the browser. It is just not the browser in this
   * picture any more. Left ungated, the frozen tile asserted "You have control" over a page from an
   * hour ago, with the hand-back footer already gone and the backdrop refusing to close because it
   * believed somebody was driving it.
   */
  const wheelHere = driving && !settled;
  const takeoverDialogRef = useRef<HTMLDivElement | null>(null);
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const presenceTakeoverRef = useMemo(() => presenceRef("has-takeover"), []);
  const bindTakeoverDialogRef = useCallback(
    (node: HTMLDivElement | null) => {
      takeoverDialogRef.current = node;
      const cleanupPresence = presenceTakeoverRef(node);
      return () => {
        takeoverDialogRef.current = null;
        if (typeof cleanupPresence === "function") cleanupPresence();
      };
    },
    [presenceTakeoverRef],
  );
  useModalFocusContainment({
    active: expanded,
    containerRef: takeoverDialogRef,
    initialFocusRef: wheelHere ? undefined : closeButtonRef,
    restoreFocus: true,
  });

  type CompletedDemonstration = StopDemonstrationResult & {
    steps: Array<{ uid: string; label: string }>;
  };
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [recordedCount, setRecordedCount] = useState(0);
  const [demoBusy, setDemoBusy] = useState(false);
  const [demoProblem, setDemoProblem] = useState<string | null>(null);
  const [completedDemo, setCompletedDemo] =
    useState<CompletedDemonstration | null>(null);
  const [copiedCompilePrompt, setCopiedCompilePrompt] = useState(false);
  const stepUidRef = useRef(0);
  const buildCompletedDemo = (
    result: StopDemonstrationResult,
  ): CompletedDemonstration => ({
    ...result,
    steps: result.recording.actions.map((action) => ({
      uid: `${result.recording.id}:${++stepUidRef.current}`,
      label: describeDemonstrationAction(action),
    })),
  });
  const [demoComputerId, setDemoComputerId] = useState(computerId);
  if (demoComputerId !== computerId) {
    setDemoComputerId(computerId);
    setRecordingId(null);
    setRecordedCount(0);
    setDemoProblem(null);
    setCompletedDemo(null);
    setCopiedCompilePrompt(false);
  }
  useTimeout(
    () => setCopiedCompilePrompt(false),
    copiedCompilePrompt ? 2000 : null,
  );
  // 录制中途交还或失控时自动停录并保留脱敏摘要，避免用户白录。
  useExternalConnection(
    recordingId && !wheelHere ? `${computerId}\0${recordingId}` : null,
    (_key, signal) => {
      if (!recordingId) return;
      const activeId = recordingId;
      void stopDemonstration(computerId, activeId)
        .then((result) => {
          if (signal.aborted) return;
          setRecordingId(null);
          setRecordedCount(result.recording.actions.length);
          setCompletedDemo(buildCompletedDemo(result));
        })
        .catch(() => {
          if (signal.aborted) return;
          setRecordingId(null);
        });
    },
  );
  const handleStartDemonstration = async () => {
    if (!wheelHere || demoBusy || recordingId) return;
    setDemoBusy(true);
    setDemoProblem(null);
    setCompletedDemo(null);
    setCopiedCompilePrompt(false);
    try {
      const session = await startDemonstration(computerId);
      setRecordingId(session.id);
      setRecordedCount(0);
    } catch (error) {
      setDemoProblem(
        error instanceof Error ? error.message : "无法开始录制示教。",
      );
    } finally {
      setDemoBusy(false);
    }
  };
  const handleStopDemonstration = async () => {
    if (!recordingId || demoBusy) return;
    const activeId = recordingId;
    setDemoBusy(true);
    setDemoProblem(null);
    try {
      const result = await stopDemonstration(computerId, activeId);
      setRecordingId(null);
      setRecordedCount(result.recording.actions.length);
      setCompletedDemo(buildCompletedDemo(result));
    } catch (error) {
      setDemoProblem(
        error instanceof Error ? error.message : "无法结束录制示教。",
      );
      setRecordingId(null);
    } finally {
      setDemoBusy(false);
    }
  };
  const handleDemonstrationAction = (_action: RecordedDemonstrationAction) => {
    setRecordedCount((count) => Math.min(200, count + 1));
  };
  const handlePrefillCompilePrompt = () => {
    if (!completedDemo) return;
    dispatchComposerPrefill(completedDemo.compilePrompt);
    if (expanded) {
      if (wheelHere) void changeControl?.("release");
      setExpanded(false);
    }
  };
  const handleCopyCompilePrompt = async () => {
    if (!completedDemo) return;
    try {
      await navigator.clipboard?.writeText(completedDemo.compilePrompt);
      setCopiedCompilePrompt(true);
    } catch {
      setDemoProblem("复制编译指令失败，可直接填入对话。");
    }
  };
  const visibleDemoSteps = completedDemo ? completedDemo.steps.slice(0, 5) : [];
  const hiddenDemoStepCount = completedDemo
    ? Math.max(0, completedDemo.steps.length - visibleDemoSteps.length)
    : 0;
  const demonstrationBanner =
    !settled && (demoProblem || (!recordingId && completedDemo)) ? (
      <div className="flex flex-col gap-1.5 border-t bg-muted/40 px-3 py-2 text-xs">
        {demoProblem ? (
          <div
            className="flex flex-wrap items-center justify-between gap-2 text-destructive"
            role="alert"
          >
            <span className="min-w-0 flex-[1_1_12rem] break-words [overflow-wrap:anywhere]">
              {demoProblem}
            </span>
            <button
              type="button"
              className="ml-auto shrink-0 whitespace-nowrap underline"
              onClick={() => setDemoProblem(null)}
            >
              {"忽略"}
            </button>
          </div>
        ) : null}
        {!recordingId && completedDemo ? (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-[1_1_12rem] font-medium text-foreground">
                {`已录制 ${completedDemo.steps.length} 步示教（敏感输入已脱敏）`}
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="default"
                  onClick={handlePrefillCompilePrompt}
                >
                  <IconSparkles className="size-3.5" />
                  {"填入对话编译成技能"}
                </Button>
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void handleCopyCompilePrompt()}
                >
                  {copiedCompilePrompt ? (
                    <IconCheck className="size-3.5" />
                  ) : (
                    <IconCopy className="size-3.5" />
                  )}
                  {copiedCompilePrompt ? "已复制" : "复制编译指令"}
                </Button>
                <button
                  type="button"
                  aria-label={"关闭示教摘要"}
                  className="rounded p-1 text-muted-foreground hover:text-foreground"
                  onClick={() => setCompletedDemo(null)}
                >
                  <IconX className="size-3.5" />
                </button>
              </div>
            </div>
            {visibleDemoSteps.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1 text-muted-foreground">
                {visibleDemoSteps.map((step) => (
                  <span
                    key={step.uid}
                    className="max-w-44 truncate rounded bg-background/80 px-1.5 py-0.5 border text-[11px]"
                    title={step.label}
                  >
                    {step.label}
                  </span>
                ))}
                {hiddenDemoStepCount > 0 ? (
                  <span className="text-[11px]">{`等共 ${completedDemo.steps.length} 步`}</span>
                ) : null}
              </div>
            ) : (
              <p className="text-muted-foreground">
                {
                  "未捕获到页面点击或输入步骤，填入对话后可补充说明让机器人整理成技能。"
                }
              </p>
            )}
          </>
        ) : null}
      </div>
    ) : null;

  const takeoverRef = useTakeoverFit(takeoverPresence.mounted);
  const watchOnlyToggle = (
    <button
      aria-pressed={watchOnly}
      className={
        watchOnly
          ? "inline-flex items-center rounded-md transition-colors"
          : "inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-black/5 hover:text-foreground dark:hover:bg-white/10"
      }
      onClick={() => setWatchOnly((prev) => !prev)}
      title={
        watchOnly
          ? "已开启仅观摩：点击画面不会自动接管控制，再点一次解锁"
          : "开启仅观摩：锁定画面，防止点击时自动接管控制"
      }
      type="button"
    >
      {watchOnly ? (
        <StatusBadge
          className="h-7 gap-1 rounded-md px-2 text-xs"
          icon={<IconLock className="size-3.5" />}
          tone="warn"
        >
          {"仅观摩"}
        </StatusBadge>
      ) : (
        <>
          <IconEye aria-hidden className="size-3.5" />
          <span>{"仅观摩"}</span>
        </>
      )}
    </button>
  );
  const closeButton = (
    <button
      ref={closeButtonRef}
      type="button"
      className="computer-takeover-close"
      aria-label={wheelHere ? "交还并关闭" : "关闭"}
      title={wheelHere ? "交还并关闭（Esc）" : "关闭（Esc）"}
      onClick={() => {
        if (wheelHere) void changeControl?.("release");
        setExpanded(false);
      }}
    >
      <IconX size={16} stroke={2} />
    </button>
  );
  /**
   * 一轮已经结束：没有标签栏，只写这是哪一轮留下的画面。
   *
   * 关闭大屏的 × 不在这里，也不在标签栏里：它浮在大屏卡片外面的右上角（暗色遮罩上），
   * 这样它是「关掉这个大屏」而不是「浏览器窗口上的一个按钮」，也不会和标签、地址栏星标挤成一列。
   */
  const recordTitle = (
    <div className="btabs is-empty">
      <div className="btabs-lead">
        <span className="ctk-record-t">
          {name ? (
            <ChannelAvatar participantIds={[computerId]} size={16} />
          ) : null}
          {knownPage?.title || knownPage?.url || "这一轮打开的页面"}
        </span>
      </div>
    </div>
  );

  const polledScreen = showScreen ? (
    <img
      src={`data:image/png;base64,${drawn.base64}`}
      alt={"助理正在查看什么"}
      decoding="async"
      // Keep unexpected screenshot dimensions inside the reserved frame.
      className="absolute inset-0 h-full w-full object-contain opacity-100 transition-opacity duration-300 starting:opacity-0"
    />
  ) : null;

  return (
    <>
      {/* 右栏小画面上面不放标签栏：标签只在放大的浏览器里出现（用户 2026-10-16「外面不需要标签」，DESIGN §96）。 */}
      <figure
        ref={previewRef}
        className="computer-preview-card lg-card lg-surface overflow-hidden rounded-2xl border"
        data-surface="panel"
      >
        {/* Inline preview remains in transcript; click opens a readable full-size view. */}
        {/*
         * DF-30：外框是 div role=button，不是 <button>。截图失败时里面有「重试」<button>，
         * button 套 button 是非法 HTML，React 报 hydration 错误。键盘行为按原生按钮补齐：
         * Enter 按下即触发，Space 按下阻止滚动、松开触发；从内部按钮冒上来的按键不算。
         */}
        {/* biome-ignore lint/a11y/useSemanticElements: DF-30 外框里有「重试」<button>，不能再用 <button>。 */}
        <div
          role="button"
          tabIndex={0}
          onClick={() => setExpanded(true)}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === "Enter") {
              event.preventDefault();
              setExpanded(true);
            } else if (event.key === " ") {
              event.preventDefault();
            }
          }}
          onKeyUp={(event) => {
            if (event.target !== event.currentTarget) return;
            if (event.key === " ") setExpanded(true);
          }}
          /*
           * Opens whether or not there is a picture in it. It used to be disabled without one, and
           * the wheel is down there: a blank browser, a screen that had not arrived yet, or a
           * computer that could not be reached left a person with no way to take control at all —
           * the states where they most want it. With nothing to draw the full-size view shows these
           * same words, and the wheel below them.
           */
          className="computer-frame relative block w-full cursor-pointer"
          style={frameStyle}
          aria-label={"打开助手屏幕全尺寸"}
        >
          {polledScreen}

          {/* Whose computer this is — and whose hands are on it — said on the picture itself. */}
          {name || wheelHere ? (
            <span className="absolute right-2 bottom-2 flex items-center gap-1.5">
              {name ? (
                <span
                  className="computer-bot-pill lg-surface"
                  data-surface="elevated"
                >
                  <ChannelAvatar participantIds={[computerId]} size={16} />
                  <span>{name}</span>
                </span>
              ) : null}
              {wheelHere ? (
                <span className="rounded-full bg-white px-2.5 py-1 font-medium text-black text-xs shadow-sm">
                  {"您拥有控制权"}
                </span>
              ) : null}
            </span>
          ) : null}

          {showScreen ? null : (
            <NothingToSee
              blankBrowser={blankBrowser}
              castingElsewhere={castingElsewhere}
              takenOver={driving}
              onRetry={
                settled || !problem || castingElsewhere
                  ? undefined
                  : () => {
                      setProblem(null);
                      setRetryKey((value) => value + 1);
                    }
              }
              page={knownPage}
              problem={problem}
              settled={settled}
            />
          )}
        </div>

        {/* The request reason appears above the always-available ownership controls. */}
        {!driving && !settled && control?.requested ? (
          <div className="flex items-start justify-between gap-3 border-t bg-amber-500/10 px-3 py-2 text-sm">
            <span className="min-w-0 break-words [overflow-wrap:anywhere]">
              <strong className="font-medium">{"机器人需要你。"}</strong>{" "}
              {control.reason}
            </span>
          </div>
        ) : null}

        {!settled && control?.requested ? (
          <div className="px-3 pb-2 text-sm">
            <button
              type="button"
              className="underline"
              disabled={changingControl}
              onClick={() => void changeControl?.("cancel")}
            >
              {"取消请求"}
            </button>
          </div>
        ) : null}
        {!settled && control?.transitioning ? (
          <p className="px-3 py-2 text-sm">
            {"在将控制权交给您之前完成助理的当前操作…"}
          </p>
        ) : null}
        {!settled && control?.request?.status === "interrupted" ? (
          <p className="px-3 py-2 text-sm">
            {"浏览器被中断。"}
            {control.request.interruption} {"重新打开屏幕并重新接管以检查它。"}
          </p>
        ) : null}
        {/*
          Secret values go directly to the page path and are never included in the conversation.
          Audit records that a secret was supplied, not the value.
        */}
        {control?.secretWanted ? (
          <form
            className="border-t bg-muted/40 px-3 py-2 text-sm"
            onSubmit={async (event) => {
              event.preventDefault();
              if (!secret || sendingSecret) return;
              setSendingSecret(true);
              watchUntil.current = Date.now() + SECRET_CONFIRM_MS;
              const result = await supplySecret(computerId, secret);
              setSendingSecret(false);
              // Clear even on failure so plaintext is not left in the DOM.
              setSecret("");
              setSecretProblem(result.ok ? null : (result.error ?? null));
              await refreshControl?.();
            }}
          >
            <label className="block" htmlFor="chisabot-secret">
              <span className="font-medium">{"助手需要"}</span>
              <span>{control.secretWanted}</span>
            </label>
            <div className="mt-1.5 flex flex-wrap gap-2">
              <input
                id="chisabot-secret"
                type="password"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                placeholder={"在此键入，从不显示给助手"}
                className="min-w-[10rem] flex-1 rounded-md border bg-background px-2 py-1 text-sm"
              />
              <button
                type="submit"
                disabled={!secret || sendingSecret}
                className="shrink-0 whitespace-nowrap rounded-md bg-primary px-3 py-1 text-xs font-medium text-primary-foreground disabled:opacity-50"
              >
                {sendingSecret ? "发送中…" : "发送到页面"}
              </button>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">
              {"此直接跳转到页面。它不会在会话中显示，助手也不会收到。"}
            </p>
            {secretProblem ? (
              <p
                className="mt-1 break-words [overflow-wrap:anywhere] text-xs text-destructive"
                role="alert"
              >
                {secretProblem}
              </p>
            ) : null}
          </form>
        ) : null}

        {!expanded ? demonstrationBanner : null}

        {!settled ? (
          <div className="computer-card-foot flex flex-wrap items-center justify-between gap-3 border-t px-3 py-2.5">
            <span className="text-xs text-muted-foreground">
              {cardPresence}
            </span>
            <ComputerControlButton
              computerId={computerId}
              onTakeControl={() => setExpanded(true)}
            />
          </div>
        ) : null}
      </figure>

      {/*
        Portal to body so fixed positioning is measured against the viewport, not containing panes.
      */}
      {takeoverPresence.mounted && typeof document !== "undefined"
        ? createPortal(
            <motion.div
              animate={{ opacity: expanded ? 1 : 0 }}
              role="dialog"
              aria-modal="true"
              aria-label={"助手的屏幕"}
              // 走统一模态令牌：高于抽屉（z-sheet），低于悬浮菜单（z-popover）与通知（z-toast）。
              className={`computer-takeover fixed inset-0 z-modal flex items-center justify-center${expanded ? "" : " pointer-events-none"}`}
              initial={{ opacity: 0 }}
              onAnimationComplete={() => {
                if (!expanded) takeoverPresence.onExited();
              }}
              ref={bindTakeoverDialogRef}
              tabIndex={-1}
              transition={{
                duration: prefersReducedMotion()
                  ? 0
                  : (expanded ? DURATION_MS.normal : DURATION_MS.exit) / 1000,
                ease: expanded ? EASE_OUT : EASE_IN,
              }}
            >
              {/*
                Backdrop closes only while read-only; during driving, Escape remains the exit. A
                turn that is over is always read-only, whoever is holding the live browser.
              */}
              <button
                type="button"
                onClick={() => !wheelHere && setExpanded(false)}
                aria-label={"关闭助理的屏幕"}
                aria-hidden={wheelHere}
                tabIndex={wheelHere ? -1 : 0}
                className={`absolute inset-0 bg-black/80 ${wheelHere ? "cursor-default" : "cursor-zoom-out"}`}
              />
              {/*
                The way out is the card's, not the browser's: a floating × on the dim backdrop just outside
                the card's top-right corner. Inside the tab strip it read as a browser-window button and
                stacked on top of the address bar's star (2026-10-22 反馈「关闭按键的位置不对」).
                Esc does the same thing.
              */}
              {closeButton}
              {/*
                放大的浏览器（DESIGN §96）：卡片永远不滚动。上面一块玻璃工具条（标签栏 + 地址栏 + 收藏栏），
                中间是按剩余高度等比缩放的屏幕，底部一行「谁 · 状态 · 交还」始终在卡片里面。可用高度由
                useTakeoverFit 量出来写进 --ctk-avail。
              */}
              <motion.div
                animate={
                  expanded
                    ? {
                        opacity: 1,
                        scale: 1,
                        transitionEnd: { transform: "none" },
                      }
                    : { opacity: 0, scale: 0.985 }
                }
                initial={{ opacity: 0, scale: 0.985 }}
                ref={takeoverRef}
                className={`computer-takeover-card${settled ? " is-record" : ""}`}
                style={{ "--ctk-ar": String(aspectRatio) } as CSSProperties}
                transition={{
                  duration: prefersReducedMotion()
                    ? 0
                    : (expanded ? DURATION_MS.normal : DURATION_MS.exit) / 1000,
                  ease: expanded ? EASE_OUT : EASE_IN,
                }}
              >
                {settled && drawn ? (
                  /*
                   * A record, opened larger. Not a window on the browser.
                   *
                   * Zooming a past turn used to mount the live stream and offer Take control, so
                   * the one gesture for looking closer at what a turn did was also the one that
                   * replaced it with whatever the Bot has open now. The kept frame exists to stop
                   * exactly that; its own zoom control was undoing it.
                   */
                  <>
                    <div className="computer-chrome">{recordTitle}</div>
                    <div className="ctk-stage">
                      <div
                        className="computer-screen ctk-screen relative overflow-hidden rounded-lg"
                        data-ctk-screen
                        style={{ aspectRatio }}
                      >
                        <img
                          alt={"此轮次开放了什么"}
                          className="absolute inset-0 h-full w-full object-contain"
                          decoding="async"
                          src={`data:image/png;base64,${drawn.base64}`}
                        />
                      </div>
                    </div>
                  </>
                ) : showLiveScreen ? (
                  /*
                    Overlay uses the live socket; the inline card keeps low-cost polling.
                  */
                  <div className="ctk-stage is-live">
                    <LiveScreen
                      aboveUrlbar={
                        <TabStrip
                          computerId={computerId}
                          driving={driving}
                          end={watchOnlyToggle}
                          onTakeControl={
                            watchOnly
                              ? undefined
                              : () =>
                                  changeControl?.("take") ??
                                  Promise.resolve(false)
                          }
                          poll={!showLiveScreen}
                        />
                      }
                      aspectRatio={aspectRatio}
                      belowUrlbar={
                        <BookmarksBar
                          botId={computerId}
                          driving={driving}
                          onOpen={(url, inNewTab) =>
                            void openBookmark(url, inNewTab)
                          }
                        />
                      }
                      computerId={computerId}
                      controllerRef={liveController}
                      driving={driving}
                      onDemonstrationAction={handleDemonstrationAction}
                      onProblem={setStreamProblem}
                      onRequestAutoTakeover={() =>
                        changeControl?.("take") ?? Promise.resolve(false)
                      }
                      recordingId={wheelHere ? recordingId : null}
                      retryKey={retryKey}
                      urlbarEnd={(url) => (
                        <BookmarkStar
                          botId={computerId}
                          disabled={!driving}
                          title={
                            activeTab?.url === url ? activeTab.title : undefined
                          }
                          url={url}
                        />
                      )}
                      watchOnly={watchOnly}
                    >
                      {/*
                        A live screen that ends reports why through `onProblem`, and this is the
                        branch that is mounted when it does. Without drawing it here the message
                        landed in `problem`, which only the sibling `NothingToSee` reads, so the
                        screen ended with the stale last frame frozen on the canvas and nothing said.
                      */}
                      {streamProblem ? (
                        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/85 p-4 text-center text-sm text-muted-foreground">
                          <span>{streamProblem}</span>
                          <button
                            type="button"
                            className="underline"
                            onClick={() => {
                              setStreamProblem(null);
                              setRetryKey((value) => value + 1);
                            }}
                          >
                            {"重试"}
                          </button>
                        </div>
                      ) : null}
                    </LiveScreen>
                  </div>
                ) : (
                  /*
                    With no page to draw it reserves the same frame and says the same thing the
                    card does — the wheel below is the reason this view opens at all in that state.
                  */
                  <>
                    <div className="computer-chrome">
                      {settled ? (
                        recordTitle
                      ) : (
                        <TabStrip
                          computerId={computerId}
                          driving={driving}
                          end={watchOnlyToggle}
                          onTakeControl={
                            watchOnly
                              ? undefined
                              : () =>
                                  changeControl?.("take") ??
                                  Promise.resolve(false)
                          }
                          poll
                        />
                      )}
                    </div>
                    <div className="ctk-stage">
                      <div
                        className="computer-frame ctk-screen relative w-full rounded-lg"
                        data-ctk-screen
                        style={{ aspectRatio }}
                      >
                        <NothingToSee
                          blankBrowser={blankBrowser}
                          onRetry={
                            settled || !problem
                              ? undefined
                              : () => {
                                  setProblem(null);
                                  setRetryKey((value) => value + 1);
                                }
                          }
                          page={knownPage}
                          problem={problem}
                          settled={settled}
                        />
                      </div>
                    </div>
                  </>
                )}
                {/*
                  NOT ON A TURN THAT IS OVER. Every past turn used to carry the wheel and the
                  standing "who is driving" prose under a picture of a page it opened an hour ago,
                  offering control of whatever the Bot has open now. Those sentences are about the
                  present and this view is a record; a record does not get a steering wheel.
                */}
                {settled ? null : (
                  <>
                    {demonstrationBanner}
                    <div className="ctk-foot computer-takeover-controls">
                      {name ? (
                        <span className="ctk-who">
                          <ChannelAvatar
                            participantIds={[computerId]}
                            size={20}
                          />
                          <span className="ctk-who-n">{name}</span>
                        </span>
                      ) : null}
                      <span
                        className="ctk-status"
                        title={
                          wheelHere
                            ? recordingId
                              ? `正在录制示教 · 已录 ${recordedCount} 步（敏感字段自动脱敏） · 按 Esc 退出`
                              : footPresence
                            : control?.reason
                              ? control.reason
                              : undefined
                        }
                      >
                        {wheelHere && recordingId ? (
                          `正在录制示教 · 已录 ${recordedCount} 步（敏感字段自动脱敏） · 按 Esc 退出`
                        ) : control?.requested &&
                          !driving &&
                          !control.transitioning ? (
                          <>
                            <strong className="font-medium text-foreground">
                              {"机器人需要你"}
                            </strong>
                            {control.reason ? `：${control.reason}` : null}
                          </>
                        ) : (
                          footPresence
                        )}
                      </span>
                      <span className="ctk-act flex items-start gap-2">
                        {wheelHere ? (
                          recordingId ? (
                            <Button
                              size="sm"
                              variant="destructive"
                              disabled={demoBusy}
                              onClick={() => void handleStopDemonstration()}
                            >
                              <IconPlayerStopFilled className="size-3.5" />
                              {`结束录制（已录 ${recordedCount} 步）`}
                            </Button>
                          ) : (
                            <Button
                              size="sm"
                              variant="outline"
                              disabled={demoBusy}
                              onClick={() => void handleStartDemonstration()}
                            >
                              <span
                                className="size-2 rounded-full bg-red-500"
                                aria-hidden="true"
                              />
                              {"录制示教"}
                            </Button>
                          )
                        ) : null}
                        <ComputerControlButton computerId={computerId} />
                      </span>
                    </div>
                  </>
                )}
              </motion.div>
            </motion.div>,
            document.body,
          )
        : null}
    </>
  );
}
