const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

// Exercise the actual preload scripts with a recording IPC transport.
function load(file, electron, document) {
  const filename = join(__dirname, "../app", file);
  vm.runInNewContext(
    readFileSync(filename, "utf8"),
    {
      document,
      require(name) {
        assert.equal(name, "electron");
        return electron;
      },
    },
    { filename },
  );
}

function bar() {
  const exposed = {};
  const calls = [];
  const ipcRenderer = {
    on: (...args) => calls.push(["on", ...args]),
    send: (...args) => calls.push(["send", ...args]),
    invoke: (...args) => calls.push(["invoke", ...args]),
  };
  load("preload.js", {
    ipcRenderer,
    contextBridge: {
      exposeInMainWorld: (key, value) => (exposed[key] = value),
    },
  });
  assert.deepEqual(Object.keys(exposed), ["sky"]);
  assert.deepEqual(Object.keys(exposed.sky).sort(), ["invoke", "on", "send"]);
  return { sky: exposed.sky, calls };
}

test("the bar cannot impersonate the approval panel or change IPC direction", () => {
  const { sky, calls } = bar();
  for (const channel of [
    "opensky:review",
    "opensky:painted",
    "proposal",
    "binding",
    "unknown",
  ]) {
    sky.send(channel, true);
    sky.invoke(channel, true);
    sky.on(channel, () => {});
  }
  sky.send("save", {});
  sky.invoke("command", "label sample");
  sky.on("stop", () => {});
  assert.deepEqual(calls, []);

  sky.send("stop");
  sky.invoke("settings");
  assert.deepEqual(calls, [
    ["send", "stop"],
    ["invoke", "settings"],
  ]);
});

test("the bar receives UI data without the privileged Electron event", () => {
  const { sky, calls } = bar();
  let received;
  sky.on("ui", (...args) => (received = args));
  const [[method, channel, dispatch]] = calls;
  assert.deepEqual([method, channel], ["on", "ui"]);
  dispatch({ sender: {} }, "status", "Ready");
  assert.deepEqual(received, ["status", "Ready"]);
});

test("the pill can't send a typed request or start the AI early", () => {
  const { sky, calls } = bar();
  sky.send("command", "delete everything");
  sky.send("warm");
  assert.deepEqual(calls, []);
  // It may only say whether Settings needs the keyboard.
  sky.send("keys", true);
  sky.send("keys", false);
  assert.deepEqual(calls, [
    ["send", "keys", true],
    ["send", "keys", false],
  ]);
});

function wordsWindow() {
  const exposed = {};
  const calls = [];
  load("words-preload.js", {
    ipcRenderer: {
      on: (...args) => calls.push(["on", ...args]),
      send: (...args) => calls.push(["send", ...args]),
      invoke: (...args) => calls.push(["invoke", ...args]),
    },
    contextBridge: {
      exposeInMainWorld: (key, value) => (exposed[key] = value),
    },
  });
  assert.deepEqual(Object.keys(exposed), ["words"]);
  assert.deepEqual(Object.keys(exposed.words).sort(), ["on", "send"]);
  return { words: exposed.words, calls };
}

test("the words window only hears words and only sends its four names", () => {
  const { words, calls } = wordsWindow();
  let received;
  words.on((data) => (received = data));
  const [[method, channel, dispatch]] = calls;
  assert.deepEqual([method, channel], ["on", "words"]);
  dispatch({ sender: {} }, { kind: "note", text: "Stopped." });
  assert.deepEqual(received, { kind: "note", text: "Stopped." });
  calls.length = 0;
  for (const name of [
    "stop",
    "command",
    "next",
    "resize",
    "opensky:review",
    "words",
    "unknown",
  ])
    words.send(name, true);
  // Only web addresses that start with https:// may be opened.
  words.send("words:link", "file:///etc/passwd");
  words.send("words:link", "javascript:alert(1)");
  words.send("words:link", { href: "https://example.com" });
  assert.deepEqual(calls, []);
  words.send("words:size", 300, 80);
  words.send("words:hold", true);
  words.send("words:dismiss");
  words.send("words:link", "https://example.com/a");
  assert.deepEqual(calls, [
    ["send", "words:size", 300, 80],
    ["send", "words:hold", true],
    ["send", "words:dismiss"],
    ["send", "words:link", "https://example.com/a"],
  ]);
});

function review(decode, tall = 0) {
  const sent = [];
  const handlers = {};
  const elements = { preview: { decode, naturalWidth: 240 } };
  load(
    "controls/review-preload.js",
    {
      ipcRenderer: {
        on: () => {},
        once: (name, handler) => (handlers[name] = handler),
        send: (...args) => sent.push(args),
      },
    },
    {
      documentElement: { classList: { add() {} } },
      getElementById: (id) =>
        (elements[id] ??= Object.assign(elements[id] ?? {}, {
          setAttribute() {},
          scrollHeight: id === "details" ? tall : 0,
          clientHeight: 0,
          scrollTop: 0,
        })),
      querySelector: () => ({ getBoundingClientRect: () => ({ height: 180 }) }),
    },
  );
  const ready = handlers.proposal(
    {},
    {
      picture: "sample",
      details: "<b>sample</b>",
    },
  );
  return { sent, elements, ready };
}

test("a broken preview cancels the action without enabling approval", async () => {
  const { sent, elements, ready } = review(async () => {
    throw Error("unreadable sample");
  });
  await ready;
  assert.deepEqual(sent, [["opensky:review", false]]);
  assert.equal(elements.allow.onclick, undefined);
});

test("approval waits for the preview and ignores synthetic clicks", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { sent, elements, ready } = review(() => promise);
  assert.deepEqual(sent, []);
  assert.equal(elements.allow.onclick, undefined);
  resolve();
  await ready;
  assert.equal(elements.details.textContent, "<b>sample</b>");
  elements.allow.onclick({ isTrusted: false });
  assert.deepEqual(sent, [["opensky:painted", 180], ["opensky:read"]]);
  elements.allow.onclick({ isTrusted: true });
  assert.deepEqual(sent.at(-1), ["opensky:review", true]);
});

test("long text has to be read to its end before Allow works", async () => {
  const { sent, elements, ready } = review(async () => {}, 900);
  await ready;
  assert.notEqual(elements.allow.disabled, false);
  assert(!sent.some(([name]) => name === "opensky:read"));
  elements.details.scrollTop = 900;
  elements.details.onscroll();
  assert.equal(elements.allow.disabled, false);
  assert.deepEqual(sent.at(-1), ["opensky:read"]);
});
