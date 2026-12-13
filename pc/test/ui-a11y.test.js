"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function createFakeElement(tag, id = "", attrs = {}) {
  const attributes = new Map();
  if (id) attributes.set("id", id);
  for (const [k, v] of Object.entries(attrs)) {
    attributes.set(k, String(v));
  }
  const classes = new Set();
  const listeners = new Map();
  const children = [];

  const el = {
    tagName: tag.toUpperCase(),
    id,
    textContent: "",
    disabled: false,
    focused: false,
    style: {},
    ownerDocument: null,
    children,
    classList: {
      add(...names) {
        for (const n of names) classes.add(n);
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
      },
      toggle(name, force) {
        if (force === undefined) {
          if (classes.has(name)) {
            classes.delete(name);
            return false;
          }
          classes.add(name);
          return true;
        }
        if (force) classes.add(name);
        else classes.delete(name);
        return Boolean(force);
      },
      contains(name) {
        return classes.has(name);
      },
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
    },
    removeAttribute(name) {
      attributes.delete(name);
    },
    hasAttribute(name) {
      return attributes.has(name);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchEvent(event) {
      const ev = {
        defaultPrevented: false,
        preventDefault() {
          this.defaultPrevented = true;
        },
        target: el,
        ...event,
      };
      for (const fn of listeners.get(ev.type) || []) {
        fn(ev);
      }
      return ev;
    },
    focus() {
      el.focused = true;
      if (el.ownerDocument) {
        el.ownerDocument.activeElement = el;
      }
    },
    querySelectorAll(selector) {
      if (selector === '[role="tab"]') {
        return children.filter((child) => child.getAttribute("role") === "tab");
      }
      return [];
    },
    append(...nodes) {
      for (const node of nodes) {
        node.ownerDocument = el.ownerDocument;
        children.push(node);
      }
    },
  };
  return el;
}

function loadUiHelpers() {
  const byId = new Map();
  const doc = {
    activeElement: null,
    getElementById(id) {
      return byId.get(id) || null;
    },
    register(el) {
      el.ownerDocument = doc;
      if (el.id) byId.set(el.id, el);
      for (const child of el.children) {
        doc.register(child);
      }
      return el;
    },
  };

  const sandbox = {
    console,
    document: doc,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
  };
  sandbox.globalThis = sandbox;

  const uiPath = path.resolve(__dirname, "../src/ui/ui.js");
  const source = fs.readFileSync(uiPath, "utf8");
  vm.runInNewContext(source, sandbox, { filename: uiPath });
  return { helpers: sandbox, doc };
}

describe("pc/src/ui/ui.js shared ARIA helpers", () => {
  it("setFieldError links and clears error IDs without dropping existing aria-describedby tokens", () => {
    const { helpers, doc } = loadUiHelpers();
    const server = doc.register(
      createFakeElement("input", "server", {
        "aria-describedby": "serverHint",
      }),
    );
    const serverHint = doc.register(createFakeElement("span", "serverHint"));
    const serverError = doc.register(createFakeElement("span", "serverError"));
    serverError.classList.add("hidden");

    const hasError = helpers.setFieldError(
      server,
      serverError,
      "服务器地址格式不对",
      {
        hintEl: serverHint,
        hideHintOnError: true,
      },
    );

    assert.equal(hasError, true);
    assert.equal(server.getAttribute("aria-invalid"), "true");
    assert.equal(
      server.getAttribute("aria-describedby"),
      "serverHint serverError",
    );
    assert.equal(serverError.textContent, "服务器地址格式不对");
    assert.equal(serverError.classList.contains("hidden"), false);
    assert.equal(serverHint.classList.contains("hidden"), true);

    // Calling setFieldError again does not duplicate error IDs
    helpers.setFieldError(server, serverError, "连接超时", {
      hintEl: serverHint,
      hideHintOnError: true,
    });
    assert.equal(
      server.getAttribute("aria-describedby"),
      "serverHint serverError",
    );
    assert.equal(serverError.textContent, "连接超时");

    // Clearing error removes serverError while preserving serverHint
    const cleared = helpers.setFieldError(server, serverError, "", {
      hintEl: serverHint,
      hideHintOnError: true,
    });
    assert.equal(cleared, false);
    assert.equal(server.getAttribute("aria-invalid"), null);
    assert.equal(server.getAttribute("aria-describedby"), "serverHint");
    assert.equal(serverError.textContent, "");
    assert.equal(serverError.classList.contains("hidden"), true);
    assert.equal(serverHint.classList.contains("hidden"), false);
  });

  it("setFieldError removes aria-describedby completely when no base hint exists", () => {
    const { helpers, doc } = loadUiHelpers();
    const pass = doc.register(createFakeElement("input", "pass"));
    const passError = doc.register(createFakeElement("span", "passError"));
    passError.classList.add("hidden");

    helpers.setFieldError(pass, passError, "账号或密码错误");
    assert.equal(pass.getAttribute("aria-invalid"), "true");
    assert.equal(pass.getAttribute("aria-describedby"), "passError");
    assert.equal(passError.classList.contains("hidden"), false);

    helpers.setFieldError(pass, passError, "");
    assert.equal(pass.getAttribute("aria-invalid"), null);
    assert.equal(pass.getAttribute("aria-describedby"), null);
    assert.equal(passError.classList.contains("hidden"), true);
  });

  it("initTablist manages roving tabindex, arrow keys, Home/End, disabled tabs, and paired panels", () => {
    const { helpers, doc } = loadUiHelpers();
    const tablist = createFakeElement("div", "deployModeTabs", {
      role: "tablist",
    });
    const tabAuto = createFakeElement("button", "tabAuto", {
      role: "tab",
      "aria-selected": "true",
      "aria-controls": "autoSshPane",
    });
    const tabDisabled = createFakeElement("button", "tabDisabled", {
      role: "tab",
      "aria-selected": "false",
      "aria-controls": "disabledPane",
    });
    tabDisabled.disabled = true;
    const tabManual = createFakeElement("button", "tabManual", {
      role: "tab",
      "aria-selected": "false",
      "aria-controls": "manualPane",
    });
    tablist.append(tabAuto, tabDisabled, tabManual);
    doc.register(tablist);

    const autoPane = doc.register(
      createFakeElement("div", "autoSshPane", { role: "tabpanel" }),
    );
    const disabledPane = doc.register(
      createFakeElement("div", "disabledPane", { role: "tabpanel" }),
    );
    const manualPane = doc.register(
      createFakeElement("div", "manualPane", { role: "tabpanel" }),
    );
    manualPane.classList.add("hidden");

    const changes = [];
    const ctrl = helpers.initTablist(tablist, {
      onChange(tab, idx) {
        changes.push(`${tab.id}:${idx}`);
      },
    });

    assert.equal(tabAuto.getAttribute("tabindex"), "0");
    assert.equal(tabManual.getAttribute("tabindex"), "-1");
    assert.equal(autoPane.classList.contains("hidden"), false);
    assert.equal(manualPane.classList.contains("hidden"), true);
    assert.equal(disabledPane.classList.contains("hidden"), true);

    // ArrowRight skips disabled tab and activates tabManual with focus
    const rightEv = tablist.dispatchEvent({
      type: "keydown",
      key: "ArrowRight",
      target: tabAuto,
    });
    assert.equal(rightEv.defaultPrevented, true);
    assert.equal(tabAuto.getAttribute("aria-selected"), "false");
    assert.equal(tabAuto.getAttribute("tabindex"), "-1");
    assert.equal(tabManual.getAttribute("aria-selected"), "true");
    assert.equal(tabManual.getAttribute("tabindex"), "0");
    assert.equal(doc.activeElement, tabManual);
    assert.equal(autoPane.classList.contains("hidden"), true);
    assert.equal(manualPane.classList.contains("hidden"), false);

    // ArrowRight wraps back to tabAuto
    tablist.dispatchEvent({
      type: "keydown",
      key: "ArrowRight",
      target: tabManual,
    });
    assert.equal(doc.activeElement, tabAuto);
    assert.equal(tabAuto.getAttribute("aria-selected"), "true");

    // ArrowLeft wraps to tabManual
    tablist.dispatchEvent({
      type: "keydown",
      key: "ArrowLeft",
      target: tabAuto,
    });
    assert.equal(doc.activeElement, tabManual);

    // Home jumps to first enabled tab, End jumps to last enabled tab
    tablist.dispatchEvent({ type: "keydown", key: "Home", target: tabManual });
    assert.equal(doc.activeElement, tabAuto);
    tablist.dispatchEvent({ type: "keydown", key: "End", target: tabAuto });
    assert.equal(doc.activeElement, tabManual);

    // Click activates tabAuto
    tabAuto.dispatchEvent({ type: "click" });
    assert.equal(tabAuto.getAttribute("aria-selected"), "true");
    assert.deepEqual(changes, [
      "tabManual:2",
      "tabAuto:0",
      "tabManual:2",
      "tabAuto:0",
      "tabManual:2",
      "tabAuto:0",
    ]);

    ctrl.destroy();
  });

  it("setProgress clamps values and updates aria-valuenow, fill width, and percentage label", () => {
    const { helpers, doc } = loadUiHelpers();
    const track = doc.register(
      createFakeElement("div", "deployProgress", {
        role: "progressbar",
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "aria-valuenow": "0",
      }),
    );
    const fill = doc.register(createFakeElement("span", "deployBar"));
    const label = doc.register(createFakeElement("span", "deployPercent"));

    assert.equal(
      helpers.setProgress(track, 43.4, { fillEl: fill, labelEl: label }),
      43,
    );
    assert.equal(track.getAttribute("aria-valuenow"), "43");
    assert.equal(fill.style.width, "43%");
    assert.equal(label.textContent, "43%");

    // Clamps above max and below min
    assert.equal(
      helpers.setProgress(track, 140, { fillEl: fill, labelEl: label }),
      100,
    );
    assert.equal(track.getAttribute("aria-valuenow"), "100");
    assert.equal(fill.style.width, "100%");
    assert.equal(label.textContent, "100%");

    assert.equal(
      helpers.setProgress(track, -15, { fillEl: fill, labelEl: label }),
      0,
    );
    assert.equal(track.getAttribute("aria-valuenow"), "0");
    assert.equal(fill.style.width, "0%");
    assert.equal(label.textContent, "0%");

    // Non-finite input falls back to min
    assert.equal(
      helpers.setProgress(track, Number.NaN, { fillEl: fill, labelEl: label }),
      0,
    );
    assert.equal(track.getAttribute("aria-valuenow"), "0");
  });

  it("asyncButton manages aria-hidden across all four states, hides decorative icons, and clears stale timers on re-init", async () => {
    const scheduled = [];
    const cleared = new Set();
    let nextTimerId = 1;
    const byId = new Map();
    const doc = {
      activeElement: null,
      getElementById(id) {
        return byId.get(id) || null;
      },
    };
    const sandbox = {
      console,
      document: doc,
      Date: { now: () => 1_000 },
      setTimeout(fn, delay) {
        const id = nextTimerId++;
        if (delay <= 300) {
          queueMicrotask(() => {
            if (!cleared.has(id)) fn();
          });
        } else {
          scheduled.push({ id, fn, delay });
        }
        return id;
      },
      clearTimeout(id) {
        cleared.add(id);
      },
      setInterval,
      clearInterval,
    };
    sandbox.globalThis = sandbox;
    const uiPath = path.resolve(__dirname, "../src/ui/ui.js");
    vm.runInNewContext(fs.readFileSync(uiPath, "utf8"), sandbox, {
      filename: uiPath,
    });

    function createAsyncFakeButton(initialHtml) {
      let html = initialHtml;
      let spanMap = new Map();
      const base = createFakeElement("button", "submit");
      base.dataset = {};
      Object.defineProperty(base, "innerHTML", {
        get() {
          return html;
        },
        set(nextHtml) {
          html = String(nextHtml);
          spanMap = new Map();
          const re = /<span class="(s-(?:idle|pending|success|error))" aria-hidden="(true|false)">([\s\S]*?)<\/span>/g;
          for (const m of html.matchAll(re)) {
            const spanEl = createFakeElement("span", "", {
              "aria-hidden": m[2],
            });
            spanEl.innerHTML = m[3];
            spanMap.set(`.${m[1]}`, spanEl);
          }
        },
      });
      base.querySelector = (selector) => {
        const key = selector.replace(/^:scope\s*>\s*/, "");
        return spanMap.get(key) || null;
      };
      return base;
    }

    const btn = createAsyncFakeButton("立即重启");
    const run = sandbox.asyncButton(btn, {
      pending: "正在重启…",
      success: "正在安装",
      error: "重启失败",
    });

    // Decorative icons carry aria-hidden="true"
    assert.ok(btn.innerHTML.includes('<i class="spin" aria-hidden="true"></i>'));
    assert.equal(
      (btn.innerHTML.match(/<svg aria-hidden="true"/g) || []).length,
      2,
    );

    // Initial state: only .s-idle exposed
    assert.equal(btn.dataset.state, "idle");
    assert.equal(btn.querySelector(".s-idle").getAttribute("aria-hidden"), "false");
    assert.equal(btn.querySelector(".s-pending").getAttribute("aria-hidden"), "true");
    assert.equal(btn.querySelector(".s-success").getAttribute("aria-hidden"), "true");
    assert.equal(btn.querySelector(".s-error").getAttribute("aria-hidden"), "true");

    // Transition: idle -> pending -> success -> idle
    let resolveWork;
    const p1 = run(
      () =>
        new Promise((resolve) => {
          resolveWork = resolve;
        }),
    );
    assert.equal(btn.dataset.state, "pending");
    assert.equal(btn.getAttribute("aria-busy"), "true");
    assert.equal(btn.querySelector(".s-idle").getAttribute("aria-hidden"), "true");
    assert.equal(btn.querySelector(".s-pending").getAttribute("aria-hidden"), "false");
    resolveWork("ok");
    assert.equal(await p1, "ok");
    assert.equal(btn.getAttribute("aria-busy"), null);
    assert.equal(btn.dataset.state, "success");
    assert.equal(btn.querySelector(".s-success").getAttribute("aria-hidden"), "false");
    assert.equal(btn.querySelector(".s-idle").getAttribute("aria-hidden"), "true");

    // Re-initializing cancels pending 1500ms reset timer cleanly
    const staleTimerId = scheduled[0]?.id;
    assert.ok(staleTimerId);
    const run2 = sandbox.asyncButton(btn, {
      pending: "正在准备…",
      success: "已完成",
      error: "失败",
    });
    assert.ok(cleared.has(staleTimerId));
    assert.equal(btn.dataset.state, "idle");
    assert.equal(btn.querySelector(".s-idle").innerHTML, "立即重启");

    // Transition: idle -> pending -> error -> idle
    scheduled.length = 0;
    const p2 = run2(async () => {
      throw new Error("boom");
    });
    await assert.rejects(p2, /boom/);
    assert.equal(btn.dataset.state, "error");
    assert.equal(btn.querySelector(".s-error").getAttribute("aria-hidden"), "false");
    assert.equal(btn.querySelector(".s-idle").getAttribute("aria-hidden"), "true");
    // Fire 2000ms reset timer
    assert.equal(scheduled.length, 1);
    scheduled[0].fn();
    assert.equal(btn.dataset.state, "idle");
    assert.equal(btn.querySelector(".s-idle").getAttribute("aria-hidden"), "false");
    assert.equal(btn.querySelector(".s-error").getAttribute("aria-hidden"), "true");
  });

  it("confirm.html, confirm.js, and approval.html provide accessible dialog semantics and non-empty #ok fallback", async () => {
    const confirmHtml = fs.readFileSync(
      path.resolve(__dirname, "../src/ui/confirm.html"),
      "utf8",
    );
    const approvalHtml = fs.readFileSync(
      path.resolve(__dirname, "../src/ui/approval.html"),
      "utf8",
    );

    // confirm.html alertdialog semantics + static #ok label
    assert.match(
      confirmHtml,
      /<main[^>]*role="alertdialog"[^>]*aria-modal="true"[^>]*aria-labelledby="title"[^>]*aria-describedby="desc"/,
    );
    assert.match(confirmHtml, /<button id="ok"[^>]*>确定<\/button>/);

    // approval.html alertdialog semantics
    assert.match(
      approvalHtml,
      /<main[^>]*role="alertdialog"[^>]*aria-modal="true"[^>]*aria-labelledby="title"[^>]*aria-describedby="summary"/,
    );

    // confirm.js trims whitespace-only confirmLabel back to "确定"
    const titleEl = createFakeElement("h1", "title");
    const descEl = createFakeElement("p", "desc");
    const okEl = createFakeElement("button", "ok");
    const cancelEl = createFakeElement("button", "cancel");
    const elements = { title: titleEl, desc: descEl, ok: okEl, cancel: cancelEl };
    const doc = {
      activeElement: null,
      getElementById: (id) => elements[id] || null,
      addEventListener() {},
    };
    const sandbox = {
      document: doc,
      fitDialog() {},
      window: {
        close() {},
        chisa: {
          invoke: async (channel) => {
            if (channel === "confirm:current") {
              return {
                id: "c-1",
                title: "关闭确认",
                description: "确认后将关闭",
                confirmLabel: "   ",
              };
            }
            return null;
          },
        },
      },
    };
    const confirmJsPath = path.resolve(__dirname, "../src/ui/confirm.js");
    vm.runInNewContext(fs.readFileSync(confirmJsPath, "utf8"), sandbox, {
      filename: confirmJsPath,
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(okEl.textContent, "确定");
    assert.equal(titleEl.textContent, "关闭确认");
    assert.equal(descEl.textContent, "确认后将关闭");
  });
});
