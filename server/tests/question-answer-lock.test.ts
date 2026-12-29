import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { MiddlewareHandler } from "hono";
import {
  createApprovalQuestions,
  QUESTION_ANSWER_ERROR_CODES,
} from "../src/approvals/questions";
import { createApprovalRoutes } from "../src/approvals/routes";
import { createApprovalService } from "../src/approvals/service";
import { createApprovalStore } from "../src/approvals/store";
import type { AppVariables } from "../src/auth/guards";
import { ensureAllRuntimeTables } from "../src/db/ensure-runtime-tables";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";

const MIGRATIONS_DIR = join(import.meta.dir, "..", "drizzle");
const OWNER_ID = "user-question-lock";
const BOT_ID = "bot-question-lock";

function questionPayload(input: {
  threadId: string;
  question?: string;
  expiresAt?: string;
}): Record<string, unknown> {
  return {
    actorId: OWNER_ID,
    botId: BOT_ID,
    threadId: input.threadId,
    runId: "seed-run",
    question: input.question ?? "你最喜欢的颜色是什么？",
    mode: "completed_question",
    sourceBotId: BOT_ID,
    ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
  };
}

async function insertQuestion(
  handle: PgliteDatabaseHandle,
  key: string,
  input: { threadId?: string; question?: string; expiresAt?: string } = {},
) {
  await handle.db.$client.unsafe(
    `INSERT INTO work_items (kind, key, payload) VALUES ('person.question', $1, $2::jsonb)`,
    [
      key,
      JSON.stringify(
        questionPayload({
          threadId: input.threadId ?? "th-question-lock",
          question: input.question,
          expiresAt: input.expiresAt,
        }),
      ),
    ],
  );
}

async function clearWorkItems(handle: PgliteDatabaseHandle) {
  await handle.db.$client.unsafe(
    "/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM work_items",
  );
}

async function responseRows(handle: PgliteDatabaseHandle, key: string) {
  return handle.db.$client.unsafe<
    { key: string; payload: { response?: string } }[]
  >(
    "SELECT key, payload FROM work_items WHERE kind='person.response' AND key=$1",
    [key],
  );
}

describe("question answer global lock (PGlite)", () => {
  let handle: PgliteDatabaseHandle;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  });

  afterAll(async () => {
    await handle.close();
  });

  test("claim locks the question globally and release unlocks it", async () => {
    await clearWorkItems(handle);
    const key = "q-claim-release";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});

    const claim = await questions.claim(OWNER_ID, key);
    expect(claim.token.length).toBeGreaterThan(0);
    const [locked] = await questions.list(OWNER_ID);
    expect(locked?.answerState).toBe("submitting");
    expect(locked?.submissionExpiresAt).toBe(claim.expiresAt);

    await expect(questions.claim(OWNER_ID, key)).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });
    await expect(questions.respond(OWNER_ID, key, "蓝色")).rejects.toMatchObject(
      { code: QUESTION_ANSWER_ERROR_CODES.answerInProgress },
    );

    const released = await questions.release(OWNER_ID, key, claim.token);
    expect(released).toEqual({ id: key, released: true });
    const [open] = await questions.list(OWNER_ID);
    expect(open?.answerState).toBe("open");
    expect(open?.submissionExpiresAt).toBeNull();

    const result = await questions.respond(OWNER_ID, key, "蓝色");
    expect(result).toEqual({ id: key, queued: true, threadId: "th-question-lock" });
    expect(await questions.list(OWNER_ID)).toEqual([]);
    expect(await responseRows(handle, key)).toHaveLength(1);
  });

  test("double-click / dual-client concurrent submit accepts only the first answer", async () => {
    await clearWorkItems(handle);
    const key = "q-concurrent";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});

    const settled = await Promise.allSettled([
      questions.respond(OWNER_ID, key, "第一个答案"),
      questions.respond(OWNER_ID, key, "第二个答案"),
    ]);
    const fulfilled = settled.filter((item) => item.status === "fulfilled");
    const rejected = settled.filter((item) => item.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const reason = (rejected[0] as PromiseRejectedResult).reason as {
      code?: string;
    };
    expect(
      reason.code === QUESTION_ANSWER_ERROR_CODES.alreadyAnswered ||
        reason.code === QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    ).toBe(true);

    const rows = await responseRows(handle, key);
    expect(rows).toHaveLength(1);
    const winner = (fulfilled[0] as PromiseFulfilledResult<unknown>).value;
    expect(winner).toMatchObject({ id: key, queued: true });
    expect(["第一个答案", "第二个答案"]).toContain(
      rows[0]?.payload.response ?? "",
    );

    await expect(
      questions.respond(OWNER_ID, key, "第三个答案"),
    ).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.alreadyAnswered,
    });
    expect(await responseRows(handle, key)).toHaveLength(1);
  });

  test("a failed send releases the lock so the person can retry", async () => {
    await clearWorkItems(handle);
    const key = "q-retry";
    await insertQuestion(handle, key);
    let attempts = 0;
    const questions = createApprovalQuestions(handle.db, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("authorisation unavailable");
    });

    await expect(questions.respond(OWNER_ID, key, "第一次")).rejects.toThrow(
      "authorisation unavailable",
    );
    const [open] = await questions.list(OWNER_ID);
    expect(open?.answerState).toBe("open");
    expect(await responseRows(handle, key)).toHaveLength(0);

    const result = await questions.respond(OWNER_ID, key, "第二次");
    expect(result).toEqual({ id: key, queued: true, threadId: "th-question-lock" });
    expect(attempts).toBe(2);
    expect(await responseRows(handle, key)).toHaveLength(1);
  });

  test("a timed-out claim releases the lock for another attempt", async () => {
    await clearWorkItems(handle);
    const key = "q-timeout";
    await insertQuestion(handle, key);
    let now = 1_000_000;
    const questions = createApprovalQuestions(handle.db, async () => {}, {
      now: () => now,
      submissionTtlMs: 5_000,
    });

    const first = await questions.claim(OWNER_ID, key);
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("submitting");
    now += 6_000;
    const [afterTimeout] = await questions.list(OWNER_ID);
    expect(afterTimeout?.answerState).toBe("open");
    expect(afterTimeout?.submissionExpiresAt).toBeNull();

    const second = await questions.claim(OWNER_ID, key);
    expect(second.token).not.toBe(first.token);
    await expect(questions.respond(OWNER_ID, key, "超时后重试")).rejects.toMatchObject(
      { code: QUESTION_ANSWER_ERROR_CODES.answerInProgress },
    );
    await questions.release(OWNER_ID, key, second.token);
    await expect(questions.respond(OWNER_ID, key, "超时后重试")).resolves.toMatchObject({
      id: key,
      queued: true,
    });
  });

  test("an aborted request releases the lock before the answer is committed", async () => {
    await clearWorkItems(handle);
    const key = "q-abort";
    await insertQuestion(handle, key);
    let releaseAuth: () => void = () => {};
    const authGate = new Promise<void>((resolve) => {
      releaseAuth = resolve;
    });
    let authStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      authStarted = resolve;
    });
    const questions = createApprovalQuestions(handle.db, async () => {
      authStarted();
      await authGate;
    });
    const controller = new AbortController();
    const pending = questions.respond(
      OWNER_ID,
      key,
      "断线前的答案",
      undefined,
      controller.signal,
    );
    await started;
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("submitting");
    controller.abort();
    releaseAuth();
    await expect(pending).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.submissionAborted,
    });
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("open");
    expect(await responseRows(handle, key)).toHaveLength(0);

    await expect(questions.respond(OWNER_ID, key, "重试成功")).resolves.toMatchObject({
      id: key,
      queued: true,
    });
  });

  test("in-place claim requires its token to dismiss and refuses a second answer", async () => {
    await clearWorkItems(handle);
    const key = "q-in-place";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});

    const claim = await questions.claim(OWNER_ID, key);
    await expect(questions.dismiss(OWNER_ID, key)).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });
    await expect(
      questions.dismiss(OWNER_ID, key, "wrong-token"),
    ).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });
    expect(await questions.dismiss(OWNER_ID, key, claim.token)).toEqual({
      id: key,
      dismissed: true,
    });
    expect(await questions.list(OWNER_ID)).toEqual([]);
    await expect(questions.claim(OWNER_ID, key)).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.alreadyAnswered,
    });
  });

  test("in-place run marker locks the card and stopping that run unlocks it", async () => {
    await clearWorkItems(handle);
    const key = "q-in-place-run";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});

    await questions.markAnsweredInPlace(OWNER_ID, "th-question-lock", "run-1");
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("submitting");
    await expect(questions.claim(OWNER_ID, key)).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });

    await questions.clearAnsweredForRun(OWNER_ID, "run-1");
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("open");

    await questions.markAnsweredInPlace(OWNER_ID, "th-question-lock", "run-2");
    await questions.dismissAnsweredForRun(OWNER_ID, "run-2");
    expect(await questions.list(OWNER_ID)).toEqual([]);
  });

  test("a stale in-place run marker times out instead of locking the card forever", async () => {
    await clearWorkItems(handle);
    const key = "q-in-place-timeout";
    await insertQuestion(handle, key);
    let now = 2_000_000;
    const questions = createApprovalQuestions(handle.db, async () => {}, {
      now: () => now,
      inPlaceLockTtlMs: 5_000,
    });

    await questions.markAnsweredInPlace(OWNER_ID, "th-question-lock", "run-stale");
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("submitting");
    now += 6_000;
    expect((await questions.list(OWNER_ID))[0]?.answerState).toBe("open");
    await expect(questions.claim(OWNER_ID, key)).resolves.toMatchObject({
      id: key,
    });
  });

  test("expired questions refuse with an explicit code", async () => {
    await clearWorkItems(handle);
    const key = "q-expired";
    await insertQuestion(handle, key, {
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    });
    const questions = createApprovalQuestions(handle.db, async () => {});
    await expect(questions.claim(OWNER_ID, key)).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.expired,
    });
    await expect(questions.respond(OWNER_ID, key, "迟到")).rejects.toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.expired,
    });
  });
});

describe("question answer lock routes (PGlite)", () => {
  let handle: PgliteDatabaseHandle;
  const requireUser: MiddlewareHandler<{ Variables: AppVariables }> = async (
    context,
    next,
  ) => {
    context.set("actor", {
      id: OWNER_ID,
      email: "question-lock@example.com",
      name: "Question Lock",
      role: "user",
    });
    await next();
  };

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory", {
      migrationsDir: MIGRATIONS_DIR,
    });
    await ensureAllRuntimeTables(handle.db.$client);
  });

  afterAll(async () => {
    await handle.close();
  });

  test("duplicate respond returns 409 with an explicit code and never overwrites the first answer", async () => {
    await clearWorkItems(handle);
    const key = "q-route-duplicate";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});
    const service = createApprovalService(
      createApprovalStore(handle.db),
      questions,
    );
    const routes = createApprovalRoutes(service, requireUser);

    const first = await routes.request(`/questions/${key}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: "第一个答案" }),
    });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ id: key, queued: true });

    const second = await routes.request(`/questions/${key}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: "第二个答案" }),
    });
    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.alreadyAnswered,
    });
    const rows = await responseRows(handle, key);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload.response).toBe("第一个答案");
  });

  test("claim, release and token-guarded dismiss endpoints expose the shared lock", async () => {
    await clearWorkItems(handle);
    const key = "q-route-claim";
    await insertQuestion(handle, key);
    const questions = createApprovalQuestions(handle.db, async () => {});
    const service = createApprovalService(
      createApprovalStore(handle.db),
      questions,
    );
    const routes = createApprovalRoutes(service, requireUser);

    const claimResponse = await routes.request(`/questions/${key}/submission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(claimResponse.status).toBe(200);
    const claim = (await claimResponse.json()) as {
      id: string;
      token: string;
      expiresAt: string;
    };
    expect(claim.id).toBe(key);
    expect(claim.token.length).toBeGreaterThan(0);

    const inbox = await routes.request("/", { method: "GET" });
    expect(inbox.status).toBe(200);
    const inboxBody = (await inbox.json()) as {
      questions: { id: string; answerState: string }[];
    };
    expect(inboxBody.questions).toMatchObject([
      { id: key, answerState: "submitting" },
    ]);

    const blocked = await routes.request(`/questions/${key}/respond`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response: "抢答" }),
    });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });

    const wrongDismiss = await routes.request(`/questions/${key}/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    expect(wrongDismiss.status).toBe(409);
    expect(await wrongDismiss.json()).toMatchObject({
      code: QUESTION_ANSWER_ERROR_CODES.answerInProgress,
    });

    const release = await routes.request(
      `/questions/${key}/submission/release`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: claim.token }),
      },
    );
    expect(release.status).toBe(200);
    expect(await release.json()).toEqual({ id: key, released: true });

    const reclaim = await routes.request(`/questions/${key}/submission`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    const secondClaim = (await reclaim.json()) as { token: string };
    const dismiss = await routes.request(`/questions/${key}/dismiss`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: secondClaim.token }),
    });
    expect(dismiss.status).toBe(200);
    expect(await dismiss.json()).toEqual({ id: key, dismissed: true });

    const after = await routes.request("/", { method: "GET" });
    expect(((await after.json()) as { questions: unknown[] }).questions).toEqual(
      [],
    );
  });
});
