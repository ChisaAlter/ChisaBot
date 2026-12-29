import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  GlassSlideToConfirm,
  parseTranslateX,
} from "@/components/ui/liquid-glass";
import { attachMorph, type MorphHandle } from "@/lib/agents/avatar-morph";
import { SHAPES } from "@/lib/agents/avatar-shapes";
import {
  createSpring,
  retargetSpring,
  SPRING_SETTLE_EPSILON,
  springSettled,
  stepSpring,
} from "@/lib/motion";

const originalRaf = globalThis.requestAnimationFrame;
const originalCancelRaf = globalThis.cancelAnimationFrame;
const originalGetComputedStyle = globalThis.getComputedStyle;

type QueuedFrame = { id: number; cb: FrameRequestCallback };
let frameQueue: QueuedFrame[] = [];
let nextFrameId = 1;

function installFakeRaf(): void {
  frameQueue = [];
  nextFrameId = 1;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextFrameId++;
    frameQueue.push({ id, cb });
    return id;
  }) as typeof requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((id: number) => {
    frameQueue = frameQueue.filter((frame) => frame.id !== id);
  }) as typeof cancelAnimationFrame;
}

function flushFrame(now: number): void {
  const frames = frameQueue;
  frameQueue = [];
  for (const frame of frames) frame.cb(now);
}

function restoreRaf(): void {
  globalThis.requestAnimationFrame = originalRaf;
  globalThis.cancelAnimationFrame = originalCancelRaf;
  frameQueue = [];
}

afterEach(() => {
  cleanup();
  restoreRaf();
  globalThis.getComputedStyle = originalGetComputedStyle;
});

describe("spring retarget continuity", () => {
  test("retargetSpring changes only the goal and preserves position and velocity", () => {
    const spring = createSpring(1);
    spring.x = 0.42;
    spring.v = 1.75;

    const same = retargetSpring(spring, 0);

    expect(same).toBe(spring);
    expect(spring.goal).toBe(0);
    expect(spring.x).toBe(0.42);
    expect(spring.v).toBe(1.75);
  });

  test("reversing mid-flight keeps position and velocity continuous across the retarget frame", () => {
    const config = { stiffness: 110, damping: 13 };
    const spring = createSpring(1);
    const dt = 1 / 60;

    for (let i = 0; i < 12; i += 1) stepSpring(spring, config, dt);
    const beforeX = spring.x;
    const beforeV = spring.v;
    expect(beforeX).toBeGreaterThan(0);
    expect(beforeV).toBeGreaterThan(0);

    retargetSpring(spring, 0);
    expect(spring.x).toBe(beforeX);
    expect(spring.v).toBe(beforeV);

    stepSpring(spring, config, dt);
    // One 60Hz step from the preserved state: position moves by v*dt, no jump to 0.
    expect(Math.abs(spring.x - beforeX)).toBeLessThan(0.05);
    expect(spring.v).toBeLessThan(beforeV);
  });

  test("underdamped spring is not considered settled at its first zero crossing", () => {
    const config = { stiffness: 260, damping: 7 };
    const spring = createSpring(0);
    spring.x = 0;
    spring.v = 2;

    let crossed = false;
    for (let i = 0; i < 120; i += 1) {
      const prevX = spring.x;
      stepSpring(spring, config, 1 / 60);
      if (prevX > 0 && spring.x < 0) {
        crossed = true;
        // Still moving fast through the goal: must not be cut off here.
        expect(Math.abs(spring.v)).toBeGreaterThan(SPRING_SETTLE_EPSILON * 10);
        expect(springSettled(spring)).toBe(false);
        break;
      }
    }
    expect(crossed).toBe(true);

    for (let i = 0; i < 600 && !springSettled(spring); i += 1) {
      stepSpring(spring, config, 1 / 60);
    }
    expect(springSettled(spring)).toBe(true);
  });

  test("stepSpring ignores non-positive or non-finite dt and non-finite state", () => {
    const config = { stiffness: 100, damping: 10 };
    const spring = createSpring(1);
    spring.x = 0.5;
    spring.v = 2;

    stepSpring(spring, config, 0);
    stepSpring(spring, config, -1);
    stepSpring(spring, config, Number.NaN);
    expect(spring.x).toBe(0.5);
    expect(spring.v).toBe(2);

    spring.x = Number.NaN;
    spring.v = Number.POSITIVE_INFINITY;
    stepSpring(spring, config, 1 / 60);
    expect(Number.isFinite(spring.x)).toBe(true);
    expect(Number.isFinite(spring.v)).toBe(true);
  });
});

describe("avatar morph retarget continuity", () => {
  test("thinking → working mid-flight keeps the painted pose continuous", () => {
    installFakeRaf();
    const poses: Array<{ ty: number; rot: number }> = [];
    const handle: MorphHandle = attachMorph({
      element: document.createElement("div"),
      base: () => SHAPES.round,
      paint: (_geometry, pose) => {
        poses.push({ ty: pose.ty, rot: pose.rot });
      },
    });

    handle.setState({
      selected: false,
      thinking: true,
      working: false,
      done: false,
    });
    let now = 0;
    for (let i = 0; i < 13; i += 1) {
      flushFrame(now);
      now += 1000 / 60;
    }
    const beforeRetarget = poses[poses.length - 1];
    expect(beforeRetarget).toBeDefined();

    handle.setState({
      selected: false,
      thinking: false,
      working: true,
      done: false,
    });
    flushFrame(now);
    const afterRetarget = poses[poses.length - 1];
    expect(afterRetarget).toBeDefined();
    if (!beforeRetarget || !afterRetarget) return;

    // A reset-to-zero retarget would jump ty/rot by the full accumulated pose;
    // velocity-preserving springs only move by one frame's worth.
    expect(Math.abs(afterRetarget.ty - beforeRetarget.ty)).toBeLessThan(1.5);
    expect(Math.abs(afterRetarget.rot - beforeRetarget.rot)).toBeLessThan(2.5);

    handle.detach();
  });

  test("re-triggering done mid-hop does not restart the hop from zero", () => {
    installFakeRaf();
    const poses: Array<{ ty: number }> = [];
    const handle = attachMorph({
      element: document.createElement("div"),
      base: () => SHAPES.round,
      paint: (_geometry, pose) => {
        poses.push({ ty: pose.ty });
      },
    });

    handle.setState({
      selected: false,
      thinking: false,
      working: false,
      done: true,
    });
    let now = 0;
    for (let i = 0; i < 13; i += 1) {
      flushFrame(now);
      now += 1000 / 60;
    }
    const beforeRetrigger = poses[poses.length - 1];
    expect(beforeRetrigger).toBeDefined();
    expect(beforeRetrigger?.ty ?? 0).toBeLessThan(-2);

    handle.setState({
      selected: false,
      thinking: false,
      working: false,
      done: false,
    });
    handle.setState({
      selected: false,
      thinking: false,
      working: false,
      done: true,
    });
    flushFrame(now);
    const afterRetrigger = poses[poses.length - 1];
    expect(afterRetrigger).toBeDefined();
    if (!beforeRetrigger || !afterRetrigger) return;

    // Without the fix doneAt resets to -1 and the next frame paints hopY = 0,
    // jumping several pixels back to the rest pose.
    expect(Math.abs(afterRetrigger.ty - beforeRetrigger.ty)).toBeLessThan(1.5);

    handle.detach();
  });
});

describe("GlassSlideToConfirm interrupt continuity", () => {
  test("parseTranslateX reads matrix and matrix3d translateX values", () => {
    expect(parseTranslateX("matrix(1, 0, 0, 1, 120, 0)")).toBe(120);
    expect(parseTranslateX("matrix(1, 0, 0, 1, -42.5, 0)")).toBe(-42.5);
    expect(
      parseTranslateX(
        "matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 88, 0, 0, 1)",
      ),
    ).toBe(88);
    expect(parseTranslateX("none")).toBeNull();
    expect(parseTranslateX("")).toBeNull();
    expect(parseTranslateX("translateX(10px)")).toBeNull();
    expect(parseTranslateX("matrix(1, 0, 0, 1, NaN, 0)")).toBeNull();
  });

  test("grabbing the thumb mid-transition starts from its visual position instead of jumping", () => {
    const { container } = render(
      <GlassSlideToConfirm idleLabel="滑动确认" onConfirm={() => {}} />,
    );
    const track = container.querySelector<HTMLElement>(".lg-slide-track");
    const thumb = container.querySelector<HTMLButtonElement>(
      '[role="slider"]',
    );
    expect(track).not.toBeNull();
    expect(thumb).not.toBeNull();
    if (!track || !thumb) return;

    Object.defineProperty(track, "clientWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(thumb, "offsetWidth", {
      configurable: true,
      value: 42,
    });

    // Simulate a CSS transition caught halfway at translateX(120px).
    globalThis.getComputedStyle = ((el: Element) =>
      el === thumb
        ? ({ transform: "matrix(1, 0, 0, 1, 120, 0)" } as CSSStyleDeclaration)
        : originalGetComputedStyle.call(
            globalThis,
            el,
          )) as typeof getComputedStyle;

    act(() => {
      fireEvent.pointerDown(thumb, { clientX: 200, pointerId: 1 });
    });
    expect(thumb.style.transform).toBe("translateX(120px)");
    expect(thumb.style.transition).toBe("none");

    act(() => {
      fireEvent.pointerMove(thumb, { clientX: 210, pointerId: 1 });
    });
    // 120px visual start + 10px pointer delta, not 0 + 10px.
    expect(thumb.style.transform).toBe("translateX(130px)");
  });

  test("keyboard step mid-transition advances from the visual position", () => {
    const { container } = render(
      <GlassSlideToConfirm idleLabel="滑动确认" onConfirm={() => {}} />,
    );
    const track = container.querySelector<HTMLElement>(".lg-slide-track");
    const thumb = container.querySelector<HTMLButtonElement>(
      '[role="slider"]',
    );
    expect(track).not.toBeNull();
    expect(thumb).not.toBeNull();
    if (!track || !thumb) return;

    Object.defineProperty(track, "clientWidth", {
      configurable: true,
      value: 300,
    });
    Object.defineProperty(thumb, "offsetWidth", {
      configurable: true,
      value: 42,
    });

    globalThis.getComputedStyle = ((el: Element) =>
      el === thumb
        ? ({ transform: "matrix(1, 0, 0, 1, 120, 0)" } as CSSStyleDeclaration)
        : originalGetComputedStyle.call(
            globalThis,
            el,
          )) as typeof getComputedStyle;

    act(() => {
      fireEvent.keyDown(thumb, { key: "ArrowRight" });
    });
    // maxX = 300 - 42 - 6 = 252, step = round(252 * 0.2) = 50 → 120 + 50 = 170.
    expect(thumb.style.transform).toBe("translateX(170px)");
  });
});
