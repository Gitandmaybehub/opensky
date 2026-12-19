const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { compileFunction } = require("node:vm");
const { EventEmitter } = require("node:events");
const { setTimeout: wait } = require("node:timers/promises");

// The real main process with no windows, no microphone and no real input.
// Electron, the keyboard and mouse, and window mode are fakes that record
// what Opensky asked of them.
function desktop(t, platform = "darwin", { config = {} } = {}) {
  const state = {
    frame: 1,
    keys: [],
    clicks: [],
    scrolls: [],
    approvals: [],
    ui: [],
    commands: [],
    runs: [],
    clients: [],
    x: 500,
    typing: false,
    typedLately: () => false,
    said: [],
  };
  const driver = {
    typing: () => state.typing,
    typedLately: (ms) => state.typedLately(ms),
    move() {},
    pressing: () => false,
    click: (p) => state.clicks.push([p.x, p.y]),
    scroll: (dy) => state.scrolls.push(dy),
    press: (key) => state.keys.push(key),
    type: (text) => state.keys.push(text),
    ...(platform === "linux" && { keyboardTarget: async () => "editor" }),
  };
  const ipcMain = new EventEmitter();
  ipcMain.handle = () => {};
  const bounds = { x: 0, y: 0, width: 1000, height: 1000 };
  class Client {
    constructor(key, callbacks) {
      this.callbacks = callbacks;
      this.speech = { recognize: () => "" };
      this.interrupted = 0;
      this.closed = 0;
      state.clients.push(this);
    }
    interrupt() {
      this.interrupted++;
    }
    close() {
      this.closed++;
    }
  }
  const mocks = {
    electron: {
      app: {
        requestSingleInstanceLock: () => false,
        quit() {},
        on() {},
        getApplicationNameForProtocol: () => "Safari",
      },
      ipcMain,
      globalShortcut: {
        register() {},
        unregister() {},
        isRegistered: () => false,
      },
      systemPreferences: { isTrustedAccessibilityClient: () => true },
      screen: {
        getPrimaryDisplay: () => ({ bounds }),
        getCursorScreenPoint: () => ({ x: state.x, y: 500 }),
        dipToScreenPoint: (point) => point,
      },
    },
    "./native": driver,
    "./linux": { linux: () => driver },
    "./updates": { Updates: class {} },
    "./codex": { Subscription: Client, Server: class {} },
    "./controls/platform": {
      platformAccess: () => ({ close() {}, run: async () => null }),
    },
    "./controls/front": {
      ...require("../app/controls/front"),
      frontApp: () => null,
      frontWindow: () => "editor",
      frontWindowPlace: () => null,
      activateApp: () => true,
    },
    "./controls/review": {
      reviewing: () => false,
      reviewCount: () => 0,
      patchMatches: (a, b) => a === b,
      async approve({ step }) {
        state.approvals.push(step.action);
        return true;
      },
    },
    "node:timers/promises": { setTimeout: async (t) => {} },
  };
  const filename = require.resolve("../app/main");
  const load = createRequire(filename);
  const boot = compileFunction(
    readFileSync(filename, "utf8") +
      `\nconfig = state.config;
      bar = {
        isDestroyed: () => false,
        isFocused: () => !!state.barFocused,
        isVisible: () => true,
        blur() { state.barFocused = false; },
        hide() {},
        showInactive() {},
        show() {},
        focus() { state.barFocused = true; },
        setFocusable() {},
        getBounds: () => ({ x: 0, y: 0, width: 240, height: 42 }),
        webContents: { send: (channel, name, data) => state.ui.push([name, data]) },
      };
      visibility = { park: () => false, restore() {}, review() {} };
      // The words on screen. The test reads what was sent to them.
      words = { isDestroyed: () => false };
      toWords = (channel, message) => state.said.push(message);
      guard.read = async () => String(state.frame);
      guard.delay = async (t) => {};
      // Requests go nowhere. The test only sees which ones were started.
      command = (text) => state.commands.push(text);
      run = async (text) => state.runs.push(text);
      return {
        act,
        arm,
        disarm,
        halt,
        ask,
        asked,
        connect,
        problem,
        tookOver,
        beginRequest,
        // What the pill sends when Settings opens and closes.
        settingsKeys(on) { ipcMain.emit("keys", { sender: bar.webContents }, on); },
        useWindow(fake) { bg = fake; bgMode = true; },
        set(values) {
          if ("voice" in values) voice = values.voice;
          if ("busy" in values) busy = values.busy;
          if ("live" in values) live = values.live;
          if ("request" in values) request = values.request;
        },
        get: () => ({ voice, busy, live, request, bgMode, bgStart }),
        // Timers a real app keeps for later. A test ends before they matter.
        cleanup() {
          disarm();
          for (const timer of [idleTimer, restTimer, escapeTimer, clearMarks])
            clearTimeout(timer);
        },
      };`,
    ["require", "process", "state"],
    { filename },
  );
  state.config = { reviewMode: "all", onboarded: true, ...config };
  const api = boot(
    (name) => mocks[name] ?? load(name),
    { platform, env: {}, argv: [], pid: 4242 },
    state,
  );
  t.after(() => api.cleanup());
  return Object.assign(state, api, { driver });
}

// Window mode with one window. Every call is recorded.
function windowMode({ refuse = false } = {}) {
  const calls = [];
  const target = {
    pid: 10,
    windowId: 100,
    app: "Calculator",
    bundle: "com.apple.calculator",
    bounds: { x: 100, y: 100, width: 400, height: 300 },
  };
  const bg = {
    target,
    screen: false,
    get view() {
      return this.screen ? "screen" : "window";
    },
    async act(step) {
      calls.push(["act", step.action]);
      return refuse
        ? { delivered: false, note: "That click was refused." }
        : { delivered: true, note: "" };
    },
    async covered() {
      return false;
    },
    async switchTo(text) {
      calls.push(["switchTo", text]);
      if (text === "screen") this.screen = true;
      return "Now working on the whole screen.";
    },
    async ready() {
      return true;
    },
    cursor() {},
    async begin() {
      this.screen = false;
      calls.push(["begin"]);
      return target;
    },
    async frame() {
      return "window";
    },
    end() {},
  };
  return { bg, calls };
}

const click = { action: "click", x: 500, y: 500 };
const type = { action: "type", text: "hello" };

test("in window mode a click goes to that window, never the real pointer", async (t) => {
  const desk = desktop(t);
  const { bg, calls } = windowMode();
  desk.useWindow(bg);
  await desk.act([click, type]);
  assert.deepEqual(calls, [
    ["act", "click"],
    ["act", "type"],
  ]);
  assert.deepEqual(desk.clicks, []);
  assert.deepEqual(desk.keys, []);
});

test("a refused click moves to the whole screen, and the app is remembered", async (t) => {
  const desk = desktop(t);
  const { bg, calls } = windowMode({ refuse: true });
  desk.useWindow(bg);
  const said = await desk.act([click, type]);
  // Nothing more was sent, and the real pointer was never used.
  assert.deepEqual(calls, [
    ["act", "click"],
    ["switchTo", "screen"],
  ]);
  assert.deepEqual(desk.clicks, []);
  assert.deepEqual(desk.keys, []);
  assert.match(said, /Nothing was sent/);
  assert.match(said, /whole screen/);
  assert.match(said, /Remaining actions were skipped/);
  // The next request starts in the same app, and goes to the screen at once.
  calls.length = 0;
  desk.beginRequest("work out my share of the bill");
  await desk.get().bgStart;
  assert.deepEqual(calls, [["begin"], ["switchTo", "screen"]]);
});

test("Background off keeps every request on the whole screen", async (t) => {
  const desk = desktop(t, "darwin", { config: { background: false } });
  const { bg, calls } = windowMode();
  desk.useWindow(bg);
  desk.beginRequest("work out my share of the bill");
  assert.equal(desk.get().bgStart, null);
  assert.equal(desk.get().bgMode, false);
  assert.deepEqual(calls, []);
});

test("typing while the AI thinks doesn't pause on a Mac", async (t) => {
  const desk = desktop(t, "darwin");
  const live = { interrupted: 0, interrupt: () => live.interrupted++ };
  desk.set({ live });
  desk.typing = true;
  desk.arm();
  await wait(200);
  assert.equal(live.interrupted, 0);
  assert.equal(
    desk.ui.some(([, data]) => data?.kind === "notice"),
    false,
  );
  // A click into Opensky's own button still means the person took over.
  desk.barFocused = true;
  await wait(200);
  assert.equal(live.interrupted, 1);
});

test("a sound while Settings is open pauses nothing, and a request closes Settings", async (t) => {
  const desk = desktop(t, "darwin");
  const live = { interrupted: 0, interrupt: () => live.interrupted++ };
  desk.set({ live });
  // Settings has the keyboard. A cough starts a turn before any words exist.
  desk.settingsKeys(true);
  assert.equal(desk.barFocused, true);
  desk.arm();
  await wait(200);
  assert.equal(live.interrupted, 0);
  assert.equal(
    desk.ui.some(([, data]) => data?.kind === "notice"),
    false,
  );
  // Words came: the keyboard goes back to the app the person was in.
  desk.beginRequest("what is on my screen");
  assert.equal(desk.barFocused, false);
  await wait(200);
  assert.equal(live.interrupted, 0);
  // With Settings closed, a click on Opensky's own button is a takeover again.
  desk.settingsKeys(false);
  desk.barFocused = true;
  await wait(200);
  assert.equal(live.interrupted, 1);
});

test("typing while the AI thinks still pauses on Linux", async (t) => {
  const desk = desktop(t, "linux");
  const live = { interrupted: 0, interrupt: () => live.interrupted++ };
  desk.set({ live });
  desk.typing = true;
  desk.arm();
  await wait(200);
  assert.equal(live.interrupted, 1);
});

test("on the whole screen a key waits for a gap in typing", async (t) => {
  const desk = desktop(t, "darwin");
  let looks = 0;
  desk.typing = true;
  // Still typing for the first three looks, then the hands come off.
  desk.typedLately = () => ++looks <= 3;
  await desk.act([{ action: "press", text: "enter" }]);
  assert.deepEqual(desk.keys, ["enter"]);
  assert.ok(looks >= 4);
  assert.ok(
    desk.ui.some(([name, data]) => name === "status" && /keyboard/i.test(data)),
  );
});

test("on the whole screen typing that never stops pauses and sends nothing", async (t) => {
  const desk = desktop(t, "darwin");
  let looks = 0;
  desk.typing = true;
  desk.typedLately = () => (looks++, true);
  await assert.rejects(desk.act([click]), /You took control/);
  assert.deepEqual(desk.clicks, []);
  // About 8 seconds of looks, then it gives up.
  assert.equal(looks, 80);
});

test("--ask is ignored unless “Let other apps send requests” is on", async (t) => {
  const off = desktop(t, "darwin");
  await off.ask("open the calculator");
  assert.deepEqual(off.commands, []);
  const unset = desktop(t, "darwin", { config: { agentRequests: "yes" } });
  await unset.ask("open the calculator");
  assert.deepEqual(unset.commands, []);
  const fresh = desktop(t, "darwin", {
    config: { agentRequests: true, onboarded: false },
  });
  await fresh.ask("open the calculator");
  assert.deepEqual(fresh.commands, []);
  const on = desktop(t, "darwin", { config: { agentRequests: true } });
  await on.ask("  open the calculator  ");
  await on.ask("   ");
  await on.ask(42);
  assert.deepEqual(on.commands, ["open the calculator"]);
  await on.ask("x".repeat(3000));
  assert.equal(on.commands[1].length, 2000);
});

test("--ask reads the request in either form", (t) => {
  const { asked } = desktop(t, "darwin");
  assert.equal(
    asked(["Opensky", "--ask", "open the calculator"]),
    "open the calculator",
  );
  assert.equal(asked(["Opensky", "--ask=scroll down"]), "scroll down");
  assert.equal(asked(["Opensky", "--ask", "--stop"]), "");
  assert.equal(asked(["Opensky"]), "");
});

test("saying “carry on” resumes a paused request", async (t) => {
  const desk = desktop(t, "darwin", { config: { provider: "chatgpt" } });
  desk.set({ request: "Send the report to Sam" });
  desk.problem("Paused · You took control");
  const client = desk.connect();
  const started = client.callbacks.workflow("Carry on.");
  assert.ok(started, "carry on is handled here, not sent to the AI");
  await started;
  assert.equal(desk.runs.length, 1);
  assert.match(desk.runs[0], /^Carry on with this request\./);
  assert.match(desk.runs[0], /Send the report to Sam$/);
});

test("“carry on” with no pause on screen is a new request", (t) => {
  const desk = desktop(t, "darwin", { config: { provider: "chatgpt" } });
  desk.set({ request: "Send the report to Sam" });
  const client = desk.connect();
  assert.equal(client.callbacks.workflow("carry on"), undefined);
  assert.deepEqual(desk.runs, []);
  assert.equal(desk.get().request, "carry on");
});

test("the first Stop ends the work and keeps listening, the second ends listening", (t) => {
  const desk = desktop(t, "darwin");
  const live = {
    speech: { recognize: () => "" },
    interrupted: 0,
    closed: 0,
    interrupt: () => live.interrupted++,
    close: () => live.closed++,
  };
  desk.set({ voice: true, busy: true, live });
  desk.halt();
  assert.equal(live.interrupted, 1);
  assert.equal(live.closed, 0);
  assert.equal(desk.get().voice, true);
  assert.equal(desk.get().busy, false);
  desk.halt();
  assert.equal(live.closed, 1);
  assert.equal(desk.get().voice, false);
  assert.equal(desk.get().live, null);
});

test("Stop takes words that were still being heard off the screen", (t) => {
  const desk = desktop(t, "darwin");
  const live = { speech: { recognize: () => "" }, close() {} };
  desk.set({ voice: true, busy: false, live });
  desk.said.length = 0;
  desk.halt();
  assert.equal(desk.get().voice, false);
  assert.deepEqual(desk.said[0], { kind: "you", text: "" });
});

test("words that weren't for Opensky end quietly, with nothing on screen", (t) => {
  const desk = desktop(t, "darwin", { config: { provider: "chatgpt" } });
  const client = desk.connect();
  desk.set({ voice: true });
  desk.said.length = 0;
  desk.ui.length = 0;
  // The reply arrives a few letters at a time.
  client.callbacks.status("[not");
  client.callbacks.status("[not for me]");
  client.callbacks.done("[not for me]");
  assert.equal(
    desk.said.some((m) => m.kind === "reply"),
    false,
  );
  assert.equal(
    desk.ui.some(([name]) => name === "answering"),
    false,
  );
  // Still listening for the next thing said.
  assert.equal(desk.get().voice, true);
  assert.equal(desk.get().busy, false);
  // A real answer is shown as before.
  client.callbacks.done("The capital of France is Paris, and it is lovely.");
  assert.equal(desk.said.at(-1).kind, "reply");
});

test("with Keep listening off, Stop ends listening at once", (t) => {
  const desk = desktop(t, "darwin", { config: { keepListening: false } });
  const live = {
    speech: { recognize: () => "" },
    interrupt() {},
    closed: 0,
    close: () => live.closed++,
  };
  desk.set({ voice: true, busy: true, live });
  desk.halt();
  assert.equal(live.closed, 1);
  assert.equal(desk.get().voice, false);
});
