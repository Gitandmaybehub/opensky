const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const assert = require("node:assert/strict");
const { translate } = require("../app/i18n");

// The real pill script, and Settings when asked, with just enough of a page
// around them.
function loadBar(options = {}) {
  const elements = new Map();
  const sent = [];
  const sizes = [];
  const processors = [];
  const sources = [];
  const deviceListeners = {};
  const windowListeners = {};
  let emit;
  function element(id, children = []) {
    const classes = new Set();
    const attributes = {};
    const listeners = {};
    return {
      id,
      value: "",
      textContent: "",
      children,
      dataset: {},
      style: {},
      offsetHeight: 42,
      offsetWidth: 80,
      scrollTop: 0,
      disabled: false,
      hidden: ["sheet", "settings", "wave", "rec", "mark"].includes(id),
      classList: {
        toggle: (name, on) => classes[on ? "add" : "delete"](name),
        remove: (name) => classes.delete(name),
        contains: (name) => classes.has(name),
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(value) {
        classes.clear();
        for (const name of String(value).split(" ").filter(Boolean))
          classes.add(name);
      },
      get firstChild() {
        return this.children[0];
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      setAttribute: (name, value) => (attributes[name] = value),
      getAttribute: (name) => attributes[name],
      addEventListener: (name, fn) => (listeners[name] = fn),
      listeners,
      contains(node) {
        return node === this || this.children.some((c) => c?.contains?.(node));
      },
      matches: () => false,
      querySelector() {
        return this.children.find((c) => c?.id?.startsWith?.(".prog"))
          ?.children[0];
      },
      querySelectorAll: () => [],
      getContext: () => ({}),
      getBoundingClientRect() {
        return { height: this.offsetHeight };
      },
      focus() {},
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const h = (tag, all, ...children) => {
    const { style: _, ...props } = all || {};
    const localName = tag.split(/[.#]/)[0];
    const node = element(tag, children.flat().filter(Boolean));
    return Object.assign(node, { localName }, props);
  };
  const stream = {
    getAudioTracks: () => [{ onended: null }],
    getTracks: () => [],
  };
  const sandbox = {
    document: {
      getElementById: get,
      hasFocus: () => options.focused?.() ?? false,
      querySelector: () => null,
      createElement: (tag) => element(tag),
    },
    window: { addEventListener: (name, fn) => (windowListeners[name] = fn) },
    screen: { availHeight: 900 },
    scrollY: 0,
    scrollTo() {},
    getComputedStyle: () => ({ font: "14px sans-serif" }),
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    performance: { now: () => Date.now() },
    ResizeObserver: class {
      observe() {}
    },
    navigator: {
      mediaDevices: {
        getUserMedia: options.getUserMedia || (async () => stream),
        enumerateDevices: async () => [
          { kind: "audiooutput", deviceId: "default", label: "Speakers" },
          {
            kind: "audioinput",
            deviceId: "default",
            label: options.microphone?.() ?? "Default - Desk microphone",
          },
        ],
        addEventListener: (name, fn) => (deviceListeners[name] = fn),
        getDisplayMedia: async () => stream,
      },
    },
    AudioContext: class {
      audioWorklet = { addModule: async () => {} };
      destination = {};
      createMediaStreamSource(from) {
        sources.push(from);
        return { connect: () => ({ connect: () => ({}) }), disconnect() {} };
      }
      async resume() {}
      async close() {}
    },
    AudioWorkletNode: class {
      port = {};
      constructor() {
        processors.push(this);
      }
    },
    Wave: class {
      start() {}
      stop() {}
      set() {}
    },
    loudness: () => 0,
    draw: (name) => element(name),
    h,
    btn: (kind, label, onclick) => h("button." + kind, { onclick }, label),
    two: (...buttons) => h(".two", null, ...buttons),
    round: (kind, label, name, onclick) =>
      h("button.rnd", { "aria-label": label, onclick }),
    row: (title, detail, right) => h(".ln", null, title, right),
    toggles: (title, detail, on, change) =>
      h("button.ln", { onclick: () => change(!on) }, title),
    segments: (label, list) => h("span.seg", null, ...list.map((l) => l[1])),
    choices: (label, list) => h(".mds", null, ...list.map((l) => l.title)),
    opens: (title, detail, onclick, props) =>
      h("button.ln", { onclick, ...props }, title),
    tip: (text) => h("p.tip", null, text),
    words: (title) => h("div", null, title),
    serviceName: (id) => id,
    modelName: (id) => id,
    setPlatform() {},
    setUiLanguage() {},
    reason: (error) => error.message,
    sky: {
      send: (name, ...args) =>
        name === "resize" ? sizes.push(args) : sent.push([name, ...args]),
      invoke:
        options.invoke ||
        (async (name, ...args) =>
          name === "voice"
            ? { rate: 24000, capture: false }
            : name === "set"
              ? (sent.push(["set", ...args]), {})
              : name === "settings"
                ? {
                    platform: "darwin",
                    voice: true,
                    permissions: {
                      input: "ready",
                      screen: "ready",
                      mic: "ready",
                    },
                    shortcutKeys: ["⌃", "Space"],
                    languages: [],
                    credentials: {},
                    reviewMode: "matters",
                    provider: "chatgpt",
                    configured: true,
                    wordsSize: "medium",
                  }
                : {}),
      on: (name, fn) => {
        if (name === "ui") emit = fn;
      },
    },
    tr: (text, values) => translate("en", text, values),
  };
  if (!options.settings)
    Object.assign(sandbox, {
      closeSettings() {
        get("settings").hidden = true;
      },
      openSettings() {
        get("settings").hidden = false;
      },
      settingsBack() {},
    });
  const context = vm.createContext(sandbox);
  for (const file of options.settings ? ["bar.js", "settings.js"] : ["bar.js"])
    vm.runInContext(
      fs.readFileSync(path.join(__dirname, "../app", file), "utf8"),
      context,
      { filename: file },
    );
  const text = (node) =>
    typeof node === "string"
      ? node
      : node.textContent + node.children.map(text).join("");
  return {
    get,
    sent,
    sizes,
    processors,
    sources,
    deviceListeners,
    windowListeners,
    run: (code) => vm.runInContext(code, context),
    text: (id) => text(get(id)),
    // The two buttons under a message.
    buttons: () => get("sheet").children.at(-1).children,
    ui: (name, data) => emit(name, data),
    press: () => get("go").onclick(),
  };
}
const label = (bar) => bar.get("go").getAttribute("aria-label");

test("the round button starts listening at rest and stops everything else", async () => {
  const bar = loadBar();
  const { get, sent, ui, press } = bar;
  assert.equal(label(bar), "Start listening");
  assert.equal(get("said").textContent, "Opensky");
  await press();
  assert.equal(get("wave").hidden, false);
  assert.equal(label(bar), "Stop");
  await press();
  assert.deepEqual(sent, [["stop"]]);
  await ui("reset");
  assert.equal(label(bar), "Start listening");
  for (const [name, data] of [
    ["status", "Opening Calculator"],
    ["review", true],
    ["record", 10],
  ]) {
    await ui(name, data);
    assert.equal(label(bar), "Stop", name);
    await press();
    assert.deepEqual(sent.at(-1), ["stop"], name);
    await ui("reset");
  }
  // Nothing in the pill can type or send a request.
  assert(!sent.some(([name]) => ["command", "warm"].includes(name)));
});

test("the pill keeps its size and the button keeps its place, whatever arrives", async () => {
  const bar = loadBar();
  const { get, sizes, ui } = bar;
  const button = get("go");
  await ui("busy", true);
  await ui("status", "Looking at your screen and reading every row twice");
  await ui("answering", "A very long answer ".repeat(40));
  await ui("end", { kind: "done", text: "Saved to Movies" });
  await ui("record", 10);
  await ui("busy", false);
  await ui("end", {
    kind: "notice",
    notice: { title: "Not sent", text: "Nothing changed." },
  });
  // The same button, and the pill itself is never given a width.
  assert.equal(get("go"), button);
  assert.equal(get("row").style.width, undefined);
  // The window is the pill, or 352 wide around it while a sheet is open.
  assert(
    sizes.every(([width]) => [240, 352].includes(width)),
    sizes,
  );
  assert.equal(get("bar").classList.contains("open"), true);
  get("sheet").hidden = true;
  await ui("end", { kind: "quiet" });
  assert.deepEqual(sizes.at(-1), [240, 42]);
});

test("the model’s and the person’s words never show in the pill", async () => {
  const { get, ui, text } = loadBar();
  await ui("listening");
  await ui("partial", "open my secret notes");
  assert(!text("bar").includes("secret"));
  await ui("answering", "Here is your **password** list");
  assert.equal(get("said").textContent, "Answering");
  assert(!text("bar").includes("password"));
  assert.equal(get("sheet").hidden, true);
  for (const kind of ["reply", "note", "quiet"]) {
    await ui("end", { kind, text: "Your private reply" });
    assert.equal(get("sheet").hidden, true, kind);
    assert(!text("bar").includes("private"), kind);
  }
});

test("done shows its words for two seconds, then returns to rest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  const { get, ui } = loadBar();
  await ui("end", { kind: "done", text: "Saved to Movies" });
  assert.equal(get("said").textContent, "Saved to Movies");
  assert.equal(get("mark").className, "st ok");
  t.mock.timers.tick(2000);
  assert.equal(get("said").textContent, "Opensky");
  assert.equal(get("mark").hidden, true);
});

test("the pill waits while a question is open, whatever else arrives", async () => {
  const { get, ui, sent } = loadBar();
  await ui("busy", true);
  await ui("status", "Clicking");
  await ui("review", true);
  await ui("status", "Typing");
  await ui("answering", "Something");
  assert.equal(get("said").textContent, "Waiting for you");
  await ui("review", false);
  await ui("status", "Typing");
  assert.equal(get("said").textContent, "Typing");
  await ui("busy", false);
  assert.equal(get("said").textContent, "Opensky");
  // Nothing the pill can send answers the question.
  assert.deepEqual(sent, []);
});

test("with voice off the microphone can't be pressed and the pill says so", async () => {
  const bar = loadBar();
  bar.run(
    "applyPrefs = (p) => { prefs = p; refresh(); }; applyPrefs({ voice: false })",
  );
  assert.equal(bar.get("go").disabled, true);
  assert.equal(bar.get("said").textContent, "Voice is off");
  await bar.press();
  assert.deepEqual(bar.sent, []);
  bar.run("applyPrefs({ voice: true, wayland: true })");
  assert.equal(bar.get("go").disabled, true);
  bar.run("applyPrefs({ voice: true })");
  assert.equal(bar.get("go").disabled, false);
});

test("a message names its way out and the pill only reports which button it was", async () => {
  const { get, ui, sent, buttons, text } = loadBar();
  await ui("end", {
    kind: "notice",
    notice: {
      title: "Paused. You took over.",
      text: "Carry on when you’re ready.",
      left: { label: "Stop", act: "stop" },
      right: { label: "Carry on", act: "carry" },
    },
  });
  assert.equal(get("sheet").hidden, false);
  assert.match(text("sheet"), /Paused.*StopCarry on/);
  buttons()[1].onclick();
  assert.equal(get("sheet").hidden, true);
  assert.deepEqual(sent, [["next", "carry"]]);
});

test("download progress moves in place and doesn't come back after it is closed", async () => {
  const { get, ui } = loadBar();
  const update = (percent) =>
    ui("update", { title: "Getting Opensky 0.10", text: "", percent });
  await update(0);
  await update(40);
  assert.equal(get("sheet").querySelector(".prog i").style.width, "40%");
  get("sheet").hidden = true;
  get("sheet").dataset.kind = "";
  await update(80);
  assert.equal(get("sheet").hidden, true);
});

test("Settings opens with a right-click and asks for the keyboard only while open", async () => {
  const bar = loadBar({ settings: true });
  const { get, sent, run } = bar;
  await new Promise((resolve) => setImmediate(resolve));
  const click = { preventDefault() {} };
  get("row").oncontextmenu(click);
  assert.equal(get("settings").hidden, false);
  assert.equal(run("page"), "main");
  run('go("onscreen")');
  assert.equal(run("page"), "onscreen");
  // The round button didn't move: the pill keeps 240, the sheet grows around it.
  assert.equal(get("bar").classList.contains("open"), true);
  get("row").oncontextmenu(click);
  assert.equal(get("settings").hidden, true);
  run("openSettings()");
  run("settingsBack()");
  assert.equal(get("settings").hidden, true);
  run("openSettings()");
  run("window.dispatch = 0; leaveSettings()");
  assert.equal(get("settings").hidden, true);
  assert.deepEqual(
    sent.filter(([name]) => name === "keys"),
    [
      ["keys", true],
      ["keys", false],
      ["keys", true],
      ["keys", false],
      ["keys", true],
      ["keys", false],
    ],
  );
  // A notice is buttons only, so it never asks for the keyboard.
  await bar.ui("end", { kind: "notice", notice: { title: "Hi", text: "" } });
  assert.equal(sent.filter(([name]) => name === "keys").length, 6);
});

test("losing the keyboard right after Settings opens doesn't close it", async () => {
  let focused = true;
  const bar = loadBar({ settings: true, focused: () => focused });
  const { get, run, sent, windowListeners } = bar;
  await new Promise((resolve) => setImmediate(resolve));
  const asked = () => sent.filter(([name]) => name === "keys").length;
  // Closed and opened again at once: the keyboard given back by the first
  // close leaves this window a moment after the second open.
  run("openSettings()");
  run("closeSettings()");
  run('openSettings("voice")');
  const before = asked();
  windowListeners.blur();
  assert.equal(get("settings").hidden, false);
  assert.equal(run("page"), "voice");
  // Opensky asks for the keyboard again.
  assert.equal(asked(), before + 1);
  assert.deepEqual(
    sent.findLast(([name]) => name === "keys"),
    ["keys", true],
  );
  // Once it has been open for a moment, losing the keyboard closes it.
  run("openedAt = -Infinity");
  windowListeners.blur();
  assert.equal(get("settings").hidden, true);
  // Someone who did go to another app in that first moment: it closes
  // when the moment is over.
  run("openSettings()");
  focused = false;
  windowListeners.blur();
  assert.equal(get("settings").hidden, false);
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(get("settings").hidden, true);
  // With Settings closed, a window that loses the keyboard asks for nothing.
  const quiet = asked();
  windowListeners.blur();
  assert.equal(asked(), quiet);
});

test("On screen has every choice and one Reset", async () => {
  const bar = loadBar({ settings: true });
  const { sent, run, text } = bar;
  await new Promise((resolve) => setImmediate(resolve));
  run('openSettings("onscreen")');
  const page = text("settings");
  for (const words of [
    "Text size",
    "SmallMediumLarge",
    "Show my words while I talk",
    "Replies stay",
    "A whileUntil I click",
    "Under the button",
    "Bottom of the screen",
    "Keep the button on screen",
    "Reset",
  ])
    assert(page.includes(words), words);
  await run(
    '[...$("settings").children].find((c) => c.children?.[0]?.children?.[0] === "Reset").children[0].onclick()',
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent.at(-1), ["set", "wordsReset", true]);
});

test("voice stops if a microphone opens but never delivers audio", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const permission = Promise.withResolvers();
  const requested = Promise.withResolvers();
  let stopped = 0;
  const track = { stop: () => stopped++ };
  const bar = loadBar({
    getUserMedia: () => {
      requested.resolve();
      return permission.promise;
    },
  });
  const { press, sent, ui } = bar;
  const opening = press();
  await requested.promise;
  t.mock.timers.tick(10000);
  assert.equal(label(bar), "Stop");
  assert.deepEqual(sent, []);
  permission.resolve({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  await opening;
  t.mock.timers.tick(5000);
  assert.deepEqual(sent, [["stop", "microphone"]]);
  await ui("reset");
  assert.equal(stopped, 1);
});

test("silent PCM keeps voice active until the audio stream stalls", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { press, processors, sent, ui } = loadBar({
    invoke: async () => ({ rate: 16000, capture: false }),
  });
  await press();
  const data = new ArrayBuffer(640);
  t.mock.timers.tick(4000);
  processors[0].port.onmessage({ data });
  t.mock.timers.tick(4999);
  assert.deepEqual(sent, [["audio", data]]);
  t.mock.timers.tick(1);
  assert.deepEqual(sent, [
    ["audio", data],
    ["stop", "microphone"],
  ]);
  await ui("reset");
  t.mock.timers.tick(10000);
  assert.equal(sent.length, 2);
});

test("only the current worklet can report audio or stop a restarted session", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { press, processors, sent, ui } = loadBar();
  await press();
  t.mock.timers.tick(3000);
  await ui("reset");
  await press();
  const data = new ArrayBuffer(960);
  processors[0].onprocessorerror?.();
  processors[0].port.onmessage({ data });
  t.mock.timers.tick(2000);
  processors[1].port.onmessage({ data });
  assert.deepEqual(sent, [["audio", data]]);
  processors[1].onprocessorerror?.();
  processors[1].port.onmessage({ data });
  await ui("reset");
  assert.deepEqual(sent, [
    ["audio", data],
    ["stop", "microphone"],
  ]);
});

test("listening follows the Mac to another microphone, and a muted one is left alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const opened = [];
  let name = "Default - Desk microphone";
  const { press, processors, sources, sent, deviceListeners } = loadBar({
    invoke: async () => ({ rate: 16000, capture: false }),
    microphone: () => name,
    getUserMedia: async () => {
      const track = { stopped: false, label: name };
      track.stop = () => (track.stopped = true);
      opened.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  });
  await press();
  const settle = async () => {
    for (let i = 0; i < 6; i++)
      await new Promise((resolve) => setImmediate(resolve));
  };
  const noise = new Int16Array(320).fill(3).buffer;
  const push = (count, data) => {
    for (let i = 0; i < count; i++) processors[0].port.onmessage({ data });
  };
  // Pure silence may be a stream that was left behind. It's opened again
  // after 3 s and after 30 s. A microphone that is really muted stays quiet,
  // and is then left alone.
  push(149, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 1);
  push(1, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 2);
  assert.equal(opened[0].stopped, true);
  push(1350, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 3);
  push(9000, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 3);
  push(1, noise);
  // The Mac changes to another microphone, and says so.
  name = "Default - Laptop microphone";
  deviceListeners.devicechange();
  deviceListeners.devicechange();
  t.mock.timers.tick(500);
  await settle();
  assert.equal(opened.length, 4);
  assert.equal(opened[2].stopped, true);
  assert.equal(opened[3].stopped, false);
  assert.equal(sources.length, 4);
  // Letting go of the old microphone isn't a failure, and the new one has
  // time to start.
  opened[2].onended?.();
  t.mock.timers.tick(9000);
  assert.equal(
    sent.some(([kind]) => kind === "stop"),
    false,
  );
  // It changes back without a word. Silence is what gives it away.
  name = "Default - Desk microphone";
  push(149, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 4);
  push(1, new ArrayBuffer(640));
  await settle();
  assert.equal(opened.length, 5);
  assert.equal(opened[3].stopped, true);
  // Sound, and no change: nothing is opened again.
  push(500, noise);
  deviceListeners.devicechange();
  t.mock.timers.tick(500);
  await settle();
  assert.equal(opened.length, 5);
  // A new microphone that goes quiet for good is a failure after all.
  t.mock.timers.tick(14000);
  assert.notDeepEqual(sent.at(-1), ["stop", "microphone"]);
  t.mock.timers.tick(7000);
  assert.deepEqual(sent.at(-1), ["stop", "microphone"]);
});

test("voice reports a lost track or mismatched PCM without forwarding it", async () => {
  for (const reason of ["ended", "wrongRate"]) {
    const track = { stop() {} };
    const { press, processors, sent, ui } = loadBar({
      getUserMedia: async () => ({
        getTracks: () => [track],
        getAudioTracks: () => [track],
      }),
    });
    await press();
    if (reason === "ended") track.onended();
    else processors[0].port.onmessage({ data: new ArrayBuffer(640) });
    await ui("reset");
    assert.deepEqual(sent, [["stop", "microphone"]]);
  }
});

test("only the current voice startup error reaches the pill after reset", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const [next, shown] of [
    ["none", true],
    ["retry", false],
    ["working", false],
  ]) {
    let starts = 0;
    const { get, sent, press, ui } = loadBar({
      invoke: async (name) => {
        if (name !== "voice") return {};
        if (++starts === 1) throw Error("Failed to start");
        return { rate: 24000, capture: false };
      },
    });
    await press();
    assert.deepEqual(sent, [["stop"]]);
    await ui("reset");
    if (next === "retry") await press();
    if (next === "working") await ui("status", "Thinking");
    t.mock.timers.tick(60);
    assert.equal(get("sheet").dataset.kind === "notice", shown, next);
    await ui("reset");
  }
});

test("a second press while voice connects opens no extra microphone", async () => {
  const connecting = Promise.withResolvers();
  let opened = 0;
  let stopped = 0;
  const { sent, ui, press } = loadBar({
    invoke: (name) =>
      name === "voice" ? connecting.promise : Promise.resolve({}),
    getUserMedia: async () => {
      opened++;
      const track = { stop: () => stopped++ };
      return { getAudioTracks: () => [track], getTracks: () => [track] };
    },
  });
  const first = press();
  const second = press();
  connecting.resolve({ rate: 24000, capture: false });
  await Promise.all([first, second]);
  assert.equal(opened, 1);
  assert.deepEqual(sent, []);
  await ui("reset");
  assert.equal(stopped, 1);
});
