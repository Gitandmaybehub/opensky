const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const {
  Background,
  toPixels,
  toRect,
  chord,
  namedApp,
  CLOSED,
} = require("../app/background");

// A fake driver with a few apps and windows. Every call is recorded.
function desk(t, overrides = {}) {
  const tmp = fs.mkdtempSync(join(tmpdir(), "opensky-bg-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const calc = {
    pid: 10,
    window_id: 100,
    app_name: "Calculator",
    title: "Calculator",
    layer: 0,
    z_index: 3,
    is_on_screen: true,
    bounds: { x: 1233, y: 364, width: 674, height: 461 },
  };
  const notes = {
    pid: 20,
    window_id: 200,
    app_name: "Notes",
    title: "Shopping list with a very long title that goes on and on",
    layer: 0,
    z_index: 5,
    is_on_screen: true,
    bounds: { x: 0, y: 30, width: 900, height: 700 },
  };
  const state = {
    calls: [],
    windows: [calc, notes],
    apps: [
      {
        name: "Calculator",
        bundle_id: "com.apple.calculator",
        pid: 10,
        running: true,
        kind: "desktop",
      },
      {
        name: "Notes",
        bundle_id: "com.apple.Notes",
        pid: 20,
        running: true,
        kind: "desktop",
      },
      {
        name: "TextEdit",
        bundle_id: "com.apple.TextEdit",
        pid: 0,
        running: false,
        kind: "desktop",
      },
      {
        name: "Opensky",
        bundle_id: "app.opensky.desktop",
        pid: 99,
        running: true,
        kind: "desktop",
      },
    ],
    // What a capture returns: a Retina window capped by the image limit.
    shot: {
      screenshot_width: 674,
      screenshot_height: 461,
      screenshot_scale: 1,
    },
    refuse: {},
    ...overrides,
  };
  const cua = {
    async call(tool, args = {}) {
      state.calls.push([tool, args]);
      const refusal = state.refuse[tool];
      if (refusal) {
        const result = typeof refusal === "function" ? refusal(args) : refusal;
        if (result instanceof Error) throw result;
        if (result) return result;
      }
      switch (tool) {
        case "check_permissions":
          return { accessibility: true, screen_recording: true };
        case "list_apps":
          return { apps: state.apps };
        case "list_windows":
          return {
            windows: state.windows.filter(
              (w) => args.pid == null || w.pid === args.pid,
            ),
          };
        case "get_window_state": {
          const win = state.windows.find((w) => w.window_id === args.window_id);
          if (!win) {
            const error = Error("gone");
            error.code = "window_id_not_found";
            throw error;
          }
          fs.writeFileSync(args.screenshot_out_file, "jpeg-bytes");
          return {
            ...state.shot,
            screenshot_file_path: args.screenshot_out_file,
            window_bounds: win.bounds,
            window_title: win.title,
          };
        }
        case "launch_app": {
          const app = state.apps.find((a) => a.bundle_id === args.bundle_id);
          app.pid = 30;
          app.running = true;
          const win = {
            pid: 30,
            window_id: 300,
            app_name: app.name,
            title: "Untitled",
            layer: 0,
            z_index: 1,
            is_on_screen: true,
            bounds: { x: 10, y: 40, width: 600, height: 500 },
          };
          state.windows.push(win);
          return { pid: 30, windows: [win] };
        }
        default:
          return { effect: "unverifiable", route: "accessibility" };
      }
    },
  };
  const bg = new Background({
    cua,
    front: () => ({ id: "com.openai.codex", name: "ChatGPT", pid: 50 }),
    own: 99,
    tmp,
    delay: async () => {},
    crop: async (_, area) => {
      state.cropped = area;
      return Buffer.from("png");
    },
  });
  return { bg, state, tmp, calc, notes };
}
const sentInput = (state) =>
  state.calls.filter(([tool]) =>
    [
      "click",
      "double_click",
      "right_click",
      "type_text",
      "press_key",
      "hotkey",
      "scroll",
      "invoke_menu",
      "move_cursor",
    ].includes(tool),
  );

test("0 to 1000 lands on the capture's pixels at any scale or cap", () => {
  // 1920x1080 at scale 1, a window captured 1:1.
  assert.deepEqual(toPixels({ width: 674, height: 461 }, 0, 0), { x: 0, y: 0 });
  assert.deepEqual(toPixels({ width: 674, height: 461 }, 1000, 1000), {
    x: 673,
    y: 460,
  });
  assert.deepEqual(toPixels({ width: 674, height: 461 }, 500, 500), {
    x: 336.5,
    y: 230,
  });
  // Retina: the driver's capture is 2x, so are its click pixels.
  assert.deepEqual(toPixels({ width: 1348, height: 922 }, 500, 500), {
    x: 673.5,
    y: 460.5,
  });
  // Capped by max_image_dimension: the point stays at the same place.
  const capped = toPixels({ width: 1440, height: 985 }, 250, 750);
  assert.equal(capped.x / 1439, 0.25);
  assert.equal(capped.y / 984, 0.75);
  // Out of range values stay inside the window.
  assert.deepEqual(toPixels({ width: 100, height: 50 }, -20, 1400), {
    x: 0,
    y: 49,
  });
});

test("crop rectangles cover the asked area in whole pixels", () => {
  assert.deepEqual(
    toRect({ width: 674, height: 461 }, { x: 0, y: 0, w: 1000, h: 1000 }),
    {
      x: 0,
      y: 0,
      width: 674,
      height: 461,
    },
  );
  assert.deepEqual(
    toRect({ width: 1348, height: 922 }, { x: 500, y: 250, w: 100, h: 100 }),
    {
      x: 674,
      y: 230,
      width: 135,
      height: 93,
    },
  );
  assert.equal(
    toRect({ width: 10, height: 10 }, { x: 999, y: 999, w: 0, h: 0 }).width,
    1,
  );
});

test("chords map to the driver's key names", () => {
  assert.deepEqual(chord("primary+c"), { mods: ["cmd"], key: "c" });
  assert.deepEqual(chord("shift+tab"), { mods: ["shift"], key: "tab" });
  assert.deepEqual(chord("enter"), { mods: [], key: "return" });
  assert.deepEqual(chord("delete"), { mods: [], key: "forward_delete" });
  assert.deepEqual(chord("backspace"), { mods: [], key: "backspace" });
  assert.deepEqual(chord("ctrl+alt+pagedown"), {
    mods: ["ctrl", "option"],
    key: "pagedown",
  });
  for (const key of ["-", "=", ",", ".", "/", "[", "]", "7", "space", "escape"])
    assert.ok(chord(key), key);
  assert.equal(chord("hyper+c"), null);
  assert.equal(chord("primary+"), null);
  assert.equal(chord("primary+banana"), null);
});

test("a request that names an app picks it, longest name first", () => {
  const apps = [
    { name: "Chrome", pid: 1 },
    { name: "Google Chrome", pid: 2 },
    { name: "Notes", pid: 3 },
    { name: "Opensky", pid: 4 },
  ];
  assert.equal(
    namedApp("In Calculator work out 7 times 6", [{ name: "Calculator" }])
      ?.name,
    "Calculator",
  );
  assert.equal(namedApp("open Notes and add milk", apps)?.pid, 3);
  assert.equal(namedApp("search this in google chrome", apps)?.pid, 2);
  assert.equal(namedApp("use the Notes app", apps)?.pid, 3);
  assert.equal(namedApp("take some notes about this", apps), null);
  assert.equal(namedApp("in Opensky change the voice", apps, 4), null);
});

test("begin picks the named app, the front window, or the whole screen", async (t) => {
  const { bg, state } = desk(t);
  const target = await bg.begin("in Calculator work out 7 times 6");
  assert.equal(target.windowId, 100);
  assert.equal(target.app, "Calculator");
  assert.equal(target.bundle, "com.apple.calculator");
  assert.equal(bg.view, "window");
  // Front app is ChatGPT at pid 50 with no window here: no target.
  assert.equal(await bg.begin("what's on my screen"), null);
  assert.equal(bg.view, "screen");
  state.windows.push({
    pid: 50,
    window_id: 500,
    app_name: "ChatGPT",
    title: "Chat",
    layer: 0,
    z_index: 9,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  });
  assert.equal((await bg.begin("summarise this")).windowId, 500);
  // Never our own windows.
  bg.front = () => ({ name: "Opensky", pid: 99 });
  assert.equal(await bg.begin("hello"), null);
  // Never throws.
  bg.front = () => {
    throw Error("boom");
  };
  assert.equal(await bg.begin("hello"), null);
});

test("a request that follows another stays in its window while the person stays put", async (t) => {
  let time = 0;
  const { bg, state } = desk(t);
  bg.now = () => time;
  state.windows.push({
    pid: 50,
    window_id: 500,
    app_name: "ChatGPT",
    title: "Chat",
    layer: 0,
    z_index: 9,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  });
  // In ChatGPT, they ask for something in Calculator.
  assert.equal((await bg.begin("in Calculator press clear")).windowId, 100);
  await bg.end();
  // A moment later, still in ChatGPT: the same window, and a note about it.
  time += 5000;
  assert.equal((await bg.begin("press the pi key")).windowId, 100);
  assert.match(bg.pendingNote, /still in the window.*ChatGPT.*switch/);
  await bg.end();
  // Later only words that carry on keep it.
  time += 40000;
  assert.equal((await bg.begin("then press 7")).windowId, 100);
  await bg.end();
  time += 40000;
  const fresh = await bg.begin("summarise this");
  assert.equal(fresh.windowId, 500);
  assert.match(bg.pendingNote, /last request was done in Calculator/);
  await bg.end();
  // After that the last request was in ChatGPT itself. Nothing to keep.
  time += 1000;
  assert.equal((await bg.begin("and scroll up")).windowId, 500);
  assert.equal(bg.pendingNote, "");
  await bg.end();
});

test("going to another app, a closed window or two minutes end the follow-up", async (t) => {
  let time = 0;
  const { bg, state, notes } = desk(t);
  bg.now = () => time;
  const chat = {
    pid: 50,
    window_id: 500,
    app_name: "ChatGPT",
    title: "Chat",
    layer: 0,
    z_index: 9,
    bounds: { x: 0, y: 0, width: 800, height: 600 },
  };
  state.windows.push(chat);
  const start = async () => {
    bg.front = () => ({ name: "ChatGPT", pid: 50 });
    await bg.begin("in Calculator press clear");
    await bg.end();
    time += 3000;
  };
  // They went to Notes: the request is about Notes.
  await start();
  bg.front = () => ({ name: "Notes", pid: 20 });
  assert.equal((await bg.begin("then press 7")).windowId, notes.window_id);
  await bg.end();
  // The window closed.
  await start();
  const calc = state.windows.shift();
  assert.equal((await bg.begin("then press 7")).windowId, 500);
  state.windows.unshift(calc);
  await bg.end();
  // Two minutes went by.
  await start();
  time += 120000;
  assert.equal((await bg.begin("then press 7")).windowId, 500);
  await bg.end();
  // With Opensky itself in front, or nothing, it's the last window too.
  await start();
  bg.front = () => ({ name: "Opensky", pid: 99 });
  assert.equal((await bg.begin("what does it show")).windowId, 100);
  assert.equal(bg.pendingNote, "");
  await bg.end();
  time += 3000;
  bg.front = () => null;
  assert.equal((await bg.begin("what does it show")).windowId, 100);
  await bg.end();
  // A request that ended on the whole screen leaves nothing to follow.
  await start();
  bg.front = () => ({ name: "ChatGPT", pid: 50 });
  await bg.begin("in Calculator press clear");
  await bg.switchTo("screen");
  await bg.end();
  time += 3000;
  assert.equal((await bg.begin("then press 7")).windowId, 500);
});

test("begin and open launch an app in the background", async (t) => {
  const { bg, state } = desk(t);
  const target = await bg.begin("open TextEdit and write a note");
  assert.equal(target.pid, 30);
  assert.equal(target.windowId, 300);
  const launch = state.calls.find(([tool]) => tool === "launch_app");
  assert.deepEqual(launch[1], { bundle_id: "com.apple.TextEdit" });
  assert.ok(!state.calls.some(([tool]) => tool === "bring_to_front"));
  await assert.rejects(bg.open("Nothing Like This"), {
    message: "Could not open Nothing Like This.",
  });
  assert.equal(await bg.open("Notes"), "Now working in Notes.");
  bg.launchable = () => false;
  await assert.rejects(bg.open("Calculator"), /Could not open Calculator/);
});

test("frame captures the window to a file, removes it and remembers the size", async (t) => {
  const { bg, state, tmp, calc } = desk(t);
  await bg.begin("in Calculator");
  calc.bounds = { x: 1000, y: 300, width: 674, height: 461 };
  state.shot = {
    screenshot_width: 1348,
    screenshot_height: 922,
    screenshot_scale: 2,
  };
  const url = await bg.frame();
  assert.equal(
    url,
    "data:image/jpeg;base64," + Buffer.from("jpeg-bytes").toString("base64"),
  );
  const [, args] = state.calls.findLast(
    ([tool]) => tool === "get_window_state",
  );
  assert.equal(args.include_accessibility_tree, false);
  assert.equal(args.max_image_dimension, 1440);
  assert.equal(args.screenshot_format, "jpeg");
  assert.equal(bg.target.bounds.x, 1000);
  assert.equal(bg.target.scale, 2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(fs.readdirSync(tmp), []);
  // The click goes to the Retina pixel space of that capture.
  await bg.act({ action: "click", x: 500, y: 500 });
  const [, click] = state.calls.find(([tool]) => tool === "click");
  assert.equal(click.x, 673.5);
  assert.equal(click.y, 460.5);
  assert.equal(click.post_action_wait, "none");
});

test("a click with no capture yet captures first, so the driver accepts it", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  const result = await bg.act({ action: "click", x: 0, y: 1000 });
  assert.deepEqual(
    state.calls.slice(-3).map(([tool]) => tool),
    ["get_window_state", "click", "list_windows"],
  );
  assert.equal(result.delivered, true);
  assert.equal(result.route, "accessibility");
});

test("a cancelled request sends nothing", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  await bg.frame();
  for (const step of [
    { action: "click", x: 1, y: 1 },
    { action: "right_click", x: 1, y: 1 },
    { action: "type", text: "hi" },
    { action: "press", text: "primary+c" },
    { action: "scroll", dy: 300 },
    { action: "menu", text: "File > New" },
    { action: "move", x: 1, y: 1 },
  ])
    await assert.rejects(
      bg.act(step, {
        check: async () => {
          throw Error("Cancelled");
        },
      }),
      /Cancelled/,
    );
  assert.deepEqual(sentInput(state), []);
});

test("keys come forward once when refused, clicks never do", async (t) => {
  const { bg, state } = desk(t, {
    refuse: {
      hotkey: (args) =>
        args.delivery_mode
          ? null
          : { effect: "refused", error: { code: "background_unavailable" } },
      click: { effect: "refused", error: { code: "background_unavailable" } },
      scroll: { effect: "refused", error: { code: "background_unavailable" } },
    },
  });
  await bg.begin("in Calculator");
  const key = await bg.act({ action: "press", text: "primary+v" });
  assert.equal(key.delivered, true);
  assert.equal(key.route, "foreground");
  assert.match(key.note, /Sent in the foreground\./);
  const hotkeys = state.calls.filter(([tool]) => tool === "hotkey");
  assert.deepEqual(
    hotkeys.map(([, args]) => [args.keys, args.delivery_mode]),
    [
      [["cmd", "v"], undefined],
      [["cmd", "v"], "foreground"],
    ],
  );
  const click = await bg.act({ action: "click", x: 5, y: 5 });
  assert.equal(click.delivered, false);
  assert.match(click.note, /background_unavailable/);
  assert.match(click.note, /switch to the screen/);
  assert.equal(state.calls.filter(([tool]) => tool === "click").length, 1);
  assert.ok(
    !state.calls.some(([, a]) => a.delivery_mode && a !== hotkeys[1][1]),
  );
  const scroll = await bg.act({ action: "scroll", dy: 240 });
  assert.equal(scroll.delivered, false);
  assert.equal(state.calls.filter(([tool]) => tool === "scroll").length, 1);
});

test("a key that timed out is not sent again", async (t) => {
  const timeout = Object.assign(Error("slow"), { code: "timeout" });
  const { bg, state } = desk(t, { refuse: { press_key: timeout } });
  await bg.begin("in Calculator");
  const result = await bg.act({ action: "press", text: "enter" });
  assert.equal(result.delivered, false);
  assert.equal(state.calls.filter(([tool]) => tool === "press_key").length, 1);
});

test("typing goes to the window, in pieces when the driver asks", async (t) => {
  let first = true;
  const { bg, state } = desk(t, {
    refuse: {
      type_text: (args) => {
        if (first) {
          first = false;
          const error = Error("too long");
          error.code = "type_text_synthesis_budget_exceeded";
          error.detail = { max_chunk_chars: 4, retryable: true };
          throw error;
        }
        return null;
      },
    },
  });
  await bg.begin("in Notes");
  const result = await bg.act({ action: "type", text: "milk and eggs" });
  assert.equal(result.delivered, true);
  const typed = state.calls
    .filter(([tool]) => tool === "type_text")
    .map(([, args]) => args.text);
  assert.deepEqual(typed, ["milk and eggs", "milk", " and eggs"]);
  assert.ok(state.calls.every(([, a]) => a.delivery_mode !== "foreground"));
});

test("a new window of the app becomes the view and closing it goes back", async (t) => {
  const { bg, state, calc } = desk(t);
  await bg.begin("in Calculator");
  await bg.frame();
  const sheet = {
    pid: 10,
    window_id: 101,
    app_name: "Calculator",
    title: "",
    layer: 8,
    z_index: 4,
    is_on_screen: true,
    bounds: { x: 1300, y: 400, width: 400, height: 200 },
  };
  state.refuse.click = () => {
    state.windows.push(sheet);
    return null;
  };
  const opened = await bg.act({ action: "click", x: 10, y: 10 });
  assert.equal(
    opened.note,
    "A new window opened: a dialog. You are now in it.",
  );
  assert.equal(bg.target.windowId, 101);
  // The next click captures the dialog first: a new pixel space.
  state.refuse.click = () => {
    state.windows = state.windows.filter((w) => w !== sheet);
    return null;
  };
  const closed = await bg.act({ action: "click", x: 500, y: 500 });
  const clicks = state.calls.filter(([tool]) => tool === "click");
  assert.equal(clicks[1][1].window_id, 101);
  assert.match(
    closed.note,
    /That window closed\. You are back in Calculator\./,
  );
  assert.equal(bg.target.windowId, calc.window_id);
  // A context menu is its own window that takes no input: the view stays.
  state.refuse.right_click = () => {
    state.windows.push({
      pid: 10,
      window_id: 102,
      app_name: "Calculator",
      layer: 101,
      is_on_screen: true,
      bounds: { x: 1788, y: 443, width: 85, height: 58 },
    });
    return null;
  };
  const menu = await bg.act({ action: "right_click", x: 900, y: 100 });
  assert.match(menu.note, /A menu opened/);
  assert.equal(bg.target.windowId, 100);
});

test("a window that's gone with nothing to fall back on pauses", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  // A key that closes the last window still counts as sent.
  state.refuse.hotkey = () => {
    state.windows = state.windows.filter((w) => w.pid !== 10);
    return null;
  };
  const close = await bg.act({ action: "press", text: "primary+w" });
  assert.equal(close.delivered, true);
  assert.match(close.note, /That window closed/);
  assert.equal(bg.view, "screen");
  await assert.rejects(bg.frame(), { message: CLOSED });
  await bg.begin("in Notes");
  state.windows = [];
  await assert.rejects(bg.frame(), { message: CLOSED });
});

test("a window that's gone before a capture pauses", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  state.windows = state.windows.filter((w) => w.pid !== 10);
  await assert.rejects(bg.frame(), { message: CLOSED });
  assert.equal(bg.target, null);
  assert.equal(bg.view, "screen");
});

test("a window that opens late is found by the next look", async (t) => {
  const { bg, state, calc } = desk(t);
  await bg.begin("in Calculator");
  const late = {
    pid: 10,
    window_id: 103,
    app_name: "Calculator",
    title: "Untitled 2",
    layer: 0,
    z_index: 6,
    is_on_screen: true,
    bounds: { x: 100, y: 100, width: 500, height: 400 },
  };
  // The key's two looks see nothing. The window shows up after that.
  const key = await bg.act({ action: "press", text: "primary+n" });
  const looks = state.calls.filter(
    ([tool, args]) => tool === "list_windows" && args.pid === 10,
  );
  assert.ok(looks.length >= 3, "begin, then two looks after the key");
  assert.equal(key.note, "");
  assert.equal(bg.target.windowId, 100);
  state.windows.push(late);
  await bg.frame();
  assert.equal(bg.target.windowId, 103);
  const next = await bg.act({ action: "type", text: "hi" });
  assert.equal(
    next.note,
    "A new window opened: Untitled 2. You are now in it.",
  );
  const [, typed] = state.calls.findLast(([tool]) => tool === "type_text");
  assert.equal(typed.window_id, 103);
  // Closed but still listed off screen: back to the first window.
  late.is_on_screen = false;
  await bg.frame();
  assert.equal(bg.target.windowId, calc.window_id);
});

test("a key that opens a window right away switches to it", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  state.refuse.hotkey = () => {
    state.windows.push({
      pid: 10,
      window_id: 104,
      app_name: "Calculator",
      title: "Untitled",
      layer: 0,
      z_index: 6,
      is_on_screen: true,
      bounds: { x: 100, y: 100, width: 500, height: 400 },
    });
    return null;
  };
  const key = await bg.act({ action: "press", text: "primary+n" });
  assert.equal(key.note, "A new window opened: Untitled. You are now in it.");
  assert.equal(bg.target.windowId, 104);
});

test("a save sheet over the window takes the input, even when it was already open", async (t) => {
  const { bg, state, notes } = desk(t);
  // TextEdit lists its save sheet as an ordinary window called Save, on
  // top of and inside the document.
  const sheet = {
    pid: 20,
    window_id: 201,
    app_name: "Notes",
    title: "Save",
    layer: 0,
    z_index: 6,
    is_on_screen: true,
    bounds: { x: 250, y: 130, width: 390, height: 318 },
  };
  state.windows.push(sheet);
  assert.equal((await bg.begin("in Notes")).windowId, 201);
  assert.equal(await bg.switchTo("shopping"), "Now working in Notes.");
  assert.equal(bg.target.windowId, 201);
  // A sheet that was there before the window was picked is found too.
  bg.use(notes, { name: "Notes" });
  bg.remember(20, state.windows);
  const click = await bg.act({ action: "click", x: 10, y: 10 });
  assert.equal(click.note, "A new window opened: Save. You are now in it.");
  assert.equal(bg.target.windowId, 201);
  // A window of the same app beside the document is not a sheet.
  state.windows = state.windows.filter((w) => w !== sheet);
  state.windows.push({
    ...sheet,
    window_id: 202,
    bounds: { x: 950, y: 30, width: 300, height: 300 },
  });
  assert.equal((await bg.begin("in Notes")).windowId, 202);
  bg.use(notes, { name: "Notes" });
  assert.equal(Background.over(notes, state.windows), null);
});

test("others lists other windows without Opensky, and switchTo moves between them", async (t) => {
  const { bg, state } = desk(t);
  state.windows.push(
    {
      pid: 99,
      window_id: 900,
      app_name: "Opensky",
      title: "Bar",
      layer: 0,
      z_index: 9,
      bounds: { x: 0, y: 0, width: 400, height: 100 },
    },
    {
      pid: 70,
      window_id: 700,
      app_name: "Dock",
      title: "",
      layer: 0,
      z_index: 8,
      bounds: { x: 0, y: 0, width: 1920, height: 80 },
    },
  );
  await bg.begin("in Calculator");
  const others = await bg.others();
  assert.deepEqual(others, [
    { app: "Notes", title: "Shopping list with a very long title that goes…" },
  ]);
  assert.ok(others.every(({ title }) => title.length <= 48));
  assert.equal(await bg.switchTo("shopping"), "Now working in Notes.");
  assert.equal(bg.target.windowId, 200);
  assert.equal(await bg.switchTo("screen"), "Now working on the whole screen.");
  assert.equal(bg.view, "screen");
  assert.equal(bg.target.windowId, 200);
  assert.equal(await bg.switchTo("back"), "Back in Notes.");
  assert.equal(await bg.switchTo("back"), "Back in Calculator.");
  // The name as the list of other windows shows it, cut-off title and all.
  assert.equal(
    await bg.switchTo("Notes (" + others[0].title + ")"),
    "Now working in Notes.",
  );
  assert.equal(bg.target.windowId, 200);
  assert.equal(await bg.switchTo("back"), "Back in Calculator.");
  assert.equal(
    await bg.switchTo("Notes (a title that changed)"),
    "Now working in Notes.",
  );
  assert.equal(await bg.switchTo("back"), "Back in Calculator.");
  await assert.rejects(bg.switchTo("Photoshop"), {
    message: "No window matches Photoshop.",
  });
  // In screen view act() sends nothing.
  await bg.switchTo("screen");
  const result = await bg.act({ action: "click", x: 1, y: 1 });
  assert.equal(result.delivered, false);
  assert.equal(sentInput(state).length, 0);
});

test("crop takes the area in 0 to 1000 units of the window", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  state.shot = {
    screenshot_width: 1348,
    screenshot_height: 922,
    screenshot_scale: 2,
  };
  const url = await bg.crop({ x: 500, y: 250, w: 100, h: 100 });
  assert.equal(
    url,
    "data:image/png;base64," + Buffer.from("png").toString("base64"),
  );
  assert.deepEqual(state.cropped, { x: 674, y: 230, width: 135, height: 93 });
  const [, args] = state.calls.findLast(
    ([tool]) => tool === "get_window_state",
  );
  assert.equal(args.display_only, true);
  assert.equal(args.max_image_dimension, 0);
});

test("ready caches a yes for a minute and a no for 5 seconds", async (t) => {
  const { bg, state } = desk(t);
  let clock = 0;
  bg.now = () => clock;
  assert.equal(await bg.ready(), true);
  clock = 59000;
  assert.equal(await bg.ready(), true);
  assert.equal(
    state.calls.filter(([tool]) => tool === "check_permissions").length,
    1,
  );
  // The cursor is set up once, quick and without the label.
  const motion = state.calls.find(
    ([tool]) => tool === "set_agent_cursor_motion",
  );
  assert.ok(motion[1].glide_duration_ms <= 200);
  const badge = state.calls.find(([tool]) => tool === "set_agent_cursor_badge");
  assert.equal(badge[1].show_session_label, false);
  clock = 61000;
  state.refuse.check_permissions = {
    accessibility: true,
    screen_recording: false,
  };
  assert.equal(await bg.ready(), false);
  clock = 65000;
  assert.equal(await bg.ready(), false);
  assert.equal(
    state.calls.filter(([tool]) => tool === "check_permissions").length,
    2,
  );
  clock = 66001;
  state.refuse.check_permissions = Object.assign(Error("x"), {
    code: "closed",
  });
  assert.equal(await bg.ready(), false);
});

test("menus go by path and end hides the cursor soon after", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Notes");
  const result = await bg.act({ action: "menu", text: "File > New Note" });
  assert.equal(result.delivered, true);
  const [, args] = state.calls.find(([tool]) => tool === "invoke_menu");
  assert.deepEqual(args.path, ["File", "New Note"]);
  await bg.end();
  assert.ok(bg.hideTimer);
  bg.cursor(true);
  assert.equal(bg.hideTimer, null);
});

test("covered tells when another app's window hides a place in the window", async (t) => {
  const { bg, state, calc } = desk(t);
  await bg.begin("in Calculator");
  // Notes lies over the top left of Calculator.
  const notes = state.windows.find((w) => w.app_name === "Notes");
  notes.bounds = { x: 1200, y: 300, width: 300, height: 200 };
  notes.z_index = 9;
  calc.z_index = 3;
  assert.equal(await bg.covered({ x: 1300, y: 400 }), true);
  // Below Notes, Calculator shows.
  assert.equal(await bg.covered({ x: 1300, y: 600 }), false);
  // The right and bottom edges are outside a window.
  assert.equal(await bg.covered({ x: 1500, y: 400 }), false);
  assert.equal(await bg.covered({ x: 1300, y: 500 }), false);
  // A window behind Calculator hides nothing.
  notes.z_index = 1;
  assert.equal(await bg.covered({ x: 1300, y: 400 }), false);
  notes.z_index = 9;
  // Another window of the same app counts as the app itself.
  notes.pid = calc.pid;
  assert.equal(await bg.covered({ x: 1300, y: 400 }), false);
  notes.pid = 20;
  // Opensky's own windows are left out of pictures, so they hide nothing.
  state.windows.push({
    pid: 99,
    window_id: 900,
    app_name: "Opensky",
    title: "Bar",
    layer: 0,
    z_index: 20,
    is_on_screen: true,
    bounds: { x: 1240, y: 600, width: 240, height: 100 },
  });
  assert.equal(await bg.covered({ x: 1300, y: 650 }), false);
  // On the whole screen nothing is covered, and nothing is asked.
  await bg.switchTo("screen");
  const asked = state.calls.length;
  assert.equal(await bg.covered({ x: 1300, y: 400 }), false);
  assert.equal(state.calls.length, asked);
});

test("covered is false with no window to work in", async (t) => {
  const { bg, state } = desk(t);
  assert.equal(await bg.covered({ x: 10, y: 10 }), false);
  assert.deepEqual(state.calls, []);
});

test("refused clicks and scrolls send nothing more and never use the real pointer", async (t) => {
  const refusal = {
    effect: "refused",
    error: { code: "background_unavailable" },
  };
  const { bg, state } = desk(t, {
    refuse: {
      click: refusal,
      double_click: refusal,
      right_click: refusal,
      scroll: refusal,
    },
  });
  await bg.begin("in Calculator");
  for (const step of [
    { action: "click", x: 5, y: 5 },
    { action: "double_click", x: 5, y: 5 },
    { action: "right_click", x: 5, y: 5 },
    { action: "scroll", x: 5, y: 5, dy: 240 },
  ]) {
    const result = await bg.act(step);
    assert.equal(result.delivered, false, step.action);
    assert.match(result.note, /switch to the screen/, step.action);
    assert.equal(
      state.calls.filter(([tool]) => tool === step.action).length,
      1,
      step.action,
    );
  }
  // Nothing was moved to the front, and the real pointer was never asked for.
  assert.ok(
    !state.calls.some(
      ([tool, args]) =>
        tool === "move_cursor" ||
        tool === "bring_to_front" ||
        args?.delivery_mode === "foreground",
    ),
  );
});

test("open switches to an app that already runs, and back returns", async (t) => {
  const { bg, state } = desk(t);
  await bg.begin("in Calculator");
  assert.equal(await bg.open("notes"), "Now working in Notes.");
  assert.equal(bg.target.pid, 20);
  assert.equal(bg.view, "window");
  // Running with a window, so nothing was launched.
  assert.ok(!state.calls.some(([tool]) => tool === "launch_app"));
  assert.equal(await bg.switchTo("back"), "Back in Calculator.");
  assert.equal(bg.target.pid, 10);
  // Opensky never opens itself.
  await assert.rejects(bg.open("Opensky"), /Could not open Opensky/);
  // Once the window behind is gone, back has nowhere to go.
  await bg.open("Notes");
  state.windows = state.windows.filter((w) => w.pid !== 10);
  await assert.rejects(bg.switchTo("back"), /No window matches back/);
});

test("“the whole screen” and “screen” both go to the screen", async (t) => {
  const { bg } = desk(t);
  await bg.begin("in Calculator");
  for (const said of ["screen", "the whole screen", "Full screen"]) {
    bg.screen = false;
    assert.equal(await bg.switchTo(said), "Now working on the whole screen.");
    assert.equal(bg.view, "screen");
  }
  assert.equal(await bg.switchTo("back"), "Back in Calculator.");
  assert.equal(bg.view, "window");
});
