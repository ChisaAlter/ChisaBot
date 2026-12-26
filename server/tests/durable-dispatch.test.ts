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
  DeliveryOutcomeUnknownError,
  DeliveryRejectedError,
  type DispatchState,
  dispatchDurable,
} from "../src/delivery/durable-dispatch";

type TestRow = {
  id: string;
  state: DispatchState;
  receipt: { messageId: string } | null;
  error: string | null;
};

let handle: PgliteDatabaseHandle;

beforeAll(async () => {
  handle = await createPgliteDatabase("pglite://memory");
  await handle.db.$client.unsafe(`
    CREATE TABLE IF NOT EXISTS test_durable_dispatch (
      id text PRIMARY KEY,
      state text NOT NULL DEFAULT 'queued',
      receipt jsonb,
      error text
    )
  `);
});

afterAll(async () => {
  await handle.close();
});

beforeEach(async () => {
  await handle.db.$client.unsafe("/* whereless write intended: test fixture wiping a private in-memory PGlite table between cases */ DELETE FROM test_durable_dispatch");
});

async function insertRow(
  id: string,
  state: DispatchState = "queued",
  receipt: { messageId: string } | null = null,
  error: string | null = null,
): Promise<void> {
  await handle.db.$client.unsafe(
    "INSERT INTO test_durable_dispatch(id, state, receipt, error) VALUES($1, $2, $3::text::jsonb, $4)",
    [id, state, JSON.stringify(receipt), error],
  );
}

async function getRow(id: string): Promise<TestRow | null> {
  const rows = await handle.db.$client.unsafe<TestRow[]>(
    "SELECT id, state, receipt, error FROM test_durable_dispatch WHERE id=$1",
    [id],
  );
  return rows[0] ?? null;
}

function makeHelpers(id: string) {
  return {
    database: handle.db,
    key: `durable-test:${id}`,
    load: async (reader: Pick<typeof handle.db.$client, "unsafe">) => {
      const rows = await reader.unsafe<TestRow[]>(
        "SELECT id, state, receipt, error FROM test_durable_dispatch WHERE id=$1",
        [id],
      );
      return rows[0] ?? null;
    },
    settle: async (
      reader: Pick<typeof handle.db.$client, "unsafe">,
      state: DispatchState,
      receipt?: { messageId: string },
      error?: string,
    ) => {
      await reader.unsafe(
        "UPDATE test_durable_dispatch SET state=$2, receipt=$3::text::jsonb, error=$4 WHERE id=$1",
        [id, state, JSON.stringify(receipt ?? null), error ?? null],
      );
    },
  };
}

describe("dispatchDurable (PGlite)", () => {
  test("transitions queued -> sending -> sent and persists receipt", async () => {
    await insertRow("row-sent");
    const observedStates: DispatchState[] = [];

    const result = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-sent"),
      settle: async (reader, state, receipt, error) => {
        observedStates.push(state);
        await makeHelpers("row-sent").settle(reader, state, receipt, error);
      },
      target: async () => ({
        send: async () => ({ messageId: "msg-123" }),
      }),
    });

    expect(result).toBe("sent");
    expect(observedStates).toEqual(["sending", "sent"]);
    const row = await getRow("row-sent");
    expect(row).toEqual({
      id: "row-sent",
      state: "sent",
      receipt: { messageId: "msg-123" },
      error: null,
    });
  });

  test("enforces advisory lock mutual exclusion for concurrent callers on the same key", async () => {
    await insertRow("row-concurrent");
    let releaseSend!: () => void;
    const sendBlocked = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    let sendStarted!: () => void;
    const waitSendStarted = new Promise<void>((resolve) => {
      sendStarted = resolve;
    });

    let sendCalls = 0;
    let loadCalls = 0;
    const helpers = makeHelpers("row-concurrent");

    const first = dispatchDurable<TestRow, { messageId: string }>({
      ...helpers,
      load: async (reader) => {
        loadCalls++;
        return helpers.load(reader);
      },
      target: async () => ({
        send: async () => {
          sendCalls++;
          sendStarted();
          await sendBlocked;
          return { messageId: "only-once" };
        },
      }),
    });

    await waitSendStarted;

    // Second caller on the same key must fail to acquire the advisory lock and exit immediately.
    const second = await dispatchDurable<TestRow, { messageId: string }>({
      ...helpers,
      load: async (reader) => {
        loadCalls++;
        return helpers.load(reader);
      },
      target: async () => ({
        send: async () => {
          sendCalls++;
          return { messageId: "duplicate" };
        },
      }),
    });

    expect(second).toBeUndefined();
    expect(sendCalls).toBe(1);
    expect(loadCalls).toBe(1);

    releaseSend();
    expect(await first).toBe("sent");
    expect(sendCalls).toBe(1);

    // After first caller releases the lock, a subsequent caller can acquire it and observe terminal state.
    const third = await dispatchDurable<TestRow, { messageId: string }>({
      ...helpers,
      target: async () => ({
        send: async () => {
          sendCalls++;
          return { messageId: "should-not-run" };
        },
      }),
    });
    expect(third).toBe("sent");
    expect(sendCalls).toBe(1);
  });

  test("recovers a row stuck in sending by transitioning to outcome_unknown without calling target or send", async () => {
    await insertRow("row-stuck", "sending");
    let targetCalls = 0;
    let sendCalls = 0;

    const result = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-stuck"),
      target: async () => {
        targetCalls++;
        return {
          send: async () => {
            sendCalls++;
            return { messageId: "never" };
          },
        };
      },
    });

    expect(result).toBe("outcome_unknown");
    expect(targetCalls).toBe(0);
    expect(sendCalls).toBe(0);
    const row = await getRow("row-stuck");
    expect(row?.state).toBe("outcome_unknown");
    expect(row?.receipt).toBeNull();
    expect(row?.error).toContain("中断");
  });

  test("re-queues retryable DeliveryRejectedError when retryRejected returns true", async () => {
    await insertRow("row-retry-yes");
    let retryHookCalls = 0;

    const result = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-retry-yes"),
      target: async () => ({
        send: async () => {
          throw new DeliveryRejectedError("rate limited", true);
        },
      }),
      retryRejected: async (_record, error) => {
        retryHookCalls++;
        expect(error.retryable).toBe(true);
        return true;
      },
    });

    expect(result).toBe("queued");
    expect(retryHookCalls).toBe(1);
    const row = await getRow("row-retry-yes");
    expect(row?.state).toBe("queued");
    expect(row?.error).toBe("rate limited 已排队稍后重试。");
  });

  test("fails retryable DeliveryRejectedError when retryRejected returns false or is omitted", async () => {
    await insertRow("row-retry-no");
    const resultDenied = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-retry-no"),
      target: async () => ({
        send: async () => {
          throw new DeliveryRejectedError("max attempts reached", true);
        },
      }),
      retryRejected: async () => false,
    });
    expect(resultDenied).toBe("failed");
    expect((await getRow("row-retry-no"))?.state).toBe("failed");

    await insertRow("row-retry-omitted");
    const resultOmitted = await dispatchDurable<TestRow, { messageId: string }>(
      {
        ...makeHelpers("row-retry-omitted"),
        target: async () => ({
          send: async () => {
            throw new DeliveryRejectedError("no retry hook", true);
          },
        }),
      },
    );
    expect(resultOmitted).toBe("failed");
    expect((await getRow("row-retry-omitted"))?.state).toBe("failed");
  });

  test("fails non-retryable DeliveryRejectedError without calling retryRejected", async () => {
    await insertRow("row-non-retryable");
    let retryHookCalls = 0;

    const result = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-non-retryable"),
      target: async () => ({
        send: async () => {
          throw new DeliveryRejectedError("permanent rejection", false);
        },
      }),
      retryRejected: async () => {
        retryHookCalls++;
        return true;
      },
    });

    expect(result).toBe("failed");
    expect(retryHookCalls).toBe(0);
    const row = await getRow("row-non-retryable");
    expect(row?.state).toBe("failed");
    expect(row?.error).toBe("permanent rejection");
  });

  test("settles unknown errors and DeliveryOutcomeUnknownError as outcome_unknown", async () => {
    await insertRow("row-unknown-err");
    const res1 = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-unknown-err"),
      target: async () => ({
        send: async () => {
          throw new DeliveryOutcomeUnknownError("socket closed mid-flight");
        },
      }),
    });
    expect(res1).toBe("outcome_unknown");
    expect((await getRow("row-unknown-err"))?.error).toBe(
      "socket closed mid-flight",
    );

    await insertRow("row-non-error");
    const res2 = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-non-error"),
      target: async () => ({
        send: async () => {
          throw "unexpected string rejection";
        },
      }),
    });
    expect(res2).toBe("outcome_unknown");
    expect((await getRow("row-non-error"))?.error).toBe("发送结果无法确认。");
  });

  test("handles cancelled target, null target, and missing record", async () => {
    await insertRow("row-cancelled");
    const cancelledRes = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-cancelled"),
      target: async () => "cancelled",
    });
    expect(cancelledRes).toBe("cancelled");
    expect((await getRow("row-cancelled"))?.state).toBe("cancelled");

    await insertRow("row-deferred");
    let settleCalled = false;
    const deferredRes = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-deferred"),
      settle: async (reader, state, receipt, error) => {
        settleCalled = true;
        await makeHelpers("row-deferred").settle(reader, state, receipt, error);
      },
      target: async () => null,
    });
    expect(deferredRes).toBe("queued");
    expect(settleCalled).toBe(false);
    expect((await getRow("row-deferred"))?.state).toBe("queued");

    const missingRes = await dispatchDurable<TestRow, { messageId: string }>({
      ...makeHelpers("row-missing"),
      target: async () => {
        throw new Error("should not call target");
      },
    });
    expect(missingRes).toBeUndefined();
  });

  test("is idempotent for all terminal states without calling target or settle", async () => {
    const terminalStates: DispatchState[] = [
      "sent",
      "failed",
      "outcome_unknown",
      "cancelled",
    ];
    for (const terminal of terminalStates) {
      const id = `row-terminal-${terminal}`;
      await insertRow(
        id,
        terminal,
        terminal === "sent" ? { messageId: "m1" } : null,
      );
      let targetCalls = 0;
      let settleCalls = 0;

      const result = await dispatchDurable<TestRow, { messageId: string }>({
        ...makeHelpers(id),
        settle: async () => {
          settleCalls++;
        },
        target: async () => {
          targetCalls++;
          return { send: async () => ({ messageId: "m2" }) };
        },
      });

      expect(result).toBe(terminal);
      expect(targetCalls).toBe(0);
      expect(settleCalls).toBe(0);
    }
  });

  test("fast-check property: arbitrary dispatch transition sequences preserve terminal idempotency and single-send semantics", async () => {
    type Action =
      | "send_ok"
      | "reject_retry_yes"
      | "reject_retry_no"
      | "reject_fatal"
      | "unknown_error"
      | "target_null"
      | "target_cancelled"
      | "simulate_sending_crash";

    const actionArb = fc.constantFrom<Action>(
      "send_ok",
      "reject_retry_yes",
      "reject_retry_no",
      "reject_fatal",
      "unknown_error",
      "target_null",
      "target_cancelled",
      "simulate_sending_crash",
    );

    const terminalSet = new Set<DispatchState>([
      "sent",
      "failed",
      "outcome_unknown",
      "cancelled",
    ]);

    let runIdx = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(actionArb, { minLength: 1, maxLength: 10 }),
        async (actions) => {
          const id = `fc-durable-${++runIdx}`;
          await insertRow(id, "queued");
          let modelState: DispatchState = "queued";
          let successfulSends = 0;

          for (const action of actions) {
            if (action === "simulate_sending_crash") {
              if (modelState === "queued") {
                await handle.db.$client.unsafe(
                  "UPDATE test_durable_dispatch SET state='sending' WHERE id=$1",
                  [id],
                );
                modelState = "sending";
              }
              continue;
            }

            let sendInvoked = false;
            const prevState = modelState;
            const result = await dispatchDurable<
              TestRow,
              { messageId: string }
            >({
              ...makeHelpers(id),
              target: async () => {
                if (action === "target_null") return null;
                if (action === "target_cancelled") return "cancelled";
                return {
                  send: async () => {
                    sendInvoked = true;
                    if (action === "send_ok") {
                      successfulSends++;
                      return { messageId: `${id}-ok` };
                    }
                    if (action === "reject_retry_yes") {
                      throw new DeliveryRejectedError("retryable", true);
                    }
                    if (action === "reject_retry_no") {
                      throw new DeliveryRejectedError("denied", true);
                    }
                    if (action === "reject_fatal") {
                      throw new DeliveryRejectedError("fatal", false);
                    }
                    throw new Error("network dropped");
                  },
                };
              },
              retryRejected: async () => action === "reject_retry_yes",
            });

            if (prevState === "sending") {
              expect(sendInvoked).toBe(false);
              expect(result).toBe("outcome_unknown");
              modelState = "outcome_unknown";
            } else if (terminalSet.has(prevState)) {
              expect(sendInvoked).toBe(false);
              expect(result).toBe(prevState);
            } else {
              // prevState === "queued"
              if (action === "target_null") {
                expect(sendInvoked).toBe(false);
                expect(result).toBe("queued");
                modelState = "queued";
              } else if (action === "target_cancelled") {
                expect(sendInvoked).toBe(false);
                expect(result).toBe("cancelled");
                modelState = "cancelled";
              } else if (action === "send_ok") {
                expect(sendInvoked).toBe(true);
                expect(result).toBe("sent");
                modelState = "sent";
              } else if (action === "reject_retry_yes") {
                expect(sendInvoked).toBe(true);
                expect(result).toBe("queued");
                modelState = "queued";
              } else if (
                action === "reject_retry_no" ||
                action === "reject_fatal"
              ) {
                expect(sendInvoked).toBe(true);
                expect(result).toBe("failed");
                modelState = "failed";
              } else {
                expect(sendInvoked).toBe(true);
                expect(result).toBe("outcome_unknown");
                modelState = "outcome_unknown";
              }
            }

            const persisted = await getRow(id);
            expect(persisted?.state).toBe(modelState);
            expect(successfulSends).toBeLessThanOrEqual(1);
          }
        },
      ),
      { numRuns: 30 },
    );
  });
});
