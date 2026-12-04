"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  DEFAULT_CHAT_BOUNDS,
  MIN_CHAT_BOUNDS,
  attachChatWindowBoundsTracker,
  captureWindowBounds,
  effectiveMinBounds,
  resolveInitialChatBounds,
  sameWindowBounds,
  sanitizeWindowBounds,
} = require("../src/window-bounds");
const { UPDATE_SIZE } = require("../src/window-chrome");
const { DEFAULT_WIDTH, DEFAULT_HEIGHT } = require("../src/update-placement");
const { createConfig } = require("../src/config");

function createFakeTrackerWindow({
  bounds = { x: 100, y: 80, width: 1200, height: 800 },
  maximized = false,
  minimized = false,
  destroyed = false,
} = {}) {
  const win = new EventEmitter();
  win._bounds = { ...bounds };
  win._max = maximized;
  win._min = minimized;
  win._destroyed = destroyed;
  win.isDestroyed = () => win._destroyed;
  win.isMinimized = () => win._min;
  win.isMaximized = () => win._max;
  win.getNormalBounds = () => ({ ...win._bounds });
  win.destroy = () => {
    win._destroyed = true;
    win.emit("closed");
  };
  return win;
}

function createFakeScreen(displays) {
  return {
    getAllDisplays: () => displays,
    getDisplayMatching: (rect) =>
      displays.find((d) => rect.x >= d.workArea.x && rect.x < d.workArea.x + d.workArea.width) ||
      displays[0],
  };
}

test("updater window dimensions use compact 520x400 baseline", () => {
  assert.equal(UPDATE_SIZE.width, 520);
  assert.equal(UPDATE_SIZE.height, 400);
  assert.equal(DEFAULT_WIDTH, 520);
  assert.equal(DEFAULT_HEIGHT, 400);
});

test("sanitizeWindowBounds rejects malformed data and minimized sentinel coordinates", () => {
  assert.equal(sanitizeWindowBounds(null), null);
  assert.equal(
    sanitizeWindowBounds({ v: 2, normalBounds: { x: 0, y: 0, width: 800, height: 600 } }),
    null,
  );
  assert.equal(
    sanitizeWindowBounds({ v: 1, normalBounds: { x: -32000, y: -32000, width: 1200, height: 800 } }),
    null,
  );
  assert.equal(
    sanitizeWindowBounds({ v: 1, normalBounds: { x: 10, y: 10, width: 200, height: 600 } }),
    null,
  );
});

test("sanitizeWindowBounds keeps negative coordinates for left displays", () => {
  assert.deepEqual(
    sanitizeWindowBounds({
      v: 1,
      normalBounds: { x: -1200, y: -120, width: 1100, height: 760 },
      maximized: true,
      displayId: 2,
    }),
    {
      v: 1,
      normalBounds: { x: -1200, y: -120, width: 1100, height: 760 },
      maximized: true,
      displayId: 2,
    },
  );
  assert.deepEqual(
    sanitizeWindowBounds({
      v: 1,
      normalBounds: { x: -16800, y: 100, width: 1100, height: 700 },
      maximized: false,
      displayId: 3,
    }),
    {
      v: 1,
      normalBounds: { x: -16800, y: 100, width: 1100, height: 700 },
      maximized: false,
      displayId: 3,
    },
  );
});

test("resolveInitialChatBounds defaults on first launch and restores matching multi-monitor bounds", () => {
  const displays = [
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
    { id: 2, workArea: { x: -1920, y: 0, width: 1920, height: 1080 } },
  ];

  const firstLaunch = resolveInitialChatBounds(null, displays);
  assert.equal(firstLaunch.width, DEFAULT_CHAT_BOUNDS.width);
  assert.equal(firstLaunch.height, DEFAULT_CHAT_BOUNDS.height);
  assert.equal(firstLaunch.maximized, false);
  assert.equal(firstLaunch.restored, false);

  const onLeftMonitor = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: -1600, y: 80, width: 1100, height: 820 },
      maximized: false,
      displayId: 2,
    },
    displays,
  );
  assert.deepEqual(onLeftMonitor, {
    x: -1600,
    y: 80,
    width: 1100,
    height: 820,
    minWidth: 380,
    minHeight: 560,
    maximized: false,
    restored: true,
  });
});

test("resolveInitialChatBounds recenters when saved monitor is unplugged and clamps oversized bounds", () => {
  const primary = { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } };

  const unplugged = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: -1600, y: 80, width: 1100, height: 820 },
      maximized: true,
      displayId: 2,
    },
    [primary],
  );
  assert.equal(unplugged.width, 1100);
  assert.equal(unplugged.height, 820);
  assert.equal(unplugged.x, 410);
  assert.equal(unplugged.y, 110);
  assert.equal(unplugged.maximized, true);

  const oversized = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: 200, y: 80, width: 2200, height: 1200 },
      maximized: false,
      displayId: 1,
    },
    [primary],
  );
  assert.deepEqual(oversized, {
    x: 0,
    y: 0,
    width: 1920,
    height: 1040,
    minWidth: 380,
    minHeight: 560,
    maximized: false,
    restored: true,
  });
});

test("HiDPI workArea (960x500) preserves user height below 500 without force-clamping back up", () => {
  const hidpiDisplay = [{ id: 10, workArea: { x: 0, y: 0, width: 960, height: 500 } }];
  const eff = effectiveMinBounds(hidpiDisplay[0].workArea);
  assert.equal(eff.minWidth, 380);
  assert.equal(eff.minHeight, 360);

  const firstLaunch = resolveInitialChatBounds(null, hidpiDisplay);
  assert.equal(firstLaunch.width, 960);
  assert.equal(firstLaunch.height, 500);
  assert.equal(firstLaunch.minWidth, 380);
  assert.equal(firstLaunch.minHeight, 360);

  const captured480 = captureWindowBounds(
    createFakeTrackerWindow({
      bounds: { x: 40, y: 10, width: 800, height: 480 },
      maximized: false,
    }),
    createFakeScreen(hidpiDisplay),
  );
  assert.equal(captured480?.normalBounds.height, 480);

  const restored480 = resolveInitialChatBounds(captured480, hidpiDisplay);
  assert.equal(restored480.height, 480);
  assert.equal(restored480.minHeight, 360);
  assert.equal(restored480.restored, true);

  const clampedTall = resolveInitialChatBounds(
    { v: 1, normalBounds: { x: 20, y: 60, width: 800, height: 700 }, maximized: false, displayId: 10 },
    hidpiDisplay,
  );
  assert.equal(clampedTall.height, 500);
  assert.equal(clampedTall.y, 0);
  assert.ok(clampedTall.y + clampedTall.height <= 500);
});

test("captureWindowBounds preserves pre-maximize normalBounds and skips destroyed or minimized windows", () => {
  assert.equal(captureWindowBounds(null), null);
  assert.equal(captureWindowBounds(createFakeTrackerWindow({ destroyed: true })), null);
  assert.equal(
    captureWindowBounds(createFakeTrackerWindow({ minimized: true, maximized: false })),
    null,
  );

  const captured = captureWindowBounds(
    createFakeTrackerWindow({
      bounds: { x: 140, y: 90, width: 1080, height: 740 },
      maximized: true,
    }),
    { getDisplayMatching: () => ({ id: 42 }) },
  );
  assert.deepEqual(captured, {
    v: 1,
    normalBounds: { x: 140, y: 90, width: 1080, height: 740 },
    maximized: true,
    displayId: 42,
  });
  assert.equal(sameWindowBounds(captured, { ...captured }), true);
  assert.equal(sameWindowBounds(captured, { ...captured, maximized: false }), false);
  assert.ok(MIN_CHAT_BOUNDS.minWidth === 380 && MIN_CHAT_BOUNDS.minHeight === 560);
});

test("config persists chatWindowBounds across reload", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chisa-bounds-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bounds = {
    v: 1,
    normalBounds: { x: 240, y: 120, width: 1180, height: 820 },
    maximized: true,
    displayId: 7,
  };
  const cfg1 = createConfig({ dir, safeStorage: null });
  cfg1.set({ chatWindowBounds: bounds });
  await cfg1.flush();

  const cfg2 = createConfig({ dir, safeStorage: null });
  assert.deepEqual(cfg2.get().chatWindowBounds, bounds);
});

test("attachChatWindowBoundsTracker preserves maximized state when minimized or before reveal", () => {
  const savedInitial = {
    v: 1,
    normalBounds: { x: 100, y: 60, width: 1200, height: 820 },
    maximized: true,
    displayId: 1,
  };
  let stored = { chatWindowBounds: savedInitial };
  const win = createFakeTrackerWindow({
    bounds: savedInitial.normalBounds,
    maximized: false,
    minimized: false,
  });
  const screenApi = createFakeScreen([
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  ]);
  const tracker = attachChatWindowBoundsTracker(win, {
    config: {
      peek: () => stored,
      set: (patch) => {
        stored = { ...stored, ...patch };
      },
    },
    screen: screenApi,
    debounceMs: 0,
  });

  win._bounds = { x: 220, y: 120, width: 1000, height: 700 };
  win.emit("resize");
  tracker.flushNow();
  assert.deepEqual(stored.chatWindowBounds, savedInitial);

  win._bounds = { x: 260, y: 90, width: 1320, height: 880 };
  win._max = true;
  tracker.markRevealed();

  win._min = true;
  win._max = false;
  win.emit("resize");
  win.emit("move");
  tracker.flushNow();
  assert.equal(stored.chatWindowBounds.maximized, true);
  assert.deepEqual(stored.chatWindowBounds.normalBounds, {
    x: 260,
    y: 90,
    width: 1320,
    height: 880,
  });
});

test("attachChatWindowBoundsTracker preserves normal bounds across fast compact toggle and destroy", () => {
  let compact = false;
  let stored = {};
  const win = createFakeTrackerWindow({
    bounds: { x: 80, y: 60, width: 1200, height: 800 },
    maximized: false,
  });
  const screenApi = createFakeScreen([
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  ]);
  const tracker = attachChatWindowBoundsTracker(win, {
    config: {
      peek: () => stored,
      set: (patch) => {
        stored = { ...stored, ...patch };
      },
    },
    screen: screenApi,
    isSuppressed: () => compact,
    debounceMs: 1000,
  });
  tracker.markRevealed();

  win._bounds = { x: 260, y: 90, width: 1320, height: 880 };
  win._max = true;
  win.emit("resize");
  tracker.refreshSnapshot();
  compact = true;
  win._bounds = { x: 1480, y: 12, width: 420, height: 860 };
  win._max = false;
  win.emit("resize");
  win.destroy();

  assert.deepEqual(stored.chatWindowBounds, {
    v: 1,
    normalBounds: { x: 260, y: 90, width: 1320, height: 880 },
    maximized: true,
    displayId: 1,
  });
});

test("tiny workArea (300x350) round-trips capture and restore", () => {
  const tinyDisplay = [
    { id: 9, workArea: { x: 0, y: 0, width: 300, height: 350 } },
  ];
  const initial = resolveInitialChatBounds(null, tinyDisplay);
  assert.equal(initial.width, 300);
  assert.equal(initial.height, 350);
  assert.equal(initial.minWidth, 300);
  assert.equal(initial.minHeight, 350);

  const captured = captureWindowBounds(
    createFakeTrackerWindow({
      bounds: { x: 0, y: 0, width: 300, height: 350 },
      maximized: false,
    }),
    { getDisplayMatching: () => tinyDisplay[0] },
  );
  assert.deepEqual(captured, {
    v: 1,
    normalBounds: { x: 0, y: 0, width: 300, height: 350 },
    maximized: false,
    displayId: 9,
  });

  assert.deepEqual(resolveInitialChatBounds(captured, tinyDisplay), {
    x: 0,
    y: 0,
    width: 300,
    height: 350,
    minWidth: 300,
    minHeight: 350,
    maximized: false,
    restored: true,
  });
});

test("tiny workArea still rejects malformed bounds and migrates when unplugged to primary display", () => {
  const tinyDisplay = [
    { id: 9, workArea: { x: 0, y: 0, width: 300, height: 350 } },
  ];
  const primaryOnly = [
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  ];

  assert.equal(
    captureWindowBounds(
      createFakeTrackerWindow({ bounds: { x: 0, y: 0, width: 120, height: 120 } }),
      { getDisplayMatching: () => tinyDisplay[0] },
    ),
    null,
  );

  assert.deepEqual(
    resolveInitialChatBounds(
      {
        v: 1,
        normalBounds: { x: -300, y: 0, width: 300, height: 350 },
        maximized: true,
        displayId: 9,
      },
      primaryOnly,
    ),
    {
      x: 770,
      y: 240,
      width: 380,
      height: 560,
      minWidth: 380,
      minHeight: 560,
      maximized: true,
      restored: true,
    },
  );

  const rejectedHistory = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: 0, y: 0, width: 120, height: 120 },
      maximized: true,
      displayId: 1,
    },
    primaryOnly,
  );
  assert.equal(rejectedHistory.restored, false);
  assert.equal(rejectedHistory.maximized, false);
});
