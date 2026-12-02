import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { cleanup, render } from "@testing-library/react";
import {
  relativeClockStatus,
  relativeTime,
  resetRelativeClocksForTests,
  useRelativeNow,
} from "@/lib/relative-time";
import { settleReactWork } from "./settle-react-work";

if (typeof document === "undefined") GlobalRegistrator.register();

afterEach(() => {
  cleanup();
  resetRelativeClocksForTests();
});

afterAll(async () => {
  await settleReactWork();
  if (GlobalRegistrator.isRegistered) GlobalRegistrator.unregister();
});

function ClockProbe({ iso, testId }: { iso: string; testId: string }) {
  const now = useRelativeNow();
  return <span data-testid={testId}>{relativeTime(iso, now)}</span>;
}

describe("relativeTime", () => {
  test("过去语义默认将超前/漂移时间夹取到「现在」，绝不显示「N秒钟后 / 1分钟后」", () => {
    const now = Date.parse("2026-12-03T10:00:00.000Z");
    for (const deltaMs of [200, 1_000, 5_000, 59_000, 60_000, 120_000]) {
      const futureIso = new Date(now + deltaMs).toISOString();
      const out = relativeTime(futureIso, now);
      expect(out).toBe("现在");
      expect(out).not.toContain("后");
    }
  });

  test("过去时间正常格式为「前」，亚秒级差值返回「现在」", () => {
    const now = Date.parse("2026-12-03T10:00:00.000Z");
    expect(relativeTime(new Date(now - 300).toISOString(), now)).toBe("现在");
    expect(relativeTime(new Date(now - 30_000).toISOString(), now)).toMatch(
      /^30\s*秒钟前$/,
    );
    expect(relativeTime(new Date(now - 120_000).toISOString(), now)).toMatch(
      /^2\s*分钟前$/,
    );
    expect(relativeTime("not-a-date", now)).toBe("not-a-date");
  });

  test("显式传 allowFuture: true 时保留未来倒计时语义", () => {
    const now = Date.parse("2026-12-03T10:00:00.000Z");
    expect(
      relativeTime(new Date(now + 5_000).toISOString(), now, {
        allowFuture: true,
      }),
    ).toMatch(/^5\s*秒钟后$/);
    expect(
      relativeTime(new Date(now + 65_000).toISOString(), now, {
        allowFuture: true,
      }),
    ).toMatch(/^1\s*分钟后$/);
  });

  test("共享 60s 时钟周期内挂载新消息会同步推进过旧时钟而不新增定时器", () => {
    const originalNow = Date.now;
    let fakeNow = Date.parse("2026-12-03T10:00:00.000Z");
    Date.now = () => fakeNow;
    try {
      const firstIso = new Date(fakeNow - 60_000).toISOString();
      const view = render(<ClockProbe iso={firstIso} testId="first" />);
      expect(view.getByTestId("first").textContent).toMatch(/^1\s*分钟前$/);

      // 共享 60s 定时器尚未到下一次 tick，35s 后才到达新消息。
      fakeNow += 35_000;
      const newArrivedIso = new Date(fakeNow).toISOString();
      const recent15sIso = new Date(fakeNow - 15_000).toISOString();
      view.rerender(
        <>
          <ClockProbe iso={firstIso} testId="first" />
          <ClockProbe iso={newArrivedIso} testId="arrived" />
          <ClockProbe iso={recent15sIso} testId="recent" />
        </>,
      );

      expect(view.getByTestId("arrived").textContent).toBe("现在");
      expect(view.getByTestId("recent").textContent).toMatch(/^15\s*秒钟前$/);
      expect(relativeClockStatus().subscribers).toBe(3);
      expect(relativeClockStatus().running).toBe(true);
    } finally {
      Date.now = originalNow;
    }
  });
});
