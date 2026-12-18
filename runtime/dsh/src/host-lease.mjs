import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";

const conflict = () =>
  new Error("Another Host still owns this account runtime home.");

/** Both lock helpers run this command only after acquiring the exclusive lock. */
export const LINUX_LOCK_HOLDER_ARGS = [
  "/bin/sh",
  "-c",
  'printf "locked\\n"; exec cat >/dev/null',
];

export function buildFlockArgs(canonical) {
  return [
    "--nonblock",
    "--conflict-exit-code",
    "73",
    "--no-fork",
    `${canonical}/host.lock`,
    ...LINUX_LOCK_HOLDER_ARGS,
  ];
}

/** Kernel ownership expires with the process, independently of copied PID files or PID reuse. */
export async function acquireHostLease(home, onLost) {
  const canonical = await realpath(home);
  if (process.platform === "win32") {
    // A fixed-length kernel object name for the canonical directory, not a content checksum.
    const identity = createHash("sha256")
      .update(canonical.toLowerCase())
      .digest("hex");
    const server = createServer((socket) => socket.destroy());
    await new Promise((resolve, reject) => {
      server.once("error", (error) =>
        reject(error.code === "EADDRINUSE" ? conflict() : error),
      );
      server.listen(`\\\\.\\pipe\\chisabot-dsh-home-${identity}`, resolve);
    });
    server.unref();
    return () => new Promise((resolve) => server.close(resolve));
  }
  // macOS ships BSD lockf. Keep the same inode (-k) and fail immediately on contention (-t 0).
  // Both helpers release the lock on stdin EOF, including after a Host crash.
  const mac = process.platform === "darwin";
  const args = mac
    ? ["-k", "-s", "-t", "0", `${canonical}/host.lock`, ...LINUX_LOCK_HOLDER_ARGS]
    : buildFlockArgs(canonical);
  const conflictCode = mac ? 75 : 73; // EX_TEMPFAIL from lockf, --conflict-exit-code from flock
  const child = spawn(mac ? "/usr/bin/lockf" : "flock", args, {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  let released = false;
  let ready = false;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (!ready)
        reject(
          code === conflictCode
            ? conflict()
            : new Error(
                `Runtime ownership helper exited before acquiring the lock (${code}).`,
              ),
        );
      else if (!released) onLost();
    });
    child.stdout.once("data", (value) => {
      if (value.toString().trim() !== "locked") {
        reject(new Error("Invalid runtime ownership handshake."));
        child.stdin.end();
        return;
      }
      ready = true;
      resolve();
    });
  });
  child.unref();
  child.stdin.unref();
  child.stdout.unref();
  child.stderr.unref();
  return async () => {
    released = true;
    child.ref();
    child.stdin.end();
    await exited;
  };
}
