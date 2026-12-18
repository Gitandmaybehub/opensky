const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { readFileSync, existsSync } = require("node:fs");
const { createRequire } = require("node:module");
const path = require("node:path");
const { compileFunction } = require("node:vm");

const tr = (text) => text;

// The real menu bar code on a Mac, with a fake menu bar.
function macTray() {
  const trays = [];
  class Tray extends EventEmitter {
    constructor(image) {
      super();
      this.images = [image];
      trays.push(this);
    }
    setToolTip() {}
    setImage(image) {
      this.images.push(image);
    }
    setContextMenu() {}
    destroy() {}
  }
  const electron = {
    app: Object.assign(new EventEmitter(), {
      dock: { setMenu() {}, show() {}, hide() {} },
    }),
    ipcMain: new EventEmitter(),
    Tray,
    Menu: { buildFromTemplate: (items) => items },
    nativeImage: {
      createFromPath: (file) => ({
        file: path.basename(file),
        setTemplateImage(on) {
          this.template = on;
        },
        resize() {
          return this;
        },
      }),
    },
  };
  const file = require.resolve("../app/presence");
  const load = createRequire(file);
  const module = { exports: {} };
  compileFunction(
    readFileSync(file, "utf8"),
    ["require", "module", "process", "__dirname"],
    { filename: file },
  )(
    (name) => (name === "electron" ? electron : load(name)),
    module,
    { platform: "darwin", execPath: "Opensky" },
    path.dirname(file),
  );
  const state = { tr, keys: ["⌥", "Space"], busy: false, listening: false };
  const did = [];
  const presence = new module.exports.Presence({
    state: () => state,
    choose: (id) => did.push("choose " + id),
    open: () => did.push("open"),
    toggle: () => did.push("toggle"),
    tr,
  });
  // The menu itself is a window. Here it only says that it opened.
  presence.popup = () => did.push("menu");
  presence.apply("bar");
  return { presence, tray: trays[0], trays, state, did };
}

test("on a Mac a click on the menu bar icon starts or stops listening", () => {
  const { tray, trays, did } = macTray();
  assert.equal(trays.length, 1);
  tray.emit("click");
  tray.emit("click");
  assert.deepEqual(did, ["toggle", "toggle"]);
  // The other button opens the menu, and never toggles.
  tray.emit("right-click");
  assert.deepEqual(did, ["toggle", "toggle", "menu"]);
});

test("the menu bar icon lights up while Opensky listens or works", () => {
  const { presence, tray, state } = macTray();
  const shown = () => tray.images.at(-1);
  assert.equal(shown().file, "waveTemplate.png");
  assert.equal(shown().template, true);
  state.listening = true;
  presence.refresh();
  assert.equal(shown().file, "waveOn.png");
  assert.equal(shown().template, false);
  // While it stays lit, the picture isn't set again.
  const count = tray.images.length;
  presence.refresh();
  state.busy = true;
  presence.refresh();
  state.listening = false;
  presence.refresh();
  assert.equal(tray.images.length, count);
  assert.equal(shown().file, "waveOn.png");
  state.busy = false;
  presence.refresh();
  assert.equal(shown().file, "waveTemplate.png");
  assert.equal(shown().template, true);
});

test("every picture for the menu bar icon is there", () => {
  for (const name of [
    "waveTemplate.png",
    "waveTemplate@2x.png",
    "waveOn.png",
    "waveOn@2x.png",
  ])
    assert.ok(
      existsSync(path.join(__dirname, "../assets", name)),
      name + " is missing",
    );
});
