import { randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const sameCanonicalPath = (a, b) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;

/**
 * 校验候选会话目录真实位于 sessionsRoot 内，且根、逐级中间段与末级均非符号链接/联接。
 */
export async function verifySafeSessionDir(candidatePath, sessionsRootPath) {
  let rootLstat;
  try {
    rootLstat = await lstat(sessionsRootPath);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent" };
    throw error;
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error(
      "Refusing to delete session directory: sessions root is not a real directory.",
    );
  }
  const realSessionsRoot = await realpath(sessionsRootPath);

  const resolvedCandidate = resolve(candidatePath);
  let candLstat;
  try {
    candLstat = await lstat(resolvedCandidate);
  } catch (error) {
    if (error?.code === "ENOENT") return { status: "absent" };
    throw error;
  }
  if (candLstat.isSymbolicLink() || !candLstat.isDirectory()) {
    throw new Error(
      "Refusing to delete session directory: target path is a symlink or non-directory.",
    );
  }

  const realCandidateDir = await realpath(resolvedCandidate);
  const rel = relative(realSessionsRoot, realCandidateDir);
  if (
    !rel ||
    rel.startsWith("..") ||
    isAbsolute(rel) ||
    sameCanonicalPath(realCandidateDir, realSessionsRoot)
  ) {
    throw new Error(
      "Refusing to delete session directory outside the sessions root.",
    );
  }

  // 逐级核验从 realSessionsRoot 到目标目录的每一个中间目录段均非符号链接/联接
  const segments = rel.split(sep).filter(Boolean);
  let walked = realSessionsRoot;
  for (const seg of segments) {
    walked = join(walked, seg);
    const segStat = await lstat(walked);
    if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
      throw new Error(
        "Refusing to delete session directory: intermediate path contains a symlink.",
      );
    }
  }
  const finalLstat = await lstat(realCandidateDir);
  if (finalLstat.isSymbolicLink() || !finalLstat.isDirectory()) {
    throw new Error(
      "Refusing to delete session directory: canonical target is not a directory.",
    );
  }
  return {
    status: "present",
    realDir: realCandidateDir,
    dev: Number(finalLstat.dev),
    ino: Number(finalLstat.ino),
  };
}

/**
 * 一次性子会话注册表与 fail-closed 持久化销毁管理器。
 */
export function createDisposableSessionRegistry(ctx, config) {
  const registryFile = join(config.home, "disposable-sessions.json");
  const registry = new Map();
  let loading;
  let persistQueue = Promise.resolve();

  const load = async () => {
    try {
      const raw = JSON.parse(await readFile(registryFile, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("Invalid disposable session registry.");
      for (const entry of Object.values(raw)) {
        if (
          entry?.purpose !== "disposable" ||
          typeof entry.runId !== "string" ||
          typeof entry.ownerUserId !== "string"
        ) {
          throw new Error("Invalid disposable session binding.");
        }
      }
      for (const [sid, entry] of Object.entries(raw)) registry.set(sid, entry);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  };

  // The first read is a barrier shared by all session IDs, not an optimistic ready flag.
  const ensureLoaded = () => {
    loading ??= load().catch((error) => {
      loading = undefined;
      throw error;
    });
    return loading;
  };

  const persist = () => {
    const run = persistQueue
      .catch(() => {})
      .then(async () => {
        const snapshot = Object.fromEntries(registry.entries());
        const tmpFile = `${registryFile}.${process.pid}.${randomUUID()}.tmp`;
        try {
          await writeFile(tmpFile, JSON.stringify(snapshot, null, 2), {
            encoding: "utf8",
            mode: 0o600,
          });
          await rename(tmpFile, registryFile);
        } finally {
          await rm(tmpFile, { force: true });
        }
      });
    persistQueue = run;
    return run;
  };

  const recordBinding = async (binding) => {
    await ensureLoaded();
    let sessionDirReal = null;
    let dirDev = null;
    let dirIno = null;
    if (typeof ctx.sessionPersistence?.stat === "function") {
      try {
        const info = await ctx.sessionPersistence.stat(binding.sessionId);
        if (
          typeof info?.location?.path === "string" &&
          info.location.path.trim()
        ) {
          const verified = await verifySafeSessionDir(
            dirname(info.location.path),
            resolve(config.home, "sessions"),
          );
          if (verified.status === "present") {
            sessionDirReal = verified.realDir;
            dirDev = verified.dev;
            dirIno = verified.ino;
          }
        }
      } catch {
        // 持久化 stat 瞬时失败仍保留基础归属记录，dispose 时复核实际目录边界
      }
    }
    registry.set(binding.sessionId, {
      purpose: "disposable",
      sessionId: binding.sessionId,
      runId: binding.runId,
      ownerUserId: binding.actorId,
      sessionDirReal,
      dirDev,
      dirIno,
      recordedAt: Date.now(),
    });
    await persist();
  };

  /**
   * 一次性子会话专用持久化销毁：
   * 1. 严格校验一次性用途与持久 (ownerUserId, runId, dirIdentity) 归属；
   * 2. 经 realpath 与逐级祖先 lstat 确认目标目录真实位于 <home>/sessions 内；
   * 3. 仅将 ENOENT 视作磁盘已不存在，任何非 ENOENT 错误或路径缺失一律 fail-closed 报错。
   */
  const disposeSession = async ({
    sessionId,
    runId,
    sessions,
    router,
    credentials,
    onEvicted,
  }) => {
    const sessionsRoot = resolve(config.home, "sessions");
    await ensureLoaded();

    const inspectPersistedDir = async () => {
      if (typeof ctx.sessionPersistence?.stat !== "function") {
        throw new Error(
          "Session persistence stat is unavailable; cannot verify disposal.",
        );
      }
      let info;
      try {
        info = await ctx.sessionPersistence.stat(sessionId);
      } catch (error) {
        if (error?.code === "ENOENT") return { status: "absent" };
        throw error;
      }
      if (info === null || info === undefined) {
        return { status: "absent" };
      }
      const locPath = info?.location?.path;
      if (typeof locPath !== "string" || !locPath.trim()) {
        throw new Error(
          "Session persistence stat returned an invalid path; cannot verify disposal.",
        );
      }
      return verifySafeSessionDir(dirname(locPath), sessionsRoot);
    };

    const verifyJournalOwnership = async () => {
      if (typeof ctx.sessionPersistence?.open !== "function") return false;
      let stored;
      try {
        stored = await ctx.sessionPersistence.open(sessionId, "read");
        const data = await stored.read();
        const events = Array.isArray(data?.events) ? data.events : [];
        return events.some(
          (ev) =>
            ev?.type === "plugin:chisabot/disposable-session" &&
            ev?.data?.purpose === "disposable" &&
            ev?.data?.sessionId === sessionId &&
            ev?.data?.runId === runId &&
            ev?.data?.ownerUserId === config.ownerUserId,
        );
      } catch (error) {
        if (error?.code === "ENOENT") return false;
        throw error;
      } finally {
        await stored?.close?.().catch?.(() => {});
      }
    };

    const regEntry = registry.get(sessionId);
    const state = sessions.get(sessionId);
    let ownershipVerified = false;

    if (state) {
      if (
        state.binding.runId !== runId ||
        state.binding.actorId !== config.ownerUserId
      ) {
        throw new Error("The requested run does not own this session.");
      }
      if (
        state.binding.disposable !== true &&
        regEntry?.purpose !== "disposable"
      ) {
        throw new Error("Refusing to dispose a non-disposable DSH session.");
      }
      if (state.handle.agent.status !== "idle") {
        throw new Error("The session still owns active work.");
      }
      ownershipVerified = true;
      await ctx.sessions.flush(state.handle.agent.session).catch(() => {});
      for (const dispose of state.disposers.splice(0)) await dispose();
      if (state.keyRef) credentials.deleteEphemeralKey(state.keyRef);
      await state.routeFiber?.dispose();
      state.routeFiber = undefined;
      state.keyRef = undefined;
      state.providerId = undefined;
      state.connectionFingerprint = undefined;
      delete state.binding.toolCapability;
      if (state.routeId) router.routes.delete(state.routeId);
      router.clearSession(sessionId);
      state.released = true;
      sessions.delete(sessionId);
      await state.handle.dispose();
      onEvicted();
    }

    let diskState = await inspectPersistedDir();
    if (diskState.status === "absent" && regEntry?.sessionDirReal) {
      diskState = await verifySafeSessionDir(
        regEntry.sessionDirReal,
        sessionsRoot,
      );
    }

    if (!ownershipVerified) {
      if (regEntry) {
        if (
          regEntry.purpose !== "disposable" ||
          regEntry.ownerUserId !== config.ownerUserId ||
          regEntry.runId !== runId
        ) {
          throw new Error(
            "The requested run does not own this disposable session.",
          );
        }
        ownershipVerified = true;
      } else if (diskState.status === "present") {
        ownershipVerified = await verifyJournalOwnership();
        if (!ownershipVerified) {
          throw new Error(
            "Refusing to dispose session without verified disposable ownership for this run.",
          );
        }
      }
    }

    let removedDisk = false;
    if (diskState.status === "present") {
      if (regEntry?.sessionDirReal) {
        if (!sameCanonicalPath(regEntry.sessionDirReal, diskState.realDir)) {
          throw new Error(
            "Disposable session directory path does not match recorded canonical identity.",
          );
        }
        if (
          typeof regEntry.dirIno === "number" &&
          regEntry.dirIno > 0 &&
          diskState.ino > 0 &&
          (regEntry.dirDev !== diskState.dev ||
            regEntry.dirIno !== diskState.ino)
        ) {
          throw new Error(
            "Disposable session directory inode identity changed; refusing to delete.",
          );
        }
      }
      try {
        await rm(diskState.realDir, {
          recursive: true,
          force: false,
          maxRetries: 6,
          retryDelay: 60,
        });
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
      // 严格通过 lstat === ENOENT 与 persistence.stat 缺失双重确证磁盘已彻底删除
      let stillExists = true;
      try {
        await lstat(diskState.realDir);
      } catch (error) {
        if (error?.code === "ENOENT") {
          stillExists = false;
        } else {
          throw error;
        }
      }
      if (stillExists) {
        throw new Error(
          "Failed to verify removal of disposable DSH session directory.",
        );
      }
      const postInspect = await inspectPersistedDir();
      if (postInspect.status !== "absent") {
        throw new Error(
          "Disposable DSH session is still visible in persistence after deletion.",
        );
      }
      removedDisk = true;
    }

    if (regEntry) {
      registry.delete(sessionId);
      try {
        await persist();
      } catch (error) {
        if (!registry.has(sessionId)) registry.set(sessionId, regEntry);
        throw error;
      }
    }
    return { disposed: true, released: true, removedDisk };
  };

  return {
    recordBinding,
    disposeSession,
  };
}
