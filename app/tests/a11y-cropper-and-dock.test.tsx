import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import { ComposerDock } from "@/components/channels/composer/dock";
import {
  COMPOSER_DOCK_STORAGE_KEY,
  readDockPrefs,
  resetDockPrefsCache,
} from "@/components/channels/composer/dock-prefs";
import { WallpaperCropDialog } from "@/components/settings/wallpaper-crop-dialog";
import {
  type AvatarCropHandle,
  AvatarCropper,
  type AvatarCropState,
} from "@/components/ui/avatar-cropper";
import {
  LiveAnnouncer,
  resetLiveAnnouncerForTest,
} from "@/components/ui/live-announcer";

const originalMatchMedia = window.matchMedia;

function setMediaState({
  coarse = false,
  narrow = false,
}: {
  coarse?: boolean;
  narrow?: boolean;
}) {
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("pointer: coarse")
        ? coarse
        : query.includes("max-width: 767px")
          ? narrow
          : false,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList) as typeof window.matchMedia;
}

function setCoarsePointer(coarse: boolean) {
  setMediaState({ coarse });
}

beforeEach(() => {
  setCoarsePointer(false);
  resetLiveAnnouncerForTest();
  localStorage.removeItem(COMPOSER_DOCK_STORAGE_KEY);
  resetDockPrefsCache();
});

afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
  });
  cleanup();
  window.matchMedia = originalMatchMedia;
  resetLiveAnnouncerForTest();
  localStorage.removeItem(COMPOSER_DOCK_STORAGE_KEY);
  resetDockPrefsCache();
});

describe("shared AvatarCropper accessibility", () => {
  test("supports keyboard panning, Shift acceleration, +/- zoom, 0 reset, single-pointer buttons, and LiveAnnouncer updates", () => {
    function ControlledSquareCropper() {
      const [crop, setCrop] = useState<AvatarCropState>({
        x: 0,
        y: 0,
        zoom: 1,
      });
      return (
        <>
          <LiveAnnouncer />
          <AvatarCropper
            frameSize={200}
            naturalHeight={400}
            naturalWidth={800}
            onChange={setCrop}
            padding={0}
            panTestIdPrefix="profile-crop"
            shape="square"
            src="data:image/png;base64,iVBORw0KGgo="
            stageTestId="profile-crop-stage"
            value={crop}
            zoomTestId="profile-crop-zoom"
          />
          <output data-testid="crop-readout">
            {`${crop.x.toFixed(1)},${crop.y.toFixed(1)},${crop.zoom.toFixed(2)}`}
          </output>
        </>
      );
    }

    const view = render(<ControlledSquareCropper />);
    const stage = view.getByTestId("profile-crop-stage");
    expect(stage.getAttribute("role")).toBe("application");
    expect(stage.tabIndex).toBe(0);

    // Keyboard arrow pan + Shift acceleration
    fireEvent.keyDown(stage, { key: "ArrowLeft" });
    expect(view.getByTestId("crop-readout").textContent).toBe("8.0,0.0,1.00");

    fireEvent.keyDown(stage, { key: "ArrowRight", shiftKey: true });
    expect(view.getByTestId("crop-readout").textContent).toBe("-16.0,0.0,1.00");

    // Keyboard zoom in (+) and out (-)
    fireEvent.keyDown(stage, { key: "+" });
    expect(view.getByTestId("crop-readout").textContent).toContain(",1.20");

    fireEvent.keyDown(stage, { key: "-" });
    expect(view.getByTestId("crop-readout").textContent).toContain(",1.00");

    // Single-pointer zoom button + pan buttons + reset
    fireEvent.click(view.getByTestId("profile-crop-zoom-in"));
    expect(view.getByTestId("crop-readout").textContent).toContain(",1.25");

    fireEvent.click(view.getByTestId("profile-crop-down"));
    const afterDown = view.getByTestId("crop-readout").textContent ?? "";
    expect(afterDown.split(",")[1]).toBe("-16.0");

    // All single-pointer buttons use size="icon-sm" (size-7 => 28px >= 24px target)
    const panPad = view.getByTestId("profile-crop-pad");
    const padButtons = Array.from(panPad.querySelectorAll("button"));
    expect(padButtons).toHaveLength(5);
    expect(padButtons.every((btn) => btn.className.includes("size-7"))).toBe(
      true,
    );

    // Reset via keyboard "0" and verify polite status announcement
    fireEvent.keyDown(stage, { key: "0" });
    expect(view.getByTestId("crop-readout").textContent).toBe("0.0,0.0,1.00");
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "重置",
    );
  });

  test("circle mode preserves imperative { x, y, size } cropHandleRef contract", () => {
    const latest: {
      current: { x: number; y: number; size: number } | null;
    } = { current: null };
    function CircleCropperHarness() {
      const ref = useRef<AvatarCropHandle | null>(null);
      return (
        <>
          <AvatarCropper
            cropHandleRef={ref}
            frameSize={224}
            naturalHeight={448}
            naturalWidth={896}
            padding={28}
            panTestIdPrefix="ava-crop"
            shape="circle"
            src="data:image/png;base64,iVBORw0KGgo="
            stageTestId="ava-crop"
            zoomTestId="ava-zoom"
          />
          <button
            data-testid="read-handle"
            onClick={() => {
              latest.current = ref.current?.crop() ?? null;
            }}
            type="button"
          >
            {"读取"}
          </button>
        </>
      );
    }

    const view = render(<CircleCropperHarness />);
    fireEvent.click(view.getByTestId("read-handle"));
    expect(latest.current).toEqual({ x: 224, y: 0, size: 448 });

    fireEvent.click(view.getByTestId("ava-crop-zoom-in"));
    fireEvent.click(view.getByTestId("ava-crop-right"));
    fireEvent.click(view.getByTestId("read-handle"));
    expect(latest.current).not.toBeNull();
    expect(latest.current?.size).toBeLessThan(448);
    expect(latest.current?.x).toBeGreaterThan(224);
  });
});

describe("WallpaperCropDialog keyboard handles and single-pointer toolbar", () => {
  const source = {
    blob: new Blob(["x"], { type: "image/png" }),
    previewUrl: "blob:wallpaper-preview",
    naturalWidth: 2000,
    naturalHeight: 1000,
    initialPreset: "16:9" as const,
  };

  test("focusable 8 resize handles resize via arrow keys and toolbar supports pan + free width/height steppers", async () => {
    const view = render(
      <>
        <LiveAnnouncer />
        <WallpaperCropDialog
          onApply={async () => undefined}
          onCancel={() => undefined}
          onReplaceFile={() => undefined}
          saving={false}
          source={source}
        />
      </>,
    );

    await waitFor(() => {
      expect(view.getByTestId("wallpaper-crop-stage")).toBeTruthy();
    });

    const handleIds = ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const;
    for (const id of handleIds) {
      const handle = view.getByTestId(`wallpaper-crop-handle-${id}`);
      expect(handle.tabIndex).toBe(0);
      expect(handle.getAttribute("aria-label")).toContain("方向键");
    }

    const beforeDims = view.getByTestId("wallpaper-crop-dimensions").textContent;
    const seHandle = view.getByTestId("wallpaper-crop-handle-se");
    seHandle.focus();
    fireEvent.keyDown(seHandle, { key: "ArrowLeft", shiftKey: true });
    const afterResizeDims = view.getByTestId(
      "wallpaper-crop-dimensions",
    ).textContent;
    expect(afterResizeDims).not.toBe(beforeDims);

    // Single-pointer directional pan pad works without dragging
    const boxBeforePan = view.getByTestId("wallpaper-crop-box").style.left;
    fireEvent.click(view.getByTestId("wallpaper-crop-pan-right"));
    const boxAfterPan = view.getByTestId("wallpaper-crop-box").style.left;
    expect(boxAfterPan).not.toBe(boxBeforePan);

    // Switch to free preset and use single-pointer width/height steppers
    fireEvent.click(view.getByTestId("wallpaper-crop-preset-free"));
    const freeStart = view.getByTestId("wallpaper-crop-dimensions").textContent;
    fireEvent.click(view.getByTestId("wallpaper-crop-width-dec"));
    const freeAfterWidth = view.getByTestId(
      "wallpaper-crop-dimensions",
    ).textContent;
    expect(freeAfterWidth).not.toBe(freeStart);

    fireEvent.click(view.getByTestId("wallpaper-crop-height-dec"));
    const freeAfterHeight = view.getByTestId(
      "wallpaper-crop-dimensions",
    ).textContent;
    expect(freeAfterHeight).not.toBe(freeAfterWidth);
  });
});

describe("ComposerDock accessible layout menu", () => {
  function renderDockInPane() {
    const view = render(
      <>
        <LiveAnnouncer />
        <div
          data-testid="chat-pane"
          style={{ position: "relative", width: 1000, height: 700 }}
        >
          <ComposerDock shape="card">
            <div className="composer-frame">{"输入框内容"}</div>
          </ComposerDock>
        </div>
      </>,
    );

    const pane = view.getByTestId("chat-pane");
    const box = view.container.querySelector<HTMLElement>(".chat-composer-box");
    const frame = view.container.querySelector<HTMLElement>(".composer-frame");
    const paneRect = {
      left: 0,
      top: 0,
      right: 1000,
      bottom: 700,
      width: 1000,
      height: 700,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect;
    const frameRect = {
      left: 180,
      top: 564,
      right: 820,
      bottom: 684,
      width: 640,
      height: 120,
      x: 180,
      y: 564,
      toJSON: () => ({}),
    } as DOMRect;

    pane.getBoundingClientRect = () => paneRect;
    if (box) box.getBoundingClientRect = () => frameRect;
    if (frame) frame.getBoundingClientRect = () => frameRect;

    return { view, box };
  }

  test("provides a single focusable desktop menu button for presets, steppers, persistence, and reset", async () => {
    const { view, box } = renderDockInPane();
    const trigger = view.getByTestId("composer-dock-layout-trigger");
    expect(trigger.tagName).toBe("BUTTON");
    expect(trigger.className).toContain("size-7");

    // 8 pointer handles remain hidden from AT so the composer gains only one tab stop.
    const handlesLayer = view.container.querySelector("[data-dock-handles]");
    expect(handlesLayer?.getAttribute("aria-hidden")).toBe("true");

    // Open menu and apply Wide preset
    await act(async () => {
      fireEvent.click(trigger);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByTestId("composer-dock-preset-wide")).toBeTruthy();
    });

    await act(async () => {
      fireEvent.click(view.getByTestId("composer-dock-preset-wide"));
      await Promise.resolve();
    });
    expect(box?.dataset.docked).toBe("true");
    const afterWide = readDockPrefs();
    expect(afterWide.wide?.w).toBe(840);

    // Re-open menu and step width, height, and vertical position
    await act(async () => {
      fireEvent.click(trigger);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(view.getByTestId("composer-dock-width-dec")).toBeTruthy();
    });

    fireEvent.click(view.getByTestId("composer-dock-width-dec"));
    expect(readDockPrefs().wide?.w).toBe(792);

    fireEvent.click(view.getByTestId("composer-dock-height-inc"));
    expect(readDockPrefs().wide?.h).toBe(156);

    fireEvent.click(view.getByTestId("composer-dock-bottom-inc"));
    expect(readDockPrefs().wide?.b).toBe(48);

    // Reset restores default layout and announces politely
    await act(async () => {
      fireEvent.click(view.getByTestId("composer-dock-reset"));
      await Promise.resolve();
    });
    expect(box?.dataset.docked).toBeUndefined();
    expect(readDockPrefs().wide).toBeUndefined();
    expect(document.querySelector('[role="status"]')?.textContent).toContain(
      "恢复默认",
    );
  });

  test("omits desktop layout menu on coarse-pointer devices", () => {
    setCoarsePointer(true);
    const { view } = renderDockInPane();
    expect(view.queryByTestId("composer-dock-layout-trigger")).toBeNull();
    expect(view.container.querySelector("[data-dock-handles]")).toBeNull();
  });

  test("omits desktop layout menu on narrow viewports (< 768px)", () => {
    setMediaState({ coarse: false, narrow: true });
    const { view } = renderDockInPane();
    expect(view.queryByTestId("composer-dock-layout-trigger")).toBeNull();
    expect(view.container.querySelector("[data-dock-handles]")).toBeNull();
  });
});
