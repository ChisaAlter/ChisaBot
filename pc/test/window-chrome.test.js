"use strict";

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  appWindowOptions,
  chromeOptions,
  updateWindowOptions,
} = require("../src/window-chrome");

describe("window chrome: frameless rounded shells", () => {
  it("gives Windows and Linux main/settings windows a frameless DWM-rounded shell", () => {
    for (const platform of ["win32", "linux"]) {
      const opts = appWindowOptions(platform, { background: "#123456" });
      assert.equal(opts.frame, false);
      assert.equal(opts.thickFrame, true);
      assert.equal(opts.roundedCorners, true);
      assert.equal(opts.transparent, false);
      assert.equal(opts.hasShadow, true);
      assert.equal(opts.backgroundColor, "#123456");
    }
  });

  it("keeps native hiddenInset traffic lights on macOS", () => {
    const opts = appWindowOptions("darwin", { background: "#abcdef" });
    assert.equal(opts.frame, false);
    assert.equal(opts.titleBarStyle, "hiddenInset");
    assert.equal(opts.transparent, false);
    assert.equal(opts.hasShadow, true);
    assert.equal(opts.backgroundColor, "#abcdef");
    assert.equal("thickFrame" in opts, false);
    assert.equal("roundedCorners" in opts, false);
  });

  it("rounds DWM popup windows and the update window while keeping clip popups transparent", () => {
    const dwm = chromeOptions("dwm");
    assert.equal(dwm.roundedCorners, true);
    assert.equal(dwm.thickFrame, true);
    assert.equal(dwm.titleBarStyle, "hiddenInset");

    const clip = chromeOptions("clip");
    assert.equal(clip.roundedCorners, undefined);
    assert.equal(clip.transparent, true);

    const update = updateWindowOptions();
    assert.equal(update.roundedCorners, true);
    assert.equal(update.titleBarStyle, "hiddenInset");
  });
});
