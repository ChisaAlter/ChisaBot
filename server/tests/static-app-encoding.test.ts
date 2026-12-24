import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { mountStaticApp } from "../src/runtime/static-app";

test("direct serving negotiates the final gzip variant, compresses HTML, and answers ETag revalidation with 304", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-encoding-"));
  try {
    await mkdir(join(dir, "assets"));
    const source = "export const hello = '你好';\n".repeat(128);
    const packed = gzipSync(source);
    const filename = join(dir, "assets", "main.js");
    await writeFile(filename, source);
    await writeFile(`${filename}.gz`, packed);
    const html = `<html><head></head><body>${"app ".repeat(400)}</body></html>`;
    await writeFile(join(dir, "index.html"), html);
    const app = new Hono<{ Variables: AppVariables }>();
    mountStaticApp(app, dir);
    const get = (
      encoding: string,
      method = "GET",
      url = "/assets/main.js",
      extra: Record<string, string> = {},
    ) =>
      app.request(url, {
        method,
        headers: { "accept-encoding": encoding, ...extra },
      });
    for (const method of ["GET", "HEAD"]) {
      const res = await get("br, gzip;q=0.7", method);
      expect(res.headers.get("content-type")).toContain("javascript");
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("content-length")).toBe(String(packed.length));
      expect(res.headers.get("cache-control")).toContain("immutable");
      expect(res.headers.get("etag")).toBeTruthy();
      if (method === "GET")
        expect(Buffer.from(await res.arrayBuffer()).equals(packed)).toBe(true);
    }
    expect(await (await get("*, gzip;q=0")).text()).toBe(source);
    const htmlRes = await get("gzip", "GET", "/channel/new");
    expect(htmlRes.headers.get("content-encoding")).toBe("gzip");
    expect(htmlRes.headers.get("vary")).toContain("Accept-Encoding");
    expect(
      gunzipSync(Buffer.from(await htmlRes.arrayBuffer())).toString("utf8"),
    ).toBe(html);
    const htmlEtag = htmlRes.headers.get("etag");
    expect(htmlEtag).toBeTruthy();
    const notModified = await get("gzip", "GET", "/channel/new", {
      "if-none-match": htmlEtag ?? "",
    });
    expect(notModified.status).toBe(304);
    expect(await notModified.text()).toBe("");
    const assetEtag = (await get("gzip", "GET", "/assets/main.js")).headers.get(
      "etag",
    );
    const assetNotModified = await get("gzip", "GET", "/assets/main.js", {
      "if-none-match": assetEtag ?? "",
    });
    expect(assetNotModified.status).toBe(304);
    expect((await get("gzip", "GET", "/api/events")).status).toBe(404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("identity assets, HEAD, service worker, manifest, and direct index.html all expose ETag/304", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-etag-"));
  try {
    await mkdir(join(dir, "assets"));
    const source = "console.log('hi');\n".repeat(100);
    await writeFile(join(dir, "assets", "main.js"), source);
    await writeFile(
      join(dir, "sw.js"),
      "self.addEventListener('fetch', () => {});\n".repeat(20),
    );
    await writeFile(
      join(dir, "manifest.webmanifest"),
      JSON.stringify({ name: "x".repeat(200) }),
    );
    const html = `<html><head></head><body>${"app ".repeat(400)}</body></html>`;
    await writeFile(join(dir, "index.html"), html);
    const app = new Hono<{ Variables: AppVariables }>();
    mountStaticApp(app, dir);

    const identity = await app.request("/assets/main.js");
    expect(identity.headers.get("content-encoding")).toBeNull();
    const identityEtag = identity.headers.get("etag");
    expect(identityEtag).toBeTruthy();
    expect(identity.headers.get("last-modified")).toBeTruthy();
    expect(
      (
        await app.request("/assets/main.js", {
          headers: { "if-none-match": identityEtag ?? "" },
        })
      ).status,
    ).toBe(304);
    expect(
      (
        await app.request("/assets/main.js", {
          headers: { "if-none-match": (identityEtag ?? "").replace(/^W\//, "") },
        })
      ).status,
    ).toBe(304);
    expect(
      (
        await app.request("/assets/main.js", {
          headers: { "if-none-match": "*" },
        })
      ).status,
    ).toBe(304);
    expect(
      (
        await app.request("/assets/main.js", {
          method: "HEAD",
          headers: { "if-none-match": identityEtag ?? "" },
        })
      ).status,
    ).toBe(304);

    for (const path of ["/sw.js", "/manifest.webmanifest"]) {
      const res = await app.request(path);
      expect(res.headers.get("cache-control")).toBe("no-cache");
      const etag = res.headers.get("etag");
      expect(etag).toBeTruthy();
      expect(
        (
          await app.request(path, {
            headers: { "if-none-match": etag ?? "" },
          })
        ).status,
      ).toBe(304);
    }

    const directHtml = await app.request("/index.html", {
      headers: { "accept-encoding": "gzip" },
    });
    expect(directHtml.headers.get("content-encoding")).toBe("gzip");
    expect(directHtml.headers.get("cache-control")).toBe("no-cache");
    const directEtag = directHtml.headers.get("etag");
    expect(directEtag).toBeTruthy();
    expect(
      (
        await app.request("/index.html", {
          headers: {
            "accept-encoding": "gzip",
            "if-none-match": directEtag ?? "",
          },
        })
      ).status,
    ).toBe(304);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
