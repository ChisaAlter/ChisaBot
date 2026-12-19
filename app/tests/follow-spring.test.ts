import { afterEach, describe, expect, test } from "bun:test";
import {
  followSpring,
  isFollowSpringReducedMotion,
  roundFollowDevicePx,
  SPRING_DEFAULT_MAX_SPEED,
  SPRING_MAX_LEAD_PX,
  SPRING_SETTLE_EPSILON_PX,
  SPRING_SETTLE_GRACE_MS,
  snapFollowSpring,
  stepFollowSpring,
} from "@/lib/chat/follow-spring";

const originalWindow = globalThis.window;
const originalDocument = globalThis.document;

afterEach(() => {
  globalThis.window = originalWindow;
  globalThis.document = originalDocument;
});

describe("follow-spring", () => {
  test("clamps lead offset to SPRING_MAX_LEAD_PX and converges monotonically without overshoot", () => {
    let spring = followSpring();
    let offset = 0;

    // Large bursty growth clamps cleanly to +SPRING_MAX_LEAD_PX.
    const burst = stepFollowSpring(spring, offset, 200, 1, 2);
    expect(burst.offset).toBeLessThanOrEqual(SPRING_MAX_LEAD_PX);
    expect(burst.offset).toBeGreaterThan(0);
    spring = burst.spring;
    offset = burst.offset;

    let prev = offset;
    for (let frame = 0; frame < 120; frame += 1) {
      const next = stepFollowSpring(spring, offset, 0, 1, 1);
      expect(next.offset).toBeGreaterThanOrEqual(0);
      expect(next.offset).toBeLessThanOrEqual(prev);
      prev = next.offset;
      spring = next.spring;
      offset = next.offset;
      if (offset === 0) break;
    }

    expect(offset).toBe(0);
  });

  test("converges monotonically across repeated bursty 16–200px steps without overshoot", () => {
    const bursts = [16, 48, 200, 24, 96, 18];
    let spring = followSpring();
    let offset = 0;

    for (const grew of bursts) {
      const injected = stepFollowSpring(spring, offset, grew, 0, 2);
      expect(injected.offset).toBeGreaterThanOrEqual(0);
      expect(injected.offset).toBeLessThanOrEqual(SPRING_MAX_LEAD_PX);
      spring = injected.spring;
      offset = injected.offset;

      let prev = offset;
      for (let i = 0; i < 4; i += 1) {
        const next = stepFollowSpring(spring, offset, 0, 1, 1);
        expect(next.offset).toBeGreaterThanOrEqual(0);
        expect(next.offset).toBeLessThanOrEqual(prev);
        prev = next.offset;
        spring = next.spring;
        offset = next.offset;
      }
    }

    let prev = offset;
    for (let i = 0; i < 120 && offset > 0; i += 1) {
      const next = stepFollowSpring(spring, offset, 0, 1, 1);
      expect(next.offset).toBeGreaterThanOrEqual(0);
      expect(next.offset).toBeLessThanOrEqual(prev);
      prev = next.offset;
      spring = next.spring;
      offset = next.offset;
    }
    expect(offset).toBe(0);
  });

  test("tracks EMA growth velocity across successive streaming samples", () => {
    const s0 = followSpring();
    // First growth initializes velocity to grew / sampleFrames = 12 / 2 = 6.
    const r1 = stepFollowSpring(s0, 0, 12, 0, 2);
    expect(r1.spring.velocity).toBeCloseTo(6, 5);
    expect(r1.spring.graceMs).toBe(SPRING_SETTLE_GRACE_MS);

    // Second growth blends EMA toward 20 / 2 = 10 -> 0.75 * 6 + 0.25 * 10 = 7.
    const r2 = stepFollowSpring(r1.spring, r1.offset, 20, 0, 2);
    expect(r2.spring.velocity).toBeCloseTo(7, 5);
    expect(r2.spring.graceMs).toBe(SPRING_SETTLE_GRACE_MS);
  });

  test("clamps per-frame catch-up speed to maxSpeed", () => {
    const start = followSpring();
    const res = stepFollowSpring(start, 0, 32, 1, 1, 4);
    expect(res.offset).toBeCloseTo(28, 5);

    const defaultRes = stepFollowSpring(
      start,
      0,
      32,
      1,
      1,
      SPRING_DEFAULT_MAX_SPEED,
    );
    expect(32 - defaultRes.offset).toBeLessThanOrEqual(
      SPRING_DEFAULT_MAX_SPEED + 1e-6,
    );
  });

  test("eases negative shrink/fold offsets exponentially back toward zero without crossing zero", () => {
    let spring = followSpring();
    const shrink = stepFollowSpring(spring, 0, -64, 0, 2);
    expect(shrink.offset).toBe(-SPRING_MAX_LEAD_PX);
    expect(shrink.spring.shrinkMode).toBe(true);
    spring = shrink.spring;
    let offset = shrink.offset;

    const deltas: number[] = [];
    for (let i = 0; i < 60 && offset < 0; i += 1) {
      const next = stepFollowSpring(spring, offset, 0, 1, 1);
      expect(next.offset).toBeLessThanOrEqual(0);
      expect(next.offset).toBeGreaterThanOrEqual(offset);
      deltas.push(next.offset - offset);
      spring = next.spring;
      offset = next.offset;
    }
    expect(offset).toBe(0);
    expect(spring.shrinkMode).toBe(false);
    // Exponential ease-out: initial step is strictly larger than later steps.
    expect((deltas[0] ?? 0) > (deltas[3] ?? 0)).toBe(true);
  });

  test("retains velocity during SPRING_SETTLE_GRACE_MS and clears it after grace expires", () => {
    let spring = followSpring();
    const seeded = stepFollowSpring(spring, 0, 16, 0, 2);
    spring = seeded.spring;
    const warmVelocity = spring.velocity;
    expect(warmVelocity).toBeCloseTo(8, 5);

    // Advance 18 frames (~300ms < 500ms): grace window remains warm.
    const withinGrace = stepFollowSpring(spring, 0, 0, 18, 18);
    expect(withinGrace.spring.graceMs).toBeGreaterThan(0);
    expect(withinGrace.spring.velocity).toBeCloseTo(warmVelocity, 5);

    // Advance another 18 frames (~600ms total > 500ms): grace expires and velocity clears.
    const afterGrace = stepFollowSpring(withinGrace.spring, 0, 0, 18, 18);
    expect(afterGrace.spring.graceMs).toBe(0);
    expect(afterGrace.spring.velocity).toBe(0);
    expect(afterGrace.settled).toBe(true);
  });

  test("snapFollowSpring returns immediate zero offset and settled state", () => {
    const snapped = snapFollowSpring();
    expect(snapped.offset).toBe(0);
    expect(snapped.delta).toBe(0);
    expect(snapped.settled).toBe(true);
    expect(snapped.spring).toEqual(followSpring());
    expect(SPRING_SETTLE_EPSILON_PX).toBe(0.25);
  });

  test("detects reduced motion via data-a11y-motion and prefers-reduced-motion", () => {
    globalThis.document = {
      documentElement: {
        getAttribute: (name: string) =>
          name === "data-a11y-motion" ? "reduce" : null,
      },
    } as unknown as Document;
    expect(isFollowSpringReducedMotion()).toBe(true);

    globalThis.document = {
      documentElement: {
        getAttribute: () => null,
      },
    } as unknown as Document;
    globalThis.window = {
      matchMedia: (q: string) => ({
        matches: q === "(prefers-reduced-motion: reduce)",
      }),
    } as unknown as Window & typeof globalThis;
    expect(isFollowSpringReducedMotion()).toBe(true);

    globalThis.window = {
      matchMedia: () => ({ matches: false }),
    } as unknown as Window & typeof globalThis;
    expect(isFollowSpringReducedMotion()).toBe(false);
  });

  test("rounds offsets to device pixels", () => {
    expect(roundFollowDevicePx(12.34, 2)).toBe(12.5);
    expect(roundFollowDevicePx(12.34, 1)).toBe(12);
    expect(roundFollowDevicePx(-5.76, 2)).toBe(-6);
  });
});
