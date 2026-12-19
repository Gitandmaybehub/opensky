const test = require("node:test");
const assert = require("node:assert/strict");
const { createAdapter } = require("../app/controls/mac");

// Synthetic Core Foundation and AX objects only. Never query the desktop.
function fixture(t) {
  const point = (x, y) => ({ kind: 1, pair: [x, y] });
  const size = (w, h) => ({ kind: 2, pair: [w, h] });
  const pid = process.pid + 1;
  const win = {
    pid,
    AXRole: "AXWindow",
    AXTitle: "private window",
    AXPosition: point(-800, 0),
    AXSize: size(800, 600),
    AXChildren: [],
  };
  const app = {
    pid,
    AXFrontmost: true,
    AXHidden: false,
    AXFocusedWindow: win,
    AXMainWindow: win,
    AXWindows: [win],
  };
  const desktop = { AXFocusedApplication: app };
  const state = {
    trusted: true,
    app,
    win,
    desktop,
    performed: [],
    reads: [],
    hits: [],
    hitOn: [],
  };
  function add(overrides = {}) {
    const el = {
      pid,
      AXRole: "AXButton",
      AXTitle: "Save",
      AXWindow: win,
      AXEnabled: true,
      AXPosition: point(-750 + 100 * win.AXChildren.length, 75.5),
      AXSize: size(80, 30),
      actions: ["AXPress"],
      ...overrides,
    };
    win.AXChildren.push(el);
    return el;
  }
  const button = add();
  const refs = new Map();
  function retain(ref) {
    refs.set(ref, (refs.get(ref) || 0) + 1);
    return ref;
  }
  function put(out, value) {
    if (value == null) return -25205;
    out[0] = retain(value);
    return 0;
  }
  const api = {
    CFGetTypeID: (ref) =>
      Array.isArray(ref) ? "array" : ref.kind ? "value" : typeof ref,
    AXUIElementGetTypeID: () => "object",
    CFArrayGetTypeID: () => "array",
    CFBooleanGetTypeID: () => "boolean",
    CFStringGetTypeID: () => "string",
    AXValueGetTypeID: () => "value",
    CFBooleanGetValue: (flag) => flag.valueOf(),
    CFStringCreateWithCString: (_, name) => retain(name),
    CFStringGetLength: (text) => text.length,
    CFStringGetCString: (text, buf) => buf.write(text) > 0,
    CFArrayCreate: (_, keys) => retain(keys),
    CFArrayGetCount: (list) => list.length,
    CFArrayGetValueAtIndex: (list, i) => list[i],
    CFEqual: (a, b) => a === b,
    CFRetain: retain,
    CFRelease(ref) {
      const n = refs.get(ref);
      if (n === 1) refs.delete(ref);
      else refs.set(ref, n - 1);
    },
    AXValueGetValue(ref, kind, out) {
      if (ref.kind !== kind) return false;
      out.set(ref.pair);
      return true;
    },
    AXIsProcessTrusted: () => state.trusted,
    AXUIElementCreateSystemWide: () => retain(desktop),
    AXUIElementCreateApplication: (id) =>
      retain(id === pid ? app : { pid: id, AXHidden: false }),
    AXUIElementSetMessagingTimeout: (el, seconds) =>
      +(el === desktop || seconds > 0.04),
    AXUIElementGetPid(el, out) {
      out[0] = el.pid;
      return 0;
    },
    AXUIElementCopyAttributeValue(el, key, out) {
      state.onFocus?.();
      return put(out, el[key]);
    },
    AXUIElementCopyMultipleAttributeValues(el, keys, _, out) {
      state.reads.push({ el, keys });
      return put(
        out,
        keys.map((key) => el[key]),
      );
    },
    AXUIElementCopyAttributeValues(el, key, start, limit, out) {
      return put(out, el[key]?.slice(start, start + limit));
    },
    AXUIElementCopyElementAtPosition(on, x, y, out) {
      state.hits.push([x, y]);
      state.hitOn.push(on);
      const all = (list) =>
        list.flatMap((el) => [el, ...all(el.AXChildren || [])]);
      return put(
        out,
        (on === desktop && state.desktopOverlay) ||
          state.overlay ||
          // AppKit answers with the sheet, never a control in it.
          state.sheetHit ||
          all(win.AXChildren).find((el) => {
            if (!el.AXPosition || !el.AXSize || el.AXRole === "AXSheet")
              return false;
            const [left, top] = el.AXPosition.pair,
              [width, height] = el.AXSize.pair;
            return left + width / 2 === x && top + height / 2 === y;
          }),
      );
    },
    AXUIElementCopyActionNames: (el, out) => put(out, el.actions),
    AXUIElementPerformAction(el, name) {
      state.performed.push([el, name]);
      return state.result || 0;
    },
  };
  const adapter = createAdapter({
    func: (proto) => api[proto.match(/(\w+)\(/)[1]],
  });
  t.after(() => {
    adapter.dispose();
    assert.equal(refs.size, 0, "all copied and retained references released");
  });
  return Object.assign(state, adapter, { button, add, pid });
}

function target(ax) {
  const { window, controls } = ax.snapshot();
  return { window, control: controls[0] };
}

test("macOS returns stable opaque IDs and absolute logical coordinates", (t) => {
  const ax = fixture(t);
  const first = target(ax);
  assert.deepEqual(target(ax), first);
  assert.deepEqual(first.control, {
    id: first.control.id,
    role: "button",
    name: "Save",
    x: -750,
    y: 75.5,
    width: 80,
    height: 30,
  });
  assert.doesNotMatch(JSON.stringify(first), /private window/);
  assert.deepEqual(ax.hits[0], [-710, 90.5]);
  assert.equal(ax.matches(first), true);
  assert.deepEqual(ax.performed, []);
  assert.equal(ax.press(first), true);
  assert.deepEqual(ax.performed, [[ax.button, "AXPress"]]);
  assert.equal(ax.press(first), false);
  assert.deepEqual(target(ax), first);
  ax.dispose();
  assert.equal(ax.press(first), false);
});

test("macOS names the window buttons, which have no title of their own", (t) => {
  const ax = fixture(t);
  for (const AXSubrole of [
    "AXCloseButton",
    "AXMinimizeButton",
    "AXZoomButton",
    "AXFullScreenButton",
    "AXSortButton",
  ])
    ax.add({ AXTitle: undefined, AXSubrole });
  assert.deepEqual(
    ax.snapshot().controls.map((c) => c.name),
    ["Save", "Close", "Minimize", "Zoom", "Full screen"],
  );
});

test("macOS omits sensitive labels, fields, hidden and off-window controls", (t) => {
  const ax = fixture(t);
  const field = ax.add({
    AXRole: "AXTextField",
    AXValue: "private",
    AXChildren: [ax.button],
  });
  ax.add({ AXHidden: true });
  ax.add({ AXEnabled: false });
  ax.add({ AXTitle: "sk-private" });
  ax.add({ AXTitle: "Bearer abc" });
  ax.add({ AXWindow: { ...ax.win } });
  ax.add({ AXTitle: "Off screen", AXPosition: { kind: 1, pair: [1000, 0] } });
  assert.deepEqual(
    ax.snapshot().controls.map((c) => c.name),
    ["Save"],
  );
  for (const { el, keys } of ax.reads) {
    assert.ok(!keys.includes("AXValue"));
    if (el === field || el === ax.win) assert.ok(!keys.includes("AXTitle"));
  }
});

test("macOS rejects stale data, other windows, overlays and unsupported actions", (t) => {
  const ax = fixture(t);
  const request = target(ax);
  for (const key of Object.keys(request.control)) {
    const control = { ...request.control, [key]: "changed" };
    assert.equal(ax.press({ ...request, control }), false);
  }
  for (const [obj, key, value] of [
    [ax, "trusted", false],
    [ax.app, "pid", process.pid],
    [ax.app, "AXFrontmost", false],
    [ax.app, "AXHidden", true],
    [ax.app, "AXFocusedWindow", { ...ax.win }],
    [ax.win, "AXMinimized", true],
    [ax.button, "AXTitle", "Send"],
    [ax.button, "AXHidden", true],
    [ax.button, "AXEnabled", false],
    [ax.button, "AXRole", "AXLink"],
    [ax.button, "actions", []],
    [ax.button.AXPosition.pair, 0, -749],
    [ax.button.AXSize.pair, 1, 31],
    [ax, "overlay", { ...ax.button }],
  ]) {
    const old = obj[key];
    obj[key] = value;
    assert.equal(ax.matches(request), false, key);
    assert.equal(ax.press(request), false, key);
    obj[key] = old;
  }
  assert.deepEqual(ax.performed, []);
});

test("macOS distinguishes replacement controls and invalidates failed observations", (t) => {
  const ax = fixture(t);
  const first = target(ax);
  ax.win.AXChildren[0] = { ...ax.button };
  const next = target(ax);
  assert.equal(next.window, first.window);
  assert.notEqual(next.control.id, first.control.id);
  assert.equal(ax.press(first), false);
  assert.equal(ax.matches(next), true);
  ax.trusted = false;
  assert.equal(ax.snapshot(), null);
  ax.trusted = true;
  assert.equal(ax.press(next), false);
  assert.deepEqual(ax.performed, []);
});

test("macOS accepts a caption only as a direct child of its control", (t) => {
  const ax = fixture(t);
  const request = target(ax);
  ax.overlay = { pid: ax.app.pid, AXRole: "AXStaticText", AXParent: ax.button };
  assert.equal(ax.matches(request), true);
  ax.overlay.AXRole = "AXLink";
  assert.equal(ax.matches(request), false);
  ax.overlay.AXRole = "AXImage";
  ax.overlay.AXParent = { ...ax.button };
  assert.equal(ax.matches(request), false);
  assert.deepEqual(ax.performed, []);
});

test("macOS stops after cancellation or lost focus at the last check, never retries a timeout", (t) => {
  const ax = fixture(t);
  const request = target(ax);
  const signal = { aborted: false };
  let n = 0;
  ax.onFocus = () => {
    if (++n === 2) signal.aborted = true;
  };
  assert.equal(ax.press({ ...request, signal }), false);
  n = 0;
  ax.onFocus = () => {
    if (++n === 2) ax.app.AXFrontmost = false;
  };
  assert.equal(ax.press(request), false);
  assert.deepEqual(ax.performed, []);
  ax.app.AXFrontmost = true;
  ax.result = -25204;
  assert.equal(ax.press(request), false);
  assert.equal(ax.press(request), false);
  assert.equal(ax.performed.length, 1);
});

test("macOS limits traversal and never presses non-buttons", (t) => {
  const ax = fixture(t);
  ax.button.AXRole = "AXLink";
  for (let i = 0; i < 400; i++) ax.add({ AXRole: "AXStaticText" });
  const request = target(ax);
  assert.equal(request.control.role, "link");
  assert.equal(
    ax.reads.filter(({ keys }) => keys.includes("AXSubrole")).length,
    256,
  );
  assert.equal(ax.matches(request), true);
  assert.equal(ax.press(request), false);
  assert.deepEqual(ax.performed, []);
});

// A window that isn't in front: Opensky reads and presses it by pid.
function behind(ax, extra = {}) {
  const { window, controls, rect } = ax.snapshot({ pid: ax.pid, ...extra });
  return { window, rect, control: controls[0], pid: ax.pid, ...extra };
}

test("macOS reads and presses a window that is behind other apps", (t) => {
  const ax = fixture(t);
  ax.app.AXFrontmost = false;
  // Without a pid nothing changes: only the front app counts.
  assert.equal(ax.snapshot(), null);
  // Another app's window over the button hides it from the old hit test,
  // never from the app's own.
  ax.desktopOverlay = { pid: ax.pid + 5, AXRole: "AXButton" };
  const request = behind(ax);
  assert.deepEqual(request.rect, { x: -800, y: 0, width: 800, height: 600 });
  assert.equal(request.control.name, "Save");
  assert.ok(ax.hitOn.every((on) => on === ax.app));
  assert.doesNotMatch(JSON.stringify(request), /private window/);
  assert.equal(ax.matches(request), true);
  assert.equal(ax.press(request), true);
  assert.deepEqual(ax.performed, [[ax.button, "AXPress"]]);
  // Still never pressed twice.
  assert.equal(ax.press(request), false);
  assert.equal(ax.performed.length, 1);
});

test("macOS picks the background window by its frame", (t) => {
  const ax = fixture(t);
  const other = {
    pid: ax.pid,
    AXRole: "AXWindow",
    AXPosition: { kind: 1, pair: [100, 100] },
    AXSize: { kind: 2, pair: [300, 200] },
    AXChildren: [],
  };
  ax.app.AXFocusedWindow = other;
  ax.app.AXMainWindow = other;
  ax.app.AXWindows = [other, ax.win];
  // Off by a rounding step still matches.
  const frame = { x: -800.4, y: 0, width: 800, height: 600.6 };
  const request = behind(ax, { frame });
  assert.equal(request.control.name, "Save");
  assert.equal(ax.matches(request), true);
  assert.equal(ax.snapshot({ pid: ax.pid, frame: { ...frame, x: 0 } }), null);
  // With no frame it takes the focused window.
  assert.deepEqual(ax.snapshot({ pid: ax.pid }).rect, {
    x: 100,
    y: 100,
    width: 300,
    height: 200,
  });
  ax.app.AXFocusedWindow = undefined;
  ax.app.AXMainWindow = ax.win;
  assert.equal(ax.snapshot({ pid: ax.pid }).controls[0].name, "Save");
});

test("macOS keeps every safety rule for a background window", (t) => {
  const ax = fixture(t);
  const request = behind(ax);
  for (const [obj, key, value] of [
    [ax, "trusted", false],
    [ax.app, "AXHidden", true],
    [ax.win, "AXMinimized", true],
    [ax.win, "AXRole", "AXSheet"],
    [ax.button, "AXTitle", "Send"],
    [ax.button, "AXEnabled", false],
    [ax.button.AXPosition.pair, 0, -749],
    [ax, "overlay", { ...ax.button }],
  ]) {
    const old = obj[key];
    obj[key] = value;
    assert.equal(ax.matches(request), false, key);
    assert.equal(ax.press(request), false, key);
    obj[key] = old;
  }
  // A window of the same app on top of the button still hides it.
  ax.overlay = { pid: ax.pid, AXRole: "AXButton" };
  assert.equal(ax.snapshot({ pid: ax.pid }).controls.length, 0);
  ax.overlay = undefined;
  // A snapshot of the front window is not a snapshot of the background one.
  const front = target(ax);
  assert.equal(ax.press({ ...front, pid: ax.pid }), false);
  // Opensky never reads itself.
  assert.equal(ax.snapshot({ pid: process.pid }), null);
  assert.deepEqual(ax.performed, []);
});

test("macOS adds the window rectangle to the old snapshot too", (t) => {
  const ax = fixture(t);
  assert.deepEqual(ax.snapshot().rect, {
    x: -800,
    y: 0,
    width: 800,
    height: 600,
  });
  assert.ok(ax.hitOn.every((on) => on === ax.desktop));
});

test("macOS reads a save sheet in a background window by its frame", (t) => {
  const ax = fixture(t);
  // The window server lists the sheet as a window. In AX it is a child of
  // the document window, and its buttons name the sheet as their window.
  const sheet = {
    pid: ax.pid,
    AXRole: "AXSheet",
    AXPosition: { kind: 1, pair: [-600, 100] },
    AXSize: { kind: 2, pair: [390, 318] },
    AXChildren: [],
  };
  const keep = {
    pid: ax.pid,
    AXRole: "AXButton",
    AXTitle: "Delete",
    AXWindow: sheet,
    AXEnabled: true,
    AXPosition: { kind: 1, pair: [-560, 350] },
    AXSize: { kind: 2, pair: [70, 24] },
    actions: ["AXPress"],
  };
  sheet.AXChildren.push(keep);
  ax.win.AXChildren.push(sheet);
  // Its buttons name a window AX can't resolve.
  keep.AXWindow = { pid: 0 };
  ax.sheetHit = sheet;
  const frame = { x: -600, y: 100, width: 390, height: 318 };
  const { window, rect, controls } = ax.snapshot({ pid: ax.pid, frame });
  assert.deepEqual(rect, frame);
  assert.deepEqual(
    controls.map((c) => c.name),
    ["Delete"],
  );
  const request = { window, control: controls[0], pid: ax.pid, frame };
  assert.equal(ax.press(request), true);
  assert.deepEqual(ax.performed, [[keep, "AXPress"]]);
  // Something of another kind on top of the sheet still hides it.
  ax.sheetHit = { pid: ax.pid, AXRole: "AXPopover" };
  assert.equal(ax.snapshot({ pid: ax.pid, frame }).controls.length, 0);
  ax.sheetHit = undefined;
  // A frame that is neither the window nor a sheet in it finds nothing.
  assert.equal(
    ax.snapshot({ pid: ax.pid, frame: { ...frame, x: -599.5, width: 200 } }),
    null,
  );
});
