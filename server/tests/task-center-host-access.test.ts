import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import type {
  TaskCenterSource,
  TaskCenterTask,
  TaskInput,
  TaskSourceInput,
} from "../../shared/task-center";
import type { AppVariables } from "../src/auth/guards";
import { resolveAdminTaskCenterLocalRoots } from "../src/runtime/automation-services";
import { createMarkdownBoardService } from "../src/task-center/markdown-board";
import type { TaskCenterRoots } from "../src/task-center/roots";
import { createTaskCenterRoutes } from "../src/task-center/routes";
import {
  TaskCenterError,
  type TaskCenterService,
} from "../src/task-center/service";

const MARKER = "HOST_ROOT_INERT_MARKER_7391";

describe("resolveAdminTaskCenterLocalRoots", () => {
  test("returns [] for non-admin actors even when env and DB roots exist", async () => {
    let listCalled = false;
    const roots = await resolveAdminTaskCenterLocalRoots({
      ownerUserId: "regular_user_1",
      actorFor: async () => ({ role: "user" }),
      taskCenterRootsRaw: '["/srv/host-root-a","/srv/host-root-b"]',
      listUserRoots: async () => {
        listCalled = true;
        return ["/srv/db-root"];
      },
    });
    expect(roots).toEqual([]);
    expect(listCalled).toBe(false);
  });

  test("fails closed when actorFor rejects", async () => {
    const roots = await resolveAdminTaskCenterLocalRoots({
      ownerUserId: "revoked_user",
      actorFor: async () => {
        throw new Error("A routine requires an authorized owner.");
      },
      taskCenterRootsRaw: "/srv/host-root",
      listUserRoots: async () => ["/srv/db-root"],
    });
    expect(roots).toEqual([]);
  });

  test("merges env and user roots for admin actors and drops access on downgrade", async () => {
    let currentRole: "admin" | "user" = "admin";
    const resolveFor = () =>
      resolveAdminTaskCenterLocalRoots({
        ownerUserId: "acct_1",
        actorFor: async () => ({ role: currentRole }),
        taskCenterRootsRaw: "/srv/host-root-a;/srv/host-root-b",
        listUserRoots: async () => ["/srv/host-root-b", "/srv/db-root"],
      });

    expect(await resolveFor()).toEqual([
      "/srv/host-root-a",
      "/srv/host-root-b",
      "/srv/db-root",
    ]);

    currentRole = "user";
    expect(await resolveFor()).toEqual([]);
  });
});

describe("task-center HTTP host-access boundaries", () => {
  let hostRoot = "";
  let boardId = "";
  let firstCardId = "";
  const storedSources = new Map<string, TaskCenterSource>();
  const storedTasks = new Map<string, TaskCenterTask>();
  let scanCalls: string[] = [];
  let app: ReturnType<typeof createTaskCenterRoutes>;

  const makeSource = (
    owner: string,
    id: string,
    input: Partial<TaskSourceInput> & { kind: TaskCenterSource["kind"] },
  ): TaskCenterSource => {
    const now = new Date().toISOString();
    return {
      id,
      ownerUserId: owner,
      kind: input.kind,
      label: input.label ?? `Source ${id}`,
      enabled: input.enabled ?? true,
      intervalMinutes: input.intervalMinutes ?? 30,
      autoStart: input.autoStart ?? false,
      agentId: input.agentId ?? null,
      executor: input.executor ?? "chisabot",
      workspace: input.workspace ?? null,
      config: input.config ?? {},
      nextRunAt: now,
      lastRunAt: null,
      lastStatus: "idle",
      lastError: null,
      failures: 0,
      createdAt: now,
      updatedAt: now,
    };
  };

  beforeAll(async () => {
    hostRoot = await mkdtemp(join(tmpdir(), "chisabot-host-root-"));
    await writeFile(
      join(hostRoot, "BACKLOG.md"),
      [
        "# Backlog",
        "",
        "## Now",
        "",
        "### T-1: Inspect host backlog card",
        "- [ ] Follow up on notes",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      join(hostRoot, "notes.md"),
      `# Internal Notes\n\nMarker: ${MARKER}\n`,
      "utf8",
    );

    const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
      c,
      next,
    ) => {
      const raw = c.req.header("X-Test-Actor");
      if (!raw) return c.json({ error: "Unauthorized" }, 401);
      const actor = JSON.parse(raw) as { id: string; role: "admin" | "user" };
      c.set("actor", {
        ...actor,
        email: `${actor.id}@example.test`,
      });
      await next();
    };

    const userRoles = new Map<string, "admin" | "user">([
      ["admin_1", "admin"],
      ["regular_user_1", "user"],
    ]);

    const rootsService: TaskCenterRoots = {
      ensure: async () => {},
      list: async () => [hostRoot],
      add: async (_owner, path) => [hostRoot, path],
      remove: async () => [],
    };

    const createTaskStub = async (
      owner: string,
      input: TaskInput,
      extra?: { sourceRef?: string; sourceUrl?: string },
    ): Promise<TaskCenterTask> => {
      const now = new Date().toISOString();
      const id = `task_${storedTasks.size + 1}`;
      const task: TaskCenterTask = {
        id,
        ownerUserId: owner,
        agentId: input.agentId ?? null,
        title: input.title,
        description: input.description,
        category: input.category ?? "other",
        level: (input.level ?? 2) as TaskCenterTask["level"],
        assessment: input.assessment ?? "",
        risk: input.risk ?? "read",
        status: "inbox",
        executor: input.executor ?? "chisabot",
        workspace: input.workspace ?? null,
        sourceId: null,
        sourceRef: extra?.sourceRef ?? null,
        sourceUrl: extra?.sourceUrl ?? null,
        parentId: null,
        dependencies: input.dependencies ?? [],
        planPrepared: false,
        lane: input.lane,
        completion: input.completion,
        priority: input.priority ?? 50,
        attempts: 0,
        maxAttempts: input.maxAttempts ?? 3,
        timeoutSeconds: input.timeoutSeconds ?? 300,
        summary: null,
        artifacts: [],
        usage: {},
        error: null,
        createdAt: now,
        updatedAt: now,
        startedAt: null,
        finishedAt: null,
        nextAttemptAt: now,
        leaseExpiresAt: null,
        version: 1,
      };
      storedTasks.set(id, task);
      return task;
    };

    const boardsService = createMarkdownBoardService({
      localRoots: (owner) =>
        resolveAdminTaskCenterLocalRoots({
          ownerUserId: owner,
          actorFor: async (id) => ({ role: userRoles.get(id) ?? "user" }),
          taskCenterRootsRaw: JSON.stringify([hostRoot]),
          listUserRoots: () => rootsService.list(owner),
        }),
      listTasks: async (owner) =>
        [...storedTasks.values()].filter((t) => t.ownerUserId === owner),
      createTask: createTaskStub,
      controlTask: async (owner, id) => {
        const task = storedTasks.get(id);
        if (!task || task.ownerUserId !== owner) {
          throw new TaskCenterError("找不到这个任务。", 404);
        }
        return task;
      },
      scheduleTask: async (owner, id) => {
        const task = storedTasks.get(id);
        if (!task || task.ownerUserId !== owner) {
          throw new TaskCenterError("找不到这个任务。", 404);
        }
        return task;
      },
    });

    const serviceStub = {
      listSources: async (owner: string) =>
        [...storedSources.values()].filter((s) => s.ownerUserId === owner),
      createSource: async (owner: string, input: TaskSourceInput) => {
        const id = `src_${storedSources.size + 1}`;
        const source = makeSource(owner, id, input);
        storedSources.set(id, source);
        return source;
      },
      updateSource: async (
        owner: string,
        id: string,
        input: Partial<TaskSourceInput>,
      ) => {
        const existing = storedSources.get(id);
        if (!existing || existing.ownerUserId !== owner) {
          throw new TaskCenterError("找不到这个信息源。", 404);
        }
        const updated: TaskCenterSource = {
          ...existing,
          ...input,
          config: input.config ?? existing.config,
        };
        storedSources.set(id, updated);
        return updated;
      },
      scanSource: async (owner: string, id: string) => {
        const existing = storedSources.get(id);
        if (!existing || existing.ownerUserId !== owner) {
          throw new TaskCenterError("信息源不存在或正在巡检。", 409);
        }
        scanCalls.push(id);
        return { ...existing, lastStatus: "succeeded" as const };
      },
    } as unknown as TaskCenterService;

    app = createTaskCenterRoutes(serviceStub, requireUser, {
      roots: rootsService,
      boards: boardsService,
    });

    // Pre-populate legacy/downgraded host sources and non-host sources for regular_user_1.
    storedSources.set(
      "legacy_repo_src",
      makeSource("regular_user_1", "legacy_repo_src", {
        kind: "repository",
        label: "Legacy Repo",
        config: { path: hostRoot },
      }),
    );
    storedSources.set(
      "legacy_doc_files_src",
      makeSource("regular_user_1", "legacy_doc_files_src", {
        kind: "documents",
        label: "Legacy Local Docs",
        config: { mode: "files", path: hostRoot },
      }),
    );
    storedSources.set(
      "user_pages_src",
      makeSource("regular_user_1", "user_pages_src", {
        kind: "documents",
        label: "Personal Pages",
        config: { mode: "pages" },
      }),
    );
    storedSources.set(
      "user_github_src",
      makeSource("regular_user_1", "user_github_src", {
        kind: "github",
        label: "Personal GitHub",
        config: { repo: "ChisaAlter/ChisaBot" },
      }),
    );

    // Discover boardId and a cardId as admin for subsequent assertions.
    const adminBoardsRes = await app.request("/boards", {
      headers: {
        "X-Test-Actor": JSON.stringify({ id: "admin_1", role: "admin" }),
      },
    });
    expect(adminBoardsRes.status).toBe(200);
    const adminBoards = (await adminBoardsRes.json()) as {
      boards: Array<{ boardId: string }>;
    };
    expect(adminBoards.boards.length).toBe(1);
    boardId = adminBoards.boards[0]?.boardId ?? "";
    expect(boardId).not.toBe("");

    const adminViewRes = await app.request(
      `/boards/view?boardId=${encodeURIComponent(boardId)}`,
      {
        headers: {
          "X-Test-Actor": JSON.stringify({ id: "admin_1", role: "admin" }),
        },
      },
    );
    expect(adminViewRes.status).toBe(200);
    const adminView = (await adminViewRes.json()) as {
      board: {
        cards: Array<{ id: string }>;
      };
    };
    firstCardId = adminView.board.cards[0]?.id ?? "";
    expect(firstCardId).not.toBe("");
  });

  afterAll(async () => {
    if (hostRoot) await rm(hostRoot, { recursive: true, force: true });
  });

  const userHeaders = {
    "X-Test-Actor": JSON.stringify({ id: "regular_user_1", role: "user" }),
    "Content-Type": "application/json",
  };
  const adminHeaders = {
    "X-Test-Actor": JSON.stringify({ id: "admin_1", role: "admin" }),
    "Content-Type": "application/json",
  };

  test("non-admin receives HTTP 403 on host roots and all board endpoints", async () => {
    const rootsRes = await app.request("/roots", { headers: userHeaders });
    expect(rootsRes.status).toBe(403);
    expect(await rootsRes.text()).not.toContain(hostRoot);

    const boardsRes = await app.request("/boards", { headers: userHeaders });
    expect(boardsRes.status).toBe(403);
    expect(await boardsRes.text()).not.toContain(boardId);

    const viewRes = await app.request(
      `/boards/view?boardId=${encodeURIComponent(boardId)}`,
      { headers: userHeaders },
    );
    expect(viewRes.status).toBe(403);

    const docRes = await app.request(
      `/boards/doc?boardId=${encodeURIComponent(boardId)}&relFile=notes.md`,
      { headers: userHeaders },
    );
    expect(docRes.status).toBe(403);
    expect(await docRes.text()).not.toContain(MARKER);

    const dispatchRes = await app.request("/boards/dispatch", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({ boardId, cardId: firstCardId }),
    });
    expect(dispatchRes.status).toBe(403);
  });

  test("non-admin receives HTTP 403 on host-filesystem sources (create, patch, scan)", async () => {
    scanCalls = [];

    const createRepoRes = await app.request("/sources", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        kind: "repository",
        label: "Host Repo",
        config: { path: hostRoot },
      }),
    });
    expect(createRepoRes.status).toBe(403);

    const createLocalDocRes = await app.request("/sources", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        kind: "documents",
        label: "Host Docs",
        config: { mode: "files", path: hostRoot },
      }),
    });
    expect(createLocalDocRes.status).toBe(403);

    const createPathOnlyDocRes = await app.request("/sources", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        kind: "documents",
        label: "Host Docs Path Only",
        config: { path: hostRoot },
      }),
    });
    expect(createPathOnlyDocRes.status).toBe(403);

    // Patching an existing legacy host source is rejected even if body omits kind/config.
    const patchLegacyRepoRes = await app.request("/sources/legacy_repo_src", {
      method: "PATCH",
      headers: userHeaders,
      body: JSON.stringify({ label: "Renamed Repo" }),
    });
    expect(patchLegacyRepoRes.status).toBe(403);

    const patchLegacyDocRes = await app.request(
      "/sources/legacy_doc_files_src",
      {
        method: "PATCH",
        headers: userHeaders,
        body: JSON.stringify({ enabled: false }),
      },
    );
    expect(patchLegacyDocRes.status).toBe(403);

    // Switching a non-host source into a host-filesystem source is rejected.
    const escalatePagesRes = await app.request("/sources/user_pages_src", {
      method: "PATCH",
      headers: userHeaders,
      body: JSON.stringify({ config: { mode: "files", path: hostRoot } }),
    });
    expect(escalatePagesRes.status).toBe(403);

    const escalateGithubRes = await app.request("/sources/user_github_src", {
      method: "PATCH",
      headers: userHeaders,
      body: JSON.stringify({ kind: "repository", config: { path: hostRoot } }),
    });
    expect(escalateGithubRes.status).toBe(403);

    // Manual scans of existing host sources are rejected with 403.
    const scanRepoRes = await app.request("/sources/legacy_repo_src/scan", {
      method: "POST",
      headers: userHeaders,
    });
    expect(scanRepoRes.status).toBe(403);

    const scanDocRes = await app.request("/sources/legacy_doc_files_src/scan", {
      method: "POST",
      headers: userHeaders,
    });
    expect(scanDocRes.status).toBe(403);
    expect(scanCalls).toEqual([]);
  });

  test("non-admin retains access to non-host sources (GitHub and ChisaBot pages)", async () => {
    const createGithubRes = await app.request("/sources", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        kind: "github",
        label: "My Repo",
        config: { repo: "ChisaAlter/ChisaBot" },
      }),
    });
    expect(createGithubRes.status).toBe(201);

    const createPagesRes = await app.request("/sources", {
      method: "POST",
      headers: userHeaders,
      body: JSON.stringify({
        kind: "documents",
        label: "My Pages",
        config: { mode: "pages" },
      }),
    });
    expect(createPagesRes.status).toBe(201);

    const patchPagesRes = await app.request("/sources/user_pages_src", {
      method: "PATCH",
      headers: userHeaders,
      body: JSON.stringify({ label: "Updated Personal Pages" }),
    });
    expect(patchPagesRes.status).toBe(200);

    const scanPagesRes = await app.request("/sources/user_pages_src/scan", {
      method: "POST",
      headers: userHeaders,
    });
    expect(scanPagesRes.status).toBe(200);
  });

  test("admin retains full access to roots, boards, board docs, dispatch, and local sources", async () => {
    const rootsRes = await app.request("/roots", { headers: adminHeaders });
    expect(rootsRes.status).toBe(200);
    expect(await rootsRes.json()).toEqual({ roots: [hostRoot] });

    const docRes = await app.request(
      `/boards/doc?boardId=${encodeURIComponent(boardId)}&relFile=notes.md`,
      { headers: adminHeaders },
    );
    expect(docRes.status).toBe(200);
    const docBody = (await docRes.json()) as { doc: { content: string } };
    expect(docBody.doc.content).toContain(MARKER);

    const dispatchRes = await app.request("/boards/dispatch", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({ boardId, cardId: firstCardId }),
    });
    expect(dispatchRes.status).toBe(201);

    const createRepoRes = await app.request("/sources", {
      method: "POST",
      headers: adminHeaders,
      body: JSON.stringify({
        kind: "repository",
        label: "Admin Host Repo",
        config: { path: hostRoot },
      }),
    });
    expect(createRepoRes.status).toBe(201);
    const createdRepo = (await createRepoRes.json()) as {
      source: { id: string };
    };

    const scanAdminRepoRes = await app.request(
      `/sources/${createdRepo.source.id}/scan`,
      {
        method: "POST",
        headers: adminHeaders,
      },
    );
    expect(scanAdminRepoRes.status).toBe(200);
  });
});
