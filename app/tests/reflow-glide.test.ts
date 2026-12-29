import { describe, expect, test } from "bun:test";
import {
  createReflowGlideController,
  REFLOW_GLIDE_EPSILON_PX,
  REFLOW_GLIDE_MAX_OFFSET_PX,
  REFLOW_GLIDE_TAU_MS,
  REFLOW_GLIDE_VELOCITY_EPSILON_PX_PER_MS,
  reflowGlideSettled,
  stepReflowGlide,
} from "@/components/panels/panel-rail";

function parseTranslateY(transform: string): number {
  const match = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(transform);
  return match ? Number(match[1]) : 0;
}

type FakeCell = {
  el: HTMLElement;
  top: number;
  transformWrites: string[];
};

function createFakeViewport(
  tops: number[],
  ops?: string[],
  glidingRef?: { value: boolean },
) {
  const cells: FakeCell[] = tops.map((initialTop, idx) => {
    const transformWrites: string[] = [];
    let currentTransform = "";
    const style = {
      get transform() {
        return currentTransform;
      },
      set transform(value: string) {
        currentTransform = value;
        transformWrites.push(value);
        ops?.push(`write:${idx}:${value}`);
      },
    };
    const cell: FakeCell = {
      top: initialTop,
      transformWrites,
      el: {
        isConnected: true,
        style,
        parentElement: null,
        getBoundingClientRect: () => {
          ops?.push(`read:${idx}`);
          const offsetMatch = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(
            currentTransform,
          );
          const appliedOffset = offsetMatch ? Number(offsetMatch[1]) : 0;
          return { top: cell.top + appliedOffset };
        },
      } as unknown as HTMLElement,
    };
    return cell;
  });

  const viewport = {
    querySelectorAll: () => cells.map((c) => c.el),
    contains: (node: unknown) => cells.some((c) => c.el === node),
    getAttribute: (name: string) =>
      name === "data-cb-follow-gliding" && glidingRef?.value ? "true" : null,
  } as unknown as HTMLElement;

  return { viewport, cells };
}

function createManualRaf() {
  let nextId = 1;
  const queue = new Map<number, FrameRequestCallback>();
  return {
    requestFrame: (cb: FrameRequestCallback) => {
      const id = nextId++;
      queue.set(id, cb);
      return id;
    },
    cancelFrame: (id: number) => {
      queue.delete(id);
    },
    flush: (now: number) => {
      const entries = [...queue.values()];
      queue.clear();
      for (const cb of entries) cb(now);
    },
    pending: () => queue.size,
  };
}

describe("transcript reflow glide controller", () => {
  test("clamps width-change reflow offsets to ±160px and decays exponentially to zero", () => {
    const raf = createManualRaf();
    const { viewport, cells } = createFakeViewport([100, 300, 500]);
    const controller = createReflowGlideController({
      reducedMotion: () => false,
      isFollowGliding: () => false,
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    // Baseline measurement at initial width (no glide).
    expect(controller.onViewportMeasure(viewport, 900, 0)).toBe(0);
    expect(cells[0]?.el.style.transform).toBe("");

    // Narrow viewport: cell 0 shifts down +40px -> offset -40px;
    // cell 1 shifts down +280px -> clamped to -160px;
    // cell 2 shifts up -260px -> clamped to +160px.
    const c0 = cells[0];
    const c1 = cells[1];
    const c2 = cells[2];
    if (!c0 || !c1 || !c2) return;
    c0.top = 140;
    c1.top = 580;
    c2.top = 240;

    expect(controller.onViewportMeasure(viewport, 720, 0)).toBe(3);
    expect(c0.el.style.transform).toBe("translateY(-40px)");
    expect(c1.el.style.transform).toBe(
      `translateY(-${REFLOW_GLIDE_MAX_OFFSET_PX}px)`,
    );
    expect(c2.el.style.transform).toBe(
      `translateY(${REFLOW_GLIDE_MAX_OFFSET_PX}px)`,
    );

    // One tau later (85ms), offsets decay to ~1/e (~36.8%).
    raf.flush(REFLOW_GLIDE_TAU_MS);
    expect(c0.el.style.transform).toBe("translateY(-15px)");
    expect(c1.el.style.transform).toBe("translateY(-59px)");
    expect(c2.el.style.transform).toBe("translateY(59px)");

    // Advance in 100ms steps until settled (< 0.25px clears inline transform).
    let now = REFLOW_GLIDE_TAU_MS;
    for (let i = 0; i < 12 && raf.pending() > 0; i += 1) {
      now += 100;
      raf.flush(now);
    }
    expect(raf.pending()).toBe(0);
    expect(c0.el.style.transform).toBe("");
    expect(c1.el.style.transform).toBe("");
    expect(c2.el.style.transform).toBe("");
  });

  test("batches all getBoundingClientRect().top reads before any style.transform writes", () => {
    const ops: string[] = [];
    const raf = createManualRaf();
    const { viewport, cells } = createFakeViewport([10, 110, 210, 310], ops);
    const controller = createReflowGlideController({
      reducedMotion: () => false,
      isFollowGliding: () => false,
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.onViewportMeasure(viewport, 1000, 0);
    ops.length = 0;

    for (let i = 0; i < cells.length; i += 1) {
      const cell = cells[i];
      if (cell) cell.top += 30 + i * 10;
    }

    expect(controller.onViewportMeasure(viewport, 760, 16)).toBe(4);
    const firstWriteIndex = ops.findIndex((op) => op.startsWith("write:"));
    expect(firstWriteIndex).toBeGreaterThan(0);
    const readsAfterWrite = ops
      .slice(firstWriteIndex)
      .filter((op) => op.startsWith("read:"));
    expect(readsAfterWrite).toEqual([]);
  });

  test("pure scroll at fixed width produces 0px transform", () => {
    const raf = createManualRaf();
    const { viewport, cells } = createFakeViewport([100, 220, 340]);
    const controller = createReflowGlideController({
      reducedMotion: () => false,
      isFollowGliding: () => false,
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.onViewportMeasure(viewport, 800, 0);
    for (const cell of cells) {
      cell.top -= 180;
    }

    expect(controller.onViewportMeasure(viewport, 800, 16)).toBe(0);
    for (const cell of cells) {
      expect(cell.el.style.transform).toBe("");
    }
    expect(raf.pending()).toBe(0);
  });

  test("reduced-motion suppresses reflow glide and clears transforms", () => {
    const raf = createManualRaf();
    let reduced = false;
    const { viewport, cells } = createFakeViewport([100, 260]);
    const controller = createReflowGlideController({
      reducedMotion: () => reduced,
      isFollowGliding: () => false,
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.onViewportMeasure(viewport, 900, 0);
    reduced = true;
    if (cells[0]) cells[0].top = 180;
    expect(controller.onViewportMeasure(viewport, 700, 16)).toBe(0);
    expect(cells[0]?.el.style.transform).toBe("");
    expect(raf.pending()).toBe(0);
  });

  test("suppresses reflow glide while follow spring is actively gliding", () => {
    const raf = createManualRaf();
    const gliding = { value: true };
    const { viewport, cells } = createFakeViewport([120, 280], undefined, gliding);
    const controller = createReflowGlideController({
      reducedMotion: () => false,
      isFollowGliding: (vp) =>
        vp.getAttribute("data-cb-follow-gliding") === "true",
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });

    controller.onViewportMeasure(viewport, 960, 0);
    if (cells[0]) cells[0].top = 200;
    expect(controller.onViewportMeasure(viewport, 740, 16)).toBe(0);
    expect(cells[0]?.el.style.transform).toBe("");
    expect(raf.pending()).toBe(0);
  });

  test("stepReflowGlide reduces to exponential decay from rest and preserves velocity on retarget", () => {
    const fresh = stepReflowGlide(
      { offset: -40, velocity: 40 / REFLOW_GLIDE_TAU_MS },
      REFLOW_GLIDE_TAU_MS,
    );
    expect(fresh.offset).toBeCloseTo(-40 / Math.E, 6);
    expect(fresh.velocity).toBeCloseTo(
      40 / REFLOW_GLIDE_TAU_MS / Math.E,
      6,
    );

    // Retargeted mid-flight with a positive offset but still-positive velocity:
    // it keeps moving in the old direction before decaying back.
    const retargeted = stepReflowGlide({ offset: 5.3, velocity: 0.173 }, 10);
    expect(retargeted.offset).toBeGreaterThan(5.3);
    expect(retargeted.velocity).toBeGreaterThan(0);
  });

  test("reflowGlideSettled waits for velocity, not just the first zero crossing", () => {
    expect(reflowGlideSettled({ offset: 0, velocity: 0.5 })).toBe(false);
    expect(
      reflowGlideSettled({
        offset: 0.1,
        velocity: REFLOW_GLIDE_VELOCITY_EPSILON_PX_PER_MS * 0.5,
      }),
    ).toBe(true);
    expect(
      reflowGlideSettled({ offset: REFLOW_GLIDE_EPSILON_PX * 0.5, velocity: 0 }),
    ).toBe(true);
  });

  test("mid-glide width retarget keeps visual position continuous and preserves velocity", () => {
    const raf = createManualRaf();
    const { viewport, cells } = createFakeViewport([100]);
    const controller = createReflowGlideController({
      reducedMotion: () => false,
      isFollowGliding: () => false,
      dpr: () => 1,
      requestFrame: raf.requestFrame,
      cancelFrame: raf.cancelFrame,
    });
    const cell = cells[0];
    if (!cell) return;

    controller.onViewportMeasure(viewport, 900, 0);
    cell.top = 140;
    expect(controller.onViewportMeasure(viewport, 720, 0)).toBe(1);
    expect(cell.el.style.transform).toBe("translateY(-40px)");

    raf.flush(REFLOW_GLIDE_TAU_MS);
    expect(cell.el.style.transform).toBe("translateY(-15px)");
    const beforeTop = cell.top + parseTranslateY(cell.el.style.transform);

    // Width changes again mid-glide while layout moves up 20px.
    cell.top = 120;
    expect(
      controller.onViewportMeasure(viewport, 760, REFLOW_GLIDE_TAU_MS),
    ).toBe(1);
    const retargetOffset = parseTranslateY(cell.el.style.transform);
    const afterTop = cell.top + retargetOffset;
    expect(Math.abs(afterTop - beforeTop)).toBeLessThanOrEqual(1.5);
    expect(retargetOffset).toBeGreaterThan(0);

    // Preserved positive velocity keeps pushing the offset up before it decays.
    raf.flush(REFLOW_GLIDE_TAU_MS + 10);
    const nextOffset = parseTranslateY(cell.el.style.transform);
    expect(nextOffset).toBeGreaterThan(retargetOffset);
  });
});
