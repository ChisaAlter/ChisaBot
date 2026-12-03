"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const {
  DEFAULT_CHAT_BOUNDS,
  MIN_CHAT_BOUNDS,
  captureWindowBounds,
  effectiveMinBounds,
  resolveInitialChatBounds,
  sameWindowBounds,
  sanitizeWindowBounds,
} = require("../src/window-bounds");
const { UPDATE_SIZE } = require("../src/window-chrome");
const { DEFAULT_WIDTH, DEFAULT_HEIGHT } = require("../src/update-placement");
const { createConfig } = require("../src/config");

test("updater window dimensions use compact 520x400 baseline", () => {
  assert.equal(UPDATE_SIZE.width, 520);
  assert.equal(UPDATE_SIZE.height, 400);
  assert.equal(DEFAULT_WIDTH, 520);
  assert.equal(DEFAULT_HEIGHT, 400);
});

test("sanitizeWindowBounds rejects malformed data and minimized sentinel coordinates", () => {
  assert.equal(sanitizeWindowBounds(null), null);
  assert.equal(sanitizeWindowBounds({ v: 2, normalBounds: { x: 0, y: 0, width: 800, height: 600 } }), null);
  assert.equal(sanitizeWindowBounds({ v: 1, normalBounds: { x: -32000, y: -32000, width: 1200, height: 800 } }), null);
  assert.equal(sanitizeWindowBounds({ v: 1, normalBounds: { x: 10, y: 10, width: 200, height: 600 } }), null);

  const validNegativeMonitor = sanitizeWindowBounds({
    v: 1,
    normalBounds: { x: -1200, y: -120, width: 1100, height: 760 },
    maximized: true,
    displayId: 2,
  });
  assert.deepEqual(validNegativeMonitor, {
    v: 1,
    normalBounds: { x: -1200, y: -120, width: 1100, height: 760 },
    maximized: true,
    displayId: 2,
  });

  // 超宽左副屏负坐标（如 -16800）合法保留，不应被 -32000 最小化哨兵误杀
  const wideLeftMonitor = sanitizeWindowBounds({
    v: 1,
    normalBounds: { x: -16800, y: 100, width: 1100, height: 700 },
    maximized: false,
    displayId: 3,
  });
  assert.deepEqual(wideLeftMonitor, {
    v: 1,
    normalBounds: { x: -16800, y: 100, width: 1100, height: 700 },
    maximized: false,
    displayId: 3,
  });
});

test("resolveInitialChatBounds restores valid multi-monitor bounds and clamps disconnected screens", () => {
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

  // 拔掉左侧副屏后，窗口居中收敛回主屏工作区且不大于工作区尺寸
  const unplugged = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: -1600, y: 80, width: 1100, height: 820 },
      maximized: true,
      displayId: 2,
    },
    [displays[0]],
  );
  assert.equal(unplugged.width, 1100);
  assert.equal(unplugged.height, 820);
  assert.equal(unplugged.x, 410);
  assert.equal(unplugged.y, 110);
  assert.equal(unplugged.maximized, true);

  // 原矩形超出单屏工作区宽高时自动钳位回工作区
  const oversized = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: 200, y: 80, width: 2200, height: 1200 },
      maximized: false,
      displayId: 1,
    },
    [displays[0]],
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

  // 高 DPI 屏幕（如 1080p@200%，工作区 960x500 DIP）：最小高度自适应工作区，首开与恢复均不越界，且允许合法 500px 持久化
  const hidpiDisplay = [{ id: 10, workArea: { x: 0, y: 0, width: 960, height: 500 } }];
  const hidpiFirst = resolveInitialChatBounds(null, hidpiDisplay);
  assert.equal(hidpiFirst.width, 960);
  assert.equal(hidpiFirst.height, 500);
  assert.equal(hidpiFirst.minWidth, 380);
  assert.equal(hidpiFirst.minHeight, 500);

  const hidpiSaved = sanitizeWindowBounds({
    v: 1,
    normalBounds: { x: 20, y: 0, width: 800, height: 500 },
    maximized: false,
    displayId: 10,
  });
  assert.ok(hidpiSaved && hidpiSaved.normalBounds.height === 500);
  const hidpiRestored = resolveInitialChatBounds(
    { v: 1, normalBounds: { x: 20, y: 60, width: 800, height: 700 }, maximized: false, displayId: 10 },
    hidpiDisplay,
  );
  assert.equal(hidpiRestored.height, 500);
  assert.equal(hidpiRestored.minHeight, 500);
  assert.equal(hidpiRestored.y, 0);
  assert.ok(hidpiRestored.y + hidpiRestored.height <= 500);
});

test("captureWindowBounds preserves pre-maximize normalBounds and skips destroyed windows", () => {
  assert.equal(captureWindowBounds(null), null);
  assert.equal(captureWindowBounds({ isDestroyed: () => true }), null);

  const captured = captureWindowBounds(
    {
      isDestroyed: () => false,
      isMaximized: () => true,
      getNormalBounds: () => ({ x: 140, y: 90, width: 1080, height: 740 }),
    },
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

test("main persists normal bounds synchronously before fast compact toggle and on destroy", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/main.js"), "utf8");
  const start = source.indexOf("let chatOffline = false;");
  const end = source.indexOf("\n// ---------- 托盘", start);
  assert.ok(start > 0 && end > start);

  let compact = false;
  let stored = {};
  class Window extends EventEmitter {
    constructor(opts) {
      super();
      this.opts = opts;
      this.bounds = { x: opts.x ?? 80, y: opts.y ?? 60, width: opts.width, height: opts.height };
      this.max = false;
      this.destroyed = false;
      this.webContents = new EventEmitter();
      this.webContents.setWindowOpenHandler = () => {};
    }
    loadURL() { return Promise.resolve(); }
    loadFile() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    isMaximized() { return this.max; }
    getNormalBounds() { return { ...this.bounds }; }
    setMenu() {}
    setMinimumSize() {}
    show() {}
    focus() {}
    destroy() { this.destroyed = true; this.emit("closed"); }
  }

  const windows = { chat: null };
  const api = vm.runInNewContext(
    `${source.slice(start, end)}\n({openChat,compactWindows,windows})`,
    {
      windows,
      BrowserWindow: Window,
      config: {
        get: () => ({ serverUrl: "https://chat.example", ...stored }),
        peek: () => ({ serverUrl: "https://chat.example", ...stored }),
        set: (patch) => { stored = { ...stored, ...patch }; },
      },
      path,
      __dirname,
      PARTITION: "owned-bounds-test",
      UI: "/ui",
      UI_URL: "file:///ui/",
      WINDOW_ICON: "icon",
      windowBackground: () => "#fff",
      netFetch: () => {},
      cookieHeaderFor: async () => "",
      localWeb: { probeVersion: async () => null },
      agent: { reconnectNow() {} },
      shell: { openExternal() {} },
      loginUrl: () => false,
      openLogin() {},
      sessionExpired() {},
      compactWindows: () => ({
        watch() {},
        isCompact: () => compact,
        isTransitioning: () => false,
        toggle(win) {
          compact = !compact;
          win.bounds = { x: 1480, y: 12, width: 420, height: 860 };
        },
      }),
      placeUpdateWindow() {},
      windowBounds: require("../src/window-bounds"),
      screen: {
        getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } }],
        getDisplayMatching: () => ({ id: 1 }),
      },
      pendingDeepLink: null,
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => ({ unref() {} }),
      clearTimeout() {},
      URL,
      AbortController,
      AbortSignal,
      setImmediate,
      quitting: false,
    },
  );

  const win = api.openChat();
  // 用户刚拖动/放大正常窗体，尚未等到 250ms 防抖就切入小窗，再触发 destroy()（如 sessionExpired）
  win.bounds = { x: 260, y: 90, width: 1320, height: 880 };
  win.max = true;
  win.emit("resize");
  compact = true;
  win.bounds = { x: 1480, y: 12, width: 420, height: 860 };
  win.emit("resize");
  win.destroy();

  assert.deepEqual(stored.chatWindowBounds, {
    v: 1,
    normalBounds: { x: 260, y: 90, width: 1320, height: 880 },
    maximized: true,
    displayId: 1,
  });
  assert.ok(typeof effectiveMinBounds === "function");
});

test("tiny workArea (300x350) round-trips capture and restore while still rejecting malformed bounds", () => {
  const tinyDisplay = [
    { id: 9, workArea: { x: 0, y: 0, width: 300, height: 350 } },
  ];
  const initial = resolveInitialChatBounds(null, tinyDisplay);
  assert.equal(initial.width, 300);
  assert.equal(initial.height, 350);
  assert.equal(initial.minWidth, 300);
  assert.equal(initial.minHeight, 350);

  const captured = captureWindowBounds(
    {
      isDestroyed: () => false,
      isMaximized: () => false,
      getNormalBounds: () => ({ x: 0, y: 0, width: 300, height: 350 }),
    },
    { getDisplayMatching: () => tinyDisplay[0] },
  );
  assert.deepEqual(captured, {
    v: 1,
    normalBounds: { x: 0, y: 0, width: 300, height: 350 },
    maximized: false,
    displayId: 9,
  });

  const restored = resolveInitialChatBounds(captured, tinyDisplay);
  assert.deepEqual(restored, {
    x: 0,
    y: 0,
    width: 300,
    height: 350,
    minWidth: 300,
    minHeight: 350,
    maximized: false,
    restored: true,
  });

  // 仍然拒绝 120x120 畸形极小矩形（低于 HARD_MIN_CHAT_BOUNDS）
  const malformed = captureWindowBounds(
    {
      isDestroyed: () => false,
      isMaximized: () => false,
      getNormalBounds: () => ({ x: 0, y: 0, width: 120, height: 120 }),
    },
    { getDisplayMatching: () => tinyDisplay[0] },
  );
  assert.equal(malformed, null);

  // 拔掉 300x350 极小副屏仅剩主屏后，不丢弃合法历史与最大化状态，应裁剪回主屏最小尺寸并居中
  const primaryOnly = [
    { id: 1, workArea: { x: 0, y: 0, width: 1920, height: 1040 } },
  ];
  const migratedFromTiny = resolveInitialChatBounds(
    {
      v: 1,
      normalBounds: { x: -300, y: 0, width: 300, height: 350 },
      maximized: true,
      displayId: 9,
    },
    primaryOnly,
  );
  assert.deepEqual(migratedFromTiny, {
    x: 770,
    y: 240,
    width: 380,
    height: 560,
    minWidth: 380,
    minHeight: 560,
    maximized: true,
    restored: true,
  });

  // 120x120 历史即使有极小屏或主屏记录也应继续被拒绝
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
