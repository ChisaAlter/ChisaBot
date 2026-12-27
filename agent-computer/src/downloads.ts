/**
 * Capture Playwright browser downloads into `/workspace/downloads/` safely.
 *
 * Pure/structural-typed helper module (no Playwright runtime import) so filename sanitization,
 * collision handling, workspace path confinement, byte-limit enforcement, and bounded per-browser
 * download buffers can be unit-tested without launching Chromium.
 */
import { lstat, mkdir, rm, stat } from "node:fs/promises";
import { basename, dirname, extname, posix, relative, resolve } from "node:path";
import { redactDiagnosticText } from "./redaction";
import { DEFAULT_WORKSPACE_LIMITS, type Workspace } from "./workspace";

export const DOWNLOAD_BUFFER_MAX_ENTRIES = 30;
export const DOWNLOAD_BUFFER_WINDOW_MS = 60_000;
export const DOWNLOAD_SETTLE_WAIT_MS = 1_500;
const MAX_FILENAME_LENGTH = 180;
const MAX_COLLISION_ATTEMPTS = 10_000;

export type BrowserDownloadStatus = "started" | "saved" | "failed";

/** Compact download summary returned on ActionResult / NavigateResult. */
export type BrowserDownload = {
  /** Path relative to the workspace root (e.g. `downloads/report.csv`). */
  path: string;
  /** Sanitized filename inside the downloads folder. */
  filename: string;
  /** Source URL that initiated the download. */
  url: string;
  /** Lifecycle status when reported (`started` if a slow download is still in flight). */
  status: BrowserDownloadStatus;
  /** Byte length on disk once saved. */
  bytes?: number;
  /** Failure or cancellation reason when `status === "failed"`. */
  error?: string;
};

/** Minimal structural subset of Playwright's `Download` needed by the handler. */
export type PlaywrightDownloadLike = {
  url(): string;
  suggestedFilename(): string;
  saveAs(path: string): Promise<void>;
  cancel(): Promise<void>;
  failure(): Promise<string | null>;
};

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) continue;
    out += value[i];
  }
  return out;
}

/**
 * Sanitize a browser-suggested filename into a safe single path component.
 *
 * Strips directory prefixes (`/` and `\`), traversal segments (`..`), ASCII control characters,
 * unsafe filesystem punctuation, and leading/trailing dots. Never returns empty, `.`, or `..`.
 */
export function sanitizeDownloadFilename(suggested: string): string {
  const raw = typeof suggested === "string" ? suggested : "";
  // Split across both POSIX and Windows separators and pick the last meaningful segment.
  const segments = raw
    .split(/[\\/]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "." && part !== "..");
  let candidate = segments[segments.length - 1] ?? "";

  // Strip ASCII control characters (including NUL, CR, LF, DEL) and filesystem-unsafe characters.
  candidate = stripControlChars(candidate)
    .replace(/[:*?"<>|]/g, "_")
    .replace(/\s+/g, " ")
    .trim();

  // Strip leading dots (avoids hidden dotfiles and `.`/`..`) and trailing dots/spaces.
  candidate = candidate.replace(/^\.+/, "").replace(/[. ]+$/, "").trim();

  if (!candidate || candidate === "." || candidate === "..") {
    return "download";
  }

  // Cap length while preserving extension so we never hit ENAMETOOLONG.
  if (candidate.length > MAX_FILENAME_LENGTH) {
    const ext = extname(candidate);
    const safeExt = ext.length > 0 && ext.length <= 24 ? ext : "";
    const stemLimit = Math.max(1, MAX_FILENAME_LENGTH - safeExt.length);
    const stem = candidate
      .slice(0, candidate.length - safeExt.length)
      .slice(0, stemLimit)
      .replace(/[. ]+$/, "");
    candidate = `${stem || "download"}${safeExt}`;
  }

  return candidate;
}

/** Format a deterministic collision suffix: `invoice.pdf` -> `invoice (1).pdf`. */
export function withCollisionSuffix(filename: string, index: number): string {
  if (index <= 0) return filename;
  const ext = extname(filename);
  const stem =
    ext.length > 0 ? filename.slice(0, filename.length - ext.length) : filename;
  return `${stem || "download"} (${index})${ext}`;
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

export type AllocatedDownloadTarget = {
  /** Workspace-relative POSIX path, e.g. `downloads/invoice (1).pdf`. */
  relativePath: string;
  /** Resolved absolute path verified by `workspace.resolvePath`. */
  absolutePath: string;
  /** Final sanitized filename (including any collision suffix). */
  filename: string;
};

/**
 * Allocate a collision-free target inside `<workspace>/<subdir>/`, verified through
 * `workspace.resolvePath` before returning so symlinks or traversal cannot escape `/workspace`.
 */
export async function allocateDownloadTarget(
  workspace: Pick<Workspace, "resolvePath">,
  subdir: string,
  suggestedFilename: string,
  reserved: Set<string>,
): Promise<AllocatedDownloadTarget> {
  const cleanSubdir = subdir
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const baseName = sanitizeDownloadFilename(suggestedFilename);

  for (let attempt = 0; attempt <= MAX_COLLISION_ATTEMPTS; attempt += 1) {
    const filename =
      attempt < MAX_COLLISION_ATTEMPTS
        ? withCollisionSuffix(baseName, attempt)
        : withCollisionSuffix(baseName, Date.now());
    const relativePath = cleanSubdir
      ? posix.join(cleanSubdir, filename)
      : filename;
    if (reserved.has(relativePath)) continue;
    // Claim synchronously before awaiting I/O so concurrent downloads cannot select the same path.
    reserved.add(relativePath);
    try {
      // Verify three-layer workspace confinement (rejects `..`, absolute paths, and symlink escapes).
      const absolutePath = await workspace.resolvePath(relativePath, true);
      if (await pathExists(absolutePath)) {
        reserved.delete(relativePath);
        continue;
      }
      return { relativePath, absolutePath, filename };
    } catch (error) {
      reserved.delete(relativePath);
      throw error;
    }
  }

  throw new Error("Could not allocate a unique filename for download.");
}

type BufferedDownloadEntry = {
  seq: number;
  at: number;
  record: BrowserDownload;
  done?: Promise<void>;
};

export type DownloadBuffer = {
  /** Current monotonic sequence number; pass to `since()` / `waitForSettled()` after an action. */
  cursor: () => number;
  /** Record a newly started download and return an updater for when it saves or fails. */
  start: (
    initial: BrowserDownload,
    done?: Promise<void>,
    now?: number,
  ) => {
    update: (patch: Partial<BrowserDownload>) => void;
    setDone: (promise: Promise<void>) => void;
  };
  /** List downloads recorded strictly after `sinceCursor` (or all recent if omitted). */
  since: (sinceCursor?: number, now?: number) => BrowserDownload[];
  /** Wait up to `maxWaitMs` for in-flight downloads after `sinceCursor` to settle. */
  waitForSettled: (
    sinceCursor: number,
    maxWaitMs?: number,
    signal?: AbortSignal,
  ) => Promise<BrowserDownload[]>;
  clear: () => void;
};

/**
 * Bounded per-browser buffer of recent downloads, mirroring `createApiRiskBuffer`.
 */
export function createDownloadBuffer(
  maxEntries = DOWNLOAD_BUFFER_MAX_ENTRIES,
  windowMs = DOWNLOAD_BUFFER_WINDOW_MS,
): DownloadBuffer {
  const entries: BufferedDownloadEntry[] = [];
  let seq = 0;

  const prune = (now: number) => {
    const cutoff = now - windowMs;
    while (entries.length > 0 && entries[0] && entries[0].at < cutoff) {
      if (entries[0].record.status === "started") break;
      entries.shift();
    }
    while (entries.length > maxEntries) {
      entries.shift();
    }
  };

  const snapshotSince = (sinceCursor = 0, now = Date.now()): BrowserDownload[] => {
    prune(now);
    return entries
      .filter((entry) => entry.seq > sinceCursor)
      .map((entry) => ({ ...entry.record }));
  };

  return {
    cursor() {
      return seq;
    },

    start(initial, done, now = Date.now()) {
      prune(now);
      seq += 1;
      const entry: BufferedDownloadEntry = {
        seq,
        at: now,
        record: { ...initial },
        ...(done ? { done } : {}),
      };
      entries.push(entry);
      prune(now);
      return {
        update(patch) {
          entry.record = { ...entry.record, ...patch };
          entry.at = Date.now();
        },
        setDone(promise) {
          entry.done = promise;
        },
      };
    },

    since(sinceCursor = 0, now = Date.now()) {
      return snapshotSince(sinceCursor, now);
    },

    async waitForSettled(
      sinceCursor,
      maxWaitMs = DOWNLOAD_SETTLE_WAIT_MS,
      signal,
    ) {
      const pending = entries
        .filter(
          (entry) =>
            entry.seq > sinceCursor &&
            entry.record.status === "started" &&
            entry.done,
        )
        .map((entry) => entry.done as Promise<void>);

      if (pending.length > 0 && maxWaitMs > 0 && !signal?.aborted) {
        await new Promise<void>((resolveWait) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", finish);
            resolveWait();
          };
          const timer = setTimeout(finish, maxWaitMs);
          signal?.addEventListener("abort", finish, { once: true });
          void Promise.allSettled(pending).then(finish);
        });
      }

      return snapshotSince(sinceCursor);
    },

    clear() {
      entries.length = 0;
    },
  };
}

/**
 * Derive the workspace-relative downloads subdirectory from `downloadsDir` and `workspaceRoot`.
 */
export function resolveDownloadsSubdir(
  workspaceRoot: string,
  downloadsDir: string,
): string {
  const rel = relative(resolve(workspaceRoot), resolve(downloadsDir)).replace(
    /\\/g,
    "/",
  );
  if (!rel || rel === "." || rel.startsWith("..")) {
    return basename(downloadsDir) || "downloads";
  }
  return rel;
}

export type CaptureDownloadOptions = {
  workspace: Pick<Workspace, "resolvePath">;
  subdir: string;
  buffer: DownloadBuffer;
  reserved: Set<string>;
  maxBytes?: number;
  /** Optional known Content-Length from the triggering HTTP response. */
  knownContentLength?: number;
  botId?: string;
};

/**
 * Capture a single Playwright download into `<workspace>/<subdir>/`.
 *
 * Registers the download synchronously in `buffer` so callers waiting on the current action
 * immediately see it, then resolves the confined path, enforces `maxBytes`, and saves
 * asynchronously via `download.saveAs`.
 */
export function capturePlaywrightDownload(
  download: PlaywrightDownloadLike,
  options: CaptureDownloadOptions,
): Promise<BrowserDownload> {
  const maxBytes = options.maxBytes ?? DEFAULT_WORKSPACE_LIMITS.downloadBytes;
  const url = download.url();
  const suggested = download.suggestedFilename();
  const initialFilename = sanitizeDownloadFilename(suggested);
  const cleanSubdir = options.subdir
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  const initialPath = cleanSubdir
    ? posix.join(cleanSubdir, initialFilename)
    : initialFilename;

  const handle = options.buffer.start({
    path: initialPath,
    filename: initialFilename,
    url,
    status: "started",
  });

  let reservedPath: string | undefined;
  let savedAbsolutePath: string | undefined;

  const work = (async (): Promise<BrowserDownload> => {
    try {
      // Proactive size check when Content-Length is known before transfer completes.
      if (
        options.knownContentLength !== undefined &&
        options.knownContentLength > maxBytes
      ) {
        await download.cancel().catch(() => undefined);
        const error = `Download exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB workspace limit (${options.knownContentLength} bytes).`;
        handle.update({ status: "failed", error });
        return {
          path: initialPath,
          filename: initialFilename,
          url,
          status: "failed",
          error,
        };
      }

      const target = await allocateDownloadTarget(
        options.workspace,
        cleanSubdir,
        suggested,
        options.reserved,
      );
      reservedPath = target.relativePath;
      handle.update({ path: target.relativePath, filename: target.filename });

      await mkdir(dirname(target.absolutePath), { recursive: true });
      // Re-verify after mkdir in case an intermediate component changed.
      const verifiedPath = await options.workspace.resolvePath(
        target.relativePath,
        true,
      );
      savedAbsolutePath = verifiedPath;

      await download.saveAs(verifiedPath);

      const failure = await download.failure().catch(() => null);
      if (failure) {
        await rm(verifiedPath, { force: true }).catch(() => undefined);
        handle.update({ status: "failed", error: failure });
        return {
          path: target.relativePath,
          filename: target.filename,
          url,
          status: "failed",
          error: failure,
        };
      }

      const info = await stat(verifiedPath);
      if (info.size > maxBytes) {
        await rm(verifiedPath, { force: true }).catch(() => undefined);
        await download.cancel().catch(() => undefined);
        const error = `Download exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB workspace limit (${info.size} bytes).`;
        handle.update({ status: "failed", error });
        return {
          path: target.relativePath,
          filename: target.filename,
          url,
          status: "failed",
          error,
        };
      }

      handle.update({ status: "saved", bytes: info.size });
      console.info(
        JSON.stringify({
          type: "computer-download-saved",
          ...(options.botId ? { botId: options.botId } : {}),
          path: target.relativePath,
          bytes: info.size,
        }),
      );
      return {
        path: target.relativePath,
        filename: target.filename,
        url,
        status: "saved",
        bytes: info.size,
      };
    } catch (error) {
      await download.cancel().catch(() => undefined);
      if (savedAbsolutePath) {
        await rm(savedAbsolutePath, { force: true }).catch(() => undefined);
      }
      const message =
        error instanceof Error ? error.message : "Download could not be saved.";
      handle.update({ status: "failed", error: message });
      console.warn(
        JSON.stringify({
          type: "computer-download-failed",
          ...(options.botId ? { botId: options.botId } : {}),
          path: reservedPath ?? initialPath,
          // Playwright 的失败消息常内嵌源 URL（带签名 query），日志里只留打码后的文本。
          error: redactDiagnosticText(message),
        }),
      );
      return {
        path: reservedPath ?? initialPath,
        filename: initialFilename,
        url,
        status: "failed",
        error: message,
      };
    } finally {
      if (reservedPath) {
        options.reserved.delete(reservedPath);
      }
    }
  })();

  handle.setDone(work.then(() => undefined));
  return work;
}
