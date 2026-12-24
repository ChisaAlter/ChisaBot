import {
  IconArrowUpRight,
  IconCopy,
  IconDownload,
  IconEye,
  IconFile,
  IconFileCode,
  IconFileSpreadsheet,
  IconFileText,
  IconFileTypeDoc,
  IconFileTypePdf,
  IconFileZip,
  IconMessageReply,
  IconPhoto,
  IconPhotoOff,
} from "@tabler/icons-react";
import { useQueries, useQuery } from "@tanstack/react-query";
import {
  type ComponentProps,
  type ComponentType,
  type CSSProperties,
  memo,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { SmoothStreamdown } from "@/components/chat/smooth-markdown";
import { CopyButton, writeClipboard } from "@/components/ui/copy-button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { lazyPart } from "@/components/ui/lazy-part";
import { toast } from "@/components/ui/toast";
import { useElementEvent, useImageLoadState } from "@/hooks";
import { dispatchComposerQuote } from "@/lib/chat/quote-event";
import {
  type FileCopyTargets,
  parseWorkspaceDownloadUrl,
  resolveFileCopyTargets,
  workspaceDownloadUrl,
} from "@/lib/chat/workspace-links";
import { useDeclaredBotId } from "@/lib/conversations/active-bot";
import { ReportBrokenChatImageContext } from "@/lib/conversations/tool-renderers";
import {
  isPreviewableFile,
  useFilePreviewOpener,
} from "@/lib/file-preview-store";
import { markKeyboardFocus } from "@/lib/focus-modality";
import { useT } from "@/lib/i18n";
import { readImageDims } from "@/lib/image-dims";
import { markdownComponents } from "@/lib/markdown";
import { DURATION_MS, usePresenceMount } from "@/lib/motion";
import {
  type ExtractedImage,
  extensionOf,
  extractRichContent,
  extractUserLinks,
  formatBytes,
  isExternalImageSrc,
  type LinkLines,
  type LinkRef,
  splitLinkLines,
} from "@/lib/rich-previews/extract";
import {
  fileTextPreviewQueryOptions,
  isDocxFile,
  remoteFileSizeQueryOptions,
} from "@/lib/rich-previews/files";
import {
  imagePartialFailedMessage,
  imageUnavailableMessage,
} from "@/lib/rich-previews/image-state";
import { cn } from "@/lib/utils";
import {
  HAS_HTTP_URL_RE,
  HAS_WORKSPACE_PATH_RE,
  useDisplayText,
  useSettledText,
} from "./display-text";
import { Lightbox, type LightboxImage } from "./lightbox";
import { LinkCardStack } from "./link-card";
import {
  hostOf,
  PREVIEW_PENDING_POLL_MAX,
  previewClient,
  previewPollCount,
  previewQuery,
} from "./link-preview-query";
import { PdfPreviewFrame } from "./pdf-preview";

const LazyDocxPreviewBody = lazyPart(() =>
  import("./docx-preview").then((m) => m.DocxPreviewBody),
);

/**
 * 聊天富预览（2026-10-13；DESIGN.md §31）：
 * - 链接卡（DESIGN.md §48；2026-10-29 起和 json-render 的 Link 共用 ./link-card.tsx）：单独占一行的链接（最多 3 个）
 *   在正文下面变成 Hark 式链接卡——上半 og:image 大图、两行标题、「站点 · 标签」；没有图时是紧凑横卡。
 *   多个链接叠成错落的一叠（LinkCardStack：主位居中最前，其余放左右倾斜槽位）。
 *   整张可点、新标签页打开（PC / 安卓客户端交给系统浏览器）。
 *   数据来自 `GET /api/link-preview`（服务器只连公网、图片也由服务器转存，浏览器不直接访问第三方）。
 *   取的时候是同尺寸骨架；取不到就画「图标 + 域名」的兜底卡，照样能点。
 * - 图片：一张就是一张图卡；两张以上叠成一摞（每张轻微倾斜），悬停 / 聚焦 / 第一次轻点时摊开，点哪张
 *   就从哪张打开看大图（Lightbox）。
 * - 文件：图标 + 文件名 + 类型 · 大小 + 下载。
 *
 * 流式回复时：写完的行（后面已经有换行）立刻出卡；最后一行要等文字停下约 0.9 秒（或后面来了换行）才算写完，
 * 之前它如果像一行链接，就先藏起来、卡片位置放骨架——不会拿半截网址去取预览，也不会先闪一行网址。
 */

export type { LinkPreviewData } from "./link-preview-query";
export { useDisplayText, useSettledText };

const EMPTY_EXTRACTED_IMAGES: readonly ExtractedImage[] = [];
const EMPTY_FILES: readonly NonNullable<MessageMedia["files"]>[number][] = [];
const EMPTY_LINK_LINES: LinkLines = {
  links: [] as LinkRef[],
  display: "",
  pending: false,
  pendingUrl: undefined,
};

function mayHaveRichPreviews(
  text: string,
  media?: MessageMedia,
  align?: "start" | "end",
): boolean {
  if (
    (media?.images && media.images.length > 0) ||
    (media?.files && media.files.length > 0)
  ) {
    return true;
  }
  if (!text) return false;
  return (
    text.includes("![") ||
    HAS_HTTP_URL_RE.test(text) ||
    (align !== "end" && HAS_WORKSPACE_PATH_RE.test(text))
  );
}

/**
 * 一张第三方图片 / 一个网页的预览图，经服务器转存后的本站地址（商品网格用，DESIGN.md §72）：
 * 有图片地址先用图片地址（服务器下载、认成图片后存起来），否则用网页的 og:image；都没有返回 null。
 * 走同一个 `/api/link-preview`（只连公网、按人限速、缓存 24 小时），浏览器不直接去第三方拉图。
 */
export function usePreviewImage(
  image: string | null,
  page: string | null,
): { src: string | null; loading: boolean } {
  const first = useQuery(
    { ...previewQuery(image ?? ""), enabled: Boolean(image) },
    previewClient,
  );
  const needPage =
    Boolean(page) &&
    (!image || first.isError || (first.isSuccess && !first.data?.image));
  const second = useQuery(
    { ...previewQuery(page ?? ""), enabled: needPage },
    previewClient,
  );
  const src =
    (first.data?.image ?? null) ||
    (needPage ? (second.data?.image ?? null) : null);
  const loading =
    (Boolean(image) && first.isLoading) || (needPage && second.isLoading);
  return { src, loading };
}

// ---------------------------------------------------------------------------------------------
// 链接卡
// ---------------------------------------------------------------------------------------------

/**
 * 看过的图片多大（按地址记，只在这个页面里）。再画同一张图（切回这段对话、虚拟列表重画）时直接把宽高写在
 * `<img>` 上，浏览器先留出位置，图片加载完不再把下面的消息往下推（DESIGN.md §83）。
 *
 * 键是**实际加载的地址**：画缩略图时是 `?w=` 那个地址，记的是缩略图的天然尺寸；原图地址下只放原图自己的尺寸
 * （服务器给的宽高，或者真的加载了原图）。以前缩略图的尺寸也记在原图地址下，别处按原图地址画（看大图、正文里的
 * markdown 图）就拿到了缩略图的尺寸。服务器忙或缩不了时 `?w=` 回的是原图，记下的也就是原图尺寸，同样对。
 */
const imageSizes = new Map<string, { width: number; height: number }>();
const IMAGE_SIZE_LIMIT = 500;

function rememberSize(src: string, size: { width: number; height: number }) {
  if (imageSizes.has(src)) return;
  if (imageSizes.size >= IMAGE_SIZE_LIMIT) {
    const oldest = imageSizes.keys().next();
    if (!oldest.done) imageSizes.delete(oldest.value);
  }
  imageSizes.set(src, size);
}

function rememberImageSize(src: string, img: HTMLImageElement) {
  if (!(img.naturalWidth > 0 && img.naturalHeight > 0)) return;
  rememberSize(src, { width: img.naturalWidth, height: img.naturalHeight });
}

/**
 * 还不知道宽高（老消息、读不出尺寸的图）时先占的框：固定 240×180，加载完知道了尺寸再换成真比例，
 * 图片加载前后这一轮的高度不会从 0 跳到几百像素。
 */
export const UNKNOWN_IMAGE_BOX: CSSProperties = {
  width: "240px",
  aspectRatio: "4 / 3",
};

/**
 * 记得尺寸就先把框留好：宽度按样式的上限（宽 318、高 300，见 styles.css「图片：单张」）缩，高度跟着宽高比。
 * `aspect-ratio` 让窄屏上 max-width 把宽度压小时高度一起变小。
 * 不知道尺寸、也还没加载完：固定占位框（`UNKNOWN_IMAGE_BOX`）；加载完仍读不出尺寸（比如没有固有尺寸的图）就不再限定。
 */
function reservedImageBox(
  image: PileImage,
  loaded: boolean,
): CSSProperties | undefined {
  const given = readImageDims(image.width, image.height);
  if (given) rememberSize(image.src, given);
  const size = given ?? imageSizes.get(image.thumb ?? image.src);
  if (!size) return loaded ? undefined : UNKNOWN_IMAGE_BOX;
  const scale = Math.min(1, 318 / size.width, 300 / size.height);
  return {
    width: `${Math.round(size.width * scale)}px`,
    aspectRatio: `${size.width} / ${size.height}`,
  };
}

/** 测试用：记住的尺寸。 */
export function rememberedImageSize(src: string) {
  return imageSizes.get(src);
}

function LinkPreviewCardsInner({
  links,
  align = "start",
  pending = false,
  pendingUrl,
}: {
  links: readonly LinkRef[];
  align?: "start" | "end";
  /** 流式中最后一行像是一行链接：多放一个骨架占位。 */
  pending?: boolean;
  /** 骨架那行已经写出来的网址（GitHub 的按 2:1 占位）。 */
  pendingUrl?: string;
}) {
  if (links.length === 0 && !pending) return null;
  return (
    <LinkCardStack
      align={align}
      items={links.map((link) => ({ url: link.url, meta: link.label }))}
      pending={pending}
      pendingUrl={pendingUrl}
    />
  );
}

// ---------------------------------------------------------------------------------------------
// 图片：单张 / 错落扇形牌组
// ---------------------------------------------------------------------------------------------

export type PileImage = LightboxImage & {
  caption?: string | undefined;
  href?: string | undefined;
};

export type ImagePileSlot = {
  sx: number;
  sy: number;
  rot: number;
  scale: number;
  z: number;
};

export type ImagePileGeometry = {
  leftSpan: number;
  rightSpan: number;
  dropSpan: number;
  slots: readonly ImagePileSlot[];
};

const MAX_IN_PILE = 4;

const IMAGE_PILE_GEOMETRIES: Record<2 | 3 | 4, ImagePileGeometry> = {
  2: {
    leftSpan: 0.42,
    rightSpan: 0.42,
    dropSpan: 0.06,
    slots: [
      { sx: -0.42, sy: 0, rot: -2, scale: 1, z: 4 },
      { sx: 0.42, sy: 0.06, rot: 2.4, scale: 1, z: 2 },
    ],
  },
  3: {
    leftSpan: 0.82,
    rightSpan: 0.82,
    dropSpan: 0.08,
    slots: [
      { sx: -0.82, sy: 0.05, rot: -2.6, scale: 0.97, z: 4 },
      { sx: 0, sy: 0, rot: 0, scale: 1, z: 6 },
      { sx: 0.82, sy: 0.08, rot: 2.4, scale: 0.97, z: 2 },
    ],
  },
  4: {
    leftSpan: 1.02,
    rightSpan: 1.02,
    dropSpan: 0.07,
    slots: [
      { sx: -1.02, sy: 0.05, rot: -3, scale: 0.95, z: 2 },
      { sx: -0.34, sy: 0.01, rot: -1.2, scale: 0.98, z: 5 },
      { sx: 0.34, sy: 0, rot: 1.2, scale: 1, z: 6 },
      { sx: 1.02, sy: 0.07, rot: 2.8, scale: 0.96, z: 4 },
    ],
  },
};

export function imagePileGeometry(total: number): ImagePileGeometry {
  if (total <= 2) return IMAGE_PILE_GEOMETRIES[2];
  if (total === 3) return IMAGE_PILE_GEOMETRIES[3];
  return IMAGE_PILE_GEOMETRIES[4];
}

function safeImageHref(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    return new URL(trimmed).toString();
  } catch {
    return null;
  }
}

function keyImages(items: readonly PileImage[]) {
  const counts = new Map<string, number>();
  return items.map((image, i) => {
    const seen = (counts.get(image.src) ?? 0) + 1;
    counts.set(image.src, seen);
    return {
      image,
      index: i,
      key: `${image.src}#${seen}`,
    };
  });
}

export type ExternalResolvingImage = {
  sourceUrl: string;
  alt: string;
};

export type ExternalFailedImage = {
  sourceUrl: string;
  alt: string;
};

type ResolvedPreviewImage =
  | { kind: "ready"; image: PileImage }
  | { kind: "resolving"; sourceUrl: string; alt: string }
  | { kind: "failed"; sourceUrl: string; alt: string };

const EMPTY_EXTERNAL_RESOLVING: readonly ExternalResolvingImage[] = [];
const EMPTY_EXTERNAL_FAILED: readonly ExternalFailedImage[] = [];

function keyBySourceUrl<T extends { sourceUrl: string }>(items: readonly T[]) {
  const counts = new Map<string, number>();
  return items.map((item) => {
    const seen = (counts.get(item.sourceUrl) ?? 0) + 1;
    counts.set(item.sourceUrl, seen);
    return { item, key: `${item.sourceUrl}#${seen}` };
  });
}

function SinglePileImage({
  image,
  onOpen,
  onBroken,
}: {
  image: PileImage;
  onOpen: () => void;
  onBroken: (src: string) => void;
}) {
  const actualSrc = image.thumb ?? image.src;
  const { state, imgRef, onLoad, onError } = useImageLoadState(actualSrc, {
    onLoaded: (img) => rememberImageSize(actualSrc, img),
    onFailed: () => onBroken(image.src),
  });
  return (
    <button
      aria-busy={state === "loading" ? true : undefined}
      aria-label={`查看图片${image.name ? `：${image.name}` : ""}`}
      className="rp-image-single"
      data-load-state={state}
      data-surface="inset"
      onClick={onOpen}
      type="button"
    >
      <img
        alt={image.alt || image.name || "图片"}
        decoding="async"
        loading="eager"
        onError={onError}
        onLoad={onLoad}
        ref={imgRef}
        src={actualSrc}
        style={reservedImageBox(image, state === "loaded")}
      />
    </button>
  );
}

function PileCardMedia({
  image,
  label,
  extra,
  fill = false,
  onBroken,
}: {
  image: PileImage;
  label: string;
  extra: number;
  fill?: boolean;
  onBroken: (src: string) => void;
}) {
  const actualSrc = image.thumb ?? image.src;
  const { state, imgRef, onLoad, onError } = useImageLoadState(actualSrc, {
    onLoaded: (img) => rememberImageSize(actualSrc, img),
    onFailed: () => onBroken(image.src),
  });
  return (
    <span
      aria-busy={state === "loading" ? true : undefined}
      className="rp-pile-media"
      data-load-state={state}
      data-surface="inset"
      style={
        fill
          ? { height: "100%", aspectRatio: "auto", borderRadius: 0 }
          : undefined
      }
    >
      <img
        alt={image.alt || label}
        decoding="async"
        draggable={false}
        loading="eager"
        onError={onError}
        onLoad={onLoad}
        ref={imgRef}
        src={actualSrc}
      />
      {extra > 0 ? <span className="rp-pile-more">+{extra}</span> : null}
    </span>
  );
}

function ExternalImageResolvingCard({ item }: { item: ExternalResolvingImage }) {
  const label = item.alt.trim();
  return (
    <div
      aria-busy="true"
      aria-label={label ? `正在加载图片：${label}` : "正在加载图片"}
      className="rp-image-resolving img-skel"
      data-load-state="loading"
      data-surface="inset"
      data-testid="rp-external-image-resolving"
      role="img"
      style={UNKNOWN_IMAGE_BOX}
    >
      <span className="rp-image-resolving-label">
        <IconPhoto aria-hidden className="size-4 shrink-0" />
        <span className="truncate">{label || "正在加载图片…"}</span>
      </span>
    </div>
  );
}

function ExternalImageFallbackCard({ item }: { item: ExternalFailedImage }) {
  const href = safeImageHref(item.sourceUrl);
  const host = hostOf(item.sourceUrl);
  const label = item.alt.trim() || host;
  return (
    <div
      className="rp-image-fallback"
      data-surface="inset"
      data-testid="rp-external-image-failed"
      role="note"
    >
      <span aria-hidden className="rp-image-fallback-ico">
        <IconPhotoOff className="size-4" />
      </span>
      <span className="rp-image-fallback-body">
        <span className="rp-image-fallback-title">{label}</span>
        <span className="rp-image-fallback-sub">{"图片无法加载"}</span>
      </span>
      {href ? (
        <a
          aria-label={`打开原页：${label}`}
          className="rp-image-fallback-link"
          href={href}
          rel="noopener noreferrer"
          target="_blank"
          title={host || href}
        >
          <span>{"打开原页"}</span>
          <IconArrowUpRight aria-hidden className="size-3.5" />
        </a>
      ) : null}
    </div>
  );
}

function ExternalImagesSupplemental({
  resolvingExternal,
  failedExternal,
}: {
  resolvingExternal: readonly ExternalResolvingImage[];
  failedExternal: readonly ExternalFailedImage[];
}) {
  if (resolvingExternal.length === 0 && failedExternal.length === 0) {
    return null;
  }
  return (
    <>
      {keyBySourceUrl(resolvingExternal).map(({ item, key }) => (
        <ExternalImageResolvingCard item={item} key={`resolving:${key}`} />
      ))}
      {keyBySourceUrl(failedExternal).map(({ item, key }) => (
        <ExternalImageFallbackCard item={item} key={`failed:${key}`} />
      ))}
    </>
  );
}

function imageDeckStateClass(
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

export function ImagePile({
  images,
  align = "start",
  resolvingExternal = EMPTY_EXTERNAL_RESOLVING,
  failedExternal = EMPTY_EXTERNAL_FAILED,
}: {
  images: readonly PileImage[];
  align?: "start" | "end";
  resolvingExternal?: readonly ExternalResolvingImage[];
  failedExternal?: readonly ExternalFailedImage[];
}) {
  const [open, setOpen] = useState<number | null>(null);
  const [broken, setBroken] = useState<Record<string, boolean>>({});
  // 悬停与键盘焦点双态分离：Tab 聚焦侧卡后鼠标移出画廊不清除键盘置顶态。
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [focusedIdx, setFocusedIdx] = useState<number | null>(null);
  const cardBtnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const reportBrokenImage = useContext(ReportBrokenChatImageContext);
  const markBroken = useCallback(
    (src: string) => {
      reportBrokenImage?.(src);
      setBroken((current) =>
        current[src] ? current : { ...current, [src]: true },
      );
    },
    [reportBrokenImage],
  );
  const shown = useMemo(
    () => images.filter((image) => !broken[image.src]),
    [images, broken],
  );
  const failedImages = useMemo(
    () => images.filter((image) => broken[image.src]),
    [images, broken],
  );

  if (
    images.length === 0 &&
    resolvingExternal.length === 0 &&
    failedExternal.length === 0
  ) {
    return null;
  }

  if (images.length === 0) {
    return (
      <div className="rp-images" data-align={align}>
        <ExternalImagesSupplemental
          failedExternal={failedExternal}
          resolvingExternal={resolvingExternal}
        />
      </div>
    );
  }

  /*
   * 一张都没剩（全加载失败）：留可见退化卡并保留文件名（CB-158 / DESIGN.md §161），
   * 与 SentAttachmentTile、LightboxPicture 统一文案。
   */
  if (shown.length === 0) {
    const unavailableText = imageUnavailableMessage(
      images.map((item) => item.name || item.caption),
      images.length,
    );
    return (
      <div className="rp-images" data-align={align}>
        <div
          className="rp-image-fallback"
          data-surface="inset"
          data-testid="image-pile-failed"
          role="note"
        >
          <span aria-hidden className="rp-image-fallback-ico">
            <IconPhotoOff className="size-4" />
          </span>
          <p className="rp-image-fallback-text">{unavailableText}</p>
        </div>
        <ExternalImagesSupplemental
          failedExternal={failedExternal}
          resolvingExternal={resolvingExternal}
        />
      </div>
    );
  }

  const partialNote =
    failedImages.length > 0
      ? imagePartialFailedMessage(
          failedImages.map((item) => item.name || item.caption),
          failedImages.length,
        )
      : null;

  const single = shown.length === 1 ? shown[0] : undefined;
  if (single) {
    return (
      <div className="rp-images" data-align={align}>
        <SinglePileImage
          image={single}
          onBroken={markBroken}
          onOpen={() => setOpen(0)}
        />
        {partialNote ? (
          <p
            className="rp-images-partial-note"
            data-testid="image-pile-partial-failed"
            role="note"
            title={partialNote.title || undefined}
          >
            <IconPhotoOff aria-hidden className="size-3.5 shrink-0" />
            <span>{partialNote.text}</span>
          </p>
        ) : null}
        <ExternalImagesSupplemental
          failedExternal={failedExternal}
          resolvingExternal={resolvingExternal}
        />
        {open !== null ? (
          <Lightbox
            images={shown}
            onClose={() => setOpen(null)}
            startIndex={open}
          />
        ) : null}
      </div>
    );
  }

  const visible = shown.slice(0, MAX_IN_PILE);
  const extra = shown.length - visible.length;
  const keyed = keyImages(visible);
  const geometry = imagePileGeometry(visible.length);
  const isGalleryDeck = visible.length === 2 || visible.length === 3;
  const rawActiveIdx = hoveredIdx ?? focusedIdx;
  const activeIdx =
    rawActiveIdx !== null && rawActiveIdx < visible.length
      ? rawActiveIdx
      : null;
  const hasCaption = visible.some(
    (item) => typeof item.caption === "string" && item.caption.trim() !== "",
  );
  const coarse =
    typeof window !== "undefined" &&
    window.matchMedia?.("(hover: none)").matches;
  const handleCardKeyDown = (
    idx: number,
    event: ReactKeyboardEvent<HTMLButtonElement>,
  ) => {
    if (visible.length < 2) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = (idx + 1) % visible.length;
      setHoveredIdx(null);
      setFocusedIdx(next);
      cardBtnRefs.current[next]?.focus();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev = (idx - 1 + visible.length) % visible.length;
      setHoveredIdx(null);
      setFocusedIdx(prev);
      cardBtnRefs.current[prev]?.focus();
    }
  };
  return (
    <div className="rp-images" data-align={align}>
      {/* biome-ignore lint/a11y/useSemanticElements: 一摞图片是一组按钮，不是表单（fieldset 会带来表单语义和默认样式） */}
      <div
        aria-label={`${shown.length} 张图片`}
        className={cn(
          "rp-pile",
          isGalleryDeck && "gallery-deck is-images",
          isGalleryDeck && align === "end" && "is-end",
          isGalleryDeck && align === "end" && !hasCaption && "is-compact-user",
        )}
        data-active={
          isGalleryDeck && activeIdx !== null ? String(activeIdx) : undefined
        }
        data-captioned={hasCaption ? "" : undefined}
        data-count={visible.length}
        data-focused={activeIdx !== null ? "" : undefined}
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null)
          ) {
            setFocusedIdx(null);
          }
        }}
        onMouseLeave={() => {
          if (!coarse) setHoveredIdx(null);
        }}
        role="group"
        style={
          isGalleryDeck
            ? undefined
            : ({
                "--rp-left": String(geometry.leftSpan),
                "--rp-right": String(geometry.rightSpan),
                "--rp-drop": String(geometry.dropSpan),
                "--rp-n": String(visible.length),
              } as CSSProperties)
        }
      >
        {keyed.map(({ image, index: i, key }) => {
          const slot = geometry.slots[i] ?? {
            sx: 0,
            sy: 0,
            rot: 0,
            scale: 1,
            z: 1,
          };
          const isFocused = activeIdx === i;
          const isDimmed = activeIdx !== null && activeIdx !== i;
          const caption = image.caption?.trim() || "";
          const href = safeImageHref(image.href);
          const site = href ? hostOf(href) : "";
          const label = caption || image.name || `图片 ${i + 1}`;
          return (
            // biome-ignore lint/a11y/noStaticElementInteractions: 外层画廊卡容器仅用于捕获悬停置顶，点击/键盘交互在内部按钮与外链上
            <div
              className={cn(
                "rp-pile-item",
                isGalleryDeck && "gallery-deck-card",
                isGalleryDeck && imageDeckStateClass(i, activeIdx),
              )}
              data-dimmed={isDimmed ? "" : undefined}
              data-focused={isFocused ? "" : undefined}
              data-idx={isGalleryDeck ? i : undefined}
              key={key}
              onMouseEnter={() => {
                if (!coarse) setHoveredIdx(i);
              }}
              style={
                isGalleryDeck
                  ? hasCaption
                    ? { pointerEvents: "auto", height: "auto" }
                    : { pointerEvents: "auto" }
                  : ({
                      "--rp-i": String(i),
                      "--rp-sx": String(slot.sx),
                      "--rp-sy": String(slot.sy),
                      "--rp-rot": `${slot.rot}deg`,
                      "--rp-sc": String(slot.scale),
                      zIndex: isFocused ? 8 : slot.z,
                    } as CSSProperties)
              }
            >
              <button
                aria-label={`查看第 ${i + 1} 张图片（共 ${shown.length} 张）`}
                className="rp-pile-card"
                data-dimmed={isDimmed ? "" : undefined}
                data-focused={isFocused ? "" : undefined}
                onClick={() => setOpen(i)}
                onFocus={() => setFocusedIdx(i)}
                onKeyDown={(event) => handleCardKeyDown(i, event)}
                ref={(el) => {
                  cardBtnRefs.current[i] = el;
                }}
                style={
                  isGalleryDeck && !hasCaption
                    ? { height: "100%", borderRadius: 0, boxShadow: "none" }
                    : undefined
                }
                type="button"
              >
                <PileCardMedia
                  extra={i === visible.length - 1 ? extra : 0}
                  fill={isGalleryDeck && !hasCaption}
                  image={image}
                  label={label}
                  onBroken={markBroken}
                />
                {hasCaption ? (
                  <span className="rp-pile-body">
                    <span className="rp-pile-caption">{caption || label}</span>
                    {site ? <span className="rp-pile-site">{site}</span> : null}
                  </span>
                ) : null}
              </button>
              {href ? (
                <a
                  aria-label={`打开原页：${label}`}
                  className="rp-pile-go"
                  href={href}
                  onClick={(event) => event.stopPropagation()}
                  onFocus={() => setFocusedIdx(i)}
                  rel="noopener noreferrer"
                  target="_blank"
                  title={site || href}
                >
                  <IconArrowUpRight aria-hidden className="size-3.5" />
                </a>
              ) : null}
            </div>
          );
        })}
      </div>
      {partialNote ? (
        <p
          className="rp-images-partial-note"
          data-testid="image-pile-partial-failed"
          role="note"
          title={partialNote.title || undefined}
        >
          <IconPhotoOff aria-hidden className="size-3.5 shrink-0" />
          <span>{partialNote.text}</span>
        </p>
      ) : null}
      <ExternalImagesSupplemental
        failedExternal={failedExternal}
        resolvingExternal={resolvingExternal}
      />
      {open !== null ? (
        <Lightbox
          images={shown}
          onClose={() => setOpen(null)}
          startIndex={open}
        />
      ) : null}
    </div>
  );
}

/** 网址指向第三方的图片：先请服务器转存（同一个链接预览接口），浏览器只读本站的副本，永不静默丢弃。 */
function useResolvedImages(
  images: readonly ExtractedImage[],
): ResolvedPreviewImage[] {
  const external = useMemo(
    () => images.filter((image) => isExternalImageSrc(image.src)),
    [images],
  );
  const results = useQueries(
    {
      queries: external.map((image) => previewQuery(image.src)),
    },
    previewClient,
  );
  let externalIndex = 0;
  return images.map((image): ResolvedPreviewImage => {
    if (!isExternalImageSrc(image.src)) {
      return { kind: "ready", image: { src: image.src, alt: image.alt } };
    }
    const result = results[externalIndex];
    externalIndex += 1;
    const data = result?.data;
    if (data?.image && data.imageKind === "direct") {
      return {
        kind: "ready",
        image: {
          src: data.image,
          alt: image.alt,
          name: data.title || image.alt || undefined,
          ...readImageDims(data.imageWidth, data.imageHeight),
        },
      };
    }
    // 显式读取 dataUpdatedAt 加入 TanStack Query tracked properties：
    // 即使服务端连续返回同结构 `{ imagePending: true }`，每次轮询落地仍会触发重渲染并在达上限时收敛。
    const hasUpdated = (result?.dataUpdatedAt ?? 0) >= 0;
    const stillPollingPending =
      result !== undefined &&
      hasUpdated &&
      data?.imagePending === true &&
      previewPollCount(image.src) < PREVIEW_PENDING_POLL_MAX;
    if (!result || (!result.isError && (result.isPending || stillPollingPending))) {
      return { kind: "resolving", sourceUrl: image.src, alt: image.alt };
    }
    return { kind: "failed", sourceUrl: image.src, alt: image.alt };
  });
}

// ---------------------------------------------------------------------------------------------
// 文件卡
// ---------------------------------------------------------------------------------------------

export function fileIcon(ext: string) {
  if (ext === "pdf") return IconFileTypePdf;
  if (["doc", "docx", "rtf", "odt"].includes(ext)) return IconFileTypeDoc;
  if (["xls", "xlsx", "csv", "tsv", "ods", "numbers"].includes(ext))
    return IconFileSpreadsheet;
  if (["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"].includes(ext))
    return IconFileZip;
  if (
    [
      "js",
      "mjs",
      "cjs",
      "ts",
      "tsx",
      "jsx",
      "py",
      "go",
      "rs",
      "java",
      "c",
      "cpp",
      "h",
      "hpp",
      "json",
      "yaml",
      "yml",
      "toml",
      "sh",
      "bash",
      "zsh",
      "html",
      "htm",
      "css",
      "scss",
      "sql",
      "xml",
    ].includes(ext)
  )
    return IconFileCode;
  if (["txt", "md", "markdown", "mdx", "log"].includes(ext))
    return IconFileText;
  return IconFile;
}

/** 同站文件的大小：HEAD 一下读 content-length（拿不到就不显示）。 */
function useRemoteSize(
  url: string,
  known: number | null | undefined,
  probe: boolean,
): number | null {
  const sameOrigin = url.startsWith("/") && !url.startsWith("//");
  const { data } = useQuery(
    {
      ...remoteFileSizeQueryOptions(url),
      enabled: probe && sameOrigin && (known === undefined || known === null),
    },
    previewClient,
  );
  return known ?? data ?? null;
}

function lastSegment(url: string): string {
  const raw = url.split("?")[0]?.split("/").pop() || "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function fileNameOfPath(path: string): string {
  return path.split("/").pop() || path;
}

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

const READABLE_TEXT_EXTS = new Set([
  "md",
  "markdown",
  "mdx",
  "txt",
  "log",
  "json",
  "csv",
  "tsv",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "scss",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "go",
  "rs",
  "java",
  "c",
  "cpp",
  "h",
  "hpp",
  "sh",
  "bash",
  "zsh",
  "sql",
]);

export async function copyFileValueWithToast(
  value: string,
  successMessage: string,
): Promise<boolean> {
  try {
    await writeClipboard(value);
    toast.success(successMessage);
    return true;
  } catch {
    toast.error("复制失败，请手动复制。");
    return false;
  }
}

function makePointRect(x: number, y: number): DOMRect {
  return {
    x,
    y,
    top: y,
    left: x,
    right: x,
    bottom: y,
    width: 0,
    height: 0,
    toJSON: () => ({}),
  } as DOMRect;
}

export function FilePathContextMenu({
  open,
  onOpenChange,
  point,
  targets,
  opener,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  point: { x: number; y: number };
  targets: FileCopyTargets;
  opener?: HTMLElement | null | undefined;
}) {
  const firstItemRef = useRef<HTMLDivElement | null>(null);
  const pointRef = useRef(point);
  pointRef.current = point;
  const virtualAnchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        makePointRect(pointRef.current.x, pointRef.current.y),
    }),
    [],
  );

  useLayoutEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => {
      const popup = document.querySelector(
        '[data-slot="dropdown-menu-content"]',
      );
      if (
        popup &&
        document.activeElement &&
        popup.contains(document.activeElement)
      ) {
        return;
      }
      firstItemRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]);

  const closeAndRestoreFocus = useCallback(
    (restoreFocus: boolean) => {
      onOpenChange(false);
      if (restoreFocus && opener?.isConnected) {
        const target = opener;
        window.requestAnimationFrame(() => {
          if (target.isConnected) target.focus();
        });
      }
    },
    [onOpenChange, opener],
  );

  if (!open) return null;

  return (
    <DropdownMenu
      onOpenChange={(nextOpen, eventDetails) => {
        if (!nextOpen) {
          const reason = (eventDetails as { reason?: string } | undefined)
            ?.reason;
          const restore = reason === "escape-key";
          closeAndRestoreFocus(restore);
        } else {
          onOpenChange(true);
        }
      }}
      open={open}
    >
      <DropdownMenuContent
        align="start"
        anchor={virtualAnchor}
        aria-label={`${targets.fileName} 路径操作`}
        className="w-auto min-w-44"
        collisionPadding={12}
        data-testid="file-path-context-menu"
        side="bottom"
        sideOffset={4}
      >
        <DropdownMenuItem
          data-testid="copy-file-path-item"
          onClick={() => {
            void copyFileValueWithToast(targets.primaryPath, "已复制文件路径");
            closeAndRestoreFocus(true);
          }}
          ref={firstItemRef}
        >
          <IconCopy className="size-4" />
          {"复制文件路径"}
        </DropdownMenuItem>
        {targets.relativePath &&
        targets.relativePath !== targets.primaryPath ? (
          <DropdownMenuItem
            data-testid="copy-relative-path-item"
            onClick={() => {
              if (targets.relativePath) {
                void copyFileValueWithToast(
                  targets.relativePath,
                  "已复制相对路径",
                );
              }
              closeAndRestoreFocus(true);
            }}
          >
            <IconCopy className="size-4" />
            {"复制相对路径"}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem
          data-testid="copy-file-name-item"
          onClick={() => {
            void copyFileValueWithToast(targets.fileName, "已复制文件名");
            closeAndRestoreFocus(true);
          }}
        >
          <IconFileText className="size-4" />
          {"复制文件名"}
        </DropdownMenuItem>
        <DropdownMenuItem
          data-testid="copy-file-link-item"
          onClick={() => {
            void copyFileValueWithToast(targets.downloadUrl, "已复制链接");
            closeAndRestoreFocus(true);
          }}
        >
          <IconDownload className="size-4" />
          {"复制链接"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * 工作区文件链接芯片：左键优先在侧边多标签预览抽屉打开（无宿主时回退新标签页/下载），
 * 右键（`onContextMenu`）或键盘 `Shift+F10` / `ContextMenu` 弹出复制路径菜单。
 */
export function WorkspaceFileChip({
  href,
  workspacePath,
  name,
  className,
  children,
}: {
  href: string;
  workspacePath?: string | undefined;
  name?: string | undefined;
  className?: string | undefined;
  children?: ReactNode;
}) {
  const tryOpenPreview = useFilePreviewOpener();
  const targets = useMemo(
    () => resolveFileCopyTargets({ url: href, name, workspacePath }),
    [href, name, workspacePath],
  );
  const ext = extensionOf(targets.fileName);
  const Icon = fileIcon(ext);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 });
  const linkRef = useRef<HTMLAnchorElement | null>(null);

  const openContextMenuAt = useCallback((x: number, y: number) => {
    setMenuPoint({ x, y });
    setMenuOpen(true);
  }, []);

  const handleClick = (event: ReactMouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if (
      isPreviewableFile({ url: href, name: targets.fileName }) &&
      tryOpenPreview(
        {
          url: href,
          name: targets.fileName,
          canonicalPath: targets.workspacePath ?? undefined,
        },
        event.currentTarget,
      )
    ) {
      event.preventDefault();
    }
  };

  return (
    <>
      <a
        className={cn(
          "not-prose inline-flex max-w-full items-center gap-1 rounded-md border border-border/70 px-1.5 py-0.5 align-middle text-xs font-medium leading-tight text-foreground no-underline outline-none transition-colors duration-150 hover:bg-muted/70",
          className,
        )}
        data-surface="control"
        data-testid="workspace-file-chip"
        data-workspace-chip=""
        data-workspace-path={targets.workspacePath ?? undefined}
        href={href}
        onClick={handleClick}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          openContextMenuAt(event.clientX, event.clientY);
        }}
        onKeyDown={(event) => {
          if (
            event.key === "ContextMenu" ||
            (event.key === "F10" && event.shiftKey)
          ) {
            markKeyboardFocus(event.currentTarget.ownerDocument);
            event.preventDefault();
            event.stopPropagation();
            const bounds = event.currentTarget.getBoundingClientRect();
            openContextMenuAt(bounds.left, bounds.bottom);
          }
        }}
        ref={linkRef}
        rel="noreferrer noopener"
        target="_blank"
        title={targets.workspacePath ?? targets.fileName}
      >
        <Icon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-muted-foreground"
        />
        <span className="truncate">{children ?? targets.fileName}</span>
      </a>
      <FilePathContextMenu
        onOpenChange={setMenuOpen}
        open={menuOpen}
        opener={linkRef.current}
        point={menuPoint}
        targets={targets}
      />
    </>
  );
}

/**
 * 为 Markdown `components` 注入工作区下载链接芯片：识别 `/api/computers/<bot>/files/download?path=...`
 * 并渲染为带右键 / `Shift+F10` 路径菜单与侧边预览联动的 `WorkspaceFileChip`。
 */
export function withWorkspaceLinkChips(
  baseComponents: Record<string, unknown>,
): Record<string, unknown> {
  const FallbackAnchor = (baseComponents.a ??
    markdownComponents.a) as ComponentType<ComponentProps<"a">>;
  const EnhancedAnchor = ({
    href,
    children,
    ...rest
  }: ComponentProps<"a">) => {
    const parsed = href ? parseWorkspaceDownloadUrl(href) : null;
    if (parsed && href) {
      return (
        <WorkspaceFileChip
          href={href}
          workspacePath={parsed.workspacePath}
        >
          {children}
        </WorkspaceFileChip>
      );
    }
    return (
      <FallbackAnchor {...rest} href={href}>
        {children}
      </FallbackAnchor>
    );
  };
  return { ...baseComponents, a: EnhancedAnchor };
}

export function splitFileNameExt(
  name: string,
): { stem: string; ext: string } | null {
  const lastDot = name.lastIndexOf(".");
  if (lastDot <= 0 || lastDot === name.length - 1) return null;
  const ext = name.slice(lastDot);
  if (!/^\.[A-Za-z0-9]{1,10}$/.test(ext)) return null;
  return { stem: name.slice(0, lastDot), ext };
}

export function FileNameLabel({
  name,
  withTitle = false,
}: {
  name: string;
  withTitle?: boolean;
}) {
  const parts = splitFileNameExt(name);
  return (
    <span className="rp-file-name" title={withTitle ? name : undefined}>
      {parts ? (
        <>
          <span className="rp-file-stem">{parts.stem}</span>
          <span className="rp-file-ext">{parts.ext}</span>
        </>
      ) : (
        <span className="rp-file-stem">{name}</span>
      )}
    </span>
  );
}

function FileCardInner({
  url,
  name,
  size,
  mimeType,
  metaSuffix,
  probeSize = true,
  workspacePath,
}: {
  url: string;
  name?: string;
  size?: number | null;
  mimeType?: string;
  /** 资料页等场景追加的时间说明（例如「3 小时前」）。 */
  metaSuffix?: string | null;
  /** 调用方自己已经 HEAD 过（频道附件），就别再问一次。 */
  probeSize?: boolean;
  /** 可选显式工作区路径（如 `/workspace/src/main.ts`），参与侧边多标签去重与右键复制。 */
  workspacePath?: string;
}) {
  const t = useT();
  const label = name || lastSegment(url) || "未命名文件";
  const ext = (
    extensionOf(label) ||
    (mimeType?.split("/")[1] ?? "").replace(/^x-/, "").slice(0, 6)
  ).toLowerCase();
  const bytes = useRemoteSize(url, size, probeSize);
  const Icon = fileIcon(ext);
  const meta = [
    ext ? ext.toUpperCase() : "文件",
    formatBytes(bytes),
    metaSuffix,
  ]
    .filter(Boolean)
    .join(" · ");
  // 本站文件才预览（DESIGN.md §56、§111）：有侧边宿主时进入多标签抽屉，无侧边宿主或位于独立弹窗内时回退既有弹窗/灯箱。
  const sameOrigin =
    (url.startsWith("/") && !url.startsWith("//")) ||
    parseWorkspaceDownloadUrl(url) !== null;
  const isImage =
    sameOrigin &&
    (/^image\/(png|jpeg|gif|webp)$/.test(mimeType ?? "") || IMAGE_EXTS.has(ext));
  const isPdf = sameOrigin && (mimeType === "application/pdf" || ext === "pdf");
  const isDocx = sameOrigin && isDocxFile(ext, mimeType);
  const isTextDoc =
    sameOrigin &&
    !isImage &&
    !isPdf &&
    !isDocx &&
    (READABLE_TEXT_EXTS.has(ext) ||
      Boolean(mimeType?.startsWith("text/")) ||
      mimeType === "application/json" ||
      mimeType === "application/xml");
  const isMarkdownDoc =
    ext === "md" ||
    ext === "markdown" ||
    ext === "mdx" ||
    mimeType === "text/markdown";
  const downloadHref = url.startsWith("/api/chat-files/")
    ? `${url}?download=1`
    : url;
  const [viewing, setViewing] = useState(false);
  const viewPresence = usePresenceMount(viewing, DURATION_MS.exit);
  const [thumbBroken, setThumbBroken] = useState(false);
  const tryOpenPreview = useFilePreviewOpener();
  const copyTargets = useMemo(
    () => resolveFileCopyTargets({ url, name: label, workspacePath }),
    [label, url, workspacePath],
  );
  const cardRef = useRef<HTMLDivElement | null>(null);
  const menuOpenerRef = useRef<HTMLElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState({ x: 0, y: 0 });

  useElementEvent(cardRef, "contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    menuOpenerRef.current =
      event.target instanceof HTMLElement
        ? (event.target.closest<HTMLElement>("button, a, [tabindex]") ??
          cardRef.current)
        : cardRef.current;
    setMenuPoint({ x: event.clientX, y: event.clientY });
    setMenuOpen(true);
  });

  useElementEvent(cardRef, "keydown", (event) => {
    if (
      event.key === "ContextMenu" ||
      (event.key === "F10" && event.shiftKey)
    ) {
      markKeyboardFocus(cardRef.current?.ownerDocument);
      event.preventDefault();
      event.stopPropagation();
      const targetEl =
        event.target instanceof HTMLElement
          ? event.target
          : cardRef.current;
      menuOpenerRef.current = targetEl;
      const bounds = (targetEl ?? cardRef.current)?.getBoundingClientRect();
      setMenuPoint({
        x: bounds?.left ?? 0,
        y: bounds?.bottom ?? 0,
      });
      setMenuOpen(true);
    }
  });

  const textQuery = useQuery(
    {
      ...fileTextPreviewQueryOptions(url),
      enabled: viewing && isTextDoc,
    },
    previewClient,
  );
  const canPreviewModal =
    (isImage && !thumbBroken) || isPdf || isDocx || isTextDoc;

  const openFilePreview = useCallback(
    (sourceEl: Element | null) => {
      if (
        canPreviewModal &&
        tryOpenPreview(
          {
            url,
            name: label,
            size: bytes,
            mimeType,
            metaSuffix,
            canonicalPath: copyTargets.workspacePath ?? workspacePath,
          },
          sourceEl,
        )
      ) {
        return;
      }
      setViewing(true);
    },
    [
      bytes,
      canPreviewModal,
      copyTargets.workspacePath,
      label,
      metaSuffix,
      mimeType,
      tryOpenPreview,
      url,
      workspacePath,
    ],
  );

  const triggerFileFollowup = useCallback(() => {
    setViewing(false);
    dispatchComposerQuote({
      text: `${label} (${meta})`,
      source: `文件 · ${label}`,
    });
  }, [label, meta]);
  return (
    <div
      className="rp-file"
      data-preview={
        isImage && !thumbBroken
          ? "image"
          : isPdf
            ? "pdf"
            : isDocx
              ? "docx"
              : isTextDoc
                ? "text"
                : undefined
      }
      data-surface="control"
      ref={cardRef}
    >
      {isImage && !thumbBroken ? (
        <button
          aria-label={`查看 ${label}`}
          className="rp-file-thumb"
          onClick={(event) => openFilePreview(event.currentTarget)}
          type="button"
        >
          <img
            alt=""
            decoding="async"
            loading="lazy"
            onError={() => setThumbBroken(true)}
            src={url}
          />
        </button>
      ) : (
        <span aria-hidden className="rp-file-icon" data-ext={ext || undefined}>
          <Icon className="size-5" />
        </span>
      )}
      <a
        className="rp-file-text"
        href={url}
        onClick={(event) => {
          if (
            canPreviewModal &&
            event.button === 0 &&
            !event.metaKey &&
            !event.ctrlKey &&
            !event.shiftKey &&
            !event.altKey
          ) {
            event.preventDefault();
            openFilePreview(event.currentTarget);
          }
        }}
        rel="noopener noreferrer"
        target="_blank"
        title={copyTargets.workspacePath ?? label}
      >
        <FileNameLabel name={label} />
        <span className="rp-file-meta">{meta}</span>
      </a>
      {isPdf || isDocx || isTextDoc ? (
        <button
          aria-label={`预览 ${label}`}
          className="rp-file-dl relative target-min-24"
          data-testid="file-preview"
          onClick={(event) => openFilePreview(event.currentTarget)}
          title="预览"
          type="button"
        >
          <IconEye className="size-4" />
        </button>
      ) : null}
      <button
        aria-label={`复制 ${label} 路径`}
        className="rp-file-dl relative target-min-24"
        data-testid="file-copy-path-btn"
        onClick={(event) => {
          event.stopPropagation();
          void copyFileValueWithToast(
            copyTargets.primaryPath,
            "已复制文件路径",
          );
        }}
        title="复制文件路径"
        type="button"
      >
        <IconCopy className="size-4" />
      </button>
      <button
        aria-label={t("bubbles.followupAria", { title: label })}
        className="rp-file-dl relative target-min-24"
        data-testid="card-followup-btn"
        onClick={(e) => {
          e.stopPropagation();
          dispatchComposerQuote({
            text: `${label} (${meta})`,
            source: `文件 · ${label}`,
          });
        }}
        title={t("bubbles.followupTitle", { title: label })}
        type="button"
      >
        <IconMessageReply className="size-4" />
      </button>
      <a
        aria-label={`下载 ${label}`}
        className="rp-file-dl relative target-min-24"
        download={label}
        href={downloadHref}
        title="下载"
      >
        <IconDownload className="size-4" />
      </a>
      <FilePathContextMenu
        onOpenChange={setMenuOpen}
        open={menuOpen}
        opener={menuOpenerRef.current}
        point={menuPoint}
        targets={copyTargets}
      />
      {viewing && isImage ? (
        <Lightbox
          images={[{ src: url, name: label, alt: label }]}
          onClose={() => setViewing(false)}
          startIndex={0}
        />
      ) : null}
      {isPdf ? (
        <Dialog onOpenChange={setViewing} open={viewing}>
          <DialogContent className="rp-pdf-dialog">
            <DialogHeader className="chat-doc-dialog-head">
              <div className="chat-doc-dialog-title-wrap">
                <Icon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <DialogTitle className="truncate">{label}</DialogTitle>
              </div>
              <div className="chat-doc-dialog-actions mr-7">
                <button
                  aria-label={t("bubbles.followupAria", { title: label })}
                  className="rp-file-dl relative target-min-24"
                  data-testid="pdf-dialog-followup-btn"
                  onClick={triggerFileFollowup}
                  title={t("bubbles.followupTitle", { title: label })}
                  type="button"
                >
                  <IconMessageReply className="size-4" />
                </button>
                <a
                  aria-label={`下载 ${label}`}
                  className="rp-file-dl relative target-min-24"
                  download={label}
                  href={downloadHref}
                  title="下载"
                >
                  <IconDownload className="size-4" />
                </a>
              </div>
            </DialogHeader>
            {viewPresence.mounted ? (
              <PdfPreviewFrame knownBytes={bytes} label={label} url={url} />
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
      {isDocx ? (
        <Dialog onOpenChange={setViewing} open={viewing}>
          <DialogContent className="rp-docx-dialog">
            <DialogHeader className="chat-doc-dialog-head">
              <div className="chat-doc-dialog-title-wrap">
                <Icon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <DialogTitle className="truncate">{label}</DialogTitle>
              </div>
              <div className="chat-doc-dialog-actions mr-7">
                <button
                  aria-label={t("bubbles.followupAria", { title: label })}
                  className="rp-file-dl relative target-min-24"
                  data-testid="docx-dialog-followup-btn"
                  onClick={triggerFileFollowup}
                  title={t("bubbles.followupTitle", { title: label })}
                  type="button"
                >
                  <IconMessageReply className="size-4" />
                </button>
                <a
                  aria-label={`下载 ${label}`}
                  className="rp-file-dl relative target-min-24"
                  download={label}
                  href={downloadHref}
                  title="下载"
                >
                  <IconDownload className="size-4" />
                </a>
              </div>
            </DialogHeader>
            {viewPresence.mounted ? (
              <LazyDocxPreviewBody knownBytes={bytes} url={url} />
            ) : null}
          </DialogContent>
        </Dialog>
      ) : null}
      {isTextDoc ? (
        <Dialog onOpenChange={setViewing} open={viewing}>
          <DialogContent className="chat-doc-dialog">
            <DialogHeader className="chat-doc-dialog-head">
              <div className="chat-doc-dialog-title-wrap">
                <Icon
                  aria-hidden="true"
                  className="size-4 shrink-0 text-muted-foreground"
                />
                <DialogTitle className="truncate">{label}</DialogTitle>
              </div>
              <div className="chat-doc-dialog-actions mr-7">
                {typeof textQuery.data === "string" ? (
                  <CopyButton
                    className="chat-draft-copy"
                    size="sm"
                    value={textQuery.data}
                    variant="ghost"
                  >
                    {"复制"}
                  </CopyButton>
                ) : null}
                <button
                  aria-label={t("bubbles.followupAria", { title: label })}
                  className="rp-file-dl relative target-min-24"
                  data-testid="text-dialog-followup-btn"
                  onClick={triggerFileFollowup}
                  title={t("bubbles.followupTitle", { title: label })}
                  type="button"
                >
                  <IconMessageReply className="size-4" />
                </button>
                <a
                  aria-label={`下载 ${label}`}
                  className="rp-file-dl relative target-min-24"
                  download={label}
                  href={downloadHref}
                  title="下载"
                >
                  <IconDownload className="size-4" />
                </a>
              </div>
            </DialogHeader>
            <div className="chat-doc-dialog-body">
              {textQuery.isPending ? (
                <p className="text-sm text-muted-foreground">
                  {"正在加载文档内容…"}
                </p>
              ) : textQuery.isError ? (
                <p className="text-sm text-muted-foreground">
                  {"无法预览该文件，请点击右上角下载查看。"}
                </p>
              ) : isMarkdownDoc ? (
                <div className="chat-doc-inner">
                  <SmoothStreamdown components={markdownComponents as never}>
                    {textQuery.data ?? ""}
                  </SmoothStreamdown>
                </div>
              ) : (
                <pre className="rp-doc-pre">{textQuery.data ?? ""}</pre>
              )}
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// 一条消息下面的全部预览
// ---------------------------------------------------------------------------------------------

export type MessageMedia = {
  images?: readonly PileImage[];
  files?: readonly {
    url: string;
    name?: string;
    size?: number | null;
    mimeType?: string;
    probeSize?: boolean;
    workspacePath?: string;
  }[];
};

type MessageRichPreviewsProps = {
  text: string;
  align?: "start" | "end";
  media?: MessageMedia;
  streaming?: boolean | undefined;
};

function MessageRichPreviewsStack({
  align,
  images,
  resolvingExternal = EMPTY_EXTERNAL_RESOLVING,
  failedExternal = EMPTY_EXTERNAL_FAILED,
  files,
  links,
  pending,
  pendingUrl,
}: {
  align: "start" | "end";
  images: readonly PileImage[];
  resolvingExternal?: readonly ExternalResolvingImage[];
  failedExternal?: readonly ExternalFailedImage[];
  files: readonly NonNullable<MessageMedia["files"]>[number][];
  links: readonly LinkRef[];
  pending: boolean;
  pendingUrl?: string | undefined;
}) {
  const hasImages =
    images.length > 0 ||
    resolvingExternal.length > 0 ||
    failedExternal.length > 0;
  if (!hasImages && files.length === 0 && links.length === 0 && !pending)
    return null;
  return (
    <div className="rp-stack" data-align={align}>
      {hasImages ? (
        <ImagePile
          align={align}
          failedExternal={failedExternal}
          images={images}
          resolvingExternal={resolvingExternal}
        />
      ) : null}
      {files.length > 0 ? (
        <div className="rp-files">
          {files.map((file) => (
            <FileCard key={file.url} {...file} />
          ))}
        </div>
      ) : null}
      <LinkPreviewCards
        align={align}
        links={links}
        pending={pending}
        pendingUrl={pendingUrl}
      />
    </div>
  );
}

/** 仅在消息中真正包含外链 Markdown 图片时挂载，避免无图消息创建空 QueriesObserver。 */
function MessageRichPreviewsWithExternalImages({
  align,
  foundImages,
  mediaImages,
  files,
  links,
  pending,
  pendingUrl,
}: {
  align: "start" | "end";
  foundImages: readonly ExtractedImage[];
  mediaImages: readonly PileImage[] | undefined;
  files: readonly NonNullable<MessageMedia["files"]>[number][];
  links: readonly LinkRef[];
  pending: boolean;
  pendingUrl?: string | undefined;
}) {
  const resolved = useResolvedImages(foundImages);
  const { images, resolvingExternal, failedExternal } = useMemo(() => {
    const ready: PileImage[] = mediaImages?.length ? [...mediaImages] : [];
    const resolving: ExternalResolvingImage[] = [];
    const failed: ExternalFailedImage[] = [];
    for (const entry of resolved) {
      if (entry.kind === "ready") ready.push(entry.image);
      else if (entry.kind === "resolving") resolving.push(entry);
      else failed.push(entry);
    }
    return {
      images: ready,
      resolvingExternal: resolving,
      failedExternal: failed,
    };
  }, [mediaImages, resolved]);
  return (
    <MessageRichPreviewsStack
      align={align}
      failedExternal={failedExternal}
      files={files}
      images={images}
      links={links}
      pending={pending}
      pendingUrl={pendingUrl}
      resolvingExternal={resolvingExternal}
    />
  );
}

function MessageRichPreviewsInner({
  text,
  align = "start",
  media,
  streaming,
  initiallyUnsettled = false,
}: MessageRichPreviewsProps & { initiallyUnsettled?: boolean }) {
  const isUser = align === "end";
  const botId = useDeclaredBotId();
  const includeWorkspaceFiles = !isUser && Boolean(botId);
  const settled = useSettledText(
    text,
    900,
    isUser ? false : streaming,
    initiallyUnsettled,
  );
  // 用户消息与已结束流式的机器人消息立刻落定；流式中文字停下前最后一行不算写完。
  const final = isUser || streaming === false || settled === text;
  const split = useMemo(
    () =>
      isUser
        ? EMPTY_LINK_LINES
        : splitLinkLines(text, { final, includeWorkspaceFiles }),
    [isUser, text, final, includeWorkspaceFiles],
  );
  const foundImages = useMemo(
    () =>
      settled.includes("![")
        ? extractRichContent(settled).images
        : EMPTY_EXTRACTED_IMAGES,
    [settled],
  );
  const hasExternalImages = useMemo(
    () => foundImages.some((image) => isExternalImageSrc(image.src)),
    [foundImages],
  );
  const imageSet = useMemo(
    () =>
      foundImages.length > 0
        ? new Set(foundImages.map((i) => i.src))
        : null,
    [foundImages],
  );
  // 用户的消息：句子中间的链接也出卡（extractUserLinks）；机器人的只认单独一行的（§48）。
  const userLinks = useMemo(
    () => (isUser && HAS_HTTP_URL_RE.test(text) ? extractUserLinks(text) : null),
    [isUser, text],
  );
  const links = useMemo(() => {
    const raw = userLinks ?? split.links;
    if (!imageSet || raw.length === 0) return raw;
    return raw.filter((l) => !imageSet.has(l.url));
  }, [userLinks, split.links, imageSet]);
  const localImages = useMemo<readonly PileImage[]>(() => {
    if (hasExternalImages) return [];
    const mediaImgs = media?.images ?? [];
    if (foundImages.length === 0) return mediaImgs;
    const fromLocal = foundImages.map((image) => ({
      src: image.src,
      alt: image.alt,
    }));
    return mediaImgs.length > 0 ? [...mediaImgs, ...fromLocal] : fromLocal;
  }, [hasExternalImages, media?.images, foundImages]);
  const workspaceFiles = useMemo<NonNullable<MessageMedia["files"]>>(() => {
    const refs = split.workspaceFiles ?? [];
    if (!botId || refs.length === 0) return EMPTY_FILES;
    return refs.map((ref) => ({
      url: workspaceDownloadUrl(botId, ref.path),
      name: fileNameOfPath(ref.path),
      probeSize: false,
      workspacePath: `/workspace/${ref.path}`,
    }));
  }, [botId, split]);
  const files = useMemo<NonNullable<MessageMedia["files"]>>(() => {
    const given = media?.files ?? EMPTY_FILES;
    if (workspaceFiles.length === 0) return given;
    const seen = new Set(given.map((file) => file.url));
    const uniqueWorkspace = workspaceFiles.filter(
      (file) => !seen.has(file.url),
    );
    return uniqueWorkspace.length > 0
      ? [...given, ...uniqueWorkspace]
      : given;
  }, [media?.files, workspaceFiles]);
  if (hasExternalImages) {
    return (
      <MessageRichPreviewsWithExternalImages
        align={align}
        files={files}
        foundImages={foundImages}
        links={links}
        mediaImages={media?.images}
        pending={split.pending}
        pendingUrl={split.pendingUrl}
      />
    );
  }
  return (
    <MessageRichPreviewsStack
      align={align}
      files={files}
      images={localImages}
      links={links}
      pending={split.pending}
      pendingUrl={split.pendingUrl}
    />
  );
}

export function LinkPreviewCards(
  props: Parameters<typeof LinkPreviewCardsInner>[0],
) {
  return <LinkPreviewCardsInner {...props} />;
}

export function FileCard(props: Parameters<typeof FileCardInner>[0]) {
  return <FileCardInner {...props} />;
}

export const MessageRichPreviews = memo(function MessageRichPreviews(
  props: MessageRichPreviewsProps,
) {
  // 记录首次挂载时的文本：流式回答若原本无链接、半途长出链接，须按「未落定」初始化，避免半截网址立刻发请求。
  const initialTextRef = useRef(props.text);
  const grewSinceMount = props.text !== initialTextRef.current;
  if (!mayHaveRichPreviews(props.text, props.media, props.align)) {
    return null;
  }
  return (
    <MessageRichPreviewsInner
      {...props}
      initiallyUnsettled={grewSinceMount}
    />
  );
});

/** 机器人的 Markdown 正文（频道聊天用）：出卡的链接行拿掉，内联图片不画，工作区下载链接画成文件芯片。 */
export function RichBotStreamdown({
  text,
  components,
}: {
  text: string;
  components: Record<string, unknown>;
}) {
  const display = useDisplayText(text);
  const mergedComponents = useMemo(
    () => withWorkspaceLinkChips(components),
    [components],
  );
  return (
    <SmoothStreamdown components={mergedComponents as never}>
      {display}
    </SmoothStreamdown>
  );
}

/** Markdown 里的内联图片不在正文里画（避免浏览器直连第三方、也避免和下面的图片卡重复）。 */
export function HiddenMarkdownImage() {
  return null;
}

export { hostOf };
