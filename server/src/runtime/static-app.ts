import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import type { Hono } from "hono";
import {
  CSP_REPORT_ONLY_HEADER,
  createAppCspReader,
} from "../../../shared/content-security-policy";
import type { AppVariables } from "../auth/guards";

const STATIC_MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
};

function acceptsGzip(header?: string): boolean {
  if (!header) return false;
  let wildcard = false;
  for (const token of header.toLowerCase().split(",")) {
    const [name, weight] = token.trim().split(/\s*;\s*q\s*=\s*/);
    const allowed = weight === undefined || Number(weight) > 0;
    if (name === "gzip") return allowed;
    if (name === "*") wildcard = allowed;
  }
  return wildcard;
}

function etagMatches(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const normalized = etag.replace(/^W\//, "");
  return header.split(",").some((part) => {
    const value = part.trim();
    return (
      value === "*" ||
      value === etag ||
      value.replace(/^W\//, "") === normalized
    );
  });
}

type FileInfo = { size: number; mtimeMs: number };
type GzipVariant = { path?: string; bytes?: Uint8Array; size: number };

/**
 * Mounts the built SPA frontend with immutable asset caching, CSP Report-Only headers,
 * symlink/path-traversal containment, and deep-link fallback excluding `/api` and `/assets/`.
 */
export function mountStaticApp(
  app: Hono<{ Variables: AppVariables }>,
  appDistDir: string,
): void {
  const resolvedRoot = resolve(appDistDir);
  let realRootPromise: Promise<string | null> | undefined;
  const resolveRealRoot = () => {
    if (!realRootPromise) {
      realRootPromise = realpath(resolvedRoot).catch(() => null);
    }
    return realRootPromise;
  };
  const appCsp = createAppCspReader(`${appDistDir}/index.html`);
  const gzipCache = new Map<
    string,
    { mtimeMs: number; size: number; bytes: Uint8Array }
  >();

  const gzipVariant = async (
    realFile: string,
    info: FileInfo,
  ): Promise<GzipVariant | null> => {
    const packed = await lstat(`${realFile}.gz`).catch(() => null);
    if (packed?.isFile()) {
      return { path: `${realFile}.gz`, size: packed.size };
    }
    const cached = gzipCache.get(realFile);
    if (
      cached &&
      cached.mtimeMs === info.mtimeMs &&
      cached.size === info.size
    ) {
      return { bytes: cached.bytes, size: cached.bytes.byteLength };
    }
    const source = await readFile(realFile).catch(() => null);
    if (!source) return null;
    const compressed = gzipSync(source, { level: 6 });
    if (compressed.byteLength >= source.byteLength) return null;
    gzipCache.set(realFile, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      bytes: compressed,
    });
    return { bytes: compressed, size: compressed.byteLength };
  };

  const buildFileResponse = async (input: {
    realFile: string;
    info: FileInfo;
    method: string;
    acceptEncoding?: string;
    ifNoneMatch?: string;
    compressible: boolean;
    cacheControl?: string;
  }): Promise<Response | null> => {
    const contentType =
      STATIC_MIME_TYPES[extname(input.realFile).toLowerCase()] ??
      "application/octet-stream";
    const headers = new Headers({ "content-type": contentType });
    if (input.cacheControl) headers.set("cache-control", input.cacheControl);
    let selectedPath = input.realFile;
    let selectedInfo: FileInfo = input.info;
    let encoding: string | null = null;
    if (input.compressible) {
      headers.set("vary", "Accept-Encoding");
      if (acceptsGzip(input.acceptEncoding) && input.info.size >= 1024) {
        const variant = await gzipVariant(input.realFile, input.info);
        if (variant) {
          if (variant.path) selectedPath = variant.path;
          selectedInfo = { size: variant.size, mtimeMs: input.info.mtimeMs };
          encoding = "gzip";
          headers.set("content-encoding", "gzip");
          if (variant.bytes) {
            const etag = `W/"${variant.size.toString(16)}-${Math.floor(input.info.mtimeMs).toString(16)}-gz"`;
            headers.set("etag", etag);
            headers.set(
              "last-modified",
              new Date(input.info.mtimeMs).toUTCString(),
            );
            if (etagMatches(input.ifNoneMatch, etag)) {
              headers.delete("content-length");
              return new Response(null, { status: 304, headers });
            }
            headers.set("content-length", String(variant.size));
            if (input.method === "HEAD") return new Response(null, { headers });
            return new Response(variant.bytes as BodyInit, { headers });
          }
        }
      }
    }
    const etag = `W/"${selectedInfo.size.toString(16)}-${Math.floor(selectedInfo.mtimeMs).toString(16)}${encoding ? "-gz" : ""}"`;
    headers.set("etag", etag);
    headers.set("last-modified", new Date(selectedInfo.mtimeMs).toUTCString());
    if (etagMatches(input.ifNoneMatch, etag)) {
      headers.delete("content-length");
      return new Response(null, { status: 304, headers });
    }
    headers.set("content-length", String(selectedInfo.size));
    if (input.method === "HEAD") return new Response(null, { headers });
    const body =
      typeof Bun !== "undefined" && typeof Bun.file === "function"
        ? Bun.file(selectedPath)
        : await readFile(selectedPath).catch(() => null);
    if (!body) return null;
    return new Response(body as BodyInit, { headers });
  };

  app.use("/assets/*", async (context, next) => {
    await next();
    if (context.res.status === 200)
      context.res.headers.set(
        "Cache-Control",
        "public, max-age=31536000, immutable",
      );
  });

  app.use("/*", async (context, next) => {
    await next();
    if (
      (context.res.headers.get("content-type") ?? "").startsWith("text/html")
    ) {
      context.res.headers.set("Cache-Control", "no-cache");
      if (!context.res.headers.has(CSP_REPORT_ONLY_HEADER))
        context.res.headers.set(CSP_REPORT_ONLY_HEADER, await appCsp());
    } else if (
      context.req.path === "/sw.js" ||
      context.req.path === "/manifest.webmanifest"
    ) {
      context.res.headers.set("Cache-Control", "no-cache");
    }
  });

  app.use("/*", async (context, next) => {
    const method = context.req.method;
    if (method !== "GET" && method !== "HEAD") return next();
    const rawPath = context.req.path;
    if (rawPath === "/api" || rawPath.startsWith("/api/")) return next();
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(rawPath);
    } catch {
      return context.notFound();
    }
    if (decodedPath.includes("\0") || decodedPath.includes("\\")) {
      return context.notFound();
    }
    const relativeTarget = decodedPath.replace(/^\/+/, "");
    const candidate = resolve(resolvedRoot, relativeTarget);
    const rel = relative(resolvedRoot, candidate);
    if (rel.startsWith("..") || isAbsolute(rel)) {
      return context.notFound();
    }
    let filePath = candidate;
    let info = await stat(filePath).catch(() => null);
    if (info?.isDirectory()) {
      filePath = join(filePath, "index.html");
      info = await stat(filePath).catch(() => null);
    }
    if (!info?.isFile()) {
      return next();
    }
    const realRoot = await resolveRealRoot();
    const realFile = await realpath(filePath).catch(() => null);
    if (!realRoot || !realFile) {
      return context.notFound();
    }
    const realRel = relative(realRoot, realFile);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return context.notFound();
    }
    const compressible =
      /^\/assets\/.*\.(?:css|m?js)$/.test(rawPath) ||
      extname(realFile).toLowerCase() === ".html";
    const response = await buildFileResponse({
      realFile,
      info,
      method,
      acceptEncoding: context.req.header("Accept-Encoding"),
      ifNoneMatch: context.req.header("If-None-Match"),
      compressible,
    });
    return response ?? context.notFound();
  });

  app.get("*", async (context) => {
    if (context.req.path.startsWith("/api")) return context.notFound();
    if (context.req.path.startsWith("/assets/")) return context.notFound();
    const indexFile = join(resolvedRoot, "index.html");
    const info = await stat(indexFile).catch(() => null);
    if (!info?.isFile()) return context.notFound();
    const realRoot = await resolveRealRoot();
    const realFile = await realpath(indexFile).catch(() => null);
    if (!realRoot || !realFile) return context.notFound();
    const realRel = relative(realRoot, realFile);
    if (realRel.startsWith("..") || isAbsolute(realRel)) {
      return context.notFound();
    }
    const response = await buildFileResponse({
      realFile,
      info,
      method: context.req.method,
      acceptEncoding: context.req.header("Accept-Encoding"),
      ifNoneMatch: context.req.header("If-None-Match"),
      compressible: true,
      cacheControl: "no-cache",
    });
    return response ?? context.notFound();
  });
}
