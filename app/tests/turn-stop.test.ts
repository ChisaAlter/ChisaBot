import { afterEach, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import { useStopRequest } from "../src/lib/conversations/held-supplements";
import { useStoppedTurns } from "../src/lib/conversations/turn-compaction";
import { TurnIdentity } from "../src/lib/conversations/turn-stop";

const original = globalThis.fetch;
afterEach(() => { globalThis.fetch = original; });

test("a stop receipt updates the transcript before history, and a retry clears it", async () => {
  const history = Promise.withResolvers<Response>();
  globalThis.fetch = (async (input) => {
    if (String(input).endsWith("/stopped")) return history.promise;
    return Response.json({ running: true, items: [] });
  }) as typeof fetch;
  const view = renderHook(() => ({
    request: useStopRequest("receipt"),
    turns: useStoppedTurns("receipt"),
  }));
  try {
    const handle = {
      current: () => true,
      send: async () => ({ stopped: true }),
      detach() {},
    };
    const { result } = view;
    await act(async () => {
      result.current.request.send(handle, () => result.current.turns.mark("u", true));
    });
    expect(result.current.turns.ids.has("u")).toBe(true);
    await act(async () => {
      history.resolve(Response.json({ userMessageIds: [] }));
    });
    expect(result.current.turns.ids.has("u")).toBe(true);
    act(() => result.current.turns.mark("u", false));
    expect(result.current.turns.ids.has("u")).toBe(false);
    await act(async () => {
      result.current.request.send(
        { ...handle, send: async () => ({ stopped: false }) },
        () => result.current.turns.mark("u", true),
      );
    });
    expect(result.current.turns.ids.has("u")).toBe(false);
  } finally {
    view.unmount();
  }
});

test("a late response and retry keep their click target and never detach the next observer", async () => {
  const turn = new TurnIdentity("cmd");
  turn.observe("a");
  let detached = 0;
  const handle = turn.capture("thread", () => true, () => detached++);
  if (!handle) throw new Error("Expected a run-bound stop handle");
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return Response.json({ stopped: false });
  }) as typeof fetch;
  const pending = handle.send();
  turn.observe("b");
  await pending;
  handle.detach();
  await handle.send();
  expect(detached).toBe(0);
  expect(bodies).toEqual([{ runId: "a" }, { runId: "a" }]);
});

test("pre-admission stop waits for the receipt and never falls back to a bare thread", async () => {
  const turn = new TurnIdentity("cmd");
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return bodies.length === 1 ? new Response(null, { status: 409 }) : Response.json({ stopped: true });
  }) as typeof fetch;
  const handle = turn.capture("thread", () => true, () => {});
  if (!handle) throw new Error("Expected a pre-admission stop handle");
  const pending = handle.send();
  turn.observe("accepted");
  expect(await pending).toEqual({ stopped: true });
  expect(bodies).toEqual([{ commandId: "cmd" }, { commandId: "cmd" }]);
  expect(new TurnIdentity().capture("other", () => true, () => {})).toBeNull();
});
