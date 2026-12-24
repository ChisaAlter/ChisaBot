import {
  IconArrowUpRight,
  IconMessageReply,
  IconPlayerPlayFilled,
} from "@tabler/icons-react";
import { useQuery } from "@tanstack/react-query";
import {
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import { useDocumentEvent } from "@/hooks";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import { useT } from "@/lib/i18n";
import {
  cleanLinkTitle,
  type GivenLinkFields,
  linkHost,
  mergeLinkFields,
  needsLinkPreview,
} from "@/lib/rich-previews/link-fields";
import { cn } from "@/lib/utils";
import {
  peekCachedLinkPreview,
  previewClient,
  previewQuery,
  rememberedPreview,
} from "./link-preview-query";
import "./link-card.css";

/**
 * 链接卡（2026-10-29，照 Hark；DESIGN.md §48）。正文里单独一行的链接和 json-render 的 Link 共用这一个组件。
 *
 * - 卡片：深色半透明底、大圆角、柔和阴影，不用模糊。上半部是内缩一圈、自带圆角的预览图，下面两行标题（600），
 *   再下面一行灰色小字「站点 · 补充信息」。没有图时同一张竖卡，图区画生成的横幅（站点主色渐变 + 图标/头像/首字）。
 * - 图片区跟着图片的宽高比（{@link linkMediaRatio}）：先用服务器量的 og:image 宽高；不知道时 GitHub 按 2:1、
 *   其它按 1.91:1 占位。骨架用同一个比例，内容到了不跳。
 * - 一条回复里多个链接：{@link LinkCardStack} 叠成错落的一叠（{@link linkStackSlots}）。
 * - 字段：给的优先，缺的用 `/api/link-preview` 补（{@link mergeLinkFields}）。
 * - 样式在 ./link-card.css，类名都以 lc- 开头。
 * - 结构（审查模块 6）：外层 `.lc-item` 负责位置（叠放的槽位、悬停抬起、层级），里面是 `<a class="lc-card">`，
 *   「追问」按钮是 `<a>` 的兄弟元素，不嵌在链接里（不嵌套交互元素；触屏上也不会被链接区接住点击）。
 */

export type LinkStackSlot = "main" | "left" | "right";

/**
 * 一个来源 / 链接的数据（和 #391 `shared/reply-sources.ts` 的 `ReplySources.sources[i]` 同形：
 * `{ url, title, site, toolCallId }`），以后来源卡组可以直接 `<LinkCard {...source} />` /
 * `<LinkCardStack items={sources} />`，不用转换。标题一律当纯文本渲染（不走 innerHTML / markdown）。
 */
export type LinkSourceFields = {
  url: string;
  title?: string | null;
  /** 站点名（同 `siteName`；来源格式里叫 `site`）。 */
  site?: string | null;
  /** 产生这个来源的工具调用（来源卡组用来回指那一步）；卡片上只写进 data-tool-call。 */
  toolCallId?: string | null;
};

export type LinkCardProps = GivenLinkFields &
  LinkSourceFields & {
    /** 在一叠卡里的位置（{@link LinkCardStack} 给）；不给就是单独一张卡。 */
    slot?: LinkStackSlot;
    /** 一叠里的序号（层级、测试用）。 */
    stackIndex?: number;
    /** 一叠里的总张数（用于区分 2 张双卡扇形与 3 张品字扇形）。 */
    stackTotal?: number;
    /** 层级（主位的卡在最前）。 */
    layer?: number;
    /** 一叠里的卡被点 / 聚焦时交给外层决定要不要挪到主位。 */
    onStackClick?: (event: ReactMouseEvent<HTMLAnchorElement>) => void;
    onStackFocus?: (event: ReactFocusEvent<HTMLAnchorElement>) => void;
    /** GalleryDeck 叠放态类名（is-front / is-left / is-right / is-far）。 */
    deckStateClass?: string;
    /** 处于 2–3 张画廊叠放容器内时为 true。 */
    isDeckCard?: boolean;
    onDeckMouseEnter?: () => void;
    onDeckFocus?: () => void;
    onDeckKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
    cardLinkRef?: (el: HTMLAnchorElement | null) => void;
    /** 显示「追问」按钮（默认显示）。 */
    followup?: boolean;
    className?: string;
  };

// ---------------------------------------------------------------------------------------------
// 图片区宽高比
// ---------------------------------------------------------------------------------------------

/** 不知道 og:image 多大时的占位比例：常见分享图 1200×630。 */
export const LINK_CARD_FALLBACK_RATIO = 1.91;
/** GitHub 的 og:image 是 1200×600。 */
export const LINK_CARD_GITHUB_RATIO = 2;
const MIN_RATIO = 4 / 3;
/**
 * 比这个窄的图（CSS 像素，= 单张卡的宽）算小图：放大会糊、cover 还会裁掉一块，所以按原始尺寸整张放在框里居中，
 * 不放大、不裁（审查模块 6：172×178 的直链图被放大成 287×294 再裁掉）。
 */
export const LINK_CARD_SMALL_IMAGE = 280;
const MAX_RATIO = 2.4;

export type LinkMediaRatio = {
  /** 写进 `aspect-ratio` 的值（宽 / 高）。 */
  ratio: number;
  /** 宽高从哪来：服务器量的 / GitHub 占位 / 通用占位。 */
  source: "image" | "github" | "fallback";
  /** 接近方形（logo）：整张放进框里，不裁。 */
  square: boolean;
};

function isGithub(url: string): boolean {
  const host = linkHost(url).toLowerCase();
  return host === "github.com" || host.endsWith(".github.com");
}

/**
 * 图片区的宽高比：有宽高就按原图比例（限制在 4:3 – 2.4:1，宽图完整显示不裁）；接近方形的按 4:3 框、整张放进去；
 * 没有宽高时 GitHub 2:1、其它 1.91:1。
 */
export function linkMediaRatio(
  width: number | null | undefined,
  height: number | null | undefined,
  url: string,
): LinkMediaRatio {
  if (width && height && width > 0 && height > 0) {
    const raw = width / height;
    if (raw < 1.25) return { ratio: MIN_RATIO, source: "image", square: true };
    const ratio = Math.min(MAX_RATIO, Math.max(MIN_RATIO, raw));
    return {
      ratio: Math.round(ratio * 1000) / 1000,
      source: "image",
      square: false,
    };
  }
  if (isGithub(url))
    return { ratio: LINK_CARD_GITHUB_RATIO, source: "github", square: false };
  return { ratio: LINK_CARD_FALLBACK_RATIO, source: "fallback", square: false };
}

// ---------------------------------------------------------------------------------------------
// 一叠卡的槽位
// ---------------------------------------------------------------------------------------------

/** 一叠卡第一次出现时哪张在主位：三张时中间那张，其余第一张。 */
export function defaultLinkStackPrimary(total: number): number {
  return total >= 3 ? 1 : 0;
}

/**
 * 槽位分配：主位那张居中、抬高、在最前、不倾斜；其余按原来的顺序放进左右两个倾斜的槽位。
 * - 1 张：只有主位。
 * - 2 张：主位 + 右槽。
 * - 3 张：剩下两张按顺序放左槽、右槽。
 */
export function linkStackSlots(
  total: number,
  primary: number,
): LinkStackSlot[] {
  const n = Math.max(0, Math.min(3, Math.floor(total)));
  if (n === 0) return [];
  const main = Math.min(Math.max(0, Math.floor(primary)), n - 1);
  const rest: LinkStackSlot[] = n === 2 ? ["right"] : ["left", "right"];
  const slots: LinkStackSlot[] = [];
  let k = 0;
  for (let i = 0; i < n; i++)
    slots.push(i === main ? "main" : (rest[k++] ?? "right"));
  return slots;
}

/** 每个槽位的变换参数（CSS 变量；位移按卡宽算，手机上跟着缩）。只改 transform，不改布局。 */
export const LINK_STACK_GEOMETRY: Record<
  LinkStackSlot,
  { x: number; y: number; rot: number; scale: number }
> = {
  main: { x: 0, y: 0, rot: 0, scale: 1 },
  left: { x: -1, y: 0.32, rot: -4, scale: 0.94 },
  right: { x: 1, y: 0.4, rot: 3.5, scale: 0.94 },
};

function slotStyle(
  slot: LinkStackSlot | undefined,
  layer: number | undefined,
  total: number,
) {
  if (!slot) return undefined;
  const g = LINK_STACK_GEOMETRY[slot];
  const isTwoDeck = total === 2;
  const rot =
    isTwoDeck && slot === "main"
      ? -2.5
      : isTwoDeck && slot === "right"
        ? 3.5
        : g.rot;
  return {
    "--lc-sx": String(g.x),
    "--lc-sy": String(g.y),
    "--lc-rot": `${rot}deg`,
    "--lc-sc": String(g.scale),
    zIndex: layer ?? 1,
  } as CSSProperties;
}

/** 认得的站点用品牌色做横幅渐变（DESIGN.md §48.2，压暗保证白字 WCAG AA ≥ 4.5:1）。 */
const BRAND_GRADIENTS: Record<string, readonly [string, string]> = {
  "github.com": ["#24292f", "#454c54"],
  "gitlab.com": ["#b8420c", "#5232a3"],
  "youtube.com": ["#bd0022", "#7d0016"],
  "bilibili.com": ["#b52d59", "#00698f"],
  "zhihu.com": ["#0050c7", "#003487"],
  "x.com": ["#14171a", "#363c42"],
  "twitter.com": ["#0c65ab", "#084573"],
  "wikipedia.org": ["#4e5663", "#2b3038"],
  "npmjs.com": ["#b02c2b", "#701b1a"],
};

/** 横幅的两个渐变色：品牌色，或按域名算一个稳定的低亮度色相（HSL L <= 42%，保白字 WCAG AA）。 */
export function bannerGradient(domain: string): readonly [string, string] {
  const host = domain.toLowerCase().replace(/^(www|m)\./, "");
  const brand =
    BRAND_GRADIENTS[host] ??
    Object.entries(BRAND_GRADIENTS).find(([d]) => host.endsWith(`.${d}`))?.[1];
  if (brand) return brand;
  let hash = 0;
  for (const ch of host) hash = (hash * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
  const hue = hash % 360;
  return [`hsl(${hue} 58% 38%)`, `hsl(${(hue + 38) % 360} 56% 28%)`];
}

/** 横幅上那一行字：只有 GitHub 有（owner/repo）；其它站返回 null（域名已经在标题下面那行，不重复）。 */
export function bannerLabel(url: string): string | null {
  try {
    const u = new URL(url);
    if (/^(www\.)?github\.com$/i.test(u.hostname)) {
      const [owner, repo] = u.pathname.split("/").filter(Boolean);
      if (owner && repo) return `${owner}/${repo.replace(/\.git$/, "")}`;
      if (owner) return owner;
    }
  } catch {
    /* 不是网址 */
  }
  return null;
}

function initialOf(label: string): string {
  const ch = Array.from(label.replace(/^www\./i, "").trim())[0] ?? "?";
  return ch.toUpperCase();
}

/** 没有预览图时图区画的横幅（和预览图同一个框，尺寸不变）。 */
function LinkBanner({
  domain,
  label,
  avatar,
  favicon,
  onAvatarError,
  onIconError,
}: {
  domain: string;
  label: string | null;
  avatar: string | null;
  favicon: string | null;
  onAvatarError: () => void;
  onIconError: () => void;
}) {
  const [from, to] = bannerGradient(domain);
  return (
    <span
      className="lc-banner"
      data-testid="link-card-banner"
      style={{ backgroundImage: `linear-gradient(135deg, ${from}, ${to})` }}
    >
      {avatar ? (
        <img
          alt=""
          className="lc-banner-avatar"
          decoding="async"
          height={72}
          loading="lazy"
          onError={onAvatarError}
          referrerPolicy="no-referrer"
          src={avatar}
          width={72}
        />
      ) : favicon ? (
        <span className="lc-banner-mark">
          <img
            alt=""
            decoding="async"
            height={28}
            loading="lazy"
            onError={onIconError}
            referrerPolicy="no-referrer"
            src={favicon}
            width={28}
          />
        </span>
      ) : (
        <span aria-hidden className="lc-banner-mark lc-banner-letter">
          {initialOf(label ?? domain)}
        </span>
      )}
      {label ? <span className="lc-banner-label">{label}</span> : null}
    </span>
  );
}

// ---------------------------------------------------------------------------------------------
// 卡片
// ---------------------------------------------------------------------------------------------

function safeHref(url: unknown): string | null {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url.trim())) return null;
  try {
    return new URL(url.trim()).toString();
  } catch {
    return null;
  }
}

type ImageAttempt = {
  key: string | null;
  src: string | null;
  broken: boolean;
  square: boolean;
  /** 加载出来才知道的原图宽度比卡窄（服务器没给宽高时）。 */
  small: boolean;
};

function freshAttempt(image: string | null): ImageAttempt {
  return { key: image, src: image, broken: false, square: false, small: false };
}

function isSquarish(img: HTMLImageElement): boolean {
  return img.naturalHeight > 0 && img.naturalWidth / img.naturalHeight < 1.25;
}

function isSmallImage(width: number | null | undefined): boolean {
  return Boolean(width && width > 0 && width < LINK_CARD_SMALL_IMAGE);
}

/** 取预览时的占位：和有图的卡同一个尺寸（同一个图片比例）。给了标题就先把标题写上。 */
export function LinkCardSkeleton({
  url = "",
  title,
  site,
  slot,
  stackIndex,
  stackTotal = 3,
  layer,
  isDeckCard = false,
  deckStateClass,
  className,
}: {
  url?: string;
  title?: string | null;
  site?: string | null;
  slot?: LinkStackSlot;
  stackIndex?: number;
  stackTotal?: number;
  layer?: number;
  isDeckCard?: boolean;
  deckStateClass?: string;
  className?: string;
}) {
  const media = linkMediaRatio(null, null, url);
  return (
    <div
      aria-hidden
      className={cn(
        "lc-item lc-card lc-skel",
        isDeckCard && "gallery-deck-card",
        deckStateClass,
        className,
      )}
      data-idx={isDeckCard ? stackIndex : undefined}
      data-layout="image"
      data-stack-slot={slot}
      data-surface="control"
      data-testid="link-card-skeleton"
      style={slotStyle(slot, layer, stackTotal)}
    >
      <span
        className="lc-media lc-skel-block"
        data-ratio={media.source}
        style={{ aspectRatio: String(media.ratio) }}
      />
      <span className="lc-body">
        {title ? (
          <span className="lc-title">{title}</span>
        ) : (
          <span className="lc-title">
            <span className="lc-skel-bar" style={{ width: "86%" }} />
            <span className="lc-skel-bar" style={{ width: "58%" }} />
          </span>
        )}
        {site ? (
          <span className="lc-meta">{site}</span>
        ) : (
          <span className="lc-meta">
            <span className="lc-skel-bar" style={{ width: "42%" }} />
          </span>
        )}
      </span>
    </div>
  );
}

export function LinkCard({
  url,
  slot,
  stackIndex,
  stackTotal = 3,
  layer,
  onStackClick,
  onStackFocus,
  deckStateClass,
  isDeckCard = false,
  onDeckMouseEnter,
  onDeckFocus,
  onDeckKeyDown,
  cardLinkRef,
  followup = true,
  className,
  site,
  toolCallId,
  ...rest
}: LinkCardProps) {
  const t = useT();
  const given: GivenLinkFields = {
    ...rest,
    siteName: rest.siteName ?? site ?? null,
  };
  const href = safeHref(url);
  const needs = Boolean(href) && needsLinkPreview(given, href ?? undefined);
  const cached = href ? peekCachedLinkPreview(href) : null;
  const query = useQuery(
    {
      ...previewQuery(href ?? ""),
      enabled: needs,
      // 刷新或 Hover 前：先零网络命中本地缓存（内存 / sessionStorage + 反爬过滤），不闪烁骨架。
      ...(needs && href ? rememberedPreview(href) : {}),
    },
    previewClient,
  );
  const fields = mergeLinkFields(href ?? url, given, query.data ?? cached);
  const [iconBroken, setIconBroken] = useState(false);
  // 这张图试到哪一步了。按地址记：预览到了 / 换了一张图，就从头试（同一次渲染里就换，不等 effect，免得先闪一下图标）。
  const [attempt, setAttempt] = useState<ImageAttempt>(() =>
    freshAttempt(fields.image),
  );
  const img =
    attempt.key === fields.image ? attempt : freshAttempt(fields.image);

  if (!href) return null;
  const waiting = needs && query.isPending && !query.isError;
  const loading = waiting && !cached && !fields.image;

  // 一律竖版大卡（§48.2）：预览拉取中先呈现可点击的链接卡骨架（保留原链接直达，避免正文移除裸网址后卡片长期不可点）；
  // 取完后无预览图时图区画横幅，不再收成小横卡。
  const title = cleanLinkTitle(fields.title);
  const favicon = !loading && fields.favicon && !iconBroken ? fields.favicon : null;
  const line =
    fields.extra &&
    !fields.site.toLowerCase().includes(fields.extra.toLowerCase())
      ? `${fields.site} · ${fields.extra}`
      : fields.site;
  const media = linkMediaRatio(fields.imageWidth, fields.imageHeight, href);
  const square = media.square || img.square;
  // 小图（比卡窄）：按原始尺寸整张放进框里居中，不放大、不裁。
  const small = isSmallImage(fields.imageWidth) || img.small;
  const video = fields.kind === "video";
  const size =
    fields.imageWidth && fields.imageHeight
      ? { width: fields.imageWidth, height: fields.imageHeight }
      : { width: 1200, height: Math.round(1200 / media.ratio) };
  const showPhoto = !loading && Boolean(img.src) && !img.broken && !fields.imageAvatar;
  const avatar = !loading && fields.imageAvatar && img.src && !img.broken ? img.src : null;

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 外层画廊卡容器仅代理悬停与焦点冒泡，真实交互控件为内部的 <a> 与追问 <button>
    <div
      className={cn(
        "lc-item",
        isDeckCard && "gallery-deck-card",
        deckStateClass,
        className,
      )}
      data-idx={isDeckCard ? stackIndex : undefined}
      data-index={stackIndex}
      data-layout="image"
      data-primary={slot === "main" ? "" : undefined}
      data-stack-slot={slot}
      onFocus={onDeckFocus}
      onKeyDown={onDeckKeyDown}
      onMouseEnter={onDeckMouseEnter}
      style={slotStyle(slot, layer, stackTotal)}
    >
      <a
        aria-label={`${title}（${line}），在新窗口打开`}
        className={cn("lc-card", loading && "lc-loading")}
        data-degraded={
          !loading && (fields.degraded || (needs && query.isError))
            ? ""
            : undefined
        }
        data-kind={video ? "video" : undefined}
        data-layout="image"
        data-loading={loading ? "" : undefined}
        data-surface="control"
        data-testid="link-card"
        data-tool-call={toolCallId ?? undefined}
        href={href}
        onClick={(event) => {
          event.stopPropagation();
          onStackClick?.(event);
        }}
        onFocus={onStackFocus}
        ref={cardLinkRef}
        rel="noopener noreferrer"
        target="_blank"
        title={
          fields.description
            ? `${title}\n${fields.description}`
            : (query.data?.finalUrl ?? href)
        }
      >
        <span
          className={cn("lc-media", loading && "lc-skel-block")}
          data-ratio={media.source}
          data-fit={showPhoto && (square || small) ? "contain" : undefined}
          data-square={showPhoto && square ? "" : undefined}
          style={{ aspectRatio: String(media.ratio) }}
        >
          {loading ? null : showPhoto && img.src ? (
            <>
              <img
                alt=""
                decoding="async"
                draggable={false}
                height={size.height}
                loading="lazy"
                onError={() => {
                  if (fields.imageFallback && img.src !== fields.imageFallback)
                    setAttempt({ ...img, src: fields.imageFallback });
                  else setAttempt({ ...img, broken: true });
                }}
                onLoad={(event) => {
                  const sq = isSquarish(event.currentTarget);
                  const sm = isSmallImage(event.currentTarget.naturalWidth);
                  if (sq !== img.square || sm !== img.small)
                    setAttempt({ ...img, square: sq, small: sm });
                }}
                referrerPolicy="no-referrer"
                src={img.src ?? undefined}
                width={size.width}
              />
              {video ? (
                // 视频：图上叠一个播放角标（不模糊、不接事件，点它就是点卡片）。
                <span
                  aria-hidden
                  className="lc-play"
                  data-testid="link-card-play"
                >
                  <IconPlayerPlayFilled />
                </span>
              ) : null}
            </>
          ) : (
            <LinkBanner
              avatar={avatar}
              domain={fields.domain}
              favicon={favicon}
              label={bannerLabel(href)}
              onAvatarError={() => setAttempt({ ...img, broken: true })}
              onIconError={() => setIconBroken(true)}
            />
          )}
        </span>
        <span className="lc-body">
          <span className="lc-title">{title}</span>
          <span className="lc-meta">
            {favicon ? (
              <img
                alt=""
                className="lc-icon"
                decoding="async"
                height={14}
                loading="lazy"
                onError={() => setIconBroken(true)}
                referrerPolicy="no-referrer"
                src={favicon}
                width={14}
              />
            ) : null}
            <span className="lc-site">{line}</span>
          </span>
        </span>
        <IconArrowUpRight aria-hidden className="lc-go" />
      </a>
      {followup ? (
        // 「追问」是链接的兄弟元素，不嵌在 <a> 里（读屏不会读成链接的一部分；看不见的时候也接不住点击，见 CSS）。
        <button
          aria-label={t("bubbles.followupAria", { title })}
          className="lc-followup"
          data-testid="card-followup-btn"
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            dispatchComposerQuote({
              text: `${title} (${href})`,
              source: `链接 · ${line}`,
            });
          }}
          title={t("bubbles.followupTitle", { title })}
          type="button"
        >
          <IconMessageReply aria-hidden="true" className="size-3.5" />
          <span>{t("bubbles.followup")}</span>
        </button>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// 一叠卡
// ---------------------------------------------------------------------------------------------

export type LinkStackItem = LinkSourceFields & {
  meta?: string | null;
  image?: string | null;
  description?: string | null;
};

/** 换主位后的锁定时间：不短于 link-card.css 的 transition（--dur-2，220ms）。这段时间里不再换主位，免得卡片在指针下来回换。 */
export const LINK_STACK_MOVE_MS = 250;

function cardIndexOf(target: EventTarget | null): number | null {
  const el =
    target instanceof Element
      ? target.closest<HTMLElement>(".lc-item[data-index]")
      : null;
  if (!el) return null;
  const n = Number(el.dataset.index);
  return Number.isInteger(n) ? n : null;
}

function isFocusVisible(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return false;
  }
}

/**
 * 一条回复里的多个链接（最多 3 个）：文字气泡下面一叠错落的卡。
 *
 * - 主位（居中、抬高、最前、不倾斜）+ 左右两个倾斜槽位（{@link linkStackSlots}）。
 * - 鼠标移到哪张卡上，那张就挪到主位；鼠标移开后**保持最后一张在主位**，不复位。
 *   挪动期间（{@link LINK_STACK_MOVE_MS}）不换；挪完时指针下面如果换成了别的卡，要等指针离开那张卡再进来才换，
 *   免得卡片在静止的指针下来回跳。
 * - 触屏：第一次点把卡挪到主位、不打开；点主位的卡才打开。鼠标点击直接打开。
 * - 键盘聚焦（:focus-visible）也挪到主位。
 * - 只改 transform（槽位写成 CSS 变量），层级跟着主位换；减少动态效果时没有过渡，直接切换（CSS）。
 */
function deckCardStateClass(
  index: number,
  activeIdx: number | null,
): string | undefined {
  if (activeIdx === null) return undefined;
  if (index === activeIdx) return "is-front";
  if (index < activeIdx) {
    return activeIdx - index > 1 ? "is-left is-far" : "is-left";
  }
  return index - activeIdx > 1 ? "is-right is-far" : "is-right";
}

export function LinkCardStack({
  items,
  pending = false,
  pendingUrl,
  align = "start",
}: {
  items: readonly LinkStackItem[];
  /** 流式中最后一行像是一行链接：多放一个骨架占位。 */
  pending?: boolean;
  /** 骨架那行已经写出来的网址：骨架按它的站点定图片比例，和出来的真卡一样大。 */
  pendingUrl?: string;
  align?: "start" | "end";
}) {
  // 流式中也照样出最多 3 张真卡；还没满 3 张时才多放一个骨架。
  const shown = items.slice(0, 3);
  const withSkeleton = pending && shown.length < 3;
  const total = shown.length + (withSkeleton ? 1 : 0);
  // 用户悬停 / 聚焦 / 点过之前不记主位：卡片流式进来时跟着张数重算默认（1 → 3 张时换到中间那张）；
  // 选过之后保持用户选的那张，再进来卡也不动。
  const [chosen, setChosen] = useState<number | null>(null);
  // GalleryDeck 悬停与键盘焦点双态分离：Tab 聚焦侧卡后鼠标移出卡组不清除键盘置顶态。
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [focusedIdx, setFocusedIdx] = useState<number | null>(null);
  const activeIdx = hoveredIdx ?? focusedIdx;
  const cardLinksRef = useRef<Array<HTMLAnchorElement | null>>([]);
  const lockUntil = useRef(0);
  // 换完主位后指针下的那张卡：指针离开它之前不算「移到这张卡上」。
  const ignore = useRef<number | "next" | null>(null);
  const pointerType = useRef<string>("mouse");
  // 触屏长按显示卡上的浮层按钮（[data-reveal]）：450ms 不动触发；松手/滑动取消；
  // 长按后松手那一下 click 不能误开链接（swallowClick 吃掉一次）。
  const stackRef = useRef<HTMLDivElement>(null);
  const pressTimer = useRef(0);
  const pressPoint = useRef<{ x: number; y: number } | null>(null);
  const swallowClick = useRef(false);

  const clearRevealed = useCallback(() => {
    stackRef.current
      ?.querySelectorAll(".lc-item[data-reveal]")
      .forEach((el) => {
        el.removeAttribute("data-reveal");
      });
  }, []);

  useDocumentEvent(
    "pointerdown",
    (event) => {
      const target = event.target as Element | null;
      if (stackRef.current && !stackRef.current.contains(target))
        clearRevealed();
    },
    true,
  );
  if (total === 0) return null;
  const main = Math.min(chosen ?? defaultLinkStackPrimary(total), total - 1);
  const slots = linkStackSlots(total, main);
  const isStack = total > 1;
  const effectiveActive =
    isStack && activeIdx !== null && activeIdx < total ? activeIdx : null;

  const promote = (index: number) => {
    if (index === main) {
      // 移到 / 聚焦的就是主位那张：也算用户选过了，之后再进来卡不换主位。
      if (chosen === null) setChosen(index);
      return;
    }
    setChosen(index);
    lockUntil.current = performance.now() + LINK_STACK_MOVE_MS;
    ignore.current = "next";
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointerType.current = event.pointerType;
    if (pressPoint.current) {
      const dx = event.clientX - pressPoint.current.x;
      const dy = event.clientY - pressPoint.current.y;
      if (dx * dx + dy * dy > 64) {
        pressPoint.current = null;
        window.clearTimeout(pressTimer.current);
      }
    }
    if (event.pointerType !== "mouse" || !isStack) return;
    if (performance.now() < lockUntil.current) return;
    const index = cardIndexOf(event.target);
    if (ignore.current === "next") ignore.current = index;
    if (index === null) {
      ignore.current = null;
      return;
    }
    if (ignore.current === index) return;
    ignore.current = null;
    promote(index);
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    pointerType.current = event.pointerType;
    window.clearTimeout(pressTimer.current);
    if (event.pointerType === "mouse") {
      pressPoint.current = null;
      return;
    }
    pressPoint.current = { x: event.clientX, y: event.clientY };
    const item =
      event.target instanceof Element ? event.target.closest(".lc-item") : null;
    // 上一次长按松手若没产生 click（拖出卡面），swallowClick 还挂着——下一次按下说明释放点击已过，清掉，
    // 否则它会把用户真正想点的「追问」吞掉。
    swallowClick.current = false;
    // 按到别的卡上就立刻收起原来那张的浮层，不等 450ms。
    const revealed = stackRef.current?.querySelector(".lc-item[data-reveal]");
    if (revealed && revealed !== item) clearRevealed();
    pressTimer.current = window.setTimeout(() => {
      if (!item) return;
      clearRevealed();
      item.setAttribute("data-reveal", "");
      swallowClick.current = true;
    }, 450);
  };

  const onPointerUpOrCancel = () => {
    pressPoint.current = null;
    window.clearTimeout(pressTimer.current);
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!swallowClick.current) return;
    swallowClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    // 触屏长按 <a> 会弹系统链接菜单 / 预览，和「长按显示追问」冲突；鼠标右键照旧。
    if (pointerType.current !== "mouse") event.preventDefault();
  };

  const handleDeckKeyDown = (
    idx: number,
    event: ReactKeyboardEvent<HTMLElement>,
  ) => {
    if (!isStack || shown.length < 2) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = (idx + 1) % shown.length;
      setHoveredIdx(null);
      setFocusedIdx(next);
      promote(next);
      cardLinksRef.current[next]?.focus();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = (idx - 1 + shown.length) % shown.length;
      setHoveredIdx(null);
      setFocusedIdx(prev);
      promote(prev);
      cardLinksRef.current[prev]?.focus();
    }
  };

  const layers = slots.map((slot, i) => {
    if (effectiveActive !== null) {
      if (i === effectiveActive) return 10;
      return Math.abs(i - effectiveActive) > 1 ? 1 : 2;
    }
    return slot === "main" ? 3 : slot === "left" ? 1 : 2;
  });

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: 容器只代理指针 / 长按 / 点击捕获，键盘入口在内部的链接和「追问」按钮上
    <div
      className="lc-stack"
      data-align={align}
      data-count={total}
      data-deck={isStack ? "" : undefined}
      data-testid="link-cards"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
          setFocusedIdx(null);
        }
      }}
      onClickCapture={onClickCapture}
      onContextMenu={onContextMenu}
      onMouseLeave={() => {
        setHoveredIdx(null);
      }}
      onPointerCancel={onPointerUpOrCancel}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUpOrCancel}
      ref={stackRef}
      style={
        {
          "--lc-left": slots.includes("left") ? "1" : "0",
          "--lc-right": slots.includes("right") ? "1" : "0",
        } as CSSProperties
      }
    >
      <div
        className={cn(
          "lc-stack-track",
          isStack && "gallery-deck is-links",
          isStack && align === "end" && "is-end",
        )}
        data-active={
          effectiveActive !== null ? String(effectiveActive) : undefined
        }
        data-count={isStack ? total : undefined}
      >
        {shown.map((item, i) => (
          <LinkCard
            // 同一个网址可能出现两次（来源列表不一定去重），带上序号免得 key 撞。
            // biome-ignore lint/suspicious/noArrayIndexKey: 同上——位置序是唯一能区分开重复 URL 的部分
            key={`${i}:${item.url}`}
            cardLinkRef={(el) => {
              cardLinksRef.current[i] = el;
            }}
            deckStateClass={
              isStack ? deckCardStateClass(i, effectiveActive) : undefined
            }
            description={item.description}
            image={item.image}
            isDeckCard={isStack}
            layer={isStack ? layers[i] : undefined}
            meta={item.meta}
            onDeckFocus={isStack ? () => setFocusedIdx(i) : undefined}
            onDeckKeyDown={
              isStack ? (event) => handleDeckKeyDown(i, event) : undefined
            }
            onDeckMouseEnter={
              isStack
                ? () => {
                    if (pointerType.current === "mouse") setHoveredIdx(i);
                  }
                : undefined
            }
            onStackClick={
              isStack
                ? (event) => {
                    // 触屏第一次点：挪到主位，不打开；鼠标直接打开。键盘聚焦时已经挪到主位，回车直接打开。
                    if (pointerType.current !== "mouse" && i !== main) {
                      event.preventDefault();
                      promote(i);
                      setFocusedIdx(i);
                    }
                  }
                : undefined
            }
            onStackFocus={
              isStack
                ? (event) => {
                    setFocusedIdx(i);
                    if (isFocusVisible(event.currentTarget)) promote(i);
                  }
                : undefined
            }
            site={item.site}
            slot={isStack ? slots[i] : undefined}
            stackIndex={i}
            stackTotal={total}
            title={item.title}
            toolCallId={item.toolCallId}
            url={item.url}
          />
        ))}
        {withSkeleton ? (
          <LinkCardSkeleton
            deckStateClass={
              isStack
                ? deckCardStateClass(shown.length, effectiveActive)
                : undefined
            }
            isDeckCard={isStack}
            key="pending"
            layer={isStack ? layers[shown.length] : undefined}
            slot={isStack ? slots[shown.length] : undefined}
            stackIndex={shown.length}
            stackTotal={total}
            url={pendingUrl}
          />
        ) : null}
      </div>
    </div>
  );
}
