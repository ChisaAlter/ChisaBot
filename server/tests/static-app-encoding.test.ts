import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import type { AppVariables } from "../src/auth/guards";
import { mountStaticApp } from "../src/runtime/static-app";

test("direct serving negotiates the final gzip variant and never compresses streams or HTML", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-encoding-"));
  try {
    await mkdir(join(dir, "assets"));
    const source = "export const hello = '你好';\n".repeat(128);
    const packed = gzipSync(source);
    const filename = join(dir, "assets", "main.js");
    await writeFile(filename, source);
    await writeFile(`${filename}.gz`, packed);
    await writeFile(join(dir, "index.html"), "<html><head></head><body>app</body></html>");
    const app = new Hono<{ Variables: AppVariables }>();
    mountStaticApp(app, dir);
    const get = (encoding: string, method = "GET", url = "/assets/main.js") =>
      app.request(url, { method, headers: { "accept-encoding": encoding } });
    for (const method of ["GET", "HEAD"]) {
      const res = await get("br, gzip;q=0.7", method);
      expect(res.headers.get("content-type")).toContain("javascript");
      expect(res.headers.get("vary")).toContain("Accept-Encoding");
      expect(res.headers.get("content-encoding")).toBe("gzip");
      expect(res.headers.get("content-length")).toBe(String(packed.length));
      expect(res.headers.get("cache-control")).toContain("immutable");
      if (method === "GET") expect(Buffer.from(await res.arrayBuffer()).equals(packed)).toBe(true);
    }
    expect(await (await get("*, gzip;q=0")).text()).toBe(source);
    expect((await get("gzip", "GET", "/channel/new")).headers.get("content-encoding")).toBeNull();
    expect((await get("gzip", "GET", "/api/events")).status).toBe(404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
