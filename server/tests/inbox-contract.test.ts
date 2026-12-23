import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  inboxItemSchema,
  inboxStateSchema,
  inboxStateViewSchema,
  patchInboxResponseSchema,
} from "../../shared/inbox";
import { createPgliteDatabase } from "../src/db/pglite-client";
import { ThreadInbox } from "../src/thread-inbox";

const OWNER_ID = "user-inbox-contract";
const THREAD_ID = "thread-inbox-contract";

describe("shared inbox contract", () => {
  let handle: Awaited<ReturnType<typeof createPgliteDatabase>>;
  let inbox: ThreadInbox;

  beforeAll(async () => {
    handle = await createPgliteDatabase("pglite://memory");
    inbox = new ThreadInbox(handle.db);
    await inbox.ensure();
  });

  afterAll(async () => {
    await handle.close();
  });

  test("real server inbox item and GET /inbox response satisfy the shared schema", async () => {
    await inbox.enqueue({
      threadId: THREAD_ID,
      ownerUserId: OWNER_ID,
      message: { id: "msg-contract-1", role: "user", content: "契约测试" },
      deliveryMode: "queue",
      routeStrategy: "demote_current_to_background",
      demotedWorkerId: "worker-1",
      overrideEligible: true,
      overrideAction: "stop_demoted_worker",
      overrideExpiresAt: 1_900_000_000_000,
      safeBoundaryRequired: true,
      workerTitle: "后台任务",
    });
    const item = await inbox.get(THREAD_ID, "msg-contract-1");
    if (!item) throw new Error("expected inbox item");
    expect(() => inboxItemSchema.parse(item)).not.toThrow();
    expect(item.threadId).toBe(THREAD_ID);
    expect(item.createdAt).toBeTruthy();
    expect(item.overrideEligible).toBe(true);

    const response = {
      running: false,
      activeRunId: null,
      activePhase: "boundary",
      paused: false,
      heldReason: null,
      items: [
        {
          ...item,
          triage: {
            status: "parallel",
            confidence: 0.8,
            overrideEligible: true,
            overrideAction: "stop_demoted_worker",
            overrideExpiresAt: 1_900_000_000_000,
            safeBoundaryRequired: true,
            workerTitle: "后台任务",
            workerId: "worker-1",
            demotedWorkerId: "worker-1",
            messageId: item.id,
          },
        },
      ],
    };
    expect(() => inboxStateSchema.parse(response)).not.toThrow();
    expect(() => inboxStateViewSchema.parse(response)).not.toThrow();
  });

  test("shared schemas reject drifted status/kind and accept real PATCH responses", () => {
    const base = {
      id: "m-1",
      kind: "message",
      status: "queued",
      message: { content: "hi" },
    };
    expect(() => inboxStateViewSchema.parse({ running: true, items: [base] })).not.toThrow();
    expect(() =>
      inboxStateViewSchema.parse({
        running: true,
        items: [{ ...base, status: "unknown-status" }],
      }),
    ).toThrow();
    expect(() =>
      inboxStateViewSchema.parse({
        running: true,
        items: [{ ...base, kind: "unknown-kind" }],
      }),
    ).toThrow();
    expect(() =>
      patchInboxResponseSchema.parse({
        ok: true,
        item: { ...base, deliveryMode: "queue", queueOrder: 1 },
      }),
    ).not.toThrow();
  });
});
