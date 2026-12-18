const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const test = require("node:test");
const assert = require("node:assert/strict");

// The real words page with just enough of a page around it.
function loadWords({ still = false } = {}) {
  const elements = new Map();
  const sent = [];
  let emit;
  function element(id, children = []) {
    const attributes = {};
    return {
      id,
      textContent: "",
      children,
      hidden: ["pill", "you", "status", "reply", "note"].includes(id),
      scrollTop: 0,
      scrollHeight: 400,
      className: "",
      setAttribute: (name, value) => (attributes[name] = value),
      append(...nodes) {
        this.children.push(...nodes);
      },
      get lastChild() {
        return this.children.at(-1);
      },
      replaceChildren(...nodes) {
        this.children = nodes;
      },
      getBoundingClientRect() {
        const length = all().length;
        return {
          width: Math.min(560, 44 + length * 9),
          height: 52 + Math.floor((length * 9) / 516) * 27,
        };
      },
    };
  }
  const get = (id) => {
    if (!elements.has(id)) elements.set(id, element(id));
    return elements.get(id);
  };
  const h = (tag, props, ...children) => {
    const [localName] = tag.split(".");
    const node = element(tag, children.flat().filter(Boolean));
    return Object.assign(node, { localName }, props);
  };
  const text = (node) =>
    typeof node === "string"
      ? node
      : node.hidden
        ? ""
        : node.textContent + node.children.map(text).join("");
  const all = () =>
    ["you", "status", "reply", "note"].map((id) => text(get(id))).join("");
  const sandbox = {
    document: {
      getElementById: get,
      createElement: (tag) => h(tag),
      body: { className: "" },
      documentElement: { classList: { toggle() {} } },
    },
    matchMedia: () => ({ matches: still }),
    getComputedStyle: () => ({ paddingLeft: "18px" }),
    setTimeout,
    clearTimeout,
    Date,
    h,
    setPlatform() {},
    words: {
      on: (fn) => (emit = fn),
      send: (...args) => sent.push(args),
    },
  };
  const source = fs.readFileSync(
    path.join(__dirname, "../app/words.js"),
    "utf8",
  );
  vm.runInNewContext(source, sandbox, { filename: "words.js" });
  return {
    get,
    sent,
    sandbox,
    text: (id) => text(get(id)),
    send: (data) => emit(data),
    sizes: () => sent.filter(([name]) => name === "words:size"),
    holds: () => sent.filter(([name]) => name === "words:hold"),
  };
}
// The fake clock runs one round of timers per tick, so step through time.
const advance = (t, ms) => {
  for (; ms > 0; ms -= 10) t.mock.timers.tick(Math.min(10, ms));
};
// The reply as a reader sees it, without the typing dot.
const said = (w) => w.text("reply");
const dot = (w) =>
  JSON.stringify(w.get("reply").children).includes('"localName":"i"');

test("a growing reply types out toward the latest text and ends with all of it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords();
  w.send({ kind: "reply", text: "Groceries", final: false });
  assert.equal(said(w), "G");
  assert(dot(w));
  advance(t, 200);
  assert.equal(said(w), "Groceries");
  w.send({
    kind: "reply",
    text: "Groceries and eating out went over.",
    final: true,
  });
  // About 50 letters a second.
  advance(t, 200);
  const part = said(w);
  assert(part.length > 9 && part.length < 36, part);
  advance(t, 1000);
  assert.equal(said(w), "Groceries and eating out went over.");
  assert(!dot(w), "The dot goes when the reply is complete");
});

test("a long wait types faster, and Reduce Motion shows it at once", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const long = "word ".repeat(200).trim();
  const w = loadWords();
  w.send({ kind: "reply", text: long, final: true });
  advance(t, 1000);
  assert(said(w).length > 800, "Most of a long reply is there in a second");
  advance(t, 2000);
  assert.equal(said(w), long);
  const calm = loadWords({ still: true });
  calm.send({ kind: "reply", text: long, final: true });
  assert.equal(said(calm), long);
});

test("a final reply reports its size and lets the pointer reach it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords({ still: true });
  w.send({ kind: "reply", text: "Done", final: false });
  assert.deepEqual(w.holds(), []);
  w.send({ kind: "reply", text: "Done here", final: true });
  const [, width, height] = w.sizes().at(-1);
  // The box plus 18 on every side for the shadow.
  assert.equal(width, 44 + 9 * 9 + 36);
  assert.equal(height, 52 + 36);
  assert.deepEqual(w.holds(), [["words:hold", true]]);
  // 6 seconds plus 55 ms a letter, then it goes and lets go of the pointer.
  advance(t, 6000 + 55 * 9 - 1);
  assert.equal(w.get("pill").hidden, false);
  advance(t, 1);
  assert.equal(w.get("pill").hidden, true);
  assert.deepEqual(w.sizes().at(-1), ["words:size", 0, 0]);
  assert.deepEqual(w.holds().at(-1), ["words:hold", false]);
});

test("the pointer over a reply pauses its timer, and Until I click keeps it", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords();
  w.send({ kind: "reply", text: "Hi", final: true });
  w.get("pill").onmouseenter();
  advance(t, 60000);
  assert.equal(w.get("pill").hidden, false);
  w.get("pill").onmouseleave();
  advance(t, 6200);
  assert.equal(w.get("pill").hidden, true);
  const click = loadWords();
  click.send({ kind: "look", size: "large", mine: true, stay: "click" });
  assert.equal(click.sandbox.document.body.className, "large");
  click.send({ kind: "reply", text: "Hi", final: true });
  advance(t, 600000);
  assert.equal(click.get("pill").hidden, false);
  click.get("pill").onclick();
  assert.equal(click.get("pill").hidden, true);
  assert.deepEqual(click.sent.slice(-3), [
    ["words:size", 0, 0],
    ["words:hold", false],
    ["words:dismiss"],
  ]);
});

test("new words replace the old, and a reply takes their place", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords();
  w.send({ kind: "you", text: "open" });
  w.send({ kind: "you", text: "open calculator" });
  assert.equal(w.text("you"), "open calculator");
  w.send({ kind: "status", text: "Opening Calculator" });
  assert.equal(w.text("status"), "Opening Calculator");
  w.send({ kind: "reply", text: "It’s open", final: true });
  advance(t, 500);
  assert.equal(w.text("you"), "");
  assert.equal(w.text("status"), "");
  assert.equal(said(w), "It’s open");
  // The next request clears a finished reply.
  w.send({ kind: "you", text: "now close it" });
  assert.equal(said(w), "");
  assert.equal(w.text("you"), "now close it");
  w.send({ kind: "you", text: "" });
  assert.equal(w.get("pill").hidden, true);
  // While a reply is still typing, new words wait for it to finish.
  w.send({ kind: "reply", text: "Working on it", final: false });
  w.send({ kind: "you", text: "stop" });
  assert.equal(w.text("you"), "");
  assert.match(said(w), /^W/);
  // A note that is still showing makes room too.
  w.send({ kind: "note", text: "Stopped." });
  w.send({ kind: "you", text: "open notes" });
  assert.equal(w.text("note"), "");
  assert.equal(w.text("you"), "open notes");
});

test("your own words stay hidden when that setting is off", () => {
  const w = loadWords();
  w.send({ kind: "you", text: "open calculator" });
  w.send({ kind: "look", size: "small", mine: false, stay: "while" });
  assert.equal(w.text("you"), "");
  w.send({ kind: "you", text: "open notes" });
  assert.equal(w.text("you"), "");
  assert.equal(w.get("pill").hidden, true);
});

test("a note leaves after four seconds and clear removes everything", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords();
  w.send({ kind: "note", text: "Stopped." });
  assert.equal(w.text("note"), "Stopped.");
  advance(t, 3999);
  assert.equal(w.get("pill").hidden, false);
  advance(t, 1);
  assert.equal(w.get("pill").hidden, true);
  assert.deepEqual(w.sizes().at(-1), ["words:size", 0, 0]);
  w.send({ kind: "you", text: "hello" });
  w.send({ kind: "reply", text: "Hi there", final: false });
  w.send({ kind: "clear" });
  assert.equal(w.get("pill").hidden, true);
  assert.deepEqual(w.sizes().at(-1), ["words:size", 0, 0]);
});

test("markup in a reply stays text and only https addresses become links", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const w = loadWords({ still: true });
  w.send({
    kind: "reply",
    text: "**Over** by 142\n- <img src=x onerror=alert(1)>\n- https://example.com/a.\nhttp://example.com javascript:alert(1)",
    final: true,
  });
  const [first, list, last] = w.get("reply").children;
  assert.equal(first.children[0].localName, "b");
  assert.equal(list.localName, "ul");
  assert.deepEqual(list.children[0].children, ["<img src=x onerror=alert(1)>"]);
  const link = list.children[1].children[0];
  assert.equal(link.localName, "a");
  assert.equal(list.children[1].children[1], ".");
  assert.deepEqual(last.children, ["http://example.com javascript:alert(1)"]);
  // A link opens its address and doesn't dismiss the reply.
  let stopped = false;
  link.onclick({ stopPropagation: () => (stopped = true) });
  assert(stopped);
  assert.deepEqual(w.sent.at(-1), ["words:link", "https://example.com/a"]);
  assert(!w.sent.some(([name]) => name === "words:dismiss"));
});
