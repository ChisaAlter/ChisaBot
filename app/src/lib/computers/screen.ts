import { tryClient } from "@/lib/client";

/**
 * One frame of a Bot's screen.
 *
 * Not a cached read. Frames are polled while somebody is watching and are stale the moment after
 * they arrive, so holding one in a query cache would mean serving a picture of a screen that has
 * since moved.
 */
export type Screenshot = {
  base64: string;
  width: number;
  height: number;
  capturedAt: string;
  /** `about:blank` when the browser has not been sent anywhere yet. Absent on older computers. */
  url?: string;
  /** 空白页上已经画了本地起始页（新标签页），这张图可以直接显示，不是一片白。 */
  startPage?: boolean;
};

/** 面板上给人看的默认句（英文服务端文案不直接上屏）。 */
export const SCREEN_UNAVAILABLE_ZH = "暂时看不到屏幕。";

/** 503 / 电脑未就绪时的说明（DOG-05）。 */
export const SCREEN_BUSY_ZH = "电脑正忙或还没就绪，屏幕暂时拿不到。";

/** 大屏 LiveScreen 正在出图时，HTTP 截图主动让路（0.1.41）。让是暂时的：大屏一关就自己回来。 */
export const SCREEN_LIVE_CAST_ZH =
  "大屏正在直播，卡片截图先让给直播；关掉大屏后会自动回来。";

/** CB-103：用户正接管着这台电脑，画面在直播里；卡片不再另外截图，这是预期内的状态。 */
export const SCREEN_USER_CONTROL_ZH =
  "电脑由你控制中，暂停预览；活动记录照常更新";

/** 页面绘制超时（422 / pageTimeout），不是电脑挂了。 */
export const SCREEN_PAGE_TIMEOUT_ZH = "页面还在忙，屏幕暂时拿不到。稍后再试。";

export type ScreenshotErrorFlags = {
  captureBusy?: boolean;
  liveCast?: boolean;
  pageTimeout?: boolean;
  /** CB-103：409 + reason=user_control，用户接管中。 */
  userControl?: boolean;
};

export type ReadScreenshotResult = {
  frame?: Screenshot;
  error?: string;
  status?: number;
  captureBusy?: boolean;
  liveCast?: boolean;
  pageTimeout?: boolean;
  userControl?: boolean;
};

const inFlightScreenshots = new Map<string, Promise<ReadScreenshotResult>>();
const screenshotListeners = new Map<
  string,
  Set<(result: ReadScreenshotResult) => void>
>();
const latestScreenshots = new Map<string, { frame: Screenshot; at: number }>();
const activePollers = new Map<string, number>();
const activeLocalLiveCasts = new Map<string, number>();
const controlCastBlocks = new Map<
  string,
  "live" | "user_control" | "unreachable"
>();

const inFlightPageFrames = new Map<string, Promise<PageFrame | null>>();
const emptyPageFrames = new Set<string>();
const MAX_EMPTY_PAGE_FRAMES = 200;
const FRESH_SCREENSHOT_MS = 2500;

function rememberEmptyPageFrame(key: string) {
  emptyPageFrames.delete(key);
  emptyPageFrames.add(key);
  while (emptyPageFrames.size > MAX_EMPTY_PAGE_FRAMES) {
    const oldest = emptyPageFrames.values().next().value;
    if (oldest === undefined) break;
    emptyPageFrames.delete(oldest);
  }
}

export function clearPageFrameCache() {
  emptyPageFrames.clear();
  inFlightPageFrames.clear();
  latestScreenshots.clear();
}

function bumpRefCount(map: Map<string, number>, key: string, delta: number) {
  const next = (map.get(key) ?? 0) + delta;
  if (next <= 0) map.delete(key);
  else map.set(key, next);
}

function emitScreenshotUpdate(
  computerId: string,
  result: ReadScreenshotResult,
) {
  if (result.frame) {
    latestScreenshots.set(computerId, {
      frame: result.frame,
      at: Date.now(),
    });
  } else if (result.error) {
    latestScreenshots.delete(computerId);
  }
  const listeners = screenshotListeners.get(computerId);
  if (!listeners) return;
  for (const listener of listeners) {
    listener(result);
  }
}

/** 登记正在活跃轮询 `/screenshot` 的主预览组件（如右栏 ComputerView），避免缩略图卡片重复拉取撞车。 */
export function registerScreenshotPoller(computerId: string): () => void {
  if (!computerId) return () => undefined;
  bumpRefCount(activePollers, computerId, 1);
  return () => bumpRefCount(activePollers, computerId, -1);
}

export function isScreenshotPollerActive(computerId: string): boolean {
  return (activePollers.get(computerId) ?? 0) > 0;
}

/** 登记本地大屏 LiveScreen 正在推流，期间所有卡片 HTTP `/screenshot` 轮询立即让路。 */
export function registerLiveCastLocal(computerId: string): () => void {
  if (!computerId) return () => undefined;
  bumpRefCount(activeLocalLiveCasts, computerId, 1);
  return () => bumpRefCount(activeLocalLiveCasts, computerId, -1);
}

export function isLiveCastLocalActive(computerId: string): boolean {
  return (activeLocalLiveCasts.get(computerId) ?? 0) > 0;
}

/** 同步 control 通道观察到的远端直播 / 人工接管 / 不可达状态，供气泡缩略图卡片避让。 */
export function setComputerControlBlock(
  computerId: string,
  block: "live" | "user_control" | "unreachable" | null,
): void {
  if (!computerId) return;
  if (block === null) controlCastBlocks.delete(computerId);
  else controlCastBlocks.set(computerId, block);
}

export function isScreenshotCaptureBlocked(computerId: string): boolean {
  return isLiveCastLocalActive(computerId) || controlCastBlocks.has(computerId);
}

/** 订阅某台计算机的最新截图轮询结果，供聊天气泡实时卡与右栏共享同一帧。 */
export function subscribeScreenshotUpdates(
  computerId: string,
  listener: (result: ReadScreenshotResult) => void,
): () => void {
  let listeners = screenshotListeners.get(computerId);
  if (!listeners) {
    listeners = new Set();
    screenshotListeners.set(computerId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = screenshotListeners.get(computerId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) screenshotListeners.delete(computerId);
  };
}

/** 获取刚刚拉取过的最新帧（仅限短窗口），用于卡片首帧复用。 */
export function latestFreshScreenshot(
  computerId: string,
  maxAgeMs = FRESH_SCREENSHOT_MS,
): Screenshot | undefined {
  const entry = latestScreenshots.get(computerId);
  if (!entry) return undefined;
  if (Date.now() - entry.at > maxAgeMs) return undefined;
  return entry.frame;
}

/**
 * 把 HTTP 状态 / 服务端 error 翻成中文面板文案。
 * 服务端 `describe` 常是英文；有中文（含「暂时」「不可用」等）时原样用。
 * `captureBusy` / `liveCast` / `pageTimeout` 是 0.1.41 起网关透传的忙态码。
 */
export function screenshotErrorMessage(
  status: number | undefined,
  serverError: string | undefined,
  flags: ScreenshotErrorFlags = {},
): string {
  const raw = serverError?.trim();
  if (raw && /[\u4e00-\u9fff]/.test(raw)) return raw;
  if (flags.userControl) return SCREEN_USER_CONTROL_ZH;
  if (flags.liveCast) return SCREEN_LIVE_CAST_ZH;
  if (flags.captureBusy) return SCREEN_BUSY_ZH;
  if (flags.pageTimeout || status === 422) return SCREEN_PAGE_TIMEOUT_ZH;
  if (status === 503 || status === 502 || status === 504) return SCREEN_BUSY_ZH;
  if (status === 404) return "找不到这台计算机的屏幕。";
  if (status === 403) return "没有权限查看这台计算机的屏幕。";
  if (status === 409) return SCREEN_BUSY_ZH;
  return SCREEN_UNAVAILABLE_ZH;
}

/**
 * Read the current frame.
 *
 * Fails closed, and says why: the screen going unavailable is something the person watching needs
 * told, and it is not a reason to tear down the panel they are watching it in. The caller decides
 * whether to keep polling — and MUST clear any previous frame so a stale shot is not shown as live
 * (DOG-05).
 */
async function fetchScreenshotFrame(
  computerId: string,
): Promise<ReadScreenshotResult> {
  try {
    const response = await tryClient(
      `/api/computers/${computerId}/screenshot`,
      {
        headers: { "x-chisabot-screen-poll": "1" },
      },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: string;
        captureBusy?: boolean;
        liveCast?: boolean;
        pageTimeout?: boolean;
        userControl?: boolean;
        reason?: string;
      } | null;
      const flags: ScreenshotErrorFlags = {
        captureBusy: body?.captureBusy === true,
        liveCast: body?.liveCast === true,
        pageTimeout: body?.pageTimeout === true,
        userControl:
          body?.userControl === true || body?.reason === "user_control",
      };
      const result: ReadScreenshotResult = {
        status: response.status,
        error: screenshotErrorMessage(response.status, body?.error, flags),
        ...flags,
      };
      emitScreenshotUpdate(computerId, result);
      return result;
    }
    const body = await response.json().catch(() => null);
    const statusPayload = parseStructuredBusy(body);
    if (statusPayload) {
      emitScreenshotUpdate(computerId, statusPayload);
      return statusPayload;
    }
    const parsed = parseScreenshot(body);
    emitScreenshotUpdate(computerId, parsed);
    return parsed;
  } catch {
    const result: ReadScreenshotResult = { error: SCREEN_UNAVAILABLE_ZH };
    emitScreenshotUpdate(computerId, result);
    return result;
  }
}

export async function readScreenshot(
  computerId: string,
): Promise<ReadScreenshotResult> {
  const existing = inFlightScreenshots.get(computerId);
  if (existing) return existing;

  const pending = fetchScreenshotFrame(computerId);
  inFlightScreenshots.set(computerId, pending);
  try {
    return await pending;
  } finally {
    if (inFlightScreenshots.get(computerId) === pending) {
      inFlightScreenshots.delete(computerId);
    }
  }
}

function parseStructuredBusy(body: unknown): ReadScreenshotResult | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as {
    frame?: unknown;
    base64?: unknown;
    status?: unknown;
    error?: unknown;
    captureBusy?: unknown;
    liveCast?: unknown;
    pageTimeout?: unknown;
    userControl?: unknown;
    reason?: unknown;
  };
  if (typeof record.base64 === "string" && record.base64) return null;
  if (record.frame && typeof record.frame === "object") return null;
  const hasBusyState =
    record.frame === null ||
    record.captureBusy === true ||
    record.liveCast === true ||
    record.pageTimeout === true ||
    record.userControl === true ||
    typeof record.status === "number";
  if (!hasBusyState) return null;
  const status = typeof record.status === "number" ? record.status : undefined;
  const flags: ScreenshotErrorFlags = {
    captureBusy: record.captureBusy === true,
    liveCast: record.liveCast === true,
    pageTimeout: record.pageTimeout === true,
    userControl:
      record.userControl === true || record.reason === "user_control",
  };
  const message = typeof record.error === "string" ? record.error : undefined;
  return {
    ...(status !== undefined ? { status } : {}),
    error: screenshotErrorMessage(status, message, flags),
    ...flags,
  };
}

function parseScreenshot(body: unknown): {
  frame?: Screenshot;
  error?: string;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: SCREEN_UNAVAILABLE_ZH };
  }
  const frame = (body as { frame?: unknown }).frame ?? body;
  if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
    return { error: SCREEN_UNAVAILABLE_ZH };
  }
  const { base64, width, height } = frame as {
    base64?: unknown;
    width?: unknown;
    height?: unknown;
  };
  // A mistyped frame used to reach `atob` in the viewer and throw there. Refused here instead.
  if (
    typeof base64 !== "string" ||
    !base64 ||
    typeof width !== "number" ||
    !Number.isFinite(width) ||
    width <= 0 ||
    typeof height !== "number" ||
    !Number.isFinite(height) ||
    height <= 0
  ) {
    return { error: SCREEN_UNAVAILABLE_ZH };
  }
  return { frame: frame as Screenshot };
}

/** The frame a page was showing when a Bot opened it. */
export type PageFrame = { url: string; title: string | null; frame: string };

/**
 * What this turn had on screen when it opened its page, or nothing if it was never kept.
 *
 * Nothing here writes. The frame is taken on the server at the moment the navigation succeeds, which
 * is the only moment the screen is certainly showing the page that was asked for. Capturing it here
 * instead meant capturing it after the turn, from a computer other conversations are also driving,
 * and filing whatever it happened to show.
 */
async function fetchPageFrameOnce(
  computerId: string,
  toolCallId: string,
  cacheKey: string,
): Promise<PageFrame | null> {
  try {
    const response = await tryClient(
      `/api/computers/${computerId}/page-frame/${encodeURIComponent(toolCallId)}`,
    );
    if (!response.ok) return null;
    const body = (await response.json().catch(() => null)) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body)) return null;
    const frame = (body as { frame?: unknown }).frame;
    if (frame === null) {
      rememberEmptyPageFrame(cacheKey);
      return null;
    }
    if (!frame || typeof frame !== "object" || Array.isArray(frame)) {
      return null;
    }
    const { frame: image } = frame as { frame?: unknown };
    if (typeof image !== "string" || !image) return null;
    return frame as PageFrame;
  } catch {
    // A missing picture is a smaller sentence, not a broken conversation.
    return null;
  }
}

export async function readPageFrame(
  computerId: string,
  toolCallId: string,
): Promise<PageFrame | null> {
  const cacheKey = `${computerId}\0${toolCallId}`;
  if (emptyPageFrames.has(cacheKey)) return null;
  const inFlight = inFlightPageFrames.get(cacheKey);
  if (inFlight) return inFlight;

  const pending = fetchPageFrameOnce(computerId, toolCallId, cacheKey);
  inFlightPageFrames.set(cacheKey, pending);
  try {
    return await pending;
  } finally {
    if (inFlightPageFrames.get(cacheKey) === pending) {
      inFlightPageFrames.delete(cacheKey);
    }
  }
}
