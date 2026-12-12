import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capturePlaywrightDownload,
  createDownloadBuffer,
  type PlaywrightDownloadLike,
  sanitizeDownloadFilename,
  withCollisionSuffix,
} from "../src/downloads";
import { createWorkspace } from "../src/workspace";
import { exerciseDownloads } from "./exercise-downloads";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "downloads-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeDownload(options: {
  url?: string;
  suggestedFilename: string;
  content?: Uint8Array | string;
  delayMs?: number;
  failure?: string | null;
  onSaveAs?: (path: string) => Promise<void>;
}): PlaywrightDownloadLike & { canceled: boolean } {
  const state = { canceled: false };
  const bytes =
    typeof options.content === "string"
      ? Buffer.from(options.content, "utf8")
      : (options.content ?? Buffer.from("hello world", "utf8"));

  return {
    get canceled() {
      return state.canceled;
    },
    url: () => options.url ?? "https://example.com/export",
    suggestedFilename: () => options.suggestedFilename,
    async saveAs(targetPath: string) {
      if (options.delayMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayMs));
      }
      if (options.onSaveAs) {
        await options.onSaveAs(targetPath);
        return;
      }
      await writeFile(targetPath, bytes);
    },
    async cancel() {
      state.canceled = true;
    },
    async failure() {
      return options.failure ?? null;
    },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("sanitizeDownloadFilename", () => {
  test("strips traversal segments, path separators, control chars, and unsafe punctuation", () => {
    expect(sanitizeDownloadFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeDownloadFilename("../reports/monthly-report.csv")).toBe(
      "monthly-report.csv",
    );
    expect(sanitizeDownloadFilename("..\\..\\windows\\system32\\cmd.exe")).toBe(
      "cmd.exe",
    );
    expect(sanitizeDownloadFilename("report\u0000\r\n\t2026.csv")).toBe(
      "report2026.csv",
    );
    expect(sanitizeDownloadFilename('a:b*c?"d<e>f|g.txt')).toBe(
      "a_b_c__d_e_f_g.txt",
    );
    expect(sanitizeDownloadFilename("..")).toBe("download");
    expect(sanitizeDownloadFilename("../..")).toBe("download");
    expect(sanitizeDownloadFilename("   ")).toBe("download");
    expect(sanitizeDownloadFilename("...hidden")).toBe("hidden");
    expect(sanitizeDownloadFilename("月度报表 2026.csv")).toBe(
      "月度报表 2026.csv",
    );
  });

  test("caps overly long filenames while preserving extension", () => {
    const longName = `${"a".repeat(260)}.csv`;
    const sanitized = sanitizeDownloadFilename(longName);
    expect(sanitized.length).toBeLessThanOrEqual(180);
    expect(sanitized.endsWith(".csv")).toBe(true);
  });

  test("formats deterministic collision suffixes", () => {
    expect(withCollisionSuffix("invoice.pdf", 0)).toBe("invoice.pdf");
    expect(withCollisionSuffix("invoice.pdf", 1)).toBe("invoice (1).pdf");
    expect(withCollisionSuffix("invoice.pdf", 2)).toBe("invoice (2).pdf");
    expect(withCollisionSuffix("README", 1)).toBe("README (1)");
  });
});

describe("capturePlaywrightDownload", () => {
  test("saves sanitized download into workspace/downloads and preserves duplicate filenames", async () => {
    const root = await makeTempDir();
    const workspace = createWorkspace(root);
    const buffer = createDownloadBuffer();
    const reserved = new Set<string>();

    const first = await capturePlaywrightDownload(
      makeFakeDownload({
        suggestedFilename: "invoice.pdf",
        content: "first-pdf-bytes",
      }),
      { workspace, subdir: "downloads", buffer, reserved },
    );
    const second = await capturePlaywrightDownload(
      makeFakeDownload({
        suggestedFilename: "invoice.pdf",
        content: "second-pdf-bytes",
      }),
      { workspace, subdir: "downloads", buffer, reserved },
    );

    expect(first).toMatchObject({
      path: "downloads/invoice.pdf",
      filename: "invoice.pdf",
      status: "saved",
      bytes: 15,
    });
    expect(second).toMatchObject({
      path: "downloads/invoice (1).pdf",
      filename: "invoice (1).pdf",
      status: "saved",
      bytes: 16,
    });

    expect(await readFile(join(root, "downloads/invoice.pdf"), "utf8")).toBe(
      "first-pdf-bytes",
    );
    expect(
      await readFile(join(root, "downloads/invoice (1).pdf"), "utf8"),
    ).toBe("second-pdf-bytes");
  });

  test("prevents concurrent duplicate downloads from overwriting each other", async () => {
    const root = await makeTempDir();
    const workspace = createWorkspace(root);
    const buffer = createDownloadBuffer();
    const reserved = new Set<string>();

    const [a, b] = await Promise.all([
      capturePlaywrightDownload(
        makeFakeDownload({
          suggestedFilename: "report.csv",
          content: "row-a",
          delayMs: 30,
        }),
        { workspace, subdir: "downloads", buffer, reserved },
      ),
      capturePlaywrightDownload(
        makeFakeDownload({
          suggestedFilename: "report.csv",
          content: "row-b",
          delayMs: 10,
        }),
        { workspace, subdir: "downloads", buffer, reserved },
      ),
    ]);

    const paths = [a.path, b.path].sort();
    expect(paths).toEqual(["downloads/report (1).csv", "downloads/report.csv"]);
    const contents = (
      await Promise.all(paths.map((rel) => readFile(join(root, rel), "utf8")))
    ).sort();
    expect(contents).toEqual(["row-a", "row-b"]);
  });

  test("refuses symlink escape outside workspace via workspace.resolvePath", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir("outside-escape-");
    await symlink(
      outside,
      join(root, "downloads"),
      process.platform === "win32" ? "junction" : "dir",
    );

    const workspace = createWorkspace(root);
    const buffer = createDownloadBuffer();
    const reserved = new Set<string>();
    const dl = makeFakeDownload({
      suggestedFilename: "secret.txt",
      content: "should-not-escape",
    });

    const result = await capturePlaywrightDownload(dl, {
      workspace,
      subdir: "downloads",
      buffer,
      reserved,
    });

    expect(result.status).toBe("failed");
    expect(dl.canceled).toBe(true);
    expect(existsSync(join(outside, "secret.txt"))).toBe(false);
  });

  test("enforces maxBytes limit both proactively via Content-Length and post-save", async () => {
    const root = await makeTempDir();
    const workspace = createWorkspace(root);
    const buffer = createDownloadBuffer();
    const reserved = new Set<string>();

    // 1. Known Content-Length exceeds limit -> canceled immediately without saving
    const proactive = makeFakeDownload({
      suggestedFilename: "huge-known.bin",
      content: "tiny",
    });
    const proactiveResult = await capturePlaywrightDownload(proactive, {
      workspace,
      subdir: "downloads",
      buffer,
      reserved,
      maxBytes: 16,
      knownContentLength: 32,
    });
    expect(proactiveResult.status).toBe("failed");
    expect(proactive.canceled).toBe(true);
    expect(existsSync(join(root, "downloads/huge-known.bin"))).toBe(false);

    // 2. Unknown Content-Length exceeds limit -> file removed and canceled
    const chunked = makeFakeDownload({
      suggestedFilename: "huge-chunked.bin",
      content: Buffer.alloc(64, 0x61),
    });
    const chunkedResult = await capturePlaywrightDownload(chunked, {
      workspace,
      subdir: "downloads",
      buffer,
      reserved,
      maxBytes: 16,
    });
    expect(chunkedResult.status).toBe("failed");
    expect(chunked.canceled).toBe(true);
    expect(existsSync(join(root, "downloads/huge-chunked.bin"))).toBe(false);
  });

  test("slow downloads do not block waitForSettled past maxWaitMs and finish asynchronously", async () => {
    const root = await makeTempDir();
    const workspace = createWorkspace(root);
    const buffer = createDownloadBuffer();
    const reserved = new Set<string>();

    const cursor = buffer.cursor();
    const pending = capturePlaywrightDownload(
      makeFakeDownload({
        suggestedFilename: "slow-export.csv",
        content: "id,total\n1,42\n",
        delayMs: 120,
      }),
      { workspace, subdir: "downloads", buffer, reserved },
    );

    const early = await buffer.waitForSettled(cursor, 20);
    expect(early).toHaveLength(1);
    expect(early[0]?.status).toBe("started");
    expect(early[0]?.path).toBe("downloads/slow-export.csv");

    await pending;
    const finished = buffer.since(cursor);
    expect(finished).toHaveLength(1);
    expect(finished[0]?.status).toBe("saved");
    expect(finished[0]?.bytes).toBe(14);
    expect(
      await readFile(join(root, "downloads/slow-export.csv"), "utf8"),
    ).toBe("id,total\n1,42\n");
  });

  test("keeps buffer bounded to maxEntries", () => {
    const buffer = createDownloadBuffer(3);
    for (let i = 1; i <= 5; i += 1) {
      buffer.start({
        path: `downloads/f${i}.txt`,
        filename: `f${i}.txt`,
        url: `https://example.com/${i}`,
        status: "saved",
        bytes: i,
      });
    }
    const items = buffer.since(0);
    expect(items).toHaveLength(3);
    expect(items.map((item) => item.filename)).toEqual([
      "f3.txt",
      "f4.txt",
      "f5.txt",
    ]);
  });
});

describe("Playwright E2E download capture via createProfiles", () => {
  test("captures main-page, duplicate, traversal, and popup downloads into /workspace/downloads and persists across stop", async () => {
    const { chromium } = await import("playwright");
    const prevExecutable = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    if (!prevExecutable && !existsSync(chromium.executablePath())) {
      const fallback = [
        "/usr/bin/google-chrome",
        "/opt/ms-playwright/chromium-1255/chrome-linux64/chrome",
      ].find((candidate) => existsSync(candidate));
      if (fallback) {
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = fallback;
      }
    }
    const workspaceDir = await makeTempDir("pw-workspace-");
    const profilesDir = await makeTempDir("pw-profiles-");
    await mkdir(workspaceDir, { recursive: true });
    await mkdir(profilesDir, { recursive: true });

    const csvPayload = "month,total\n2026-11,1234.56\n";
    const pdfPayload = Buffer.from("%PDF-1.4\nfake-invoice-bytes\n", "utf8");
    const popupPayload = "popup-exported-data\n";

    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/") {
          return new Response(
            `<!doctype html>
              <html><body>
                <a id="dl-csv" href="/files/monthly-report.csv">Export CSV</a>
                <a id="dl-invoice" href="/files/invoice.pdf">Invoice</a>
                <a id="dl-traversal" href="/files/traversal">Traversal</a>
                <button id="dl-popup" onclick="window.open('/popup', '_blank')">Popup Download</button>
              </body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/files/monthly-report.csv") {
          return new Response(csvPayload, {
            headers: {
              "content-type": "text/csv",
              "content-disposition":
                'attachment; filename="monthly-report.csv"',
            },
          });
        }
        if (url.pathname === "/files/invoice.pdf") {
          return new Response(pdfPayload, {
            headers: {
              "content-type": "application/pdf",
              "content-disposition": 'attachment; filename="invoice.pdf"',
            },
          });
        }
        if (url.pathname === "/files/traversal") {
          return new Response("confined-bytes", {
            headers: {
              "content-type": "text/plain",
              "content-disposition": 'attachment; filename="../../escape.txt"',
            },
          });
        }
        if (url.pathname === "/popup") {
          return new Response(
            `<!doctype html>
              <html><body>
                <a id="popup-file" href="/files/popup.txt">Popup File</a>
                <script>setTimeout(() => document.getElementById('popup-file').click(), 20);</script>
              </body></html>`,
            { headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname === "/files/popup.txt") {
          return new Response(popupPayload, {
            headers: {
              "content-type": "text/plain",
              "content-disposition": 'attachment; filename="popup-report.txt"',
            },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const workspace = createWorkspace(workspaceDir);
    try {
      const [dl1, dl2, dl3, dl4, dl5] = await runDownloads(
        server.url.href,
        workspaceDir,
        profilesDir,
      );
      expect(dl1).toHaveLength(1);
      expect(dl1[0]).toMatchObject({
        path: "downloads/monthly-report.csv",
        filename: "monthly-report.csv",
        status: "saved",
        bytes: Buffer.byteLength(csvPayload, "utf8"),
      });

      expect(dl2[0]).toMatchObject({
        path: "downloads/invoice.pdf",
        status: "saved",
      });
      expect(dl3[0]).toMatchObject({
        path: "downloads/invoice (1).pdf",
        status: "saved",
      });

      expect(dl4[0]?.status).toBe("saved");
      expect(dl4[0]?.path.startsWith("downloads/")).toBe(true);
      expect(dl4[0]?.path.endsWith("escape.txt")).toBe(true);
      expect(dl4[0]?.path.split("/")).toHaveLength(2);
      expect(existsSync(join(workspaceDir, "..", "escape.txt"))).toBe(false);
      const traversalPath = dl4[0]?.path ?? "";

      expect(
        dl5.some(
          (d) =>
            d.path === "downloads/popup-report.txt" && d.status === "saved",
        ),
      ).toBe(true);

      // The browser has stopped. Verify the persisted bytes via the workspace.

      const listing = await workspace.list();
      const filePaths = listing.entries
        .filter((e) => e.kind === "file")
        .map((e) => e.path)
        .sort();
      expect(filePaths).toEqual(
        [
          traversalPath,
          "downloads/invoice (1).pdf",
          "downloads/invoice.pdf",
          "downloads/monthly-report.csv",
          "downloads/popup-report.txt",
        ].sort(),
      );

      const downloadedCsv = await workspace.download(
        "downloads/monthly-report.csv",
      );
      expect(await downloadedCsv.body.text()).toBe(csvPayload);

      const downloadedPdf = await workspace.download(
        "downloads/invoice (1).pdf",
      );
      expect(
        Buffer.from(await downloadedPdf.body.arrayBuffer()).equals(pdfPayload),
      ).toBe(true);
    } finally {
      server.stop(true);
      if (prevExecutable === undefined) {
        delete process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
      } else {
        process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = prevExecutable;
      }
    }
  }, 30_000);
});

// On Windows, Bun lacks the extra stdio pipes that Playwright uses for Chromium.
// Run the same profile code in Node; Bun still serves and verifies the files.
async function runDownloads(...args: Parameters<typeof exerciseDownloads>) {
  if (process.platform !== "win32") return exerciseDownloads(...args);
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "exercise-downloads.ts")],
    target: "node",
    packages: "external",
  });
  const child = Bun.spawn(["node", "--input-type=module", "-", ...args], {
    cwd: join(import.meta.dir, ".."),
    stdin: build.outputs[0],
    stdout: "inherit",
    stderr: "inherit",
  });
  expect(await child.exited).toBe(0);
  return JSON.parse(
    await readFile(join(args[2], "results.json"), "utf8"),
  ) as Awaited<ReturnType<typeof exerciseDownloads>>;
}
