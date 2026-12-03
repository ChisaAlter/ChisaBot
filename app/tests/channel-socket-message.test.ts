import { describe, expect, test } from "bun:test";
import {
  isAccountSignal,
  isChannelSocketMessage,
  isResync,
  parseChannelSocketMessage,
} from "../src/lib/channels/use-channel-events";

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

    // 混合布尔字段（confirmationsChanged: true, workersChanged: false）可解析，
    // 且消费端仅对 === true 字段执行失效，不误伤 false 字段。
    const mixed = parseChannelSocketMessage(
      '{"confirmationsChanged":true,"workersChanged":false}',
    );
    expect(mixed).toEqual({
      confirmationsChanged: true,
      workersChanged: false,
    });
  });
});
