/**
 * Maximum visual lag (px) the follow spring may trail behind true `scrollTop = max`
 * during bursty streaming updates so newly arrived lines never sit far offscreen.
 */
export const SPRING_MAX_LEAD_PX = 32;

/**
 * Grace window (ms) after the last content growth during which the tracked EMA
 * growth velocity remains warm so intermittent streaming chunks resume smoothly.
 */
export const SPRING_SETTLE_GRACE_MS = 500;

/** Sub-pixel threshold below which spring offset snaps to `0` and clears transforms. */
export const SPRING_SETTLE_EPSILON_PX = 0.25;

/** Default upper bound on spring catch-up speed in px per 60Hz frame. */
export const SPRING_DEFAULT_MAX_SPEED = 24;

/** Smoothing factor for EMA growth velocity (px per 60Hz frame). */
export const SPRING_EMA_ALPHA = 0.25;

/** Exponential convergence time constant (in 60Hz frames) for positive growth catch-up. */
const SPRING_PULL_FRAMES = 4.5;

/** Exponential ease-out time constant (in 60Hz frames) for shrink / fold recoil. */
const SPRING_SHRINK_FRAMES = 3.2;

/** Duration of one nominal 60Hz frame (ms). */
const NOMINAL_FRAME_MS = 1000 / 60;

/** Pure state carried across frames by the transcript bottom-follow spring. */
export type FollowSpringState = {
  /** Exponential moving average of content growth rate (px per 60Hz frame, >= 0). */
  velocity: number;
  /** Remaining velocity grace window (ms) since the last positive growth sample. */
  graceMs: number;
  /** True while easing out a negative offset produced by content shrink/folding. */
  shrinkMode: boolean;
};

/** Result of advancing the follow spring by one display tick. */
export type FollowSpringStep = {
  spring: FollowSpringState;
  /** Remaining visual `translateY` offset (px). Positive shifts content downward. */
  offset: number;
  /** Signed change in `offset` applied on this step (`nextOffset - inputOffset`). */
  delta: number;
  /** True when offset has snapped to `0` and the velocity grace window has expired. */
  settled: boolean;
};

/** Creates a fresh, settled follow-spring state. */
export function followSpring(): FollowSpringState {
  return {
    velocity: 0,
    graceMs: 0,
    shrinkMode: false,
  };
}

/** Immediately snaps the spring back to a settled zero-velocity state. */
export function snapFollowSpring(): FollowSpringStep {
  return {
    spring: followSpring(),
    offset: 0,
    delta: 0,
    settled: true,
  };
}

/**
 * Checks whether follow-spring motion should snap immediately due to
 * `prefers-reduced-motion: reduce` or `html[data-a11y-motion="reduce"]`.
 */
export function isFollowSpringReducedMotion(): boolean {
  if (
    typeof document !== "undefined" &&
    document.documentElement?.getAttribute("data-a11y-motion") === "reduce"
  ) {
    return true;
  }
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  }
  return false;
}

/** Rounds a CSS transform offset to the nearest device pixel. */
export function roundFollowDevicePx(px: number, dpr = 1): number {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  return Math.round(px * safeDpr) / safeDpr;
}

const followScrollInflation = new WeakMap<Element, number>();

/**
 * Records the positive `translateY` offset currently applied to a pinned viewport's
 * content element so `scrollHeight` readers subtract CSS Overflow Level 3 inflation.
 */
export function setFollowScrollInflation(
  viewport: Element | null | undefined,
  positivePx: number,
): void {
  if (!viewport) return;
  const clamped = Number.isFinite(positivePx) && positivePx > 0 ? positivePx : 0;
  if (clamped === 0) {
    followScrollInflation.delete(viewport);
  } else {
    followScrollInflation.set(viewport, clamped);
  }
}

/** Returns the active positive `translateY` scrollHeight inflation (px) for a viewport. */
export function getFollowScrollInflation(
  viewport: Element | null | undefined,
): number {
  if (!viewport) return 0;
  return followScrollInflation.get(viewport) ?? 0;
}

function clampLead(offset: number): number {
  if (!Number.isFinite(offset)) return 0;
  return Math.max(-SPRING_MAX_LEAD_PX, Math.min(SPRING_MAX_LEAD_PX, offset));
}

/**
 * Advances the non-overshooting monotonic EMA follow spring by `frames` (in 60Hz units).
 *
 * Sign convention:
 * - While pinned, `scrollTop` jumps immediately to `max`.
 * - Positive `grew` adds positive `offset` (clamped to `+SPRING_MAX_LEAD_PX`), translating
 *   content downward so new lines glide smoothly upward to `0`.
 * - Negative `grew` (content shrink/fold) yields negative `offset` (clamped to
 *   `-SPRING_MAX_LEAD_PX`) that eases exponentially back to `0`.
 */
export function stepFollowSpring(
  spring: FollowSpringState,
  offset: number,
  grew: number,
  frames: number,
  sampleFrames = frames,
  maxSpeed = SPRING_DEFAULT_MAX_SPEED,
): FollowSpringStep {
  const safeFrames = Number.isFinite(frames) && frames > 0 ? frames : 0;
  const safeSampleFrames =
    Number.isFinite(sampleFrames) && sampleFrames > 0
      ? sampleFrames
      : safeFrames;
  const safeMaxSpeed =
    Number.isFinite(maxSpeed) && maxSpeed >= 0
      ? maxSpeed
      : SPRING_DEFAULT_MAX_SPEED;
  const safeGrew = Number.isFinite(grew) ? grew : 0;
  const safeOffset = clampLead(offset);
  const dtMs = safeFrames * NOMINAL_FRAME_MS;

  let nextVelocity =
    Number.isFinite(spring.velocity) && spring.velocity > 0
      ? spring.velocity
      : 0;
  let nextGraceMs =
    Number.isFinite(spring.graceMs) && spring.graceMs > 0 ? spring.graceMs : 0;

  let nextOffset = clampLead(safeOffset + safeGrew);
  let nextShrinkMode = safeGrew < 0 && nextOffset < 0 ? true : spring.shrinkMode;

  if (safeGrew > 0) {
    nextShrinkMode = nextOffset < 0;
    if (safeSampleFrames > 0) {
      const measured = Math.min(safeMaxSpeed, safeGrew / safeSampleFrames);
      nextVelocity =
        nextVelocity <= 0 || nextGraceMs <= 0
          ? measured
          : nextVelocity * (1 - SPRING_EMA_ALPHA) + measured * SPRING_EMA_ALPHA;
    }
    nextGraceMs = SPRING_SETTLE_GRACE_MS;
  } else {
    nextGraceMs = Math.max(0, nextGraceMs - dtMs);
  }

  if (safeFrames > 0 && Math.abs(nextOffset) >= SPRING_SETTLE_EPSILON_PX) {
    const maxAdvance = safeMaxSpeed * safeFrames;
    if (nextOffset > 0) {
      const expAdvance =
        nextOffset * (1 - Math.exp(-safeFrames / SPRING_PULL_FRAMES));
      const cruiseAdvance = nextGraceMs > 0 ? nextVelocity * safeFrames : 0;
      const advance = Math.min(
        nextOffset,
        maxAdvance,
        Math.max(expAdvance, cruiseAdvance),
      );
      nextOffset = Math.max(0, nextOffset - advance);
    } else {
      const absOffset = Math.abs(nextOffset);
      const easeAdvance =
        absOffset * (1 - Math.exp(-safeFrames / SPRING_SHRINK_FRAMES));
      const advance = Math.min(absOffset, maxAdvance, easeAdvance);
      nextOffset = Math.min(0, nextOffset + advance);
    }
  }

  if (Math.abs(nextOffset) < SPRING_SETTLE_EPSILON_PX) {
    nextOffset = 0;
    nextShrinkMode = false;
  }
  if (nextGraceMs <= 0 && nextOffset === 0) {
    nextVelocity = 0;
  }

  return {
    spring: {
      velocity: nextVelocity,
      graceMs: nextGraceMs,
      shrinkMode: nextShrinkMode,
    },
    offset: nextOffset,
    delta: nextOffset - safeOffset,
    settled: nextOffset === 0 && nextGraceMs <= 0,
  };
}
