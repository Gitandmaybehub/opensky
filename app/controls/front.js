// Names the app that will receive a key or click. Opensky uses this to tell a
// search field from a terminal or a chat. It stays on this computer.
let read;
function mac() {
  const ffi = require("koffi");
  ffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const send = lib.func("objc_msgSend", "void *", ["void *", "void *"]);
  const text = lib.func("objc_msgSend", "const char *", ["void *", "void *"]);
  const number = lib.func("objc_msgSend", "int", ["void *", "void *"]);
  const pid = name("processIdentifier");
  const workspace = send(find("NSWorkspace"), name("sharedWorkspace"));
  const string = (object, key) => {
    const value = object && send(object, name(key));
    return (value && text(value, name("UTF8String"))) || "";
  };
  return () => {
    const app = send(workspace, name("frontmostApplication"));
    const id = string(app, "bundleIdentifier");
    return id
      ? { id, name: string(app, "localizedName"), pid: number(app, pid) }
      : null;
  };
}
function windows() {
  const ffi = require("koffi");
  const user = ffi.load("user32.dll");
  const kernel = ffi.load("kernel32.dll");
  const active = user.func("void *GetForegroundWindow()");
  const owner = user.func(
    "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
  );
  const open = kernel.func("void *OpenProcess(uint32_t, int, uint32_t)");
  const close = kernel.func("int CloseHandle(void *)");
  const image = kernel.func(
    "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
  );
  return () => {
    const pid = [0];
    const window = active();
    if (!window || !owner(window, pid) || !pid[0]) return null;
    const process = open(0x1000, 0, pid[0]);
    if (!process) return null;
    try {
      const path = Buffer.alloc(2048);
      const size = [1024];
      if (!image(process, 0, path, size)) return null;
      const id = path
        .toString("utf16le", 0, size[0] * 2)
        .split("\\")
        .at(-1);
      return id ? { id, name: id.replace(/\.exe$/i, "") } : null;
    } finally {
      close(process);
    }
  };
}
// Which Mac window gets the keys. People can now move and click while Opensky
// works, so typing has to stop when another window takes over. The answer only
// says whether it's still the same one. It holds no title.
function macWindow() {
  const ffi = require("koffi");
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const create = lib.func("void *AXUIElementCreateApplication(int)");
  const copy = lib.func(
    "int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)",
  );
  const limit = lib.func("int AXUIElementSetMessagingTimeout(void *, float)");
  const equal = lib.func("bool CFEqual(void *, void *)");
  const release = lib.func("void CFRelease(void *)");
  const text = lib.func(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const key = text(null, "AXFocusedWindow", 0x08000100);
  let known = null,
    number = 0;
  return (pid) => {
    const app = create(pid);
    if (!app) return 0;
    try {
      limit(app, 0.25);
      const out = [null];
      if (copy(app, key, out) || !out[0]) return 0;
      if (known && equal(known, out[0])) release(out[0]);
      else {
        if (known) release(known);
        known = out[0];
        number++;
      }
      return number;
    } finally {
      release(app);
    }
  };
}
let window;
// Null when nothing is in front. An app that won't name its window still
// counts as one target.
function frontWindow() {
  const app = frontApp("darwin");
  if (!app?.pid) return null;
  window ??= macWindow();
  return app.pid + ":" + window(app.pid);
}
// An app that is busy, often just after a click, can fail to name its window for
// a moment. That doesn't mean another window took over, so ask again briefly.
// This only reads. `expected` is the answer the caller compares with.
async function settledWindow(read, expected, delay) {
  let now = read();
  for (let i = 0; i < 6 && now?.endsWith(":0") && now !== expected; i++) {
    await delay(50);
    now = read();
  }
  return now;
}
// Where the Mac window that gets the keys sits, in screen points. Before
// typing, Opensky checks that only this part of the screen still looks the
// same, so other apps and agents can keep changing the rest. Null when the
// app won't say. It holds no title or contents.
let place;
function macPlace() {
  const ffi = require("koffi");
  const lib = ffi.load(
    "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
  );
  const create = lib.func("void *AXUIElementCreateApplication(int)");
  const copy = lib.func(
    "int AXUIElementCopyAttributeValue(void *, void *, _Out_ void **)",
  );
  const limit = lib.func("int AXUIElementSetMessagingTimeout(void *, float)");
  const value = lib.func("bool AXValueGetValue(void *, int, void *)");
  const release = lib.func("void CFRelease(void *)");
  const text = lib.func(
    "void *CFStringCreateWithCString(void *, const char *, uint32_t)",
  );
  const [focused, position, size] = [
    "AXFocusedWindow",
    "AXPosition",
    "AXSize",
  ].map((name) => text(null, name, 0x08000100));
  const read = (element, key) => {
    const out = [null];
    return copy(element, key, out) ? null : out[0];
  };
  return (pid) => {
    const app = create(pid);
    if (!app) return null;
    let window, at, extent;
    try {
      limit(app, 0.25);
      window = read(app, focused);
      at = window && read(window, position);
      extent = window && read(window, size);
      if (!at || !extent) return null;
      // CGPoint is type 1 and CGSize type 2, each two doubles.
      const point = Buffer.alloc(16),
        span = Buffer.alloc(16);
      if (!value(at, 1, point) || !value(extent, 2, span)) return null;
      return {
        x: point.readDoubleLE(0),
        y: point.readDoubleLE(8),
        width: span.readDoubleLE(0),
        height: span.readDoubleLE(8),
      };
    } finally {
      for (const ref of [extent, at, window, app]) if (ref) release(ref);
    }
  };
}
function frontWindowPlace(pid, platform = process.platform) {
  if (platform !== "darwin" || !pid) return null;
  try {
    place ??= macPlace();
    return place(pid);
  } catch {
    return null;
  }
}
// The part of a screenshot that shows a window, in the 0 to 1000 units steps
// use. Null when the window is mostly off this display or its size is unknown.
function windowArea(frame, display) {
  if (
    !frame ||
    !display?.width ||
    !display?.height ||
    ![frame.x, frame.y, frame.width, frame.height].every(Number.isFinite)
  )
    return null;
  const left = Math.max(frame.x, display.x),
    top = Math.max(frame.y, display.y),
    right = Math.min(frame.x + frame.width, display.x + display.width),
    bottom = Math.min(frame.y + frame.height, display.y + display.height);
  if (right - left < 8 || bottom - top < 8) return null;
  return {
    x: ((left - display.x) * 1000) / display.width,
    y: ((top - display.y) * 1000) / display.height,
    width: ((right - left) * 1000) / display.width,
    height: ((bottom - top) * 1000) / display.height,
  };
}
// Null means unknown. The caller asks first in that case.
function frontApp(platform = process.platform) {
  try {
    read ??=
      platform === "darwin"
        ? mac()
        : platform === "win32"
          ? windows()
          : () => null;
    return read();
  } catch {
    return null;
  }
}
// Gives the keyboard back to the app people were using. On a Mac a click on
// any Opensky window makes Opensky the active app, and macOS can then give the
// keyboard to the bar. Only the active app can pass activation on, so this
// works while Opensky holds it. False when that app has quit.
let activate;
function macActivate() {
  const ffi = require("koffi");
  ffi.load("/System/Library/Frameworks/AppKit.framework/AppKit");
  const lib = ffi.load("/usr/lib/libobjc.A.dylib");
  const find = lib.func("void *objc_getClass(const char *)");
  const name = lib.func("void *sel_registerName(const char *)");
  const byPid = lib.func("objc_msgSend", "void *", ["void *", "void *", "int"]);
  const bring = lib.func("objc_msgSend", "bool", [
    "void *",
    "void *",
    "uint64_t",
  ]);
  const running = find("NSRunningApplication");
  const lookup = name("runningApplicationWithProcessIdentifier:");
  const front = name("activateWithOptions:");
  return (pid) => {
    const app = byPid(running, lookup, pid);
    return !!app && bring(app, front, 0);
  };
}
function activateApp(target, platform = process.platform) {
  if (platform !== "darwin" || !target?.pid) return false;
  try {
    activate ??= macActivate();
    return activate(target.pid);
  } catch {
    return false;
  }
}
module.exports = {
  frontApp,
  frontWindow,
  settledWindow,
  activateApp,
  frontWindowPlace,
  windowArea,
};
