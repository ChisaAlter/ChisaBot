import { describe, expect, test } from "bun:test";
import { Hono, type MiddlewareHandler } from "hono";
import type { AppVariables, AuthenticatedActor } from "../src/auth/guards";
import { createRequireUser } from "../src/auth/guards";
import { createWorkerOwnerRoutes } from "../src/workers/routes";
import type { WorkerService, WorkerView } from "../src/workers/service";

function makeWorker(id: string, title: string): WorkerView {
  return {
    id,
    title,
    parentThreadId: `thread-${id}`,
    agentId: "bot-1",
    status: "running",
    step: "正在整理结果",
    plan: [],
    summary: null,
    error: null,
    resultMessageId: null,
    createdAt: "2026-12-03T10:00:00.000Z",
    startedAt: "2026-12-03T10:00:01.000Z",
    finishedAt: null,
  };
}

function buildApp(
  workersByOwner: Record<string, WorkerView[]>,
  actor: AuthenticatedActor | null,
) {
  const listCalls: string[] = [];
  const forbiddenMutationCalls: string[] = [];
  const service = {
    listForOwner: async (actorId: string) => {
      listCalls.push(actorId);
      return workersByOwner[actorId] ?? [];
    },
    get: async (id: string) => {
      forbiddenMutationCalls.push(`get:${id}`);
      return null;
    },
    steer: async () => {
      forbiddenMutationCalls.push("steer");
    },
    cancel: async () => {
      forbiddenMutationCalls.push("cancel");
    },
  } as unknown as WorkerService;

  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> =
    createRequireUser(
      {
        handler: () => new Response(null, { status: 404 }),
        api: {
          getSession: async () =>
            actor
              ? {
                  user: {
                    id: actor.id,
                    email: actor.email,
                    role: actor.role,
                  },
                }
              : null,
        },
      },
      { rolesForUser: async () => [] },
    );

  const root = new Hono();
  root.route("/api/workers", createWorkerOwnerRoutes(service, requireUser));
  return { root, listCalls, forbiddenMutationCalls };
}

describe("GET /api/workers (worker owner routes)", () => {
  test("rejects unauthenticated requests with 401 and never queries workers", async () => {
    const { root, listCalls } = buildApp(
      { "user-a": [makeWorker("w-a", "A 的任务")] },
      null,
    );

    const response = await root.request("http://chisabot.test/api/workers");
    expect(response.status).toBe(401);
    expect(listCalls).toEqual([]);
  });

  test("returns only workers owned by the authenticated actor", async () => {
    const { root, listCalls } = buildApp(
      {
        "user-a": [makeWorker("w-a", "A 的任务")],
        "user-b": [makeWorker("w-b", "B 的隐私任务")],
      },
      { id: "user-a", email: "a@chisabot.test", role: "user" },
    );

    const response = await root.request("http://chisabot.test/api/workers");
    expect(response.status).toBe(200);
    expect(listCalls).toEqual(["user-a"]);
    const body = (await response.json()) as { workers: WorkerView[] };
    expect(body.workers.map((w) => w.id)).toEqual(["w-a"]);
  });

  test("does not expose POST /api/workers mutation or existence oracle endpoint", async () => {
    const { root, listCalls, forbiddenMutationCalls } = buildApp(
      { "user-b": [makeWorker("w-b", "B 的隐私任务")] },
      { id: "user-a", email: "a@chisabot.test", role: "user" },
    );

    const response = await root.request("http://chisabot.test/api/workers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workerId: "w-b", action: "cancel" }),
    });

    expect([404, 405]).toContain(response.status);
    expect(listCalls).toEqual([]);
    expect(forbiddenMutationCalls).toEqual([]);
  });
});
