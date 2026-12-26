import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectThreadSessionRefs } from "../src/conversations/thread-session-refs";
import {
  cascadeDeleteThreadSessions,
  dshHomeFolderForOwner,
  readManagedDshEndpoint,
} from "../src/runtime/thread-deletion-cascade";

/**
 * OpenBot #42007 借鉴（只借思路）：删除对话必须穿透到执行内核侧副本。
 * 覆盖：refs 收集（两个来源合并去重、非法 id 拒绝）、冷路径目录删除（边界/symlink
 * fail-closed）、热路径控制面 dispose、host 不可达时冷路径兜底、endpoint 读取。
 */

const OWNER = "owner-cascade";

async function makeDshHome(root: string, sessionIds: string[]) {
  const home = join(root, dshHomeFolderForOwner(OWNER));
  for (const sessionId of sessionIds) {
    const dir = join(home, "sessions", sessionId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "events.jsonl"), '{"type":"user/message"}\n');
  }
  return home;
}

describe("thread deletion cascade (OpenBot #42007)", () => {
  test("cold path removes session transcript directories inside the owner home", async () => {
    const root = await mkdtemp(join(tmpdir(), "cb-cascade-"));
    try {
      await makeDshHome(root, ["sess-a", "sess-b"]);
      const outcomes = await cascadeDeleteThreadSessions({
        refs: [
          { sessionId: "sess-a", runtimeId: null },
          { sessionId: "sess-b", runtimeId: null },
        ],
        threadId: "thread-1",
        ownerUserId: OWNER,
        dshRoot: root,
        connectionEndpoint: null,
        log: () => {},
      });
      expect(outcomes.map((o) => o.cold)).toEqual(["removed", "removed"]);
      const sessionsRoot = join(root, dshHomeFolderForOwner(OWNER), "sessions");
      await expect(stat(join(sessionsRoot, "sess-a"))).rejects.toThrow();
      await expect(stat(join(sessionsRoot, "sess-b"))).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("cold path never follows a symlinked session directory", async () => {
    const root = await mkdtemp(join(tmpdir(), "cb-cascade-"));
    const outside = await mkdtemp(join(tmpdir(), "cb-cascade-outside-"));
    try {
      const home = await makeDshHome(root, []);
      await mkdir(join(home, "sessions"), { recursive: true });
      await writeFile(join(outside, "secret.txt"), "must survive");
      await symlink(outside, join(home, "sessions", "sess-evil"), "dir");
      const outcomes = await cascadeDeleteThreadSessions({
        refs: [{ sessionId: "sess-evil", runtimeId: null }],
        threadId: "thread-1",
        ownerUserId: OWNER,
        dshRoot: root,
        connectionEndpoint: null,
        log: () => {},
      });
      // fail-closed：符号链接目标一概不删，目录外内容必须原样保留
      expect(outcomes[0]?.cold).toBe("error");
      expect((await stat(join(outside, "secret.txt"))).isFile()).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(outside, { recursive: true, force: true });
    }
  });

  test("hot path disposes through the control plane with thread ownership", async () => {
    const calls: Array<{ sessionId: string; threadId: string }> = [];
    const outcomes = await cascadeDeleteThreadSessions({
      refs: [{ sessionId: "sess-hot", runtimeId: null }],
      threadId: "thread-9",
      ownerUserId: OWNER,
      connectionEndpoint: "http://127.0.0.1:9/fake",
      connect: async () => ({
        async disposeThreadSessions(sessionId: string, threadId: string) {
          calls.push({ sessionId, threadId });
          return { disposed: true, removedDisk: true };
        },
        isConnected: true,
        async close() {},
      }),
      log: () => {},
    });
    expect(calls).toEqual([{ sessionId: "sess-hot", threadId: "thread-9" }]);
    expect(outcomes[0]?.hot).toBe("disposed");
  });

  test("unreachable host falls back to cold path and never throws", async () => {
    const root = await mkdtemp(join(tmpdir(), "cb-cascade-"));
    try {
      await makeDshHome(root, ["sess-down"]);
      const outcomes = await cascadeDeleteThreadSessions({
        refs: [{ sessionId: "sess-down", runtimeId: null }],
        threadId: "thread-1",
        ownerUserId: OWNER,
        dshRoot: root,
        connectionEndpoint: "http://127.0.0.1:9/unreachable",
        connect: async () => {
          throw new Error("connect ECONNREFUSED");
        },
        log: () => {},
      });
      expect(outcomes[0]?.hot).toBe("skipped");
      expect(outcomes[0]?.cold).toBe("removed");
      await expect(
        stat(join(root, dshHomeFolderForOwner(OWNER), "sessions", "sess-down")),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("hot failure plus cold failure is reported, not thrown", async () => {
    const notes: string[] = [];
    const root = await mkdtemp(join(tmpdir(), "cb-cascade-"));
    try {
      // 故意不创建会话目录但让 host dispose 失败：两条路径都失败时只记录不抛
      await mkdir(join(root, dshHomeFolderForOwner(OWNER), "sessions"), {
        recursive: true,
      });
      const outcomes = await cascadeDeleteThreadSessions({
        refs: [{ sessionId: "sess-x", runtimeId: null }],
        threadId: "thread-1",
        ownerUserId: OWNER,
        dshRoot: root,
        connectionEndpoint: "http://127.0.0.1:9/fake",
        connect: async () => ({
          async disposeThreadSessions() {
            throw new Error("host exploded");
          },
          isConnected: true,
          async close() {},
        }),
        log: (line) => notes.push(line),
      });
      expect(outcomes[0]?.hot).toBe("failed");
      // 目录不存在时 cold 是 absent（磁盘上已无副本），不算失败
      expect(outcomes[0]?.cold).toBe("absent");
      expect(
        notes.some((line) => line.includes("thread-delete-cascade-residue")),
      ).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("collectThreadSessionRefs merges binding and journal sources, drops invalid ids", async () => {
    const tables = new Set([
      "public.chisabot_runtime_bindings",
      "public.chisabot_dsh_runs",
    ]);
    const rows: Record<string, unknown[]> = {
      bindings: [
        { session_id: "sess-bind", runtime_id: "managed:Zm9v" },
        { session_id: "sess-shared", runtime_id: "managed:Zm9v" },
        { session_id: "../escape", runtime_id: "managed:Zm9v" },
      ],
      runs: [{ session_id: "sess-run" }, { session_id: "sess-shared" }],
    };
    const fakeSql = {
      unsafe: async (query: string, params?: unknown[]) => {
        if (query.startsWith("SELECT to_regclass")) {
          return [{ present: tables.has(String(params?.[0])) }];
        }
        if (query.includes("chisabot_runtime_bindings")) return rows.bindings;
        if (query.includes("chisabot_dsh_runs")) return rows.runs;
        return [];
      },
    };
    const refs = await collectThreadSessionRefs(fakeSql as never, "thread-1");
    expect(refs).toEqual([
      { sessionId: "sess-bind", runtimeId: "managed:Zm9v" },
      { sessionId: "sess-shared", runtimeId: "managed:Zm9v" },
      { sessionId: "sess-run", runtimeId: null },
    ]);
  });

  test("readManagedDshEndpoint reads endpoint from connection.json", async () => {
    const root = await mkdtemp(join(tmpdir(), "cb-cascade-"));
    try {
      const home = join(root, dshHomeFolderForOwner(OWNER));
      await mkdir(home, { recursive: true });
      await writeFile(
        join(home, "connection.json"),
        JSON.stringify({ endpoint: "http://127.0.0.1:41000/x?token=t" }),
      );
      expect(await readManagedDshEndpoint(root, OWNER)).toBe(
        "http://127.0.0.1:41000/x?token=t",
      );
      expect(await readManagedDshEndpoint(root, "nobody")).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
