import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";

export type SpawnStdioMode = "ignore" | "pipe";

export type SpawnProcessOptions = {
  env?: Record<string, string | undefined>;
  cwd?: string;
  stdin?: SpawnStdioMode;
  stdout?: SpawnStdioMode;
  stderr?: SpawnStdioMode;
  windowsHide?: boolean;
};

export type SpawnedProcessStdin = {
  write(chunk: Uint8Array | string): Promise<number>;
  end(): Promise<void>;
};

export type SpawnedProcess = {
  readonly pid: number | undefined;
  readonly stdin: SpawnedProcessStdin | null;
  readonly stdout: ReadableStream<Uint8Array> | null;
  readonly stderr: ReadableStream<Uint8Array> | null;
  readonly exited: Promise<number>;
  kill(signal?: NodeJS.Signals | number): void;
};

/** Cross-runtime Promise delay (works identically on Bun and Node.js). */
export function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Deterministic compact base-36 fingerprint (64-bit prefix of SHA-256).
 * Replaces `Bun.hash(text).toString(36)` so Node.js and Bun produce identical tokens.
 */
export function fastHash36(text: string): string {
  const digest = createHash("sha256").update(text, "utf8").digest();
  return digest.readBigUInt64BE(0).toString(36);
}

function nodeReadableToWeb(stream: Readable): ReadableStream<Uint8Array> {
  let closed = false;
  let onData: ((chunk: Buffer | string) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: (() => void) | undefined;

  const detach = () => {
    if (onData) stream.off("data", onData);
    if (onEnd) stream.off("end", onEnd);
    if (onEnd) stream.off("close", onEnd);
    if (onError) stream.off("error", onError);
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const finish = () => {
        if (closed) return;
        closed = true;
        detach();
        try {
          controller.close();
        } catch {
          // Stream already closed or cancelled by consumer.
        }
      };
      onData = (chunk: Buffer | string) => {
        if (closed) return;
        const bytes =
          typeof chunk === "string"
            ? Buffer.from(chunk, "utf8")
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        try {
          controller.enqueue(bytes);
        } catch {
          finish();
        }
      };
      onEnd = finish;
      onError = finish;
      stream.on("data", onData);
      stream.once("end", onEnd);
      stream.once("close", onEnd);
      stream.once("error", onError);
    },
    cancel() {
      closed = true;
      detach();
      stream.destroy();
    },
  });
}

/**
 * Cross-runtime subprocess launcher backed by `node:child_process`, presenting the same
 * Web `ReadableStream` stdout/stderr and `exited` promise shape across Bun and Node.js.
 */
export function spawnProcess(
  args: readonly string[],
  options: SpawnProcessOptions = {},
): SpawnedProcess {
  const [command, ...rest] = args;
  if (!command) {
    throw new TypeError("spawnProcess requires a non-empty command array.");
  }
  const stdinMode = options.stdin ?? "ignore";
  const stdoutMode = options.stdout ?? "ignore";
  const stderrMode = options.stderr ?? "ignore";

  const child: ChildProcess = spawn(command, rest, {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.env ? { env: options.env as NodeJS.ProcessEnv } : {}),
    stdio: [stdinMode, stdoutMode, stderrMode],
    windowsHide: options.windowsHide ?? true,
  });

  const exited = new Promise<number>((resolve) => {
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.once("error", () => finish(-1));
    child.once("close", (code) => finish(code ?? -1));
  });

  const rawStdin = stdinMode === "pipe" ? child.stdin : null;
  if (rawStdin) {
    rawStdin.on("error", () => {
      // Ignore EPIPE when child exits early; caller checks exit code.
    });
  }

  const stdin: SpawnedProcessStdin | null = rawStdin
    ? {
        write(chunk: Uint8Array | string): Promise<number> {
          const buf =
            typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          return new Promise<number>((resolve, reject) => {
            if (rawStdin.destroyed || rawStdin.writableEnded) {
              resolve(0);
              return;
            }
            rawStdin.write(buf, (err) => {
              if (err) reject(err);
              else resolve(buf.byteLength);
            });
          });
        },
        end(): Promise<void> {
          return new Promise<void>((resolve) => {
            if (rawStdin.destroyed || rawStdin.writableEnded) {
              resolve();
              return;
            }
            rawStdin.end(() => resolve());
          });
        },
      }
    : null;

  const stdout =
    stdoutMode === "pipe" && child.stdout
      ? nodeReadableToWeb(child.stdout)
      : null;
  const stderr =
    stderrMode === "pipe" && child.stderr
      ? nodeReadableToWeb(child.stderr)
      : null;

  return {
    pid: child.pid,
    stdin,
    stdout,
    stderr,
    exited,
    kill(signal?: NodeJS.Signals | number) {
      try {
        child.kill(signal);
      } catch {
        // Process already exited.
      }
    },
  };
}

export type SharpFn = typeof import("sharp")["default"];

let sharpLoaderPromise: Promise<SharpFn | null> | undefined;

/**
 * Lazy-load optional native `sharp` image library.
 * Returns `null` when unavailable (e.g. embedded Electron desktop local server without native addons).
 */
export function tryLoadSharp(): Promise<SharpFn | null> {
  if (!sharpLoaderPromise) {
    sharpLoaderPromise = import("sharp")
      .then((mod) => {
        const fn =
          (mod as { default?: SharpFn }).default ?? (mod as unknown as SharpFn);
        return typeof fn === "function" ? fn : null;
      })
      .catch(() => null);
  }
  return sharpLoaderPromise;
}

/** Sniff basic image MIME type from raw file header bytes when `sharp` is unavailable. */
export function sniffImageMediaType(
  bytes: Uint8Array,
): "image/jpeg" | "image/png" | "image/webp" | null {
  if (
    bytes.byteLength >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return "image/jpeg";
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}
