import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import {
  isAccountSignal,
  isChannelSocketMessage,
  isResync,
  parseChannelSocketMessage,
} from "../src/lib/channels/use-channel-events";
import {
  confirmKeys,
  invalidateConfirmationRequests,
} from "../src/lib/confirmations";

const activity = {
  channelId: "a",
  lastMessage: "Said something.",
  lastMessageAt: "2024-04-01T00:00:00.000Z",
  lastMessageAgentId: null,
};

describe("isResync", () => {
  test("matches a resync event", () => {
    expect(isResync({ resync: true })).toBe(true);
  });

  test("rejects an activity event", () => {
    expect(isResync(activity)).toBe(false);
  });

  for (const value of [null, undefined, 5, "x", [], {}, { resync: false }]) {
    test(`does not throw for ${String(JSON.stringify(value))}`, () => {
      expect(isResync(value)).toBe(false);
    });
  }
});

describe("isChannelSocketMessage", () => {
  test.each([{ resync: true }, activity, { channelId: "a" }])(
    "accepts %p",
    (value) => {
      expect(isChannelSocketMessage(value)).toBe(true);
    },
  );

  for (const value of [null, undefined, 5, "x", [], [activity]]) {
    test(`rejects ${String(JSON.stringify(value))}`, () => {
      expect(isChannelSocketMessage(value)).toBe(false);
    });
  }
});

describe("parseChannelSocketMessage", () => {
  test("parses a resync event", () => {
    expect(parseChannelSocketMessage('{"resync":true}')).toEqual({
      resync: true,
    });
  });

  test("parses an activity event", () => {
    expect(parseChannelSocketMessage(JSON.stringify(activity))).toEqual(
      activity,
    );
  });

  for (const raw of ["null", "5", '"x"', "[1]", ""]) {
    test(`drops JSON payload ${raw}`, () => {
      expect(parseChannelSocketMessage(raw)).toBeNull();
    });
  }

  test("drops unparseable text", () => {
    expect(parseChannelSocketMessage("not json {")).toBeNull();
  });

  test("drops an activity event with no channel id", () => {
    expect(
      parseChannelSocketMessage(JSON.stringify({ lastMessage: "hi" })),
    ).toBeNull();
  });

  for (const data of [null, undefined, 5, {}, []]) {
    test(`drops non-string frame ${String(JSON.stringify(data))}`, () => {
      expect(parseChannelSocketMessage(data)).toBeNull();
    });
  }

  test("parses account signals without requiring channelId", () => {
    expect(isAccountSignal({ confirmationsChanged: true })).toBe(true);
    expect(isAccountSignal({ workersChanged: true })).toBe(true);
    expect(isAccountSignal({ confirmationsChanged: false })).toBe(false);
    expect(isAccountSignal(activity)).toBe(false);

    expect(parseChannelSocketMessage('{"confirmationsChanged":true}')).toEqual({
      confirmationsChanged: true,
    });
    expect(parseChannelSocketMessage('{"workersChanged":true}')).toEqual({
      workersChanged: true,
    });
    expect(
      parseChannelSocketMessage('{"confirmationsChanged":false}'),
    ).toBeNull();

    const mixed = parseChannelSocketMessage(
      '{"confirmationsChanged":true,"workersChanged":false}',
    );
    expect(mixed).toEqual({
      confirmationsChanged: true,
    });
  });

  test("invalidateConfirmationRequests invalidates request caches while keeping prefs fresh", () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(confirmKeys.pages, { pages: [] });
    queryClient.setQueryData(confirmKeys.recent, { requests: [] });
    queryClient.setQueryData(confirmKeys.thread("t1"), { requests: [] });
    queryClient.setQueryData(confirmKeys.prefs, { prefs: [], rules: [] });

    invalidateConfirmationRequests(queryClient);

    expect(queryClient.getQueryState(confirmKeys.pages)?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(confirmKeys.recent)?.isInvalidated).toBe(
      true,
    );
    expect(
      queryClient.getQueryState(confirmKeys.thread("t1"))?.isInvalidated,
    ).toBe(true);
    expect(queryClient.getQueryState(confirmKeys.prefs)?.isInvalidated).toBe(
      false,
    );
    queryClient.clear();
  });
});
