// The window Opensky works in. Captures, clicks and keys go to one app's
// window through CUA Driver, so the real mouse, the front app and the person's
// keyboard focus stay where they are. No Electron here: everything the module
// needs from the app is passed in, so node --test can load it.
// Window titles and typed text never go to logs.
const fs = require("node:fs");
const { execFile } = require("node:child_process");
const { join } = require("node:path");

const CLOSED = "Paused · That window closed.";
// macOS draws popup and context menus in their own window on this layer.
const MENU_LAYER = 101;
// Ordinary windows, and the modal panels list_windows reports (alerts,
// open and save panels).
const WINDOW_LAYERS = new Set([0, 8]);
const SYSTEM_APPS = new Set([
  "Window Server",
  "Dock",
  "Control Center",
  "Notification Center",
  "SystemUIServer",
  "Spotlight",
  "WindowManager",
]);
// The driver's wheel path moves 120 pixels a notch for line scrolling.
const NOTCH = 120;
// OpenSky's key names (app/commands.js chordPattern) to the driver's names.
// The driver reads "delete" as Backspace, so forward delete has its own name.
const KEYS = {
  enter: "return",
  backspace: "backspace",
  delete: "forward_delete",
  escape: "escape",
  pageup: "pageup",
  pagedown: "pagedown",
};
const MODIFIERS = {
  primary: "cmd",
  meta: "cmd",
  ctrl: "ctrl",
  alt: "option",
  shift: "shift",
};
const KEY_NAME =
  /^(?:[a-z0-9,./=[\]\-;'\\\x60]|return|tab|space|backspace|forward_delete|escape|home|end|left|right|up|down|pageup|pagedown|f[1-9]|f1[0-2])$/;
// Failures where no input reached the app, so nothing is retried.
const NO_RETRY = new Set(["timeout", "closed", "cancelled"]);
const GONE = new Set([
  "window_id_not_found",
  "window_target_not_found",
  "window_owner_pid_mismatch",
]);

const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const short = (text, n = 48) =>
  text.length > n ? text.slice(0, n - 1).trimEnd() + "…" : text;
const literal = (text) => text.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");

// 0 to 1000 units of the last frame to the pixels of the last capture, which
// is the space the driver expects for window clicks on any display scale and
// image cap. 1000 lands on the last pixel, never past the edge.
function toPixels(capture, x, y) {
  return {
    x: Math.round(clamp(x, 0, 1000) * (capture.width - 1)) / 1000,
    y: Math.round(clamp(y, 0, 1000) * (capture.height - 1)) / 1000,
  };
}
// A 0 to 1000 rectangle of a capture to whole pixels inside it.
function toRect(capture, { x, y, w, h }) {
  const left = Math.floor((clamp(x, 0, 1000) / 1000) * capture.width);
  const top = Math.floor((clamp(y, 0, 1000) / 1000) * capture.height);
  const right = Math.ceil((clamp(x + w, 0, 1000) / 1000) * capture.width);
  const bottom = Math.ceil((clamp(y + h, 0, 1000) / 1000) * capture.height);
  return {
    x: Math.min(left, capture.width - 1),
    y: Math.min(top, capture.height - 1),
    width: Math.max(1, right - left),
    height: Math.max(1, bottom - top),
  };
}
// "primary+shift+t" to driver keys. Null when a part is unknown.
function chord(text) {
  const parts = String(text || "")
    .toLowerCase()
    .split("+");
  const key = parts.pop();
  const mods = [];
  for (const part of parts) {
    if (!Object.hasOwn(MODIFIERS, part)) return null;
    if (!mods.includes(MODIFIERS[part])) mods.push(MODIFIERS[part]);
  }
  if (!key) return null;
  const name = Object.hasOwn(KEYS, key) ? KEYS[key] : key;
  return KEY_NAME.test(name) ? { mods, key: name } : null;
}
// The app a request clearly names: "in Calculator ...", "open Notes and ...",
// "the TextEdit app". The longest name wins, so "Google Chrome" beats "Chrome".
const LEAD =
  "(?:in|on|into|inside|open|opening|launch|start|use|using|with|to|from|switch to|go to)";
// How a request that carries on from the last one tends to start.
const FOLLOWS = /^(?:and|then|now|next|also|again|after that|okay|ok)\b/i;
function namedApp(text, apps, own) {
  const said = " " + String(text || "").toLowerCase() + " ";
  let best = null;
  for (const app of apps) {
    const name = String(app.name || "")
      .replace(/\.app$/i, "")
      .toLowerCase();
    if (name.length < 3 || (own && app.pid === own) || /^opensky/.test(name))
      continue;
    const at = literal(name);
    const pattern = new RegExp(
      "[^a-z0-9]" +
        LEAD +
        "(?: the| my)? " +
        at +
        "(?:'s|\\.app)?[^a-z0-9]|[^a-z0-9](?:the|my) " +
        at +
        " app[^a-z0-9]",
    );
    if (pattern.test(said) && (!best || name.length > best.key.length))
      best = { app, key: name };
  }
  return best?.app ?? null;
}

// PNG crop through sips, which ships with macOS. The app can pass a faster
// one built on Electron's nativeImage.
function sipsCrop(file, rect, out) {
  return new Promise((resolve, reject) =>
    execFile(
      "/usr/bin/sips",
      [
        "-s",
        "format",
        "png",
        "--cropOffset",
        String(rect.y),
        String(rect.x),
        "-c",
        String(rect.height),
        String(rect.width),
        file,
        "--out",
        out,
      ],
      { timeout: 4000 },
      (error) => (error ? reject(error) : resolve(fs.promises.readFile(out))),
    ),
  );
}

class Background {
  constructor({
    cua,
    front = () => null,
    own = process.pid,
    launchable = null,
    tmp,
    delay = sleep,
    crop = null,
    now = () => performance.now(),
  }) {
    this.cua = cua;
    this.front = front;
    this.own = own;
    this.launchable = launchable;
    this.tmp = tmp;
    this.delay = delay;
    this.cropper = crop;
    this.now = now;
    this.target = null;
    this.screen = false;
    this.stack = [];
    this.known = new Map();
    this.capture = null;
    this.files = 0;
    this.apps = null;
    this.permission = null;
    this.cursorSet = false;
  }

  get view() {
    return this.target && !this.screen ? "window" : "screen";
  }

  async ready() {
    const cached = this.permission;
    if (cached && this.now() < cached.until) return cached.ok;
    let ok = false;
    try {
      if (
        (!this.cua.available || this.cua.available()) &&
        (!this.cua.start || (await this.cua.start()))
      ) {
        const p = await this.cua.call(
          "check_permissions",
          { prompt: false },
          { timeout: 3000 },
        );
        ok = p?.accessibility === true && p?.screen_recording === true;
      }
    } catch {
      ok = false;
    }
    this.permission = { ok, until: this.now() + (ok ? 60000 : 5000) };
    if (ok) {
      this.listApps().catch(() => {});
      this.setupCursor().catch(() => (this.cursorSet = false));
    }
    return ok;
  }

  async setupCursor() {
    if (this.cursorSet) return;
    this.cursorSet = true;
    // A quick, plain glide so the cursor keeps up with the steps.
    await this.cua.call("set_agent_cursor_motion", {
      style: "classic",
      timing: "fixed",
      glide_duration_ms: 160,
      dwell_after_click_ms: 40,
      idle_hide_ms: 0,
      effects: { trail: "off", glow: "off", ripple: "on", squish: "on" },
    });
    await this.cua.call("set_agent_cursor_badge", {
      show_session_label: false,
    });
  }

  async listApps(fresh = false) {
    if (!fresh && this.apps && this.now() - this.apps.at < 30000)
      return this.apps.list;
    const result = await this.cua.call("list_apps", {}, { timeout: 3000 });
    const list = (result?.apps || []).filter(
      (app) => !app.kind || app.kind === "desktop",
    );
    this.apps = { at: this.now(), list };
    return list;
  }

  async windowsOf(pid) {
    const result = await this.cua.call("list_windows", { pid });
    return (result?.windows || []).filter((w) => w.pid === pid);
  }

  // What a person would call a window: on screen, normal layer, big enough.
  static usable(w) {
    return (
      w.is_on_screen !== false &&
      WINDOW_LAYERS.has(w.layer ?? 0) &&
      (w.bounds?.width ?? 0) >= 100 &&
      (w.bounds?.height ?? 0) >= 60
    );
  }

  pickMain(windows) {
    const usable = windows.filter(Background.usable);
    usable.sort(
      (a, b) =>
        (b.z_index ?? -1) - (a.z_index ?? -1) ||
        Number(Boolean(b.title)) - Number(Boolean(a.title)),
    );
    return usable[0]
      ? (Background.over(usable[0], windows) ?? usable[0])
      : null;
  }

  // A save sheet or alert is a window of its own, drawn on top of and inside
  // its document window. Input meant for the document belongs to it then.
  static over(win, windows) {
    const b = win.bounds || {};
    const inside = (o) =>
      o.x >= b.x - 2 &&
      o.y >= b.y - 2 &&
      o.x + o.width <= b.x + b.width + 2 &&
      o.y + o.height <= b.y + b.height + 2;
    return (
      windows
        .filter(
          (w) =>
            w.pid === win.pid &&
            w.window_id !== win.window_id &&
            Background.usable(w) &&
            (w.z_index ?? -1) > (win.z_index ?? -1) &&
            inside(w.bounds),
        )
        .sort((a, c) => (c.z_index ?? -1) - (a.z_index ?? -1))[0] ?? null
    );
  }

  remember(pid, windows) {
    this.known.set(pid, new Set(windows.map((w) => w.window_id)));
  }

  use(win, app) {
    this.lost = false;
    const bounds = win.bounds || {};
    const samePid = this.target?.pid === win.pid;
    this.target = {
      pid: win.pid,
      windowId: win.window_id,
      app: app?.name || win.app_name || "",
      bundle: app?.bundle_id || (samePid ? this.target.bundle : "") || "",
      title: win.title || "",
      bounds: {
        x: bounds.x ?? 0,
        y: bounds.y ?? 0,
        width: bounds.width ?? 0,
        height: bounds.height ?? 0,
      },
      scale: samePid ? this.target.scale : 1,
    };
    this.capture = null;
    this.screen = false;
    return this.target;
  }

  appFor(pid) {
    return this.apps?.list.find((app) => app.pid === pid) ?? null;
  }

  async begin(text) {
    this.cancelHide();
    this.pendingNote = "";
    try {
      const front = await this.front();
      this.began = {
        front: front?.pid && front.pid !== this.own ? front.pid : null,
      };
      const frontWindows =
        front?.pid && front.pid !== this.own
          ? this.windowsOf(front.pid).catch(() => [])
          : Promise.resolve([]);
      const apps = await this.listApps().catch(() => []);
      const named = namedApp(text, apps, this.own);
      if (named && named.pid !== front?.pid) {
        if (named.running && named.pid) {
          const windows = await this.windowsOf(named.pid).catch(() => []);
          const win = this.pickMain(windows);
          if (win) {
            this.stack = [];
            this.remember(named.pid, windows);
            return this.use(win, named);
          }
        }
        try {
          this.target = null;
          await this.open(named.name);
          this.stack = [];
          return this.target;
        } catch {}
      }
      const kept = await this.again(text, front);
      if (kept) return kept;
      const windows = await frontWindows;
      const win = this.pickMain(windows);
      if (win) {
        this.stack = [];
        this.remember(win.pid, windows);
        const last = this.recent();
        if (last && last.pid !== win.pid)
          this.pendingNote =
            "The last request was done in " +
            last.app +
            ". If this one carries on from it, use switch with that name.";
        return this.use(win, this.appFor(win.pid) || { name: front.name });
      }
    } catch {}
    this.target = null;
    this.screen = false;
    this.stack = [];
    return null;
  }

  // The window of the last request, for two minutes.
  recent() {
    const last = this.last;
    return last && this.now() - last.at < 120000 ? last : null;
  }

  // “Then press the pi key” belongs to the window Opensky was just in, as
  // long as the person stayed in the app they were in. Right after a request,
  // or when the words carry on from it. Resolves that window, or null.
  async again(text, front) {
    const last = this.recent();
    const here = front?.pid && front.pid !== this.own ? front : null;
    if (!last || last.pid === here?.pid) return null;
    if (here) {
      if (here.pid !== last.front) return null;
      const soon = this.now() - last.at < 20000;
      if (!soon && !FOLLOWS.test(String(text || "").trim())) return null;
    }
    const windows = await this.windowsOf(last.pid).catch(() => []);
    const win = windows.find(
      (w) => w.window_id === last.windowId && Background.usable(w),
    );
    if (!win) return null;
    this.stack = [];
    this.remember(last.pid, windows);
    const target = this.use(Background.over(win, windows) ?? win, {
      name: last.app,
      bundle_id: last.bundle,
    });
    if (here?.name)
      this.pendingNote =
        "You are still in the window of the last request. The app in front is " +
        here.name +
        ". If this request is about that app, use switch with its name.";
    return target;
  }

  frameFile(ext) {
    this.files = (this.files + 1) % 1000;
    return join(this.tmp, "frame-" + process.pid + "-" + this.files + ext);
  }

  // Follows a window that closed: back to the one it opened from, or another
  // window of the same app. Resolves a note, or throws CLOSED.
  async replaceGone() {
    const pid = this.target?.pid;
    while (this.stack.length) {
      const previous = this.stack.pop();
      const windows = await this.windowsOf(previous.pid).catch(() => []);
      const win = windows.find(
        (w) => w.window_id === previous.windowId && Background.usable(w),
      );
      if (win) {
        this.remember(previous.pid, windows);
        this.use(win, { name: previous.app, bundle_id: previous.bundle });
        return "That window closed. You are back in " + previous.app + ".";
      }
    }
    if (pid) {
      const windows = await this.windowsOf(pid).catch(() => []);
      const win = this.pickMain(windows);
      if (win) {
        this.remember(pid, windows);
        this.use(win, this.appFor(pid) || { name: this.target.app });
        return "That window closed. You are now in another window of the same app.";
      }
    }
    this.target = null;
    this.screen = false;
    this.lost = true;
    throw Error(CLOSED);
  }

  async shoot() {
    const t = this.target;
    const file = this.frameFile(".jpg");
    try {
      const state = await this.cua.call(
        "get_window_state",
        {
          pid: t.pid,
          window_id: t.windowId,
          include_accessibility_tree: false,
          screenshot_format: "jpeg",
          screenshot_quality: 78,
          max_image_dimension: 1440,
          screenshot_out_file: file,
        },
        { timeout: 4000 },
      );
      const data = await fs.promises.readFile(
        state.screenshot_file_path || file,
      );
      // The size of this capture is the pixel space for the next click.
      this.capture = {
        width: state.screenshot_width,
        height: state.screenshot_height,
        windowId: t.windowId,
      };
      if (state.window_bounds) t.bounds = { ...state.window_bounds };
      if (state.window_title != null) t.title = state.window_title;
      t.scale = state.screenshot_scale || t.scale || 1;
      return data;
    } finally {
      fs.promises.rm(file, { force: true }).catch(() => {});
    }
  }

  async frame() {
    if (!this.target)
      throw Error(this.lost ? CLOSED : "There is no window to show.");
    // A window can open or close a moment after the step that caused it.
    // Look once more before every capture, so the model sees where it is.
    const late = await this.watch().catch((error) => {
      if (error.message === CLOSED) throw error;
      return "";
    });
    if (late)
      this.pendingNote = [this.pendingNote, late].filter(Boolean).join(" ");
    let data;
    try {
      data = await this.shoot();
    } catch (error) {
      if (!GONE.has(error.code)) throw error;
      this.pendingNote = await this.replaceGone();
      data = await this.shoot();
    }
    return "data:image/jpeg;base64," + data.toString("base64");
  }

  async crop(rect) {
    if (!this.target) throw Error("There is no window to show.");
    const t = this.target;
    const file = this.frameFile(".png"),
      out = this.frameFile(".png");
    try {
      // Full resolution. display_only keeps the click frame of the last
      // capture the model saw.
      const state = await this.cua.call("get_window_state", {
        pid: t.pid,
        window_id: t.windowId,
        include_accessibility_tree: false,
        display_only: true,
        screenshot_format: "png",
        max_image_dimension: 0,
        screenshot_out_file: file,
      });
      const area = toRect(
        { width: state.screenshot_width, height: state.screenshot_height },
        rect,
      );
      const png = this.cropper
        ? await this.cropper(await fs.promises.readFile(file), area)
        : await sipsCrop(file, area, out);
      return "data:image/png;base64," + Buffer.from(png).toString("base64");
    } finally {
      for (const f of [file, out])
        fs.promises.rm(f, { force: true }).catch(() => {});
    }
  }

  async onScreen() {
    const result = await this.cua.call("list_windows", {
      on_screen_only: true,
    });
    return (result?.windows || [])
      .filter(
        (w) =>
          w.pid !== this.own &&
          !SYSTEM_APPS.has(w.app_name) &&
          !/^opensky/i.test(w.app_name || "") &&
          Background.usable(w),
      )
      .sort((a, b) => (b.z_index ?? -1) - (a.z_index ?? -1));
  }

  async others() {
    const seen = new Set(),
      list = [];
    for (const w of await this.onScreen()) {
      if (this.target && !this.screen && w.window_id === this.target.windowId)
        continue;
      const item = {
        app: w.app_name || "",
        title: short(String(w.title || "")),
      };
      const key = item.app + "\n" + item.title;
      if (seen.has(key)) continue;
      seen.add(key);
      list.push(item);
      if (list.length >= 12) break;
    }
    return list;
  }

  // Whether another app's window lies over this place of the window Opensky
  // works in. Then there is nothing to point at for the person.
  async covered(point) {
    const t = this.target;
    if (!t || this.screen) return false;
    for (const w of await this.onScreen()) {
      if (w.window_id === t.windowId) return false;
      const b = w.bounds || {};
      if (
        w.pid !== t.pid &&
        point.x >= b.x &&
        point.y >= b.y &&
        point.x < b.x + b.width &&
        point.y < b.y + b.height
      )
        return true;
    }
    return false;
  }

  async waitForWindow(pid, until) {
    for (;;) {
      const windows = await this.windowsOf(pid).catch(() => []);
      const win = this.pickMain(windows);
      if (win) return win;
      if (this.now() >= until) return null;
      await this.delay(150);
    }
  }

  async open(name) {
    const fail = () => Error("Could not open " + name + ".");
    const until = this.now() + 4000;
    try {
      const apps = await this.listApps();
      const wanted = String(name).trim().toLowerCase();
      const app =
        apps.find((a) => a.name?.toLowerCase() === wanted) ||
        apps.find((a) => a.bundle_id?.toLowerCase() === wanted) ||
        apps.find((a) => a.name?.toLowerCase().startsWith(wanted)) ||
        apps.find((a) => a.name?.toLowerCase().includes(wanted));
      if (!app || (app.pid && app.pid === this.own)) throw fail();
      if (this.launchable && !this.launchable(app)) throw fail();
      let pid = app.running ? app.pid : 0;
      let win = pid
        ? this.pickMain(await this.windowsOf(pid).catch(() => []))
        : null;
      if (!win) {
        // launch_app never brings the app to the front. For a running app
        // with no window it asks the app to open one.
        const launched = await this.cua.call(
          "launch_app",
          app.bundle_id ? { bundle_id: app.bundle_id } : { name: app.name },
          { timeout: 6000 },
        );
        pid = launched?.pid || pid;
        if (!pid) throw fail();
        win =
          this.pickMain(launched?.windows || []) ||
          (await this.waitForWindow(pid, until));
        this.apps = null;
      }
      if (!win) throw fail();
      this.remember(pid, await this.windowsOf(pid).catch(() => [win]));
      if (this.target && !this.screen) this.stack.push({ ...this.target });
      this.use(win, { ...app, pid });
      return "Now working in " + app.name + ".";
    } catch (error) {
      throw /^Could not open /.test(error?.message) ? error : fail();
    }
  }

  async switchTo(text) {
    const said = String(text || "")
      .trim()
      .toLowerCase();
    const missing = () => Error("No window matches " + text + ".");
    if (/^(?:the )?(?:whole |full )?screen$/.test(said)) {
      this.screen = true;
      return "Now working on the whole screen.";
    }
    if (said === "back") {
      if (this.screen && this.target) {
        this.screen = false;
        return "Back in " + this.target.app + ".";
      }
      while (this.stack.length) {
        const previous = this.stack.pop();
        const windows = await this.windowsOf(previous.pid).catch(() => []);
        const win = windows.find(
          (w) => w.window_id === previous.windowId && Background.usable(w),
        );
        if (win) {
          this.remember(previous.pid, windows);
          this.use(win, { name: previous.app, bundle_id: previous.bundle });
          return "Back in " + previous.app + ".";
        }
      }
      throw missing();
    }
    if (!said) throw missing();
    const windows = await this.onScreen();
    // The list of other windows names them “App (Title)”, and a long title
    // ends in “…”. The AI often sends one back just as it read it.
    const named = /^(.+?) \((.+?)…?\)$/.exec(said);
    const app = (w) => (w.app_name || "").toLowerCase();
    const found =
      (named &&
        (windows.find(
          (w) =>
            app(w) === named[1] &&
            (w.title || "").toLowerCase().includes(named[2]),
        ) ||
          windows.find((w) => app(w) === named[1]))) ||
      windows.find((w) => (w.app_name || "").toLowerCase() === said) ||
      windows.find((w) => (w.app_name || "").toLowerCase().includes(said)) ||
      windows.find((w) => (w.title || "").toLowerCase().includes(said));
    if (!found) throw missing();
    const match = Background.over(found, windows) ?? found;
    if (this.target && !this.screen) this.stack.push({ ...this.target });
    this.remember(match.pid, await this.windowsOf(match.pid).catch(() => []));
    this.use(match, this.appFor(match.pid) || { name: match.app_name });
    return "Now working in " + this.target.app + ".";
  }

  // The driver refuses a pixel click until this session has captured that
  // window, and the capture sets the pixel space.
  async grounded() {
    if (!this.capture || this.capture.windowId !== this.target.windowId)
      await this.shoot();
    return this.capture;
  }

  // One driver call. Resolves { refused, code, result }. Never throws.
  async send(tool, args, timeout = 8000) {
    try {
      const result = await this.cua.call(tool, args, { timeout });
      if (result?.effect === "refused")
        return {
          refused: true,
          code: result.error?.code || "refused",
          result,
        };
      return { refused: false, result: result || {} };
    } catch (error) {
      return {
        refused: true,
        code: error.code || "error",
        result: error.detail || {},
      };
    }
  }

  async act(step, { check = async () => {} } = {}) {
    if (!this.target || this.screen)
      return {
        delivered: false,
        route: "",
        note: "There is no window to work in. Switch to one first.",
      };
    const action = step?.action;
    const t = this.target;
    const where = { pid: t.pid, window_id: t.windowId };
    const earlier = this.pendingNote || "";
    this.pendingNote = "";
    const done = (delivered, route, note = "") => ({
      delivered,
      route,
      note: [earlier, note].filter(Boolean).join(" "),
    });
    const refused = (outcome, what) =>
      what +
      " was refused (" +
      outcome.code +
      ")." +
      (outcome.result?.hint && outcome.result.hint.length < 200
        ? " " + outcome.result.hint
        : "");
    const gone = async () =>
      done(false, "", (await this.replaceGone()) + " Nothing was sent.");
    const ground = async () => {
      try {
        return await this.grounded();
      } catch (error) {
        if (GONE.has(error.code)) return null;
        throw error;
      }
    };

    if (["click", "double_click", "right_click", "move"].includes(action)) {
      const capture = await ground();
      if (!capture) return gone();
      const point = toPixels(capture, step.x ?? 500, step.y ?? 500);
      await check();
      if (action === "move") {
        const outcome = await this.send("move_cursor", {
          x: point.x,
          y: point.y,
          target: { kind: "window", ...where },
        });
        return done(!outcome.refused, "cursor");
      }
      const outcome = await this.send(action, {
        ...where,
        x: point.x,
        y: point.y,
        post_action_wait: "none",
      });
      if (outcome.refused) {
        if (GONE.has(outcome.code)) return gone();
        // Never retried in the foreground: that would take the mouse.
        return done(
          false,
          "",
          refused(outcome, "That click") +
            " Nothing was clicked. To click there, switch to the screen.",
        );
      }
      return this.after(done(true, routeOf(outcome.result, "pixel")));
    }

    if (action === "scroll") {
      const dy = Number(step.dy) || 0;
      if (!dy) return done(false, "", "A scroll needs a distance.");
      const capture = await ground();
      if (!capture) return gone();
      const point = toPixels(capture, step.x ?? 500, step.y ?? 500);
      await check();
      const outcome = await this.send("scroll", {
        ...where,
        x: point.x,
        y: point.y,
        direction: dy > 0 ? "down" : "up",
        amount: clamp(Math.round(Math.abs(dy) / NOTCH), 1, 50),
        post_action_wait: "none",
      });
      if (outcome.refused) {
        if (GONE.has(outcome.code)) return gone();
        return done(
          false,
          "",
          refused(outcome, "That scroll") +
            " To scroll there, switch to the screen.",
        );
      }
      return done(true, routeOf(outcome.result, "pixel"));
    }

    if (action === "type") {
      const text = String(step.text ?? "");
      if (!text) return done(false, "", "There was nothing to type.");
      let rest = text,
        route = "",
        foreground = false;
      while (rest) {
        const mode = foreground ? { delivery_mode: "foreground" } : {};
        await check();
        let outcome = await this.send(
          "type_text",
          { ...where, text: rest, ...mode },
          20000,
        );
        const max = outcome.result?.max_chunk_chars;
        if (
          outcome.refused &&
          outcome.code === "type_text_synthesis_budget_exceeded" &&
          max > 0 &&
          outcome.result?.retryable !== false
        ) {
          // The driver asked for smaller pieces. Nothing of this one went in.
          const piece = Array.from(rest).slice(0, max).join("");
          await check();
          outcome = await this.send(
            "type_text",
            { ...where, text: piece, ...mode },
            20000,
          );
          if (!outcome.refused) {
            route = foreground ? "foreground" : routeOf(outcome.result, "keys");
            rest = rest.slice(piece.length);
            continue;
          }
        }
        if (outcome.refused) {
          if (GONE.has(outcome.code)) return gone();
          // Typing goes in as keys, so it may come forward once, and only
          // before any of the text went in.
          if (!foreground && rest === text && !NO_RETRY.has(outcome.code)) {
            foreground = true;
            continue;
          }
          const partly = rest !== text ? " Part of the text went in." : "";
          return done(false, route, refused(outcome, "Typing") + partly);
        }
        route = foreground ? "foreground" : routeOf(outcome.result, "keys");
        rest = "";
      }
      return done(true, route, foreground ? "Sent in the foreground." : "");
    }

    if (action === "press") {
      const keys = chord(step.text);
      if (!keys)
        return done(false, "", "That key is not one this window can take.");
      const tool = keys.mods.length ? "hotkey" : "press_key";
      const args = keys.mods.length
        ? { ...where, keys: [...keys.mods, keys.key] }
        : { ...where, key: keys.key };
      await check();
      let outcome = await this.send(tool, {
        ...args,
        post_action_wait: "none",
      });
      let foreground = false;
      if (outcome.refused && GONE.has(outcome.code)) return gone();
      if (outcome.refused && !NO_RETRY.has(outcome.code)) {
        await check();
        outcome = await this.send(tool, {
          ...args,
          delivery_mode: "foreground",
          post_action_wait: "none",
        });
        foreground = true;
      }
      if (outcome.refused) return done(false, "", refused(outcome, "That key"));
      return this.after(
        done(
          true,
          foreground ? "foreground" : routeOf(outcome.result, "keys"),
          foreground ? "Sent in the foreground." : "",
        ),
        [120, 250],
      );
    }

    if (action === "menu") {
      const path = String(step.text || "")
        .split(/\s*>\s*/)
        .map((part) => part.trim())
        .filter(Boolean);
      if (!path.length) return done(false, "", "Name a menu path.");
      await check();
      const outcome = await this.send("invoke_menu", { ...where, path });
      if (outcome.refused) {
        if (GONE.has(outcome.code)) return gone();
        return done(false, "", refused(outcome, "That menu item"));
      }
      return this.after(
        done(true, routeOf(outcome.result, "accessibility")),
        [120, 250],
      );
    }

    return done(false, "", "That step does not work in a window.");
  }

  // After a step that can open something, a cheap list of the app's windows.
  // A new window or dialog becomes the view. A menu is drawn in a window of
  // its own that takes no background input, so the view stays and the model
  // is told how to close it. Keys and menus often open their window later
  // than clicks do, so they get a second look. frame() looks once more.
  async after(result, looks = [120]) {
    if (!this.target) return result;
    let note = "";
    for (const wait of looks) {
      await this.delay(wait);
      try {
        note = await this.watch();
      } catch (error) {
        // The step itself went through, so report it. The next frame()
        // pauses, since there's no window left to show.
        if (error.message === CLOSED) {
          note = "That window closed, and the app has no other window.";
          break;
        }
      }
      if (note) break;
    }
    if (note) result.note = [result.note, note].filter(Boolean).join(" ");
    return result;
  }

  // Compares the app's windows with the last look. Resolves a note when the
  // view changed, else "". Throws CLOSED when nothing is left to work in.
  async watch() {
    const t = this.target;
    if (!t || this.screen) return "";
    const windows = await this.windowsOf(t.pid);
    const known = this.known.get(t.pid) || new Set();
    // A window that closed can stay listed for a while, off screen.
    const showing = windows.filter((w) => w.is_on_screen !== false);
    const fresh = showing.filter((w) => !known.has(w.window_id));
    this.remember(t.pid, windows);
    if (!showing.some((w) => w.window_id === t.windowId))
      return this.replaceGone();
    const current = showing.find((w) => w.window_id === t.windowId);
    const win =
      Background.over(current, showing) ??
      fresh
        .filter(Background.usable)
        .sort((a, b) => (b.z_index ?? -1) - (a.z_index ?? -1))[0];
    if (win) {
      this.stack.push({ ...t });
      this.use(win, { name: t.app, bundle_id: t.bundle });
      return (
        "A new window opened: " +
        (win.title
          ? short(String(win.title))
          : win.layer === 8
            ? "a dialog"
            : "a window") +
        ". You are now in it."
      );
    }
    if (fresh.some((w) => w.layer === MENU_LAYER))
      return "A menu opened. Click one of its items, or click an empty spot of the window to close it.";
    return "";
  }

  cursor(on) {
    this.cancelHide();
    return this.cua
      .call("set_agent_cursor_enabled", { enabled: Boolean(on) })
      .catch(() => {});
  }

  cancelHide() {
    if (this.hideTimer) clearTimeout(this.hideTimer);
    this.hideTimer = null;
  }

  async end() {
    this.cancelHide();
    this.pendingNote = "";
    // Where this request ended, for the one that follows it.
    if (this.began) {
      const t = this.target;
      this.last =
        t && !this.screen
          ? {
              pid: t.pid,
              windowId: t.windowId,
              app: t.app,
              bundle: t.bundle,
              front: this.began.front,
              at: this.now(),
            }
          : null;
      this.began = null;
    }
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.cursor(false);
    }, 1500);
    this.hideTimer.unref?.();
  }

  close() {
    this.cancelHide();
    this.target = null;
    this.cua.close?.();
  }
}

function routeOf(result, fallback) {
  const route = result?.route;
  if (route === "accessibility") return "accessibility";
  if (route === "synthetic_events") return fallback;
  return route || fallback;
}

module.exports = { Background, toPixels, toRect, chord, namedApp, CLOSED };
