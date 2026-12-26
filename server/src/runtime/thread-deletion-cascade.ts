import { existsSync } from "node:fs";
import { lstat, readFile, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { loadDshClientModule } from "../conversations/dsh-module-loader";
import type { ThreadSessionRef } from "../conversations/thread-session-refs";
import { logger } from "../lib/logger";

export type { ThreadSessionRef } from "../conversations/thread-session-refs";

/**
 * 线程删除穿透到执行内核副本（OpenBot #42007 借鉴，只借思路）：
 * 用户删除一段对话时，本库行级删除早已覆盖 PG 侧的全部副本（messages、run journal、
 * 工具操作、搜索索引），但 DSH Host 的 `<home>/sessions/<sessionId>` 里仍留着完整
 * 转录 JSONL——任何能在该机器上读文件的人（含拿到 shell 的 agent）都能把「已删除」
 * 的聊天读回来。这里把删除穿透到下游副本：
 *   1. 热路径：Host 活着时走 `dispose` 控制面（threadId 归属核验），由 Host 自己按
 *      fail-closed 校验链（注册表/journal 事件/realpath 逐级核验）删目录；
 *   2. 冷路径：Host 不在或连接失败时，按运行时归属目录直接删 `<home>/sessions/<sessionId>`，
 *      删除前做与 Host 相同级别的 symlink/边界核验；
 *   3. 两条路径都只针对删除线程自己拥有的会话 id，且目录名必须是精确 sessionId 段。
 *
 * 全部失败都只记日志不阻断删除：库行已删，穿透是 best-effort 收敛，遗留目录由
 * `pruneDshSessions` 保留期清理兜底。
 */

export function dshHomeFolderForOwner(ownerUserId: string): string {
  return Buffer.from(ownerUserId, "utf8").toString("base64url");
}

function sessionsRootFor(
  dshRoot: string,
  runtimeId: string | null,
  ownerUserId: string,
): string {
  // 托管运行时目录布局：`<dshRoot>/<base64url(ownerUserId)>`（managed-runtime.homeFor），
  // runtime_id 形如 `managed:<folder>`；dsh_runs 来源的 ref 没有 runtime_id 时用 ownerUserId
  // 推导同一个 folder。静态 targetsFile 部署没有 dshRoot（resolveDshRoot 返回 undefined），
  // 冷路径不适用，由热路径（控制面 dispose）承担。
  const folder = runtimeId?.startsWith("managed:")
    ? runtimeId.slice("managed:".length)
    : dshHomeFolderForOwner(ownerUserId);
  return join(resolve(dshRoot), folder, "sessions");
}

/**
 * 校验 `<sessionsRoot>/<sessionId>` 是真实的普通目录且位于 sessionsRoot 之内
 * （根、逐级中间段、末级都不是符号链接/联接），与 Host 侧 verifySafeSessionDir 同级严格。
 */
async function verifySessionDirInside(
  sessionsRoot: string,
  sessionId: string,
): Promise<{ status: "absent" } | { status: "present"; realDir: string }> {
  let rootStat: Awaited<ReturnType<typeof lstat>>;
  try {
    rootStat = await lstat(sessionsRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      return { status: "absent" };
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("sessions root is not a real directory");
  }
  const realRoot = await realpath(sessionsRoot);
  const candidate = join(sessionsRoot, sessionId);
  let candStat: Awaited<ReturnType<typeof lstat>>;
  try {
    candStat = await lstat(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT")
      return { status: "absent" };
    throw error;
  }
  if (candStat.isSymbolicLink() || !candStat.isDirectory()) {
    throw new Error("session path is a symlink or non-directory");
  }
  const realCandidate = await realpath(candidate);
  const rel = relative(realRoot, realCandidate);
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || rel.includes(sep)) {
    throw new Error("session directory outside the sessions root");
  }
  return { status: "present", realDir: realCandidate };
}

async function removeSessionDirCold(
  sessionsRoot: string,
  sessionId: string,
): Promise<"removed" | "absent" | "error"> {
  try {
    const verified = await verifySessionDirInside(sessionsRoot, sessionId);
    if (verified.status === "absent") return "absent";
    await rm(verified.realDir, {
      recursive: true,
      force: false,
      maxRetries: 3,
      retryDelay: 80,
    });
    // fail-closed 复核：删除后目录必须真的不存在
    try {
      await lstat(verified.realDir);
      return "error";
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return "removed";
      throw error;
    }
  } catch {
    return "error";
  }
}

export type CascadeOutcome = {
  sessionId: string;
  hot: "disposed" | "failed" | "skipped";
  cold: "removed" | "absent" | "error" | "skipped";
};

/** 从托管运行时 home 的 connection.json 读取控制面 endpoint；文件缺失/损坏返回 null。 */
export async function readManagedDshEndpoint(
  dshRoot: string,
  ownerUserId: string,
): Promise<string | null> {
  const connectionFile = join(
    resolve(dshRoot),
    dshHomeFolderForOwner(ownerUserId),
    "connection.json",
  );
  if (!existsSync(connectionFile)) return null;
  try {
    const parsed = JSON.parse(await readFile(connectionFile, "utf8")) as {
      endpoint?: unknown;
    };
    return typeof parsed.endpoint === "string" && parsed.endpoint
      ? parsed.endpoint
      : null;
  } catch {
    return null;
  }
}

/**
 * 对一组会话执行穿透删除。`connectEndpoint` 仅在测试里注入。
 */
export async function cascadeDeleteThreadSessions(input: {
  refs: readonly ThreadSessionRef[];
  threadId: string;
  ownerUserId: string;
  dshRoot?: string | null;
  connectionEndpoint?: string | null;
  /** 单测注入：跳过真实 endpoint 读取。 */
  resolveEndpoint?: () => Promise<string | null>;
  connect?: (endpoint: string) => Promise<{
    disposeThreadSessions(
      sessionId: string,
      threadId: string,
      signal?: AbortSignal,
    ): Promise<{ disposed?: boolean; removedDisk?: boolean }>;
    isConnected?: boolean;
    close(): Promise<void>;
  }>;
  log?: (line: string) => void;
}): Promise<CascadeOutcome[]> {
  const outcomes: CascadeOutcome[] = [];
  const note =
    input.log ??
    ((line: string) => {
      logger.warn(line);
    });
  if (!input.refs.length) return outcomes;

  let client: Awaited<ReturnType<NonNullable<typeof input.connect>>> | null =
    null;
  const connectFn =
    input.connect ??
    (async (endpoint: string) => {
      const { DshHostClient } = await loadDshClientModule();
      return DshHostClient.connect(endpoint) as Promise<never>;
    });
  if (input.connectionEndpoint) {
    try {
      client = await connectFn(input.connectionEndpoint);
    } catch {
      client = null;
    }
  }

  try {
    for (const ref of input.refs) {
      const outcome: CascadeOutcome = {
        sessionId: ref.sessionId,
        hot: "skipped",
        cold: "skipped",
      };
      if (client && client.isConnected !== false) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 8_000);
          try {
            const res = await client.disposeThreadSessions(
              ref.sessionId,
              input.threadId,
              controller.signal,
            );
            outcome.hot = res?.disposed === true ? "disposed" : "failed";
          } finally {
            clearTimeout(timer);
          }
        } catch {
          outcome.hot = "failed";
        }
      }
      if (input.dshRoot) {
        const root = sessionsRootFor(
          input.dshRoot,
          ref.runtimeId,
          input.ownerUserId,
        );
        outcome.cold = await removeSessionDirCold(root, ref.sessionId);
        if (outcome.cold === "error") {
          note(
            JSON.stringify({
              type: "thread-delete-cascade-cold-failed",
              threadId: input.threadId,
              sessionId: ref.sessionId,
            }),
          );
        }
      }
      if (outcome.hot === "failed" && outcome.cold !== "removed") {
        note(
          JSON.stringify({
            type: "thread-delete-cascade-residue",
            threadId: input.threadId,
            sessionId: ref.sessionId,
            hot: outcome.hot,
            cold: outcome.cold,
          }),
        );
      }
      outcomes.push(outcome);
    }
  } finally {
    await client?.close().catch(() => {});
  }
  return outcomes;
}
