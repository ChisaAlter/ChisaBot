import { QueryClient } from "@tanstack/react-query";
import { tryClient } from "@/lib/client";
import { pollingInterval } from "@/lib/polling";
import { urlHostname } from "../../../../shared/net/url-host";

/**
 * `GET /api/link-preview` 的前端一侧（从 rich-previews.tsx 拆出来，2026-10-29）：
 * 链接卡（正文里单独一行的链接、json-render 的 Link）和商品网格的预览图共用同一个查询缓存。
 */

export type LinkPreviewData = {
  url: string;
  finalUrl: string;
  title: string;
  siteName: string;
  domain: string;
  description: string;
  image: string | null;
  imageKind: "og" | "shot" | "direct" | "avatar" | "none";
  imagePending: boolean;
  favicon: string | null;
  /** 网页没取到（被拦 / 超时 / 不是网页）：只有域名和站点图标的兜底卡。 */
  degraded?: boolean;
  /** `image` 的像素宽高（DESIGN.md §83.2）；旧服务器 / 读不出时没有。 */
  imageWidth?: number;
  imageHeight?: number;
  /** GitHub 仓库的星标数。 */
  stars?: number;
  /** 视频链接（服务器以后会加，开发3 在做）：前端只用来叠播放角标，没有也行。 */
  kind?: "video" | (string & {});
  /** 视频缩略图（同上）。 */
  thumbnail?: string | null;
};

export class PreviewMissing extends Error {}

/**
 * 预览自己的查询缓存：不依赖页面上有没有 QueryClientProvider（频道记录、json-render 面板、测试都能直接用），
 * 也不和应用的其它查询混在一起。用的时候把它作为 `useQuery` 的第二个参数传进去。
 */
export const previewClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: false } },
});

/**
 * 这个标签页里取到过的预览（sessionStorage，审查模块 6 第 7 条）：刷新页面后链接卡先同步画成真卡，
 * 不先放骨架、预览回来再换（骨架是图片卡的高度，真卡可能是紧凑卡，换的时候整列消息会跳，桌面刷新 CLS 0.049）。
 * - 只存成功、图不在路上的；最多 {@link REMEMBER_MAX} 条、{@link REMEMBER_MS} 内有效，超了丢最旧的。
 * - 用 sessionStorage 不用 localStorage：只活到标签页关掉，聊天里出现过哪些链接不长期留在这台电脑上。
 * - 拿出来的当作「当时取到的」（initialDataUpdatedAt），过了 staleTime 照常在后台再取一次。
 */
const REMEMBER_KEY = "chisabot.link-previews.v1";
const REMEMBER_MAX = 80;
const REMEMBER_MS = 6 * 60 * 60_000;
type Remembered = Record<string, { at: number; data: LinkPreviewData }>;

function readRemembered(): Remembered {
  try {
    const raw = globalThis.sessionStorage?.getItem(REMEMBER_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === "object" ? (parsed as Remembered) : {};
  } catch {
    return {};
  }
}

let remembered: Remembered | null = null;

function rememberedAll(): Remembered {
  if (!remembered) remembered = readRemembered();
  return remembered;
}

export function rememberPreview(url: string, data: LinkPreviewData) {
  if (data.imagePending) return;
  try {
    const all = rememberedAll();
    all[url] = { at: Date.now(), data };
    const keys = Object.keys(all).sort(
      (a, b) => (all[a]?.at ?? 0) - (all[b]?.at ?? 0),
    );
    for (const k of keys.slice(0, Math.max(0, keys.length - REMEMBER_MAX)))
      delete all[k];
    globalThis.sessionStorage?.setItem(REMEMBER_KEY, JSON.stringify(all));
  } catch {
    // 存不下（隐私模式 / 满了）就算了，只是刷新后多放一次骨架。
  }
}

/** 给 useQuery 的 initialData：这个标签页里取到过就同步返回，没有就是空对象。 */
export function rememberedPreview(url: string): {
  initialData?: LinkPreviewData;
  initialDataUpdatedAt?: number;
} {
  const hit = rememberedAll()[url];
  if (
    !hit ||
    Date.now() - hit.at > REMEMBER_MS ||
    typeof hit.data?.title !== "string"
  )
    return {};
  return {
    initialData: sanitizeLinkPreview(hit.data),
    initialDataUpdatedAt: hit.at,
  };
}

/**
 * 微信 / 知乎 / 小红书及常见反爬安全验证页标题特征。
 * 命中时不把验证页提示当作正常网页标题展示，而是降级为域名兜底卡。
 */
const ANTI_BOT_CHALLENGE_TITLE_RE =
  /^(?:环境异常|当前环境异常|请完成验证|完成验证后即可继续访问|安全验证|百度安全验证|人机验证|访问验证|滑动验证|安全限制|访问异常|操作频繁|微信公众平台安全验证|系统繁忙|验证您是真人|Just a moment\.{0,3}|Attention Required! \| Cloudflare|Verify you are human|Are you a robot\??|Human verification|Security check|Access denied|Checking your browser)(?:[\s.!…]*$|[\s]*[-|–—·:：]\s*.*$)/i;

const ANTI_BOT_CHALLENGE_PHRASE_RE =
  /(?:当前环境异常|请完成(?:安全)?验证|完成验证后即可继续访问|微信公众平台安全验证|安全验证\s*[-–—|]\s*知乎|小红书.*(?:安全限制|请完成验证)|你似乎来到了没有知识存在的荒原)/i;

/** 判断链接预览标题是否属于微信 / 知乎 / 小红书等反爬或人机验证页。 */
export function isAntiBotChallengeTitle(
  title: string | null | undefined,
): boolean {
  const clean =
    typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  if (!clean) return false;
  return (
    ANTI_BOT_CHALLENGE_TITLE_RE.test(clean) ||
    ANTI_BOT_CHALLENGE_PHRASE_RE.test(clean)
  );
}

/** 对预览数据执行反爬标题清洗：命中反爬验证页时安全降级为域名标题并清空误导摘要。 */
export function sanitizeLinkPreview(data: LinkPreviewData): LinkPreviewData {
  if (!isAntiBotChallengeTitle(data.title)) return data;
  const fallbackDomain = data.domain || hostOf(data.url);
  return {
    ...data,
    title: fallbackDomain,
    description: "",
    image: null,
    imageKind: "none",
    imagePending: false,
    degraded: true,
  };
}

/**
 * Hover 前纯缓存零网络探测：
 * 1. 先查 TanStack Query 内存缓存；
 * 2. 再查同标签页 `sessionStorage` 缓存；
 * 3. 自动过一遍反爬验证页标题过滤。
 * 绝不发起任何网络请求，未命中返回 `null`。
 */
export function peekCachedLinkPreview(url: string): LinkPreviewData | null {
  const normalized = url.trim();
  if (!normalized) return null;
  const inMemory = previewClient.getQueryData<LinkPreviewData>([
    "link-preview",
    normalized,
  ]);
  if (inMemory && typeof inMemory.title === "string") {
    return sanitizeLinkPreview(inMemory);
  }
  const stored = rememberedPreview(normalized).initialData;
  if (stored && typeof stored.title === "string") {
    return sanitizeLinkPreview(stored);
  }
  return null;
}

/** 测试用：清掉内存里的那份（sessionStorage 由测试自己清）。 */
export function forgetRememberedPreviews() {
  remembered = null;
}

async function fetchPreview(url: string): Promise<LinkPreviewData> {
  const response = await tryClient(
    `/api/link-preview?url=${encodeURIComponent(url)}`,
    // 服务端会串行抓页面 + JSON 接口 + og:image（每跳 guardedFetch 8s），加起来可超默认 30s——不设请求超时。
    { timeoutMs: 0 },
  );
  if (!response.ok) throw new PreviewMissing(String(response.status));
  const body = (await response.json().catch(() => null)) as {
    preview?: LinkPreviewData;
  } | null;
  if (!body?.preview || typeof body.preview.title !== "string")
    throw new PreviewMissing("bad body");
  const clean = sanitizeLinkPreview(body.preview);
  rememberPreview(url, clean);
  return clean;
}

/** 服务端截图/转存异步进行中（`imagePending`）的最大轮询次数（每次 2.5s，约 30s）；达上限后停止轮询并由 UI 收敛至退化态。 */
export const PREVIEW_PENDING_POLL_MAX = 12;

/** 读取某链接在 `previewClient` 中的已刷新次数（与 `previewQuery` 的 `refetchInterval` 上限共用单一真相）。 */
export function previewPollCount(url: string): number {
  return (
    previewClient.getQueryState<LinkPreviewData>(["link-preview", url])
      ?.dataUpdateCount ?? 0
  );
}

export function previewQuery(url: string) {
  return {
    queryKey: ["link-preview", url] as const,
    queryFn: () => fetchPreview(url),
    staleTime: 10 * 60_000,
    gcTime: 30 * 60_000,
    retry: (failures: number, error: unknown) =>
      !(error instanceof PreviewMissing) && failures < 1,
    refetchOnWindowFocus: false,
    // 截图在服务器后台做：先拿到标题，图还在路上时每 2.5 秒问一次，最多约 30 秒。
    refetchInterval: pollingInterval<LinkPreviewData>({
      intervalMs: (query) =>
        query.state.data?.imagePending &&
        (query.state.dataUpdateCount ?? 0) < PREVIEW_PENDING_POLL_MAX
          ? 2500
          : false,
    }),
    refetchIntervalInBackground: false,
  };
}

export function hostOf(url: string): string {
  return urlHostname(url, { fallback: "url" });
}
