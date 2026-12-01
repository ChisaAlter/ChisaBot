/**
 * 聊天与生成式界面图片占位与退化统一状态机（CB-158 / DESIGN.md §161）。
 *
 * 全站图片展示（富预览单图/多图牌组、外链 Markdown 图片转存、json-render RenderImage、
 * 大图灯箱、生图工具卡、聊天附件缩略图）共用同一套五态模型、浏览器已结算探测纯函数与
 * 中文退化文案，避免各自维护零散布尔值导致的竞态、静默消失或文件名丢失。
 */

export type ImageLoadState =
  | "resolving"
  | "loading"
  | "loaded"
  | "failed"
  | "interrupted";

export type SettledImageElementLike = Pick<
  HTMLImageElement,
  "complete" | "naturalWidth" | "naturalHeight" | "currentSrc"
>;

/**
 * 检查浏览器 Performance Resource Timing 中是否已有该地址的资源条目。
 *
 * 用途：区分「已真实发请求且失败（`complete && naturalWidth === 0`）」与
 * 「尚未拉取（`loading="lazy"` 在视口外，或 happy-dom 默认新建 `<img>`）」。
 */
export function hasSettledResourceEntry(url: string): boolean {
  if (!url || typeof performance === "undefined") return false;
  if (typeof performance.getEntriesByName !== "function") return false;
  try {
    return performance.getEntriesByName(url).length > 0;
  } catch {
    return false;
  }
}

/**
 * 探测已挂载 `<img>` 是否在事件监听挂上前就已结算（缓存命中或预失败竞态）。
 *
 * - `complete && naturalWidth > 0 && naturalHeight > 0` → `"loaded"`（命中内存缓存立刻释放占位框）
 * - `complete && naturalWidth === 0 && Boolean(currentSrc) && hasResourceEntry` → `"failed"`
 * - 其余 → `"loading"`（不误杀未进入视口的 `loading="lazy"` 与 `happy-dom` 默认元素）
 */
export function detectSettledImageElement(
  img: SettledImageElementLike | null | undefined,
  hasResourceEntry?: boolean,
): "loading" | "loaded" | "failed" {
  if (!img?.complete) return "loading";
  if (img.naturalWidth > 0 && img.naturalHeight > 0) return "loaded";
  const resolvedSrc = img.currentSrc || "";
  if (!resolvedSrc) return "loading";
  const settled = hasResourceEntry ?? hasSettledResourceEntry(resolvedSrc);
  return settled ? "failed" : "loading";
}

function cleanNames(names: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of names) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * 全站统一的图片不可用中文退化文案（供 `ImagePile`、`SentAttachmentTile`、`LightboxPicture`、`Lightbox` 共用）。
 *
 * - 单图有名：`看不到「name」了。`
 * - 单图无名：`fallbackUnnamed`（默认 `看不到这张附件了。`，附件/灯箱语境可传入具体默认句）
 * - 多图全失败：列前 2 个有效文件名 + 总数（如 `看不到「a.png」「b.png」等 3 张图片了。`；均无名：`看不到这 N 张图片了。`）
 */
export function imageUnavailableMessage(
  names: readonly (string | undefined)[],
  total: number,
  fallbackUnnamed = "看不到这张附件了。",
): string {
  const valid = cleanNames(names);
  const count = Math.max(total, valid.length);
  if (count <= 1) {
    const first = valid[0];
    return first ? `看不到「${first}」了。` : fallbackUnnamed;
  }
  if (valid.length === 0) {
    return `看不到这 ${count} 张图片了。`;
  }
  const head = valid
    .slice(0, 2)
    .map((name) => `「${name}」`)
    .join("");
  if (count === 2 && valid.length === 2) {
    return `看不到${head}了。`;
  }
  return `看不到${head}等 ${count} 张图片了。`;
}

/**
 * 多图部分失败时的紧凑缺失提示文案与悬浮明细。
 */
export function imagePartialFailedMessage(
  failedNames: readonly (string | undefined)[],
  failedCount: number,
): { text: string; title: string } {
  const valid = cleanNames(failedNames);
  const count = Math.max(1, failedCount);
  if (count === 1 && valid[0]) {
    return {
      text: `另有 1 张图片无法加载（${valid[0]}）`,
      title: valid[0],
    };
  }
  return {
    text: `另有 ${count} 张图片无法加载`,
    title: valid.join("、"),
  };
}
