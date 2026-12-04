/** 从 SVG 源码里读出它本来的宽度（viewBox 优先，其次 width 属性）；读不到给一个常见宽度。 */
export function svgNaturalWidth(svg: string, fallback = 640): number {
  const open = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? "";
  const viewBox =
    /\bviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)/i.exec(open);
  const width = /\bwidth\s*=\s*["']\s*([\d.]+)(?:px)?\s*["']/i.exec(open);
  const value = Number.parseFloat(viewBox?.[1] ?? width?.[1] ?? "");
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
