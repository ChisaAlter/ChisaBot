/**
 * 跨包共用的零依赖 URL 主机提取工具（仅使用标准 WHATWG `URL` API，可安全打进 Vite 浏览器包与容器镜像）。
 */

export type UrlHostFallback = "url" | "empty" | ((raw: string) => string);

export type UrlHostOptions = {
  /** 是否保留端口：`true` 返回 `URL.host`，`false` 返回 `URL.hostname`（默认 `true`）。 */
  includePort?: boolean;
  /** 是否剥离前导 `www.`（大小写不敏感，默认 `false`）。 */
  stripWww?: boolean;
  /** URL 解析失败时的回退值：`"url"` 返回原始字符串，`"empty"` 返回 `""`，或自定义回调（默认 `"url"`）。 */
  fallback?: UrlHostFallback;
  /** 当解析成功但 `host` / `hostname` 为空字符串（如 `about:blank`、`file:///a`）时是否触发回退（默认 `false`）。 */
  fallbackOnEmpty?: boolean;
  /** 当输入不是字符串时的回退值（默认 `""`）。 */
  nonStringFallback?: string;
  /** 针对 `workspace.local` 主机名的自定义格式化器（在 `try` 块内执行，抛错时沿用 `fallback`）。 */
  formatWorkspaceLocal?: (parsed: URL) => string;
};

function resolveFallback(raw: string, fallback: UrlHostFallback): string {
  if (typeof fallback === "function") return fallback(raw);
  return fallback === "empty" ? "" : raw;
}

/**
 * 从 URL 中提取主机名或带端口的 host，支持 `www.` 剥离、`workspace.local` 定制与解析失败回退。
 */
export function extractUrlHost(
  input: unknown,
  options: UrlHostOptions = {},
): string {
  const {
    includePort = true,
    stripWww = false,
    fallback = "url",
    fallbackOnEmpty = false,
    nonStringFallback = "",
    formatWorkspaceLocal,
  } = options;

  if (typeof input !== "string") {
    return nonStringFallback;
  }

  try {
    const parsed = new URL(input);
    if (formatWorkspaceLocal && parsed.hostname === "workspace.local") {
      return formatWorkspaceLocal(parsed);
    }
    let value = includePort ? parsed.host : parsed.hostname;
    if (stripWww) {
      value = value.replace(/^www\./i, "");
    }
    if (!value && fallbackOnEmpty) {
      return resolveFallback(input, fallback);
    }
    return value;
  } catch {
    return resolveFallback(input, fallback);
  }
}

/**
 * 提取带端口的 `URL.host`；解析失败时按 `fallback` 回退（默认返回原始 `url`）。
 */
export function urlHost(
  url: string,
  fallback: "url" | "empty" = "url",
): string {
  return extractUrlHost(url, { includePort: true, fallback });
}

/**
 * 提取不含端口的 `URL.hostname`（默认剥离前导 `www.`，解析失败默认返回 `""`）。
 */
export function urlHostname(
  url: string,
  options: {
    stripWww?: boolean;
    fallback?: UrlHostFallback;
    fallbackOnEmpty?: boolean;
  } = {},
): string {
  return extractUrlHost(url, {
    includePort: false,
    stripWww: options.stripWww ?? true,
    fallback: options.fallback ?? "empty",
    fallbackOnEmpty: options.fallbackOnEmpty ?? false,
  });
}
