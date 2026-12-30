"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const {
  MAX_CLIPBOARD_TEXT_LENGTH,
  registerClipboardIpc,
} = require("../src/main/clipboard-ipc");

function createHarness({ trusted = true } = {}) {
  const handlers = new Map();
  const writes = [];
  let nativeText = "native clipboard value";
  registerClipboardIpc({
    ipcMain: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    },
    clipboard: {
      writeText: async (text) => {
        nativeText = text;
        writes.push(text);
      },
      // Electron 45 main-process clipboard.readText() returns a Promise.
      readText: async () => nativeText,
    },
    isTrustedSender: (event) => trusted && event?.trustedFlag === true,
  });
  return {
    handlers,
    writes,
    invoke(channel, event, payload) {
      return handlers.get(channel)(event, payload);
    },
  };
}

describe("clipboard IPC bridge (main-process contract unit tests)", () => {
  it("writes and reads native clipboard for trusted top-frame sender", async () => {
    const h = createHarness();
    const event = { trustedFlag: true };
    assert.equal(await h.invoke("clipboard:write-text", event, "文本\nline2"), undefined);
    assert.deepEqual(h.writes, ["文本\nline2"]);
    assert.equal(await h.invoke("clipboard:read-text", event), "文本\nline2");
    assert.equal(await h.invoke("clipboard:write-text", event, ""), undefined);
    assert.equal(await h.invoke("clipboard:read-text", event), "");
  });

  it("rejects untrusted sender on both channels without touching native clipboard", async () => {
    const h = createHarness();
    await assert.rejects(
      h.invoke("clipboard:write-text", { trustedFlag: false }, "evil"),
      /来源不是受信任/,
    );
    await assert.rejects(
      h.invoke("clipboard:read-text", { trustedFlag: false }),
      /来源不是受信任/,
    );
    await assert.rejects(h.invoke("clipboard:write-text", {}, "evil"), /来源不是受信任/);
    assert.deepEqual(h.writes, []);
  });

  it("validates payload type and maximum length before touching native clipboard", async () => {
    const h = createHarness();
    const event = { trustedFlag: true };
    for (const bad of [123, null, undefined, { text: "obj" }, ["arr"]]) {
      await assert.rejects(
        h.invoke("clipboard:write-text", event, bad),
        /文本参数无效/,
      );
    }
    await assert.rejects(
      h.invoke("clipboard:write-text", event, "x".repeat(MAX_CLIPBOARD_TEXT_LENGTH + 1)),
      /文本参数无效/,
    );
    assert.deepEqual(h.writes, []);

    const longAllowed = "长".repeat(MAX_CLIPBOARD_TEXT_LENGTH);
    await h.invoke("clipboard:write-text", event, longAllowed);
    assert.equal(h.writes[0].length, MAX_CLIPBOARD_TEXT_LENGTH);
  });
});

function runPreload(relPath, { protocol = "https:", argOrigin = "https://bot.example.com", locationOrigin = argOrigin, extraArgs = [] } = {}) {
  const exposed = {};
  const invokes = [];
  const ipcRenderer = {
    invoke: async (channel, payload) => {
      invokes.push([channel, payload]);
      if (channel === "clipboard:read-text") return "from ipc";
      return { ok: true };
    },
    on() {},
    removeListener() {},
    send() {},
  };
  const contextBridge = {
    exposeInMainWorld(name, api) {
      exposed[name] = api;
    },
  };
  const documentElement = {
    getAttribute: () => null,
    classList: { contains: () => false },
  };
  const windowObj = {
    addEventListener() {},
    top: null,
  };
  windowObj.top = windowObj;
  const sandbox = {
    require: (id) => {
      if (id === "electron") return { contextBridge, ipcRenderer };
      throw new Error(`unexpected require ${id}`);
    },
    process: {
      platform: "win32",
      argv: [`--chisabot-origin=${argOrigin}`, ...extraArgs],
    },
    location: { protocol, origin: protocol === "file:" ? "file://" : locationOrigin },
    window: windowObj,
    document: { documentElement },
    MutationObserver: class {
      observe() {}
    },
    setTimeout,
    clearTimeout,
    Promise,
    URL,
  };
  const code = fs.readFileSync(path.join(__dirname, "..", "src", relPath), "utf8");
  vm.runInNewContext(code, sandbox, { filename: relPath });
  return { exposed, invokes };
}

describe("clipboard preload bridge (single exposed surface)", () => {
  it("web-preload exposes window.chisabotClipboard on trusted server origin and routes via IPC", async () => {
    const { exposed, invokes } = runPreload("web-preload.js");
    assert.ok(exposed.chisabotClipboard);
    assert.equal(exposed.chisabotPC.clipboard, undefined);
    await exposed.chisabotClipboard.writeText("网页复制");
    assert.deepEqual(invokes.at(-1), ["clipboard:write-text", "网页复制"]);
    assert.equal(await exposed.chisabotClipboard.readText(), "from ipc");
    assert.deepEqual(invokes.at(-1), ["clipboard:read-text", undefined]);
    await assert.rejects(exposed.chisabotClipboard.writeText(123), /字符串/);
  });

  it("web-preload does not expose clipboard bridge on foreign origin or subframe", async () => {
    const foreign = runPreload("web-preload.js", { locationOrigin: "https://evil.example.com" });
    assert.equal(foreign.exposed.chisabotClipboard, undefined);

    const sandboxedSubframeCode = fs.readFileSync(
      path.join(__dirname, "..", "src", "web-preload.js"),
      "utf8",
    );
    const exposed = {};
    const windowObj = { top: {}, addEventListener() {} };
    vm.runInNewContext(sandboxedSubframeCode, {
      require: () => ({ contextBridge: { exposeInMainWorld: (n, v) => (exposed[n] = v) }, ipcRenderer: { invoke: async () => ({}), on() {}, removeListener() {} } }),
      process: { platform: "win32", argv: ["--chisabot-origin=https://bot.example.com"] },
      location: { protocol: "https:", origin: "https://bot.example.com" },
      window: windowObj,
      document: { documentElement: { getAttribute: () => null, classList: { contains: () => false } } },
      MutationObserver: class { observe() {} },
      setTimeout,
      clearTimeout,
    });
    assert.equal(exposed.chisabotClipboard, undefined);
  });

  it("local UI preload exposes the same chisabotClipboard bridge for local pages", async () => {
    const { exposed } = runPreload("preload.js", { protocol: "file:", origin: "null" });
    assert.ok(exposed.chisabotClipboard);
    await exposed.chisabotClipboard.writeText("本地向导");
    assert.equal(await exposed.chisabotClipboard.readText(), "from ipc");
  });
});
