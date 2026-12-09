/** 测量滚动视口的左右滚动条占槽宽度（兼容 `scrollbar-gutter: stable both-edges` 与常规单侧滚动条）。 */
export function measureViewportScrollbarGutters(
  viewport: HTMLElement | null,
): { left: number; right: number } {
  if (!viewport) return { left: 0, right: 0 };
  const vpStyle = getComputedStyle(viewport);
  const borderW =
    (parseFloat(vpStyle.borderLeftWidth) || 0) +
    (parseFloat(vpStyle.borderRightWidth) || 0);
  const gutterTotal = Math.max(
    0,
    Math.round(viewport.offsetWidth - viewport.clientWidth - borderW),
  );
  const scrollbarGutter =
    (typeof vpStyle.getPropertyValue === "function"
      ? vpStyle.getPropertyValue("scrollbar-gutter")
      : "") ||
    (typeof vpStyle.scrollbarGutter === "string"
      ? vpStyle.scrollbarGutter
      : "");
  if (scrollbarGutter.includes("both-edges")) {
    const left = Math.floor(gutterTotal / 2);
    return { left, right: gutterTotal - left };
  }
  return { left: 0, right: gutterTotal };
}
