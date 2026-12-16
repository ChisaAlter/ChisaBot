import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { MiddlewareHandler } from "hono";
import sharp from "sharp";
import { z } from "zod";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import { users } from "../src/db/schema";
import {
  createLinkPreviews,
  PREVIEW_IMAGE_MAX_HEIGHT,
  PREVIEW_IMAGE_MAX_OUTPUT_BYTES,
  PREVIEW_IMAGE_MAX_WIDTH,
  type PreviewFetch,
  sanitizePreviewRasterImage,
} from "../src/link-preview/service";
import {
  normalizeMcpJsonSchema,
  parametersFor,
  REFUSAL_MARKER,
} from "../src/plugins/tools";
import { createSchedules } from "../src/schedules/service";

const MIGRATIONS_DIR = resolve(import.meta.dir, "../drizzle");

function toPgliteUrl(dirPath: string): string {
  return `pglite://${dirPath.replace(/\\/g, "/")}`;
}

function fakeAuth(userId: string): MiddlewareHandler<{
  Variables: AppVariables;
}> {
  return async (c, next) => {
    c.set("actor", {
      id: userId,
      email: `${userId}@example.com`,
      name: userId,
      role: "user",
    } as AppVariables["actor"]);
    await next();
  };
}

/** 构造一个带 1 帧 2×2 32-bit BGRA 未压缩 DIB 的标准 ICO 字节流。 */
function buildTinyBmpIco(): Uint8Array {
  const width = 2;
  const height = 2;
  const xorBytes = width * height * 4;
  const andStride = 4;
  const andBytes = andStride * height;
  const dibSize = 40 + xorBytes + andBytes;
  const total = 6 + 16 + dibSize;
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer);
  // ICONDIR: reserved=0, type=1, count=1
  view.setUint16(0, 0, true);
  view.setUint16(2, 1, true);
  view.setUint16(4, 1, true);
  // ICONDIRENTRY
  out[6] = width;
  out[7] = height;
  out[8] = 0;
  out[9] = 0;
  view.setUint16(10, 1, true);
  view.setUint16(12, 32, true);
  view.setUint32(14, dibSize, true);
  view.setUint32(18, 22, true);
  // BITMAPINFOHEADER
  view.setUint32(22, 40, true);
  view.setInt32(26, width, true);
  view.setInt32(30, height * 2, true);
  view.setUint16(34, 1, true);
  view.setUint16(36, 32, true);
  view.setUint32(38, 0, true); // BI_RGB
  view.setUint32(42, xorBytes, true);
  // 4 pixels BGRA
  let p = 62;
  for (let i = 0; i < 4; i += 1) {
    out[p] = 200; // B
    out[p + 1] = 120; // G
    out[p + 2] = 40; // R
    out[p + 3] = 255; // A
    p += 4;
  }
  return out;
}

describe("Wave 1 server security guardrails and MCP JSON Schema normalization", () => {
  let tempRoot = "";
  let handle: PgliteDatabaseHandle | null = null;
  const fixedNow = new Date("2026-12-14T02:00:00.000Z");

  beforeAll(async () => {
    tempRoot = mkdtempSync(join(tmpdir(), "chisabot-wave1-sec-mcp-"));
    handle = await createPgliteDatabase(toPgliteUrl(join(tempRoot, "pgdata")), {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
    await handle.db
      .insert(users)
      .values([{ id: "u-sec", email: "sec@example.com", name: "SecUser" }]);
  }, 30_000);

  afterAll(async () => {
    if (handle) {
      await handle.close();
      handle = null;
    }
    if (tempRoot.startsWith(tmpdir())) {
      rmSync(tempRoot, { recursive: true, force: true });
      tempRoot = "";
    }
  });

  describe("1. Link preview image sharp pixel limit and EXIF/ICC stripping re-encoding", () => {
    test("strips EXIF/polyglot trailing bytes, applies orientation, downscales large raster images, and updates stored mime & size", async () => {
      if (!handle) throw new Error("PGlite handle unavailable");

      const exifSecret = "EXIF_SECRET_MARKER_GPS_39_9042";
      const polyglotTail = "POLYGLOT_TRAILING_SCRIPT_<script>evil()</script>";
      const rawJpeg = await sharp({
        create: {
          width: 1600,
          height: 1000,
          channels: 3,
          background: { r: 42, g: 128, b: 220 },
        },
      })
        .withMetadata({
          orientation: 6, // 90 deg rotation -> oriented dims become 1000x1600 -> scaled inside 640x400 => 250x400
          exif: {
            IFD0: {
              Artist: exifSecret,
              ImageDescription: exifSecret,
              Copyright: "CONFIDENTIAL_EXIF_PAYLOAD",
            },
          },
        })
        .jpeg({ quality: 92 })
        .toBuffer();

      const jpegWithPolyglot = Buffer.concat([
        rawJpeg,
        Buffer.from(polyglotTail, "utf8"),
      ]);
      // Confirm the original buffer genuinely embeds both markers before sanitization.
      expect(jpegWithPolyglot.toString("latin1")).toContain(exifSecret);
      expect(jpegWithPolyglot.toString("latin1")).toContain(polyglotTail);

      const icoBytes = buildTinyBmpIco();

      const fakeFetch: PreviewFetch = async (url) => {
        if (url === "https://example.com/photo-post") {
          const html = `<!doctype html><html><head>
            <title>Photo Story</title>
            <meta property="og:title" content="Photo Story" />
            <meta property="og:description" content="Testing EXIF scrub" />
            <meta property="og:image" content="https://cdn.example.com/huge-exif.jpg" />
            <link rel="icon" href="https://cdn.example.com/favicon.ico" />
          </head><body></body></html>`;
          return {
            status: 200,
            url,
            contentType: "text/html; charset=utf-8",
            headers: { "content-type": "text/html; charset=utf-8" },
            body: Buffer.from(html, "utf8"),
            truncated: false,
          };
        }
        if (url === "https://cdn.example.com/huge-exif.jpg") {
          return {
            status: 200,
            url,
            contentType: "image/jpeg",
            headers: { "content-type": "image/jpeg" },
            body: jpegWithPolyglot,
            truncated: false,
          };
        }
        if (url === "https://cdn.example.com/favicon.ico") {
          return {
            status: 200,
            url,
            contentType: "image/x-icon",
            headers: { "content-type": "image/x-icon" },
            body: Buffer.from(icoBytes),
            truncated: false,
          };
        }
        throw new Error(`unexpected fetch url: ${url}`);
      };

      const previews = await createLinkPreviews(handle.db, {
        fetch: fakeFetch,
        log: () => {},
      });
      const app = previews.routes(fakeAuth("u-sec"));
      const res = await app.request(
        `/?url=${encodeURIComponent("https://example.com/photo-post")}`,
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        preview: {
          title: string;
          image: string | null;
          imageKind: string;
          favicon: string | null;
          imageWidth?: number;
          imageHeight?: number;
        };
      };

      expect(body.preview.title).toBe("Photo Story");
      expect(body.preview.imageKind).toBe("og");
      expect(body.preview.image).toMatch(
        /^\/api\/link-preview\/asset\/[a-f0-9]{40}$/,
      );
      expect(body.preview.favicon).toMatch(
        /^\/api\/link-preview\/asset\/[a-f0-9]{40}$/,
      );
      // Orientation 6 rotated 1600x1000 -> 1000x1600, then fit inside 640x400 -> 250x400
      expect(body.preview.imageWidth).toBe(250);
      expect(body.preview.imageHeight).toBe(400);
      expect(body.preview.imageWidth).toBeLessThanOrEqual(
        PREVIEW_IMAGE_MAX_WIDTH,
      );
      expect(body.preview.imageHeight).toBeLessThanOrEqual(
        PREVIEW_IMAGE_MAX_HEIGHT,
      );

      const assetId = body.preview.image?.split("/").pop() ?? "";
      const rows = await handle.db.$client.unsafe<
        { mime: string; data: Uint8Array; byte_len: number }[]
      >(
        "SELECT mime, data, length(data) AS byte_len FROM chisabot_link_preview_assets WHERE id = $1",
        [assetId],
      );
      const stored = rows[0];
      expect(stored).toBeDefined();
      if (!stored) throw new Error("expected stored preview asset");
      expect(stored.mime).toBe("image/webp");
      expect(stored.byte_len).toBeGreaterThan(0);
      expect(stored.byte_len).toBeLessThanOrEqual(
        PREVIEW_IMAGE_MAX_OUTPUT_BYTES,
      );

      const storedBuf = Buffer.from(stored.data);
      const storedText = storedBuf.toString("latin1");
      expect(storedText).not.toContain(exifSecret);
      expect(storedText).not.toContain("CONFIDENTIAL_EXIF_PAYLOAD");
      expect(storedText).not.toContain(polyglotTail);

      const outMeta = await sharp(storedBuf).metadata();
      expect(outMeta.format).toBe("webp");
      expect(outMeta.width).toBe(250);
      expect(outMeta.height).toBe(400);
      expect(outMeta.exif).toBeUndefined();
      expect(outMeta.icc).toBeUndefined();
      expect(outMeta.xmp).toBeUndefined();

      const assetRes = await app.request(`/asset/${assetId}`);
      expect(assetRes.status).toBe(200);
      expect(assetRes.headers.get("content-type")).toBe("image/webp");
      const servedBytes = new Uint8Array(await assetRes.arrayBuffer());
      expect(servedBytes.byteLength).toBe(stored.byte_len);

      // Favicon ICO was also re-encoded to clean WebP rather than storing raw ICO bytes.
      const faviconId = body.preview.favicon?.split("/").pop() ?? "";
      const favRows = await handle.db.$client.unsafe<
        { mime: string; data: Uint8Array }[]
      >("SELECT mime, data FROM chisabot_link_preview_assets WHERE id = $1", [
        faviconId,
      ]);
      expect(favRows[0]?.mime).toBe("image/webp");
      const favMeta = await sharp(
        Buffer.from(favRows[0]?.data ?? []),
      ).metadata();
      expect(favMeta.format).toBe("webp");
      expect(favMeta.width).toBe(2);
      expect(favMeta.height).toBe(2);
    });

    test("blocks >8M pixel decompression bombs and corrupted/forged magic bytes without persisting raw bytes", async () => {
      if (!handle) throw new Error("PGlite handle unavailable");

      // 3000 x 3000 = 9,000,000 pixels (> 8,000,000 limit), yet tiny compressed PNG byte size (~10 KB).
      const pixelBombPng = await sharp({
        create: {
          width: 3000,
          height: 3000,
          channels: 3,
          background: { r: 255, g: 0, b: 0 },
        },
      })
        .png({ compressionLevel: 9 })
        .toBuffer();
      expect(pixelBombPng.byteLength).toBeLessThan(200 * 1024);

      // Forged PNG magic header followed by arbitrary HTML/corrupt bytes.
      const forgedPng = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.from("<script>alert('xss')</script>CORRUPT_PNG_STREAM"),
      ]);

      const beforeCountRows = await handle.db.$client.unsafe<{ cnt: number }[]>(
        "SELECT count(*)::int AS cnt FROM chisabot_link_preview_assets",
      );
      const beforeCount = beforeCountRows[0]?.cnt ?? 0;

      const fakeFetch: PreviewFetch = async (url) => {
        if (url === "https://example.com/bomb-article") {
          return {
            status: 200,
            url,
            contentType: "text/html; charset=utf-8",
            headers: { "content-type": "text/html; charset=utf-8" },
            body: Buffer.from(
              `<html><head><title>Bomb Test</title><meta property="og:description" content="Safe text"/><meta property="og:image" content="https://cdn.example.com/bomb.png"/></head></html>`,
              "utf8",
            ),
            truncated: false,
          };
        }
        if (
          url === "https://cdn.example.com/bomb.png" ||
          url === "https://example.com/direct-bomb.png"
        ) {
          return {
            status: 200,
            url,
            contentType: "image/png",
            headers: { "content-type": "image/png" },
            body: pixelBombPng,
            truncated: false,
          };
        }
        if (url === "https://example.com/forged-article") {
          return {
            status: 200,
            url,
            contentType: "text/html; charset=utf-8",
            headers: { "content-type": "text/html; charset=utf-8" },
            body: Buffer.from(
              `<html><head><title>Forged Image Test</title><meta property="og:image" content="https://cdn.example.com/forged.png"/></head></html>`,
              "utf8",
            ),
            truncated: false,
          };
        }
        if (
          url === "https://cdn.example.com/forged.png" ||
          url === "https://example.com/direct-forged.png"
        ) {
          return {
            status: 200,
            url,
            contentType: "image/png",
            headers: { "content-type": "image/png" },
            body: forgedPng,
            truncated: false,
          };
        }
        throw new Error(`unexpected fetch url: ${url}`);
      };

      const logs: Record<string, unknown>[] = [];
      const previews = await createLinkPreviews(handle.db, {
        fetch: fakeFetch,
        log: (e) => logs.push(e),
      });

      const bombPage = await previews.previewFor(
        "https://example.com/bomb-article",
      );
      expect(bombPage.preview).not.toBeNull();
      expect(bombPage.preview?.title).toBe("Bomb Test");
      expect(bombPage.preview?.image).toBeNull();
      expect(bombPage.preview?.imageKind).toBe("none");

      const directBomb = await previews.previewFor(
        "https://example.com/direct-bomb.png",
      );
      expect(directBomb.preview).not.toBeNull();
      expect(directBomb.preview?.image).toBeNull();
      expect(directBomb.preview?.imageKind).toBe("none");

      const forgedPage = await previews.previewFor(
        "https://example.com/forged-article",
      );
      expect(forgedPage.preview).not.toBeNull();
      expect(forgedPage.preview?.title).toBe("Forged Image Test");
      expect(forgedPage.preview?.image).toBeNull();
      expect(forgedPage.preview?.imageKind).toBe("none");

      const directForged = await previews.previewFor(
        "https://example.com/direct-forged.png",
      );
      expect(directForged.preview).not.toBeNull();
      expect(directForged.preview?.image).toBeNull();
      expect(directForged.preview?.imageKind).toBe("none");

      // Also verify direct helper returns null if sharp is unavailable rather than falling back to raw bytes.
      const whenSharpMissing = await sanitizePreviewRasterImage(
        pixelBombPng,
        "image/png",
        async () => null,
      );
      expect(whenSharpMissing).toBeNull();

      const afterCountRows = await handle.db.$client.unsafe<{ cnt: number }[]>(
        "SELECT count(*)::int AS cnt FROM chisabot_link_preview_assets",
      );
      const afterCount = afterCountRows[0]?.cnt ?? 0;
      expect(afterCount).toBe(beforeCount);
    });
  });

  describe("2. schedule_create recursive self-proliferation guardrail", () => {
    test("refuses schedule_create when firing: true and succeeds when firing: false", async () => {
      if (!handle) throw new Error("PGlite handle unavailable");

      const schedules = createSchedules(handle.db, {
        now: () => fixedNow,
        runTurn: async () => ({ replyText: "ok" }),
        botAvailable: async () => true,
        resolveThread: async (_owner, agentId) => ({
          agentId: agentId || "bot-default",
          threadId: "th-schedule-sec",
        }),
      });
      await schedules.ensure();

      const firingTools = schedules.tools({
        owner: "u-sec",
        agentId: "bot-default",
        threadId: "th-schedule-sec",
        firing: true,
      });
      const createWhenFiring = firingTools.find(
        (t) => t.name === "schedule_create",
      );
      const listTool = firingTools.find((t) => t.name === "schedule_list");
      expect(createWhenFiring).toBeDefined();
      expect(listTool).toBeDefined();
      if (!createWhenFiring || !listTool) {
        throw new Error("expected schedule_create and schedule_list tools");
      }

      const refused = await createWhenFiring.execute({
        title: "递归自增殖定时任务",
        instruction: "每次触发再新建一个定时任务",
        repeat: "every_minutes",
        every: 15,
      });
      expect(refused.startsWith(REFUSAL_MARKER)).toBe(true);
      expect(refused).toContain("不能创建新的定时任务");

      // Verify zero schedules were created in database during firing turn.
      const listAfterRefusal = await listTool.execute({});
      expect(listAfterRefusal).toBe("还没有定时任务。");

      // Normal user turn (firing: false) creates schedules normally.
      const normalTools = schedules.tools({
        owner: "u-sec",
        agentId: "bot-default",
        threadId: "th-schedule-sec",
        firing: false,
      });
      const createWhenNormal = normalTools.find(
        (t) => t.name === "schedule_create",
      );
      expect(createWhenNormal).toBeDefined();
      if (!createWhenNormal) throw new Error("expected normal schedule_create");

      const createdRaw = await createWhenNormal.execute({
        title: "早间简报",
        instruction: "汇总今日待办提醒用户",
        repeat: "daily",
        at: "09:00",
      });
      expect(createdRaw.startsWith(REFUSAL_MARKER)).toBe(false);
      const parsed = JSON.parse(createdRaw) as {
        ok: boolean;
        schedule: { id: string; title: string; status: string };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.schedule.title).toBe("早间简报");
      expect(parsed.schedule.status).toBe("active");

      const listAfterCreate = await listTool.execute({});
      expect(listAfterCreate).toContain("早间简报");
    });
  });

  describe("3. MCP JSON Schema normalization before z.fromJSONSchema()", () => {
    test("resolves nested $defs/definitions local JSON Pointer $ref, fills missing root type, and validates parameters without degrading to empty object", () => {
      const complexSchema: Record<string, unknown> = {
        // Missing root `type: "object"` on purpose!
        properties: {
          query: { $ref: "#/definitions/NonEmptyQuery" },
          filter: {
            anyOf: [
              { $ref: "#/$defs/Container/definitions/FilterSpec" },
              { type: "null" },
            ],
            description: "Optional filter object or null",
          },
          limit: {
            oneOf: [
              { type: "integer", minimum: 1, maximum: 100 },
              { type: "null" },
            ],
            default: null,
          },
          mode: {
            anyOf: [
              { type: "string", enum: ["fast", "deep"] },
              { type: "null" },
            ],
          },
          tag: { $ref: "#/definitions/a~1b~0tag", nullable: true },
          primaryAddr: { $ref: "#/definitions/Address" },
          backupAddr: { $ref: "#/definitions/Address" },
        },
        required: ["query", "primaryAddr"],
        definitions: {
          NonEmptyQuery: {
            type: "string",
            minLength: 2,
          },
          "a/b~tag": {
            type: "string",
            maxLength: 8,
          },
          Address: {
            // Implicit object without `type: "object"`
            properties: {
              host: { type: "string", minLength: 1 },
              port: { type: "integer", minimum: 1, maximum: 65535 },
            },
            required: ["host", "port"],
            additionalProperties: false,
          },
        },
        $defs: {
          Container: {
            definitions: {
              FilterSpec: {
                type: "object",
                properties: {
                  field: { type: "string", minLength: 1 },
                  op: { type: "string", enum: ["eq", "contains"] },
                },
                required: ["field", "op"],
                additionalProperties: false,
              },
            },
          },
        },
      };

      const snapshot = structuredClone(complexSchema);
      const normalized = normalizeMcpJsonSchema(complexSchema);
      // Pure function: never mutates caller's input schema.
      expect(complexSchema).toEqual(snapshot);
      expect(normalized.type).toBe("object");

      const zodParams = parametersFor(complexSchema);
      expect(zodParams instanceof z.ZodObject).toBe(true);

      // Valid payload with nullable values set to null
      expect(
        zodParams.safeParse({
          query: "hello",
          filter: null,
          limit: null,
          mode: null,
          tag: null,
          primaryAddr: { host: "localhost", port: 8080 },
          backupAddr: { host: "127.0.0.1", port: 9000 },
        }).success,
      ).toBe(true);

      // Valid payload with non-null union values
      expect(
        zodParams.safeParse({
          query: "search term",
          filter: { field: "status", op: "eq" },
          limit: 25,
          mode: "deep",
          tag: "v1",
          primaryAddr: { host: "api.example.com", port: 443 },
        }).success,
      ).toBe(true);

      // Proof it did NOT silently degrade to `z.object({}).catchall(z.unknown())`:
      // 1. Missing required fields must fail
      expect(zodParams.safeParse({}).success).toBe(false);
      // 2. Violating nested #/definitions/NonEmptyQuery minLength must fail
      expect(
        zodParams.safeParse({
          query: "x",
          primaryAddr: { host: "localhost", port: 80 },
        }).success,
      ).toBe(false);
      // 3. Violating nested #/$defs/Container/definitions/FilterSpec enum must fail
      expect(
        zodParams.safeParse({
          query: "ok",
          filter: { field: "status", op: "invalid_op" },
          primaryAddr: { host: "localhost", port: 80 },
        }).success,
      ).toBe(false);
      // 4. Violating oneOf nullable integer bounds must fail
      expect(
        zodParams.safeParse({
          query: "ok",
          limit: 0,
          primaryAddr: { host: "localhost", port: 80 },
        }).success,
      ).toBe(false);
      // 5. Violating nullable enum branch must fail
      expect(
        zodParams.safeParse({
          query: "ok",
          mode: "turbo",
          primaryAddr: { host: "localhost", port: 80 },
        }).success,
      ).toBe(false);
      // 6. Violating escaped pointer #/definitions/a~1b~0tag maxLength must fail
      expect(
        zodParams.safeParse({
          query: "ok",
          tag: "too-long-tag",
          primaryAddr: { host: "localhost", port: 80 },
        }).success,
      ).toBe(false);
      // 7. Sibling reuse of #/definitions/Address validates backupAddr independently
      expect(
        zodParams.safeParse({
          query: "ok",
          primaryAddr: { host: "localhost", port: 80 },
          backupAddr: { host: "localhost", port: 99999 },
        }).success,
      ).toBe(false);
    });

    test("detects direct, mutual, and root self-referential $ref cycles and degrades cyclic sub-properties to {} without stack overflow or table degradation", () => {
      const cyclicSchema: Record<string, unknown> = {
        type: "object",
        properties: {
          tree: { $ref: "#/$defs/TreeNode" },
          graphA: { $ref: "#/definitions/NodeA" },
          selfRoot: { $ref: "#" },
        },
        required: ["tree"],
        $defs: {
          TreeNode: {
            type: "object",
            properties: {
              id: { type: "integer", minimum: 1 },
              label: { type: "string", minLength: 2 },
              parent: {
                anyOf: [{ $ref: "#/$defs/TreeNode" }, { type: "null" }],
              },
              children: {
                type: "array",
                items: { $ref: "#/$defs/TreeNode" },
              },
            },
            required: ["id", "label"],
          },
        },
        definitions: {
          NodeA: {
            type: "object",
            properties: {
              aName: { type: "string", minLength: 1 },
              b: { $ref: "#/definitions/NodeB" },
            },
            required: ["aName"],
          },
          NodeB: {
            type: "object",
            properties: {
              bCode: { type: "integer" },
              backToA: { $ref: "#/definitions/NodeA" },
            },
            required: ["bCode"],
          },
        },
      };

      const normalized = normalizeMcpJsonSchema(cyclicSchema);
      const props = normalized.properties as Record<string, unknown>;
      expect(props.selfRoot).toEqual({});
      const treeNode = props.tree as {
        properties: Record<string, unknown>;
      };
      expect(treeNode.properties.parent).toEqual({});
      expect(
        (treeNode.properties.children as { items: unknown }).items,
      ).toEqual({});

      const zodParams = parametersFor(cyclicSchema);
      expect(zodParams instanceof z.ZodObject).toBe(true);

      // Deep recursive payload succeeds cleanly
      expect(
        zodParams.safeParse({
          tree: {
            id: 1,
            label: "root",
            parent: null,
            children: [
              { id: 2, label: "child", parent: { id: 1, label: "root" } },
            ],
          },
          graphA: {
            aName: "alpha",
            b: { bCode: 7, backToA: { aName: "nested-alpha" } },
          },
        }).success,
      ).toBe(true);

      // Outer and first-level constraints remain strictly enforced (no empty-object fallback!)
      expect(zodParams.safeParse({}).success).toBe(false);
      expect(
        zodParams.safeParse({
          tree: { id: 0, label: "root" }, // violates minimum: 1
        }).success,
      ).toBe(false);
      expect(
        zodParams.safeParse({
          tree: { id: 1, label: "x" }, // violates minLength: 2
        }).success,
      ).toBe(false);
      expect(
        zodParams.safeParse({
          tree: { id: 1, label: "root" },
          graphA: { aName: "ok", b: { bCode: "not-an-int" } }, // violates NodeB.bCode integer
        }).success,
      ).toBe(false);
    });
  });
});
