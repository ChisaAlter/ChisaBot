import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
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
    const contentType =
      STATIC_MIME_TYPES[extname(filePath).toLowerCase()] ??
      "application/octet-stream";
    const headers = new Headers({ "content-type": contentType });
    let selected = realFile;
    if (/^\/assets\/.*\.(?:css|m?js)$/.test(rawPath) && info.size >= 1024) {
      headers.set("vary", "Accept-Encoding");
      if (acceptsGzip(context.req.header("Accept-Encoding"))) {
        // Only a regular sibling of the already resolved file can be a build-time variant.
        const packed = await lstat(`${realFile}.gz`).catch(() => null);
        if (packed?.isFile()) {
          selected = `${realFile}.gz`;
          info = packed;
          headers.set("content-encoding", "gzip");
        }
      }
    }
    headers.set("content-length", String(info.size));
    if (method === "HEAD") return new Response(null, { headers });
    const body = await readFile(selected).catch(() => null);
    if (!body) return context.notFound();
    return new Response(body, { headers });
  });

  app.get("*", async (context) => {
    if (context.req.path.startsWith("/api")) return context.notFound();
    if (context.req.path.startsWith("/assets/")) return context.notFound();
    const indexBytes = await readFile(join(resolvedRoot, "index.html")).catch(
      () => null,
    );
    if (!indexBytes) return context.notFound();
    return new Response(indexBytes, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-cache",
      },
    });
  });
}
