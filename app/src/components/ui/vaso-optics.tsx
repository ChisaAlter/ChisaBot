import {
  type CSSProperties,
  type RefObject,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useExternalConnection, useIdleTask } from "@/hooks";
import {
  readStoredPreference,
  writeStoredPreference,
} from "@/lib/preference-storage";

export type VasoOpticsMode = "crisp" | "vivid" | "flat" | "none";

export interface VasoOpticsState {
  mode: VasoOpticsMode;
  depth: number;
  dispersion: number;
  pointerLight: boolean;
}

export interface VasoFilterSpec {
  readonly id: "vaso-pill" | "vaso-card" | "vaso-btn" | "vaso-lens";
  readonly w: number;
  readonly h: number;
  readonly r: number;
  readonly bezel: number;
  readonly baseScale: number;
}

/** v9.3 锁定原型四枚超椭圆 SDF 位移滤镜规格。 */
export const VASO_FILTER_SPECS: readonly VasoFilterSpec[] = [
  { id: "vaso-pill", w: 280, h: 48, r: 24, bezel: 15, baseScale: 14 },
  { id: "vaso-card", w: 320, h: 200, r: 22, bezel: 18, baseScale: 15 },
  { id: "vaso-btn", w: 140, h: 42, r: 21, bezel: 12, baseScale: 11 },
  { id: "vaso-lens", w: 120, h: 36, r: 18, bezel: 12, baseScale: 16 },
] as const;

export const VASO_OPTICS_STORAGE_KEY = "chisabot-vaso-optics";

export const DEFAULT_VASO_OPTICS_STATE: Readonly<VasoOpticsState> = {
  mode: "crisp",
  depth: 0.95,
  dispersion: 0,
  pointerLight: true,
};

const VALID_MODES = new Set<VasoOpticsMode>(["crisp", "vivid", "flat", "none"]);
const DEPTH_MIN = 0.2;
const DEPTH_MAX = 2.4;
const DISPERSION_MIN = 0;
const DISPERSION_MAX = 0.8;
const DISPERSION_EPSILON = 0.04;
const POINTER_MARGIN_PX = 200;

const SVG_HIDDEN_STYLE: CSSProperties = {
  position: "fixed",
  width: 0,
  height: 0,
  pointerEvents: "none",
  overflow: "hidden",
};

const RED_MATRIX = "1 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 1 0";
const GREEN_MATRIX = "0 0 0 0 0  0 1 0 0 0  0 0 0 0 0  0 0 0 1 0";
const BLUE_MATRIX = "0 0 0 0 0  0 0 0 0 0  0 0 1 0 0  0 0 0 1 0";

type DispMapRecord = Record<VasoFilterSpec["id"], string>;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function parseStoredOpticsState(raw: string | null): VasoOpticsState {
  if (!raw) return { ...DEFAULT_VASO_OPTICS_STATE };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") {
      return { ...DEFAULT_VASO_OPTICS_STATE };
    }
    const obj = parsed as Record<string, unknown>;
    const mode: VasoOpticsMode =
      typeof obj.mode === "string" &&
      VALID_MODES.has(obj.mode as VasoOpticsMode)
        ? (obj.mode as VasoOpticsMode)
        : DEFAULT_VASO_OPTICS_STATE.mode;
    const depth =
      typeof obj.depth === "number"
        ? clamp(obj.depth, DEPTH_MIN, DEPTH_MAX)
        : DEFAULT_VASO_OPTICS_STATE.depth;
    const dispersion =
      typeof obj.dispersion === "number"
        ? clamp(obj.dispersion, DISPERSION_MIN, DISPERSION_MAX)
        : DEFAULT_VASO_OPTICS_STATE.dispersion;
    const pointerLight =
      typeof obj.pointerLight === "boolean"
        ? obj.pointerLight
        : DEFAULT_VASO_OPTICS_STATE.pointerLight;
    return { mode, depth, dispersion, pointerLight };
  } catch {
    return { ...DEFAULT_VASO_OPTICS_STATE };
  }
}

function syncRootOpticsAttributes(next: VasoOpticsState): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (next.mode === "crisp") {
    if (root.getAttribute("data-optics") !== null) {
      root.removeAttribute("data-optics");
    }
  } else if (root.getAttribute("data-optics") !== next.mode) {
    root.setAttribute("data-optics", next.mode);
  }
  if (next.pointerLight) {
    if (root.getAttribute("data-light") === "off") {
      root.removeAttribute("data-light");
    }
  } else if (root.getAttribute("data-light") !== "off") {
    root.setAttribute("data-light", "off");
  }
}

let currentState: VasoOpticsState = parseStoredOpticsState(
  typeof window !== "undefined"
    ? readStoredPreference(VASO_OPTICS_STORAGE_KEY)
    : null,
);
syncRootOpticsAttributes(currentState);

const stateListeners = new Set<() => void>();
const dispMapCache = new Map<string, string>();
let completedMapsSnapshot: DispMapRecord | null = null;

function emitState(): void {
  for (const listener of stateListeners) listener();
}

export function getVasoOpticsState(): VasoOpticsState {
  return currentState;
}

export function subscribeVasoOptics(listener: () => void): () => void {
  stateListeners.add(listener);
  return () => {
    stateListeners.delete(listener);
  };
}

/** 从本地存储重新水合光学偏好并同步到文档根属性（测试或跨标签页同步用）。 */
export function reloadVasoOpticsFromStorage(): VasoOpticsState {
  const next = parseStoredOpticsState(
    typeof window !== "undefined"
      ? readStoredPreference(VASO_OPTICS_STORAGE_KEY)
      : null,
  );
  currentState = next;
  syncRootOpticsAttributes(next);
  emitState();
  return next;
}

export function setVasoOpticsState(patch: Partial<VasoOpticsState>): void {
  let depth = patch.depth ?? currentState.depth;
  let dispersion = patch.dispersion ?? currentState.dispersion;
  const mode = patch.mode ?? currentState.mode;
  const pointerLight = patch.pointerLight ?? currentState.pointerLight;

  if (
    patch.mode &&
    patch.depth === undefined &&
    patch.dispersion === undefined
  ) {
    if (patch.mode === "crisp") {
      depth = 0.95;
      dispersion = 0;
    } else if (patch.mode === "vivid") {
      depth = 1.7;
      dispersion = 0.4;
    }
  }

  const next: VasoOpticsState = {
    mode,
    depth: clamp(depth, DEPTH_MIN, DEPTH_MAX),
    dispersion: clamp(dispersion, DISPERSION_MIN, DISPERSION_MAX),
    pointerLight,
  };

  if (
    next.mode === currentState.mode &&
    next.depth === currentState.depth &&
    next.dispersion === currentState.dispersion &&
    next.pointerLight === currentState.pointerLight
  ) {
    return;
  }

  currentState = next;
  syncRootOpticsAttributes(next);
  if (typeof window !== "undefined") {
    writeStoredPreference(VASO_OPTICS_STORAGE_KEY, JSON.stringify(next));
  }
  emitState();
}

export function resetVasoOpticsState(): void {
  setVasoOpticsState({ ...DEFAULT_VASO_OPTICS_STATE });
}

export function useVasoOptics(): readonly [
  VasoOpticsState,
  (patch: Partial<VasoOpticsState>) => void,
] {
  const state = useSyncExternalStore(
    subscribeVasoOptics,
    getVasoOpticsState,
    getVasoOpticsState,
  );
  return [state, setVasoOpticsState] as const;
}

/**
 * 在离屏 Canvas 上按超椭圆圆角矩形 SDF 计算边缘法线位移贴图（PNG DataURL）。
 * R 通道编码 X 轴折射偏移，G 通道编码 Y 轴折射偏移，中央区域严格保持中性灰 128（零畸变）。
 */
export function buildSquircleDispMap(
  w: number,
  h: number,
  r: number,
  bezel: number,
): string {
  const key = `${w}x${h}:${r}:${bezel}`;
  const cached = dispMapCache.get(key);
  if (cached !== undefined) return cached;
  if (typeof document === "undefined") return "";

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext?.("2d");
  if (!ctx) return "";

  const img = ctx.createImageData(w, h);
  const d = img.data;
  const hx = w / 2 - r;
  const hy = h / 2 - r;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx0 = x + 0.5 - w / 2;
      const dy0 = y + 0.5 - h / 2;
      const qx = Math.abs(dx0) - hx;
      const qy = Math.abs(dy0) - hy;
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const outDist = Math.hypot(ox, oy);
      const distFromEdge = -(outDist + Math.min(Math.max(qx, qy), 0) - r);

      let dispX = 0;
      let dispY = 0;
      if (distFromEdge >= 0 && distFromEdge < bezel) {
        const t = distFromEdge / bezel;
        const profile =
          (1 - t) ** 2.3 * (0.45 + 0.55 * Math.sqrt(Math.max(0, 1 - t * t)));
        let nx = 0;
        let ny = 0;
        if (outDist > 0.0001) {
          nx = (ox / outDist) * Math.sign(dx0);
          ny = (oy / outDist) * Math.sign(dy0);
        } else if (qx > qy) {
          nx = Math.sign(dx0);
        } else {
          ny = Math.sign(dy0);
        }
        dispX = -nx * profile;
        dispY = -ny * profile;
      }

      const i = (y * w + x) * 4;
      d[i] = Math.max(0, Math.min(255, Math.round(128 + dispX * 126)));
      d[i + 1] = Math.max(0, Math.min(255, Math.round(128 + dispY * 126)));
      d[i + 2] = 128;
      d[i + 3] = 255;
    }
  }

  ctx.putImageData(img, 0, 0);
  const dataUrl = canvas.toDataURL("image/png");
  dispMapCache.set(key, dataUrl);
  return dataUrl;
}

function buildAllDispMaps(): DispMapRecord {
  if (completedMapsSnapshot) return completedMapsSnapshot;
  const out: DispMapRecord = {
    "vaso-pill": "",
    "vaso-card": "",
    "vaso-btn": "",
    "vaso-lens": "",
  };
  let anyGenerated = false;
  for (const spec of VASO_FILTER_SPECS) {
    const url = buildSquircleDispMap(spec.w, spec.h, spec.r, spec.bezel);
    out[spec.id] = url;
    if (url) anyGenerated = true;
  }
  if (anyGenerated) {
    completedMapsSnapshot = out;
  }
  return out;
}

const A11Y_MEDIA_QUERIES = [
  "(prefers-reduced-motion: reduce)",
  "(prefers-reduced-transparency: reduce)",
  "(prefers-contrast: more)",
  "(forced-colors: active)",
] as const;

function matchesAnyA11yDisable(): boolean {
  if (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function"
  ) {
    return false;
  }
  return A11Y_MEDIA_QUERIES.some((q) => window.matchMedia(q).matches);
}

/**
 * 判断当前运行环境是否要求自动无损关闭 Vaso 折射与追光：
 * - `data-material="solid"`（实色材质）
 * - `data-perf="on"`（性能模式）
 * - `data-theme="claude"`（Claude 暖纸实色自动降级关闭折射）
 * - `data-optics="flat" | "none"`
 * - 系统 `prefers-reduced-motion` / `prefers-reduced-transparency` / `prefers-contrast: more` / `forced-colors`
 */
export function isOpticsDisabledByEnvironment(): boolean {
  if (typeof document === "undefined") return true;
  const root = document.documentElement;
  const material = root.getAttribute("data-material");
  const perf = root.getAttribute("data-perf");
  const theme = root.getAttribute("data-theme");
  const optics = root.getAttribute("data-optics");
  if (
    material === "solid" ||
    perf === "on" ||
    theme === "claude" ||
    optics === "flat" ||
    optics === "none"
  ) {
    return true;
  }
  return matchesAnyA11yDisable();
}

const envListeners = new Set<() => void>();
let envSnapshot = false;
let envCleanups: Array<() => void> = [];

function refreshEnvSnapshot(): void {
  const next = isOpticsDisabledByEnvironment();
  if (next === envSnapshot) return;
  envSnapshot = next;
  for (const listener of envListeners) listener();
}

function attachEnvWatchers(): void {
  if (typeof document === "undefined") return;
  envSnapshot = isOpticsDisabledByEnvironment();
  const cleanups: Array<() => void> = [];

  if (typeof MutationObserver !== "undefined") {
    const mo = new MutationObserver(() => {
      refreshEnvSnapshot();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: [
        "data-material",
        "data-perf",
        "data-theme",
        "data-optics",
      ],
    });
    cleanups.push(() => mo.disconnect());
  }

  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function"
  ) {
    for (const q of A11Y_MEDIA_QUERIES) {
      const mql = window.matchMedia(q);
      const onChange = () => refreshEnvSnapshot();
      mql.addEventListener?.("change", onChange);
      cleanups.push(() => mql.removeEventListener?.("change", onChange));
    }
  }

  envCleanups = cleanups;
}

function detachEnvWatchers(): void {
  for (const stop of envCleanups) stop();
  envCleanups = [];
}

function subscribeEnvDisabled(listener: () => void): () => void {
  if (envListeners.size === 0) attachEnvWatchers();
  envListeners.add(listener);
  return () => {
    envListeners.delete(listener);
    if (envListeners.size === 0) detachEnvWatchers();
  };
}

function getEnvDisabledSnapshot(): boolean {
  if (envListeners.size === 0) return isOpticsDisabledByEnvironment();
  return envSnapshot;
}

/** 响应式判断 Vaso 微折射当前是否处于激活状态。 */
export function useOpticsActive(): boolean {
  const [state] = useVasoOptics();
  const envDisabled = useSyncExternalStore(
    subscribeEnvDisabled,
    getEnvDisabledSnapshot,
    () => true,
  );
  if (envDisabled) return false;
  return state.mode === "crisp" || state.mode === "vivid";
}

/* ============================================================================
 * 全站单例指针追光引擎：
 * - 全站最多挂 1 份 document pointermove（passive）监听；
 * - 使用 IntersectionObserver 缓存视口内可见的 `.lg-surface`；
 * - rAF 内严格两阶段批处理（Phase 1 批量读 rect，Phase 2 批量写 CSS 变量），
 *   彻底消灭读-写交错引发的 Recalculate Style / Layout 抖动；
 * - 光标移出 200px 边界后复位默认高光位置并从活跃集移除。
 * ============================================================================ */

interface LightWrite {
  readonly el: HTMLElement;
  readonly reset: boolean;
  readonly mx: string;
  readonly my: string;
  readonly deg: string;
}

let globalPointerRefCount = 0;
const scopedTargets = new Set<RefObject<HTMLElement | null>>();
let pointerActive = false;
let pointerRafId = 0;
let lastPointerX = 0;
let lastPointerY = 0;
let stopSingletonPointer: (() => void) | null = null;
const visibleSurfaces = new Set<HTMLElement>();
const litSurfaces = new WeakSet<HTMLElement>();
let surfaceIO: IntersectionObserver | null = null;
let surfaceMO: MutationObserver | null = null;
let surfaceScanQueued = false;

function observeAllSurfaces(): void {
  if (!surfaceIO || typeof document === "undefined") return;
  const nodes = document.querySelectorAll<HTMLElement>(".lg-surface");
  for (const el of nodes) {
    surfaceIO.observe(el);
  }
}

function scheduleSurfaceRescan(): void {
  if (surfaceScanQueued || typeof window === "undefined") return;
  surfaceScanQueued = true;
  window.requestAnimationFrame(() => {
    surfaceScanQueued = false;
    observeAllSurfaces();
  });
}

function collectCandidateElements(): HTMLElement[] {
  const candidates = new Set<HTMLElement>();
  if (globalPointerRefCount > 0 && typeof document !== "undefined") {
    if (surfaceIO) {
      for (const el of visibleSurfaces) {
        if (el.isConnected) {
          candidates.add(el);
        } else {
          visibleSurfaces.delete(el);
        }
      }
    } else {
      for (const el of document.querySelectorAll<HTMLElement>(".lg-surface")) {
        candidates.add(el);
      }
    }
  }
  for (const refObj of scopedTargets) {
    const node = refObj.current;
    if (node?.isConnected) candidates.add(node);
  }
  return [...candidates];
}

function flushPointerLights(): void {
  pointerRafId = 0;
  const candidates = collectCandidateElements();
  if (candidates.length === 0) return;

  // Phase 1: 纯读阶段（一次性采集全部边界，零样式写入）
  const writes: LightWrite[] = [];
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    const within =
      lastPointerX >= r.left - POINTER_MARGIN_PX &&
      lastPointerX <= r.right + POINTER_MARGIN_PX &&
      lastPointerY >= r.top - POINTER_MARGIN_PX &&
      lastPointerY <= r.bottom + POINTER_MARGIN_PX;

    if (within) {
      const x = lastPointerX - r.left;
      const y = lastPointerY - r.top;
      const deg =
        Math.atan2(y - r.height / 2, x - r.width / 2) * (180 / Math.PI) + 90;
      writes.push({
        el,
        reset: false,
        mx: `${x.toFixed(1)}px`,
        my: `${y.toFixed(1)}px`,
        deg: `${deg.toFixed(1)}deg`,
      });
    } else if (litSurfaces.has(el)) {
      writes.push({
        el,
        reset: true,
        mx: "",
        my: "",
        deg: "",
      });
    }
  }

  // Phase 2: 纯写阶段（批量写入 CSS 变量，零布局读取）
  for (const w of writes) {
    if (w.reset) {
      w.el.style.removeProperty("--mx");
      w.el.style.removeProperty("--my");
      w.el.style.removeProperty("--light-deg");
      litSurfaces.delete(w.el);
    } else {
      w.el.style.setProperty("--mx", w.mx);
      w.el.style.setProperty("--my", w.my);
      w.el.style.setProperty("--light-deg", w.deg);
      litSurfaces.add(w.el);
    }
  }
}

function syncSingletonPointerEngine(): void {
  const needsEngine = globalPointerRefCount > 0 || scopedTargets.size > 0;
  if (needsEngine && !pointerActive && typeof document !== "undefined") {
    pointerActive = true;

    if (typeof IntersectionObserver !== "undefined") {
      surfaceIO = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const target = entry.target;
            if (!(target instanceof HTMLElement)) continue;
            if (entry.isIntersecting) {
              visibleSurfaces.add(target);
            } else {
              visibleSurfaces.delete(target);
            }
          }
        },
        { rootMargin: `${POINTER_MARGIN_PX}px` },
      );
      observeAllSurfaces();
    }

    if (typeof MutationObserver !== "undefined" && document.body) {
      surfaceMO = new MutationObserver(() => {
        scheduleSurfaceRescan();
      });
      surfaceMO.observe(document.body, {
        childList: true,
        subtree: true,
      });
    }

    const onMove = (event: PointerEvent) => {
      lastPointerX = event.clientX;
      lastPointerY = event.clientY;
      if (pointerRafId !== 0 || typeof window === "undefined") return;
      pointerRafId = window.requestAnimationFrame(flushPointerLights);
    };

    document.addEventListener("pointermove", onMove, { passive: true });
    stopSingletonPointer = () => {
      document.removeEventListener("pointermove", onMove);
      if (pointerRafId !== 0 && typeof window !== "undefined") {
        window.cancelAnimationFrame(pointerRafId);
        pointerRafId = 0;
      }
      surfaceIO?.disconnect();
      surfaceIO = null;
      surfaceMO?.disconnect();
      surfaceMO = null;
      visibleSurfaces.clear();
    };
  } else if (!needsEngine && pointerActive) {
    pointerActive = false;
    stopSingletonPointer?.();
    stopSingletonPointer = null;
  }
}

/**
 * 指针追光钩子：
 * - 全站共享唯一一份 `pointermove`（passive）+ 两阶段批处理 rAF 引擎；
 * - 传入 `ref` 时仅追踪该节点，不传 `ref` 时经 `IntersectionObserver` 追踪视口内所有 `.lg-surface`；
 * - 在 solid / perf / claude / prefers-reduced-motion 或 `pointerLight=false` 下自动休眠，零开销。
 */
export function usePointerLight(
  ref?: RefObject<HTMLElement | null>,
  enabled = true,
): void {
  const [state] = useVasoOptics();
  const active = useOpticsActive();
  const shouldTrack = enabled && active && state.pointerLight;

  useExternalConnection(
    shouldTrack ? (ref ? "scoped" : "global") : null,
    () => {
      if (ref) {
        scopedTargets.add(ref);
        syncSingletonPointerEngine();
        return () => {
          scopedTargets.delete(ref);
          syncSingletonPointerEngine();
        };
      }

      globalPointerRefCount += 1;
      syncSingletonPointerEngine();
      return () => {
        globalPointerRefCount = Math.max(0, globalPointerRefCount - 1);
        syncSingletonPointerEngine();
      };
    },
  );
}

export interface VasoOpticsDefsProps {
  /** 覆盖初始折射深度（默认 0.95）。 */
  depth?: number;
  /** 覆盖初始边缘色散（默认 0，保纯白洁净）。 */
  dispersion?: number;
  /** 是否开启全站 `.lg-surface` 指针追光（默认 true）。 */
  pointerLight?: boolean;
}

/**
 * 全站 Vaso 光学 SVG `<defs>` 挂载器：
 * - 挂载于应用根节点（`app/src/main.tsx`），提供 `#vaso-pill` / `#vaso-card` / `#vaso-btn` / `#vaso-lens` 四枚清透微折射滤镜；
 * - 4 张 SDF 位移贴图延迟至首帧空闲回调（`useIdleTask`）异步生成并进程级缓存，零阻塞首屏渲染；
 * - 同步托管全站 `.lg-surface` 单例两阶段批处理指针追光；
 * - 在实色材质（solid）、性能模式、Claude 暖纸主题及系统减动效/减透明下自动停止滤镜输出与追光。
 */
export function VasoOpticsDefs({
  depth,
  dispersion,
  pointerLight = true,
}: VasoOpticsDefsProps = {}) {
  const [state] = useVasoOptics();
  const active = useOpticsActive();
  usePointerLight(undefined, pointerLight);

  useLayoutEffect(() => {
    syncRootOpticsAttributes(state);
  }, [state]);

  const [maps, setMaps] = useState<DispMapRecord | null>(
    () => completedMapsSnapshot,
  );

  useIdleTask(
    () => {
      const built = buildAllDispMaps();
      setMaps(built);
    },
    active && maps === null,
    80,
  );

  const effectiveDepth = clamp(depth ?? state.depth, DEPTH_MIN, DEPTH_MAX);
  const effectiveDispersion = clamp(
    dispersion ?? state.dispersion,
    DISPERSION_MIN,
    DISPERSION_MAX,
  );

  const hasDispersion = effectiveDispersion > DISPERSION_EPSILON;

  return (
    <svg
      aria-hidden="true"
      className="vaso-svg-defs"
      data-vaso-active={active ? "on" : "off"}
      focusable="false"
      style={SVG_HIDDEN_STYLE}
    >
      <defs>
        {active && maps
          ? VASO_FILTER_SPECS.map((spec) => {
              const href = maps[spec.id];
              if (!href) return null;
              const sc = spec.baseScale * effectiveDepth;
              const scR = Number(
                (sc * (1 + effectiveDispersion * 0.2)).toFixed(2),
              );
              const scG = Number(sc.toFixed(2));
              const scB = Number(
                (sc * (1 - effectiveDispersion * 0.2)).toFixed(2),
              );

              return (
                <filter
                  colorInterpolationFilters="sRGB"
                  data-vaso="1"
                  height="100%"
                  id={spec.id}
                  key={spec.id}
                  width="100%"
                  x="0%"
                  y="0%"
                >
                  <feImage
                    height="100%"
                    href={href}
                    preserveAspectRatio="none"
                    result="map"
                    width="100%"
                    x="0%"
                    y="0%"
                  />
                  {hasDispersion ? (
                    <>
                      <feDisplacementMap
                        in="SourceGraphic"
                        in2="map"
                        result="dR"
                        scale={scR}
                        xChannelSelector="R"
                        yChannelSelector="G"
                      />
                      <feColorMatrix
                        in="dR"
                        result="R"
                        type="matrix"
                        values={RED_MATRIX}
                      />
                      <feDisplacementMap
                        in="SourceGraphic"
                        in2="map"
                        result="dG"
                        scale={scG}
                        xChannelSelector="R"
                        yChannelSelector="G"
                      />
                      <feColorMatrix
                        in="dG"
                        result="G"
                        type="matrix"
                        values={GREEN_MATRIX}
                      />
                      <feDisplacementMap
                        in="SourceGraphic"
                        in2="map"
                        result="dB"
                        scale={scB}
                        xChannelSelector="R"
                        yChannelSelector="G"
                      />
                      <feColorMatrix
                        in="dB"
                        result="B"
                        type="matrix"
                        values={BLUE_MATRIX}
                      />
                      <feBlend in="R" in2="G" mode="screen" result="RG" />
                      <feBlend in="RG" in2="B" mode="screen" />
                    </>
                  ) : (
                    <feDisplacementMap
                      in="SourceGraphic"
                      in2="map"
                      scale={scG}
                      xChannelSelector="R"
                      yChannelSelector="G"
                    />
                  )}
                </filter>
              );
            })
          : null}
      </defs>
    </svg>
  );
}
