import { lstat, readdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_DSH_SESSION_RETENTION_DAYS = 30;

/**
 * PERF-03: 按最后修改时间清理 DSH 普通会话目录（`<dshRoot>/<ownerHome>/sessions/<sessionId>`）。
 *
 * 只删真实目录（lstat 拒绝符号链接/联接），且只删 mtime 早于保留期的目录；活跃会话刚写过
 * 事件，mtime 在保留期内，不会被误删。返回删除数量，便于调用方记录日志。
 */
export async function pruneDshSessions(
  root: string,
  retentionDays: number,
  options: { now?: () => number } = {},
): Promise<{ removed: number }> {
  if (!root || !Number.isInteger(retentionDays) || retentionDays < 1) {
    return { removed: 0 };
  }
  const resolvedRoot = resolve(root);
  const cutoff = (options.now?.() ?? Date.now()) - retentionDays * 86_400_000;
  let removed = 0;
  let homes: string[];
  try {
    homes = await readdir(resolvedRoot);
  } catch {
    return { removed: 0 };
  }
  for (const home of homes) {
    const homePath = join(resolvedRoot, home);
    const homeStat = await lstat(homePath).catch(() => null);
    if (!homeStat?.isDirectory() || homeStat.isSymbolicLink()) continue;
    const sessionsRoot = join(homePath, "sessions");
    const sessionsStat = await lstat(sessionsRoot).catch(() => null);
    if (!sessionsStat?.isDirectory() || sessionsStat.isSymbolicLink()) continue;
    let entries: string[];
    try {
      entries = await readdir(sessionsRoot);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const sessionPath = join(sessionsRoot, entry);
      const stat = await lstat(sessionPath).catch(() => null);
      if (!stat?.isDirectory() || stat.isSymbolicLink()) continue;
      if (stat.mtimeMs >= cutoff) continue;
      const rel = relative(resolvedRoot, sessionPath);
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      try {
        await rm(sessionPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // A session directory that cannot be removed is left for the next sweep.
      }
    }
  }
  return { removed };
}
