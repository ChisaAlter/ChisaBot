import {
  IconAlertTriangle,
  IconChevronDown,
  IconExternalLink,
  IconMaximize,
  IconWorld,
} from "@tabler/icons-react";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import {
  memo,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  TurnTimeline,
  TurnTimelineNode,
  useDrawnOnceOpened,
} from "@/components/chat/turn-timeline";
import { ActivityJumpButton } from "@/components/computer/activity-jump-button";
import {
  extractChatShotId,
  isChatShotConfirmed,
  isChatShotMissing,
  keepShot,
  markChatShotMissing,
  probeChatShot,
  shotFor,
  shrinkShotDataUrl,
} from "@/components/computer/screenshot-card";
import { Lightbox } from "@/components/rich-previews/lightbox";
import { SmoothCollapse } from "@/components/ui/motion-primitives";
import { useExternalConnection } from "@/hooks";
import { agentListQueryOptions } from "@/lib/agents/queries";
import {
  isLiveCastLocalActive,
  isScreenshotCaptureBlocked,
  isScreenshotPollerActive,
  latestFreshScreenshot,
  readPageFrame,
  readScreenshot,
  subscribeScreenshotUpdates,
} from "@/lib/computers/screen";
import {
  LIVE_CAST_PROBE_MS,
  nextScreenshotPollDelay,
} from "@/lib/computers/screenshot-poll";
import { useRetainedValue } from "@/lib/motion";
import {
  openPanelSheet,
  PANEL_RAIL_WIDE_QUERY,
  setPanelRailOpen,
} from "@/lib/panels/rail-open";
import { cn } from "@/lib/utils";
import type {
  BrowserLiveCardPayload,
  BrowserLiveCardSource,
} from "../../../../shared/browser-companion";

export type { BrowserLiveCardPayload, BrowserLiveCardSource };

export type BrowserLiveStepItem = {
  id: string;
  toolName: string;
  toolCallId: string;
  label: string;
  href?: string;
  title?: string;
  failed: boolean;
  reason?: string;
  pending: boolean;
};

export type BrowserOpenTabTarget = {
  source: BrowserLiveCardSource;
  tabId?: number;
  url?: string;
  title?: string;
};

export type BrowserLiveCardProps = Omit<
  BrowserLiveCardPayload,
  "botId" | "botName" | "phaseBadge" | "tabTitle" | "tabUrl"
> &
  Partial<
    Pick<
      BrowserLiveCardPayload,
      "botId" | "botName" | "phaseBadge" | "tabTitle" | "tabUrl"
    >
  > & {
    /** chat-shots 持久化标识（用于复用本地缓存与服务端 /api/chat-shots/:id 回看）。 */
    shotId?: string;
    /** 可折叠展开的详细步骤列表。 */
    steps?: readonly BrowserLiveStepItem[];
    /** 出错步骤数量（> 0 时展示轻告警标签）。 */
    issues?: number;
    /** 外部覆盖「打开标签页」行为（如扩展侧栏直接聚焦真实 Chrome 标签页）。 */
    onOpenTab?: (target: BrowserOpenTabTarget) => void | Promise<void>;
    /** 高危待审批 / 确认卡挂接槽（位于卡片主体下方、永不被折叠隐藏）。 */
    approvalSlot?: ReactNode;
    /** 是否允许在缺少 shotUrl 时主动向服务端拉取云端页面帧。 */
    enableCloudFrameFetch?: boolean;
    /** 是否已位于外部 TurnTimeline 内部（默认 false，独立渲染时自带 TurnTimeline 收口）。 */
    embeddedInTimeline?: boolean;
    className?: string;
  };

const CLOUD_POLL_MS = 2500;
const MAX_CLOUD_POLL_TICKS = 48;

/** 仅放行 http / https 网址，彻底拒绝 javascript: / data: / file: 等危险协议。 */
export function safeBrowserHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    // 忽略半截流式 URL 或非法地址
  }
  return undefined;
}

/** 仅允许同源相对路径、http(s) 或 data:image/(jpeg|png|webp) 缩略图地址。 */
function safeImageSrc(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("/")) return trimmed;
  if (
    /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return safeBrowserHref(trimmed);
}

export function hostLabelOf(raw: string | undefined): string {
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    if (parsed.hostname === "workspace.local") {
      return `工作区 · ${decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "页面"}`;
    }
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** 有 QueryClient 时从机器人缓存解析真实 Bot 名。 */
function BotNameFromRoster({
  botId,
  fallback,
}: {
  botId: string;
  fallback: string;
}) {
  const roster = useQuery({
    ...agentListQueryOptions(),
    enabled: Boolean(botId),
  });
  const matched = roster.data?.find((agent) => agent.id === botId)?.name;
  return <>{matched || fallback}</>;
}

/**
 * 浏览器实时执行富节点（收编至 `TurnTimeline` 语法）：
 * - 彻底移除旧悬浮 `.browser-live-badge`，避免同屏多处状态重复；
 * - 16:10 实时网页帧放入单层 `data-surface="inset"`（`12px`，宽 `min(100%, 420px)`）槽，零嵌套模糊；
 * - 高危审批槽 `approvalSlot` 始终置于折叠区外，永不被过程折叠隐藏。
 */
function BrowserLiveCardImpl({
  runKey,
  source,
  botId,
  botName,
  phaseBadge,
  stepLabel,
  tabTitle,
  tabUrl,
  tabId,
  shotUrl,
  running,
  state,
  shotId,
  steps,
  issues = 0,
  onOpenTab,
  approvalSlot,
  enableCloudFrameFetch,
  embeddedInTimeline = false,
  className,
}: BrowserLiveCardProps) {
  const queryClient = useContext(QueryClientContext);
  const router = useRouter({ warn: false });
  const [stepsOpen, setStepsOpen] = useState(false);
  const stepsDrawn = useDrawnOnceOpened(stepsOpen, runKey);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [trackedRunKey, setTrackedRunKey] = useState(runKey);
  const [failedSrcs, setFailedSrcs] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [cloudFrameSrc, setCloudFrameSrc] = useState<string | null>(null);
  const [confirmedServerSrc, setConfirmedServerSrc] = useState<string | null>(
    null,
  );
  const lastRunKeyRef = useRef<string>(runKey);
  const lastGoodSrcRef = useRef<string | null>(null);
  if (trackedRunKey !== runKey) {
    setTrackedRunKey(runKey);
    setFailedSrcs(new Set());
    setCloudFrameSrc(null);
    setConfirmedServerSrc(null);
  }
  if (lastRunKeyRef.current !== runKey) {
    lastRunKeyRef.current = runKey;
    lastGoodSrcRef.current = null;
  }

  const safeUrl = safeBrowserHref(tabUrl);
  const host = hostLabelOf(safeUrl ?? tabUrl);
  const displayPageTitle = tabTitle?.trim() || host || "";

  const allowRemoteFetch = enableCloudFrameFetch ?? Boolean(queryClient);
  const explicitSrc = safeImageSrc(shotUrl);
  const explicitChatShotId = extractChatShotId(explicitSrc);
  const localShot =
    (explicitChatShotId ? shotFor(explicitChatShotId) : undefined) ??
    (shotId ? shotFor(shotId) : undefined) ??
    shotFor(runKey);

  const resolvedExplicitSrc = useMemo(() => {
    if (!explicitSrc) return undefined;
    if (!explicitChatShotId) return explicitSrc;
    if (isChatShotMissing(explicitChatShotId)) return undefined;
    if (localShot?.src) return undefined;
    if (
      !allowRemoteFetch ||
      isChatShotConfirmed(explicitChatShotId) ||
      confirmedServerSrc === explicitSrc
    ) {
      return explicitSrc;
    }
    return undefined;
  }, [
    allowRemoteFetch,
    confirmedServerSrc,
    explicitChatShotId,
    explicitSrc,
    localShot?.src,
  ]);

  const confirmedShotPath =
    shotId && !isChatShotMissing(shotId) && isChatShotConfirmed(shotId)
      ? `/api/chat-shots/${encodeURIComponent(shotId)}`
      : undefined;

  const candidateSrc = useMemo(() => {
    const candidates = [
      resolvedExplicitSrc,
      safeImageSrc(localShot?.src),
      cloudFrameSrc ?? undefined,
      confirmedServerSrc ?? undefined,
      confirmedShotPath,
    ];
    for (const candidate of candidates) {
      if (candidate && !failedSrcs.has(candidate)) return candidate;
    }
    return undefined;
  }, [
    resolvedExplicitSrc,
    localShot?.src,
    cloudFrameSrc,
    confirmedServerSrc,
    confirmedShotPath,
    failedSrcs,
  ]);

  if (candidateSrc && !failedSrcs.has(candidateSrc)) {
    lastGoodSrcRef.current = candidateSrc;
  }
  const activeSrc =
    candidateSrc ??
    (lastGoodSrcRef.current && !failedSrcs.has(lastGoodSrcRef.current)
      ? lastGoodSrcRef.current
      : undefined);

  const needExplicitShotProbe = Boolean(
    allowRemoteFetch &&
      explicitChatShotId &&
      !localShot &&
      !isChatShotConfirmed(explicitChatShotId) &&
      !isChatShotMissing(explicitChatShotId),
  );

  useExternalConnection(
    needExplicitShotProbe && explicitChatShotId ? explicitChatShotId : false,
    (targetId, signal) => {
      void probeChatShot(targetId).then((exists) => {
        if (signal.aborted || !exists) return;
        setConfirmedServerSrc(
          `/api/chat-shots/${encodeURIComponent(targetId)}`,
        );
      });
    },
  );

  const allowCloudFetch =
    allowRemoteFetch &&
    source === "cloud" &&
    Boolean(botId) &&
    !explicitSrc &&
    (running || !localShot);

  const cloudFetchKey = allowCloudFetch
    ? `${botId}\0${shotId ?? runKey}\0${running ? "live" : "done"}`
    : false;

  useExternalConnection(cloudFetchKey, (_key, signal) => {
    if (!botId) return;
    let alive = true;
    let lastBase64 = "";
    const targetShotId = shotId || runKey;

    const persistCloudDataUrl = (rawDataUrl: string, pageUrl?: string) => {
      setCloudFrameSrc(rawDataUrl);
      void shrinkShotDataUrl(rawDataUrl).then((finalUrl) => {
        if (!alive || signal.aborted) return;
        setCloudFrameSrc(finalUrl);
        keepShot(targetShotId, finalUrl, pageUrl || safeUrl, botId);
      });
    };

    if (!running) {
      if (!shotId) return;
      void (async () => {
        const frame = await readPageFrame(botId, shotId);
        if (!alive || signal.aborted) return;
        if (frame?.frame) {
          const dataUrl = frame.frame.startsWith("data:")
            ? frame.frame
            : `data:image/png;base64,${frame.frame}`;
          persistCloudDataUrl(dataUrl, frame.url);
          return;
        }
        const exists = await probeChatShot(shotId);
        if (!alive || signal.aborted || !exists) return;
        setConfirmedServerSrc(`/api/chat-shots/${encodeURIComponent(shotId)}`);
      })();
      return () => {
        alive = false;
      };
    }

    const fresh = latestFreshScreenshot(botId);
    if (fresh?.base64) {
      lastBase64 = fresh.base64;
      persistCloudDataUrl(`data:image/png;base64,${fresh.base64}`, fresh.url);
    }

    const unsubscribe = subscribeScreenshotUpdates(botId, (res) => {
      if (!alive || signal.aborted || !res.frame?.base64) return;
      if (res.frame.base64 === lastBase64) return;
      lastBase64 = res.frame.base64;
      persistCloudDataUrl(
        `data:image/png;base64,${res.frame.base64}`,
        res.frame.url,
      );
    });

    let ticks = 0;
    let failStreak = 0;
    let timer = 0;
    const scheduleNext = (delayMs: number) => {
      if (!alive || signal.aborted || ticks >= MAX_CLOUD_POLL_TICKS) return;
      timer = window.setTimeout(() => void poll(), delayMs);
    };
    const poll = async () => {
      if (!alive || signal.aborted || ticks >= MAX_CLOUD_POLL_TICKS) return;
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        scheduleNext(CLOUD_POLL_MS);
        return;
      }
      if (
        isScreenshotPollerActive(botId) ||
        isScreenshotCaptureBlocked(botId) ||
        isLiveCastLocalActive(botId)
      ) {
        scheduleNext(CLOUD_POLL_MS);
        return;
      }
      ticks += 1;
      const res = await readScreenshot(botId);
      if (!alive || signal.aborted) return;
      if (res.frame?.base64) {
        failStreak = 0;
        if (res.frame.base64 !== lastBase64) {
          lastBase64 = res.frame.base64;
          persistCloudDataUrl(
            `data:image/png;base64,${res.frame.base64}`,
            res.frame.url,
          );
        }
        scheduleNext(CLOUD_POLL_MS);
        return;
      }
      if (res.status === 404 || res.status === 403) {
        alive = false;
        return;
      }
      if (res.userControl) {
        failStreak = 0;
        scheduleNext(LIVE_CAST_PROBE_MS);
        return;
      }
      failStreak += 1;
      scheduleNext(
        nextScreenshotPollDelay(failStreak, CLOUD_POLL_MS, {
          liveCast: res.liveCast,
        }),
      );
    };
    void poll();
    return () => {
      alive = false;
      unsubscribe();
      window.clearTimeout(timer);
    };
  });

  const handleImageError = useCallback(() => {
    if (!activeSrc) return;
    const failedChatShotId = extractChatShotId(activeSrc);
    if (failedChatShotId) markChatShotMissing(failedChatShotId);
    setFailedSrcs((prev) => {
      if (prev.has(activeSrc)) return prev;
      const next = new Set(prev);
      next.add(activeSrc);
      return next;
    });
  }, [activeSrc]);

  const handleOpenTab = useCallback(() => {
    const target: BrowserOpenTabTarget = {
      source,
      ...(typeof tabId === "number" ? { tabId } : {}),
      ...(safeUrl ? { url: safeUrl } : {}),
      ...(displayPageTitle ? { title: displayPageTitle } : {}),
    };
    if (onOpenTab) {
      void onOpenTab(target);
      return;
    }
    if (source === "extension" && safeUrl) {
      window.open(safeUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (router) {
      const wide =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia(PANEL_RAIL_WIDE_QUERY).matches;
      if (wide) setPanelRailOpen(true);
      else openPanelSheet("user");
      void router.navigate({
        search: ((previous: Record<string, unknown>) => ({
          ...previous,
          watch: true,
        })) as never,
      });
      return;
    }
    if (safeUrl) {
      window.open(safeUrl, "_blank", "noopener,noreferrer");
    }
  }, [displayPageTitle, onOpenTab, router, safeUrl, source, tabId]);

  const canOpenTab = Boolean(onOpenTab || safeUrl || router);
  const resolvedPhase =
    phaseBadge?.trim() ||
    (running
      ? host
        ? `查看 ${host}`
        : "正在操作浏览器"
      : host
        ? `浏览 ${host}`
        : "浏览器任务");
  const fallbackBotName = botName?.trim() || "";
  const stepCount = steps?.length ?? 0;
  const openTabTooltip = safeUrl
    ? `${safeUrl}\n点击打开标签页`
    : source === "extension"
      ? "点击聚焦对应的浏览器标签页"
      : "点击在右栏「计算机」查看浏览器";

  const slotBody = (
    <section
      aria-label={`浏览器实时预览：${stepLabel}`}
      className="tl-browser-slot browser-live-card"
      data-running={running ? "true" : "false"}
      data-source={source}
      data-surface="inset"
      data-testid="browser-live-card"
    >
      {/* 紧凑单行顶栏：源标识 + 网址/标题 + 状态标签（彻底去除悬浮徽章） */}
      <header className="tl-browser-bar">
        <div className="tl-browser-bar-left">
          <IconWorld
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[var(--ink-4)]"
          />
          <span className="truncate font-medium text-[var(--ink-1)]">
            {fallbackBotName ? (
              `${fallbackBotName} · ${resolvedPhase}`
            ) : queryClient && botId ? (
              <>
                <BotNameFromRoster botId={botId} fallback="浏览器" />
                {` · ${resolvedPhase}`}
              </>
            ) : (
              resolvedPhase
            )}
          </span>
          <span className="shrink-0 rounded-full bg-[var(--control-bg)] px-1.5 py-0.5 text-[10.5px] text-[var(--ink-4)]">
            {source === "extension" ? "Chrome 扩展" : "云端"}
          </span>
          {state === "yielded_to_human" ? (
            <span className="tl-branch-badge is-warn">{"已礼让暂停"}</span>
          ) : state === "awaiting_approval" ? (
            <span className="tl-branch-badge is-warn">{"等待确认"}</span>
          ) : null}
          {issues > 0 ? (
            <span className="tl-branch-badge is-failed inline-flex items-center gap-0.5">
              <IconAlertTriangle className="size-3" />
              {`${issues} 项问题`}
            </span>
          ) : null}
        </div>
        {stepCount > 0 ? (
          <button
            aria-expanded={stepsOpen}
            aria-label={stepsOpen ? "收起详细步骤" : "展开详细步骤"}
            className="tl-inline-btn shrink-0"
            data-testid="browser-live-steps-toggle"
            onClick={() => setStepsOpen((open) => !open)}
            type="button"
          >
            <span>{`${stepCount} 步`}</span>
            <IconChevronDown
              aria-hidden="true"
              className={cn(
                "size-3.5 transition-transform",
                stepsOpen && "rotate-180",
              )}
            />
          </button>
        ) : null}
      </header>

      {/* 中部 16:10 单层实时网页帧视口 */}
      <div
        className="tl-browser-viewport"
        data-testid="browser-live-stage"
      >
        {activeSrc ? (
          <button
            aria-label={`放大查看${displayPageTitle || "网页"}预览图`}
            className="browser-live-stage-btn relative block size-full cursor-pointer border-0 bg-transparent p-0 focus-visible:outline-2 focus-visible:outline-[var(--focus-line)] focus-visible:outline-offset-[-2px]"
            data-testid="browser-live-thumb-btn"
            onClick={() => setLightboxOpen(true)}
            title="点击放大查看网页画面"
            type="button"
          >
            <img
              alt={`${displayPageTitle || "浏览器页面"}实时预览`}
              className="browser-live-img size-full object-cover"
              data-testid="browser-live-thumb"
              decoding="async"
              onError={handleImageError}
              src={activeSrc}
            />
            <span
              aria-hidden="true"
              className="browser-live-zoom-hint absolute right-2 top-2 inline-flex size-6 items-center justify-center rounded-md bg-[var(--surface-solid-elevated)]/85 text-[var(--ink-1)]"
            >
              <IconMaximize className="size-3.5" />
            </span>
          </button>
        ) : running ? (
          <div
            aria-label="正在加载实时网页画面"
            className="browser-live-skel flex size-full flex-col justify-center gap-2.5 p-4"
            data-testid="browser-live-skeleton"
            role="status"
          >
            <div className="browser-live-skel-bar h-2.5 w-2/5 rounded-full bg-[var(--line)]" />
            <div className="browser-live-skel-block flex-1 rounded-lg bg-[var(--line)]" />
            <div className="browser-live-skel-bar h-2.5 w-3/4 rounded-full bg-[var(--line)]" />
          </div>
        ) : (
          <div
            className="browser-live-placeholder flex flex-col items-center gap-1.5 px-4 text-center text-[var(--ink-3)]"
            data-testid="browser-live-placeholder"
          >
            <IconWorld aria-hidden="true" className="size-5 opacity-60" />
            <span className="text-xs font-medium text-[var(--ink-2)]">
              {displayPageTitle || "浏览器活动已完成"}
            </span>
            {safeUrl ? (
              <span className="tl-browser-url max-w-full">{safeUrl}</span>
            ) : null}
          </div>
        )}
      </div>

      {/* 可折叠详细步骤（未展开零 DOM） */}
      {stepCount > 0 ? (
        <SmoothCollapse open={stepsOpen} unmountOnExit={false}>
          {stepsDrawn ? (
            <ol
              className="browser-live-steps flex flex-col gap-1.5 border-t border-[var(--line)] px-3 py-2 text-xs"
              data-testid={stepsOpen ? "browser-live-steps" : undefined}
            >
              {steps?.map((step) => (
                <li className="browser-live-step-item" key={step.id}>
                  <div className="flex items-center gap-2">
                    <span
                      aria-hidden="true"
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        step.failed
                          ? "bg-[var(--sem-danger)]"
                          : step.pending
                            ? "bg-[var(--accent)]"
                            : "bg-[var(--sem-success)]",
                      )}
                    />
                    <span className="text-[var(--ink-2)]">{step.label}</span>
                    {step.href ? (
                      <a
                        className="truncate text-[var(--accent-ink)] underline underline-offset-2"
                        href={step.href}
                        rel="noopener noreferrer"
                        target="_blank"
                      >
                        {step.title ?? step.href}
                      </a>
                    ) : null}
                    <ActivityJumpButton
                      name={step.toolName}
                      toolCallId={step.toolCallId}
                    />
                    {step.pending ? (
                      <span className="ml-auto text-[11px] text-[var(--ink-4)]">
                        {running ? "进行中" : "未完成"}
                      </span>
                    ) : null}
                  </div>
                  {step.failed ? (
                    <p className="mt-0.5 pl-3.5 text-[11.5px] text-[var(--sem-danger)]">
                      {step.reason ?? "此步骤无法完成。"}
                    </p>
                  ) : null}
                </li>
              ))}
            </ol>
          ) : null}
        </SmoothCollapse>
      ) : null}

      {/* 底栏：当前步骤说明 + 紧凑打开标签页按钮 */}
      <footer className="tl-browser-foot">
        <span
          className="min-w-0 flex-1 truncate text-[var(--ink-3)]"
          data-testid="browser-live-step"
          title={stepLabel}
        >
          {stepLabel}
        </span>
        <button
          className="tl-browser-action shrink-0"
          data-testid="browser-live-open-tab"
          disabled={!canOpenTab}
          onClick={handleOpenTab}
          title={openTabTooltip}
          type="button"
        >
          <IconExternalLink aria-hidden="true" className="size-3.5" />
          <span>{"打开标签页"}</span>
        </button>
      </footer>
    </section>
  );

  return (
    <div
      className={cn("browser-live-wrap flex flex-col gap-2", className)}
      data-run-key={runKey}
      data-testid="browser-live-wrap"
    >
      {embeddedInTimeline ? (
        <TurnTimelineNode
          meta={stepCount > 0 ? `${stepCount} 步` : undefined}
          state={running ? "running" : issues > 0 ? "failed" : "done"}
          title={resolvedPhase}
        >
          {slotBody}
        </TurnTimelineNode>
      ) : (
        <TurnTimeline
          meta={stepCount > 0 ? `${stepCount} 步` : undefined}
          open={running ? true : undefined}
          streaming={running}
          summary={stepLabel}
          tone={
            issues > 0
              ? "failed"
              : state === "yielded_to_human" || state === "awaiting_approval"
                ? "warn"
                : "default"
          }
          turnKey={`browser:${runKey}`}
        >
          <TurnTimelineNode
            meta={host || undefined}
            state={running ? "running" : issues > 0 ? "failed" : "done"}
            title={resolvedPhase}
          >
            {slotBody}
          </TurnTimelineNode>
        </TurnTimeline>
      )}

      {/* 高危待审批 / 确认卡片挂接区（永远外露，绝不随时间线折叠） */}
      {approvalSlot}

      {lightboxOpen && activeSrc ? (
        <Lightbox
          images={[
            {
              src: activeSrc,
              alt: `${displayPageTitle || "浏览器页面"}预览`,
              name: `浏览器预览${host ? `-${host}` : ""}.jpg`,
            },
          ]}
          onClose={() => setLightboxOpen(false)}
          startIndex={0}
        />
      ) : null}
    </div>
  );
}

BrowserLiveCardImpl.displayName = "BrowserLiveCard";
export const BrowserLiveCard = memo(BrowserLiveCardImpl);

export type BrowserStatusBarProps = {
  active: boolean;
  stepLabel?: string;
  source?: BrowserLiveCardSource;
  tabUrl?: string;
  tabTitle?: string;
  tabId?: number;
  onOpenTab?: (target: BrowserOpenTabTarget) => void | Promise<void>;
};

/**
 * 输入框上方运行期单行浏览器状态条：`🌐 浏览器 · <当前动作文案>`，运行结束平滑收起。
 */
function BrowserStatusBarImpl({
  active,
  stepLabel,
  source = "cloud",
  tabUrl,
  tabTitle,
  tabId,
  onOpenTab,
}: BrowserStatusBarProps) {
  const retainedLabel = useRetainedValue(
    active ? stepLabel?.trim() || "正在操作页面…" : null,
  );
  const safeUrl = safeBrowserHref(tabUrl);
  const handleOpen = useCallback(() => {
    if (onOpenTab) {
      void onOpenTab({
        source,
        ...(tabId !== undefined ? { tabId } : {}),
        ...(safeUrl ? { url: safeUrl } : {}),
        ...(tabTitle ? { title: tabTitle } : {}),
      });
      return;
    }
    if (safeUrl) {
      window.open(safeUrl, "_blank", "noopener,noreferrer");
    }
  }, [onOpenTab, safeUrl, source, tabId, tabTitle]);

  return (
    <SmoothCollapse open={active} unmountOnExit>
      <div className="browser-status-slot">
        <div
          aria-live="polite"
          className="browser-status-bar flex min-h-8 items-center gap-2 rounded-xl border border-[var(--inset-border)] bg-[var(--inset-bg)] px-3 py-1 text-xs text-[var(--ink-2)]"
          data-source={source}
          data-surface="inset"
          data-testid="browser-status-bar"
          role="status"
        >
          <span
            aria-hidden="true"
            className="size-1.5 shrink-0 rounded-full bg-[var(--accent)]"
          />
          <IconWorld
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[var(--ink-4)]"
          />
          <span className="shrink-0 font-semibold text-[var(--ink-1)]">
            {"浏览器"}
          </span>
          <span aria-hidden="true" className="text-[var(--ink-4)]">
            {"·"}
          </span>
          <span
            className="min-w-0 flex-1 truncate text-[var(--ink-3)]"
            data-testid="browser-status-text"
          >
            {retainedLabel ?? "正在操作页面…"}
          </span>
          {onOpenTab || safeUrl ? (
            <button
              className="tl-browser-action shrink-0"
              data-testid="browser-status-open-tab"
              onClick={handleOpen}
              type="button"
            >
              {"打开标签页"}
            </button>
          ) : null}
        </div>
      </div>
    </SmoothCollapse>
  );
}

BrowserStatusBarImpl.displayName = "BrowserStatusBar";
export const BrowserStatusBar = memo(BrowserStatusBarImpl);
