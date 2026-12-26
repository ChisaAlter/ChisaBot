import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import fc from "fast-check";
import {
  createPgliteDatabase,
  type PgliteDatabaseHandle,
} from "../src/db/pglite-client";
import {
  createImDelivery,
  type ImDeliveryState,
  type ImOutboxRecord,
} from "../src/im/delivery";
import type { ImInbound } from "../src/im/types";
import { ImWindowExpiredError } from "../src/im/window-expiry";

let handle: PgliteDatabaseHandle;

function makeInbound(overrides: Partial<ImInbound> = {}): ImInbound {
  return {
    messageId: "in-1",
    chatType: "private",
    chatId: "chat-1",
    userId: "user-1",
    text: "hello",
    mentioned: true,
    reply: { msgId: "in-1" },
    ...overrides,
  };
}

function makeOutboxInput(
  id: string,
  overrides: Partial<Omit<ImOutboxRecord, "state" | "receipt" | "error">> = {},
): Omit<ImOutboxRecord, "state" | "receipt" | "error"> {
  return {
    id,
    connection_id: "conn-1",
    owner_user_id: "owner-1",
    agent_id: "agent-1",
    thread_id: "thread-1",
    inbound: makeInbound(),
    text: "reply text",
    chunks: ["reply text"],
    files: [],
    ...overrides,
  };
}

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory");
  const delivery = createImDelivery(handle.db);
  await delivery.ensure();
});

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await handle.db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_im_outbox");
  await handle.db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM chisabot_im_inbox");
});

describe("createImDelivery (PGlite)", () => {
  test("stage inserts queued outbox row, marks inbox staged, and ignores duplicate stage", async () => {
    const delivery = createImDelivery(handle.db);
    await delivery.accept({
      id: "inbox-1",
      connection_id: "conn-1",
      owner_user_id: "owner-1",
      agent_id: "agent-1",
      thread_id: "thread-1",
      inbound: makeInbound(),
    });

    expect((await delivery.inbox("inbox-1"))?.state).toBe("pending");
    expect(await delivery.pending(["conn-1"])).toHaveLength(1);

    await delivery.stage(makeOutboxInput("out-1"), "inbox-1");
    await delivery.stage(
      makeOutboxInput("out-1", { text: "different text" }),
      "inbox-1",
    );

    expect((await delivery.inbox("inbox-1"))?.state).toBe("staged");
    expect(await delivery.pending(["conn-1"])).toHaveLength(0);

    const row = await delivery.get("out-1");
    expect(row?.state).toBe("queued");
    expect(row?.text).toBe("reply text");
    expect(row?.receipt).toBeNull();
    expect(row?.window_expired_at).toBeNull();
  });

  test("recordSent inserts sent row, upgrades non-sent row, preserves already-sent row, and stages inbox", async () => {
    const delivery = createImDelivery(handle.db);
    await delivery.accept({
      id: "inbox-rs",
      connection_id: "conn-1",
      owner_user_id: "owner-1",
      agent_id: "agent-1",
      thread_id: "thread-1",
      inbound: makeInbound(),
    });

    await delivery.recordSent(
      makeOutboxInput("out-rs-1"),
      { messageIds: ["m-1"] },
      "inbox-rs",
    );
    expect((await delivery.inbox("inbox-rs"))?.state).toBe("staged");
    const first = await delivery.get("out-rs-1");
    expect(first?.state).toBe("sent");
    expect(first?.receipt).toEqual({ messageIds: ["m-1"] });

    // Already-sent row must not be overwritten by a second recordSent call.
    await delivery.recordSent(makeOutboxInput("out-rs-1", { text: "new" }), {
      messageIds: ["m-2"],
    });
    const preserved = await delivery.get("out-rs-1");
    expect(preserved?.text).toBe("reply text");
    expect(preserved?.receipt).toEqual({ messageIds: ["m-1"] });

    // A queued row IS updated to sent by recordSent.
    await delivery.stage(makeOutboxInput("out-rs-2"));
    await delivery.recordSent(
      makeOutboxInput("out-rs-2", { text: "final streamed text" }),
      { messageIds: ["m-stream"] },
    );
    const upgraded = await delivery.get("out-rs-2");
    expect(upgraded?.state).toBe("sent");
    expect(upgraded?.text).toBe("final streamed text");
    expect(upgraded?.receipt).toEqual({ messageIds: ["m-stream"] });
  });

  test("queued returns only queued/sending rows for specified connectionIds", async () => {
    const delivery = createImDelivery(handle.db);
    await delivery.stage(makeOutboxInput("q-1", { connection_id: "conn-a" }));
    await delivery.stage(makeOutboxInput("q-2", { connection_id: "conn-a" }));
    await delivery.stage(makeOutboxInput("q-3", { connection_id: "conn-b" }));
    await delivery.recordSent(
      makeOutboxInput("s-1", { connection_id: "conn-a" }),
      { messageIds: ["m-1"] },
    );
    await handle.db.$client.unsafe(
      "UPDATE chisabot_im_outbox SET state='sending' WHERE id='q-2'",
    );

    const rowsA = await delivery.queued(["conn-a"]);
    expect(rowsA.map((r) => r.id).sort()).toEqual(["q-1", "q-2"]);
    const rowsB = await delivery.queued(["conn-b"]);
    expect(rowsB.map((r) => r.id)).toEqual(["q-3"]);
  });

  test("cancelConnection cancels queued rows and stages inbox while preserving in-flight sending and terminal rows", async () => {
    const delivery = createImDelivery(handle.db);
    await delivery.accept({
      id: "in-cancel",
      connection_id: "conn-cancel",
      owner_user_id: "owner-1",
      agent_id: "agent-1",
      thread_id: "thread-1",
      inbound: makeInbound(),
    });
    await delivery.stage(
      makeOutboxInput("out-queued", { connection_id: "conn-cancel" }),
    );
    await delivery.stage(
      makeOutboxInput("out-sending", { connection_id: "conn-cancel" }),
    );
    await handle.db.$client.unsafe(
      "UPDATE chisabot_im_outbox SET state='sending' WHERE id='out-sending'",
    );
    await delivery.stage(
      makeOutboxInput("out-other", { connection_id: "conn-other" }),
    );

    await delivery.cancelConnection("conn-cancel");

    expect((await delivery.inbox("in-cancel"))?.state).toBe("staged");
    expect((await delivery.get("out-queued"))?.state).toBe("cancelled");
    expect((await delivery.get("out-sending"))?.state).toBe("sending");
    expect((await delivery.get("out-other"))?.state).toBe("queued");
  });

  test("settles ImWindowExpiredError as window_expired with window_expired_at, null receipt, and calls onWindowExpired once", async () => {
    const notifications: Array<{ record: ImOutboxRecord; reason: string }> = [];
    const delivery = createImDelivery(handle.db, {
      onWindowExpired: async (record, reason) => {
        notifications.push({ record, reason });
      },
    });
    await delivery.stage(makeOutboxInput("out-exp-1"));

    const state = await delivery.dispatch("out-exp-1", async () => ({
      send: async () => {
        throw new ImWindowExpiredError(
          "45015 response time out of limit",
          "weixin",
          "45015",
        );
      },
    }));

    expect(state).toBe("window_expired");
    const persisted = await delivery.get("out-exp-1");
    expect(persisted?.state).toBe("window_expired");
    expect(persisted?.receipt).toBeNull();
    expect(persisted?.error).toBe("45015 response time out of limit");
    expect(typeof persisted?.window_expired_at).toBe("string");
    expect(persisted?.window_expired_at).not.toBeNull();
    expect(Number.isNaN(Date.parse(persisted?.window_expired_at ?? ""))).toBe(
      false,
    );

    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.reason).toBe("45015 response time out of limit");
    expect(notifications[0]?.record.state).toBe("window_expired");
    expect(notifications[0]?.record.receipt).toBeNull();
    expect(notifications[0]?.record.window_expired_at).toBe(
      persisted?.window_expired_at,
    );

    // Idempotent skip when row is already window_expired
    let targetCalls = 0;
    const secondState = await delivery.dispatch("out-exp-1", async () => {
      targetCalls++;
      return {
        send: async () => ({ messageIds: ["never"] }),
      };
    });
    expect(secondState).toBe("window_expired");
    expect(targetCalls).toBe(0);
    expect(notifications).toHaveLength(1);
    expect((await delivery.get("out-exp-1"))?.window_expired_at).toBe(
      persisted?.window_expired_at,
    );
  });

  test("uses default reason when ImWindowExpiredError has blank message and isolates onWindowExpired errors", async () => {
    let notifyCalls = 0;
    const originalWarn = console.warn;
    const warns: unknown[] = [];
    console.warn = (...args: unknown[]) => {
      warns.push(args);
    };
    try {
      const delivery = createImDelivery(handle.db, {
        onWindowExpired: async () => {
          notifyCalls++;
          throw new Error("notification sink down");
        },
      });
      await delivery.stage(makeOutboxInput("out-exp-iso"));

      const state = await delivery.dispatch("out-exp-iso", async () => ({
        send: async () => {
          throw new ImWindowExpiredError("   ", "feishu");
        },
      }));

      expect(state).toBe("window_expired");
      expect(notifyCalls).toBe(1);
      expect(warns.length).toBeGreaterThanOrEqual(1);

      const persisted = await delivery.get("out-exp-iso");
      expect(persisted?.state).toBe("window_expired");
      expect(persisted?.receipt).toBeNull();
      expect(persisted?.window_expired_at).not.toBeNull();
      expect(persisted?.error).toContain("回复窗口已过期");
    } finally {
      console.warn = originalWarn;
    }
  });

  test("settles generic non-window errors as outcome_unknown and does not invoke onWindowExpired", async () => {
    let notifyCalls = 0;
    const delivery = createImDelivery(handle.db, {
      onWindowExpired: async () => {
        notifyCalls++;
      },
    });
    await delivery.stage(makeOutboxInput("out-generic-err"));

    const state = await delivery.dispatch("out-generic-err", async () => ({
      send: async () => {
        throw new Error("HTTP 502 Bad Gateway");
      },
    }));

    expect(state).toBe("outcome_unknown");
    expect(notifyCalls).toBe(0);
    const persisted = await delivery.get("out-generic-err");
    expect(persisted?.state).toBe("outcome_unknown");
    expect(persisted?.window_expired_at).toBeNull();
    expect(persisted?.error).toBe("HTTP 502 Bad Gateway");
  });

  test("history returns normalized records for owner and connection", async () => {
    const delivery = createImDelivery(handle.db);
    await delivery.stage(
      makeOutboxInput("hist-1", {
        owner_user_id: "owner-h",
        connection_id: "conn-h",
      }),
    );
    await delivery.dispatch("hist-1", async () => ({
      send: async () => {
        throw new ImWindowExpiredError("window_expired", "discord");
      },
    }));

    const rows = await delivery.history("owner-h", "conn-h");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("hist-1");
    expect(rows[0]?.state).toBe("window_expired");
    expect(typeof rows[0]?.window_expired_at).toBe("string");
  });

  test("fast-check property: createImDelivery dispatch sequences preserve window_expired and terminal invariants", async () => {
    type Step =
      | "send_ok"
      | "window_expired"
      | "generic_error"
      | "target_null"
      | "target_cancelled"
      | "crash_sending";

    const stepArb = fc.constantFrom<Step>(
      "send_ok",
      "window_expired",
      "generic_error",
      "target_null",
      "target_cancelled",
      "crash_sending",
    );

    const terminalStates = new Set<ImDeliveryState>([
      "sent",
      "failed",
      "outcome_unknown",
      "cancelled",
      "window_expired",
    ]);

    let seq = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { minLength: 1, maxLength: 8 }),
        async (steps) => {
          const id = `fc-im-${++seq}`;
          let expiredNotifyCount = 0;
          const delivery = createImDelivery(handle.db, {
            onWindowExpired: async () => {
              expiredNotifyCount++;
            },
          });
          await delivery.stage(makeOutboxInput(id));

          let expected: ImDeliveryState = "queued";
          for (const step of steps) {
            if (step === "crash_sending") {
              if (expected === "queued") {
                await handle.db.$client.unsafe(
                  "UPDATE chisabot_im_outbox SET state='sending' WHERE id=$1",
                  [id],
                );
                expected = "sending";
              }
              continue;
            }

            let targetCalled = false;
            const prev = expected;
            const actual = await delivery.dispatch(id, async () => {
              targetCalled = true;
              if (step === "target_null") return null;
              if (step === "target_cancelled") return "cancelled";
              return {
                send: async () => {
                  if (step === "send_ok") return { messageIds: [`m-${id}`] };
                  if (step === "window_expired") {
                    throw new ImWindowExpiredError("45015 expired", "weixin");
                  }
                  throw new Error("transient network failure");
                },
              };
            });

            if (prev === "sending") {
              expect(targetCalled).toBe(false);
              expect(actual).toBe("outcome_unknown");
              expected = "outcome_unknown";
            } else if (terminalStates.has(prev)) {
              expect(targetCalled).toBe(false);
              expect(actual).toBe(prev);
            } else if (step === "target_null") {
              expect(actual).toBe("queued");
              expected = "queued";
            } else if (step === "target_cancelled") {
              expect(actual).toBe("cancelled");
              expected = "cancelled";
            } else if (step === "send_ok") {
              expect(actual).toBe("sent");
              expected = "sent";
            } else if (step === "window_expired") {
              expect(actual).toBe("window_expired");
              expected = "window_expired";
            } else {
              expect(actual).toBe("outcome_unknown");
              expected = "outcome_unknown";
            }

            const row = await delivery.get(id);
            expect(row?.state).toBe(expected);
            if (expected === "window_expired") {
              expect(row?.window_expired_at).not.toBeNull();
              expect(row?.receipt).toBeNull();
              expect(expiredNotifyCount).toBe(1);
            } else {
              expect(expiredNotifyCount).toBe(0);
            }
          }
        },
      ),
      { numRuns: 25 },
    );
  });
});
