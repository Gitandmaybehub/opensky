const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
} = require("electron");
// The request must survive failed session detection. Exit before registering
// provider handlers or loading saved auto-listen preferences on any fallback.
const waylandOnly = process.env.OPENSKY_WAYLAND_LOCAL === "1";
const linux = process.platform === "linux";
const driver = linux ? require("./linux").linux() : require("./native");
const { wayland } = driver;
if (waylandOnly && !wayland) {
  console.error(
    "OPENSKY_WAYLAND_LOCAL requires a niri or Sway Wayland session.",
  );
  return app.exit(1);
}

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const {
  LocalCommands,
  folders,
  programs,
  macApps,
  validate,
  local: quickStep,
  spoken,
} = require("./commands");
const { windowsApps, openWindowsApp } = require("./windows-apps");
const Live = require("./realtime");
const { Gemini } = require("./gemini");
const LocalVision = require("./local-vision");
const MiniCPM = require("./minicpm");
const { Vercel, CustomGateway, gatewayModels } = require("./vercel");
const { DeepSeek, deepseekModels } = require("./deepseek");
const {
  ready,
  discover,
  transcribe,
  endpoint,
  usePackagedWhisper,
  WhisperUnavailable,
} = require("./local-services");
const { WhisperServer } = require("./whisper");
const { Subscription, Server } = require("./codex");
const { OpenRouter, OpenRouterText, catalog } = require("./openrouter");
const { OpenAI, Google } = require("./openai");
const { TrustedRouter, trustedRouterModels } = require("./trustedrouter");
const {
  takeProviderEnvironment,
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  liveModels,
  slots,
  reviewLevel,
  askLess,
  listensOnOpen,
} = require("./providers");
const { setOption } = require("./options");
const { checkKey, inspectServer } = require("./connections");
const { trouble, unanswered, unsure } = require("./trouble");
const { serviceName, isLive } = require("./ai");
const { Hotkey, labels } = require("./hotkey");
const { useConnectorFolder, installConnector } = require("./connector");
const codex = require("./codex");
const { OnDevice } = require("./on-device");
const { Setup } = require("./setup-window");
const { Presence } = require("./presence");
const { normalizeBaseUrl } = require("./gateway-url");
const { Updates } = require("./updates");
const { permissions, requestMicrophone, OldAccess } = require("./permissions");
const { compact, BarBounds, screenChanged } = require("./bar-bounds");
const {
  Visibility,
  everywhere,
  letGo,
  mail,
  watchActiveWindow,
} = require("./visibility");
const { Pointer, Unseen } = require("./pointer");
const { Guard, needsReview } = require("./controls/guard");
const { Answer } = require("./controls/answer");
const {
  frontApp,
  frontWindow,
  settledWindow,
  activateApp,
  frontWindowPlace,
  windowArea,
} = require("./controls/front");
const { Numbers, numberCommand } = require("./controls/numbers");
const { platformAccess } = require("./controls/platform");
const { pointTarget } = require("./controls/map");
const { closeLabelWorker } = require("./pointing");
const { isWorkflow, managesWorkflows, workflow } = require("./workflows");
const {
  approve,
  patchMatches,
  reviewing,
  reviewCount,
} = require("./controls/review");
const { paste } = require("./paste");
const { portalDisplay, portalSource } = require("./gnome");
const { createShare, primarySource } = require("./share");
const { Login, LOGIN_FLAG } = require("./login");
const {
  pointerMode,
  movedDuringAction,
  watchMovement,
  typeWindowsText,
} = require("./input-guard");
const { language, translate } = require("./i18n");
const { Cua } = require("./cua");
const { Background, CLOSED } = require("./background");
let locale = "en";
const tr = (text, values) => translate(locale, text, values);
let visibility;
const provider = () =>
  config.provider || availableKey(config, providerEnv) || "chatgpt";
let auth;
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      codexModels((await client.request("model/list")).data);
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
const localOnlyMessage = "Try scroll, screenshot, open or label.";
function setupHandler(name, fn) {
  if (!waylandOnly) ipcMain.handle(name, fn);
}
const shortcuts = new LocalCommands();
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
// GNOME does the same through its desktop portal.
const compositor = Boolean(driver.hypr || driver.gnome);
if (compositor) app.commandLine.appendSwitch("ozone-platform", "x11");
// Electron selects Wayland or X11 before running this file. Let the GNOME
// relaunch pass the original environment to Opensky itself, once.
const relaunch =
  driver.gnome &&
  !process.argv.includes("--stop") &&
  !process.argv.some((arg) => arg.startsWith("--ozone-platform="));
const providerEnv = relaunch ? {} : takeProviderEnvironment(process.env);
const mac = process.platform === "darwin";
let bar,
  overlay,
  words,
  presence,
  setup,
  hotkey,
  onDevice,
  live,
  voice = false,
  busy = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  escapeTimer,
  idleTimer,
  clearMarks,
  stopActiveWatch;
// A custom port means someone runs their own speech server.
let whisper = null;
const packagedPrograms = (name) =>
  app.isPackaged
    ? path.join(process.resourcesPath, name)
    : path.join(
        __dirname,
        "../vendor",
        name,
        (mac ? "mac" : "win") + "-" + process.arch,
      );
function packagedWhisper() {
  if (linux || process.env.OPENSKY_WHISPER_PORT) return;
  const server = new WhisperServer(packagedPrograms("whisper"));
  server.incomplete = !server.available();
  // From source, people may not have built it. An installed app always has it.
  if (server.incomplete && !app.isPackaged) return;
  whisper = server;
  usePackagedWhisper(server);
}
let config = {},
  configPath,
  shortcut,
  barReady = false,
  startedAtLogin = false;
let toBar = (...message) => bar.webContents.send(...message);
const ui = (name, data) => bar && !bar.isDestroyed() && toBar("ui", name, data);
// What the menu says while something happens.
let doingNow = "";
const status = (text) => {
  doingNow = text;
  ui("status", text);
};
// Words on the screen: what the person says, then the reply as it's written.
let toWords = () => {},
  wordsBox = { width: 0, height: 0 },
  noticeOpen = false,
  shielded = false;
const wordsLook = () => ({
  kind: "look",
  size: config.wordsSize || "medium",
  mine: config.showMyWords !== false,
  stay: config.replyStay || "while",
  locale,
  platform: process.platform,
});
function say(message) {
  if (words && !words.isDestroyed()) toWords("words", message);
}
// Under the button, or at the bottom of that screen. Never off it.
function placeWords() {
  if (!words || words.isDestroyed()) return;
  const { width, height } = wordsBox;
  // Only a Mac can leave a window out of pictures of the screen. Elsewhere
  // the words wait until the work is done, so the AI never reads them.
  if (!width || !height || (!mac && busy)) return void words.hide();
  const pill = bar.getBounds();
  const { workArea } = screen.getDisplayMatching(pill);
  const center = pill.x + pill.width / 2;
  const top =
    config.wordsPlace === "bottom"
      ? workArea.y + workArea.height - height - 36
      : (bar.isVisible() ? pill.y + pill.height : workArea.y + 7) + 6;
  const w = Math.min(Math.ceil(width), workArea.width);
  const h = Math.min(Math.ceil(height), workArea.height);
  words.setBounds({
    x: Math.round(
      Math.max(
        workArea.x,
        Math.min(center - w / 2, workArea.x + workArea.width - w),
      ),
    ),
    y: Math.max(workArea.y, Math.min(top, workArea.y + workArea.height - h)),
    width: w,
    height: h,
  });
  if (!words.isVisible()) words.showInactive();
}
// While Opensky works, its own windows stay out of pictures of the screen, so
// the AI never reads or clicks them. At rest they show up in recordings.
function shield(on) {
  if (!mac || shielded === on) return false;
  shielded = on;
  for (const win of [bar, words])
    if (win && !win.isDestroyed()) win.setContentProtection(on);
  return on;
}
// Show how a request ended: “done”, “reply”, “paused”, “missed” or “notice”.
function end(kind, data) {
  // The bar only says that it's done. Words go on the screen.
  const short = kind === "done" && String(data).length <= 18;
  if (kind === "reply" || (kind === "done" && !short))
    say({ kind: "reply", text: data, final: true });
  else if (kind === "note") say({ kind: "note", text: data });
  else if (["done", "notice", "quiet"].includes(kind))
    say({ kind: "you", text: "" });
  noticeOpen = kind === "notice";
  carryOffered = noticeOpen && [data.left, data.right].some(isCarry);
  if (noticeOpen) {
    clearTimeout(restTimer);
    if (bar && !bar.isDestroyed() && !bar.isVisible()) bar.showInactive();
  }
  ui("end", {
    kind,
    ...(kind === "notice"
      ? { notice: data }
      : kind === "done"
        ? { text: short ? data : tr("Done") }
        : {}),
  });
  // The practice in setup moves on when a request has worked.
  setup?.ended(kind);
}
const isCarry = (button) => button?.act === "carry";
// Messages reach us translated. Keep the original to tell what went wrong.
const originals = new Map();
const trace = (text, values) => {
  const out = tr(text, values);
  if (originals.size > 200) originals.clear();
  originals.set(out, text);
  return out;
};
// The request as it was typed or heard, so nobody has to repeat it.
let request = "",
  acted = false;
function problem(message) {
  const original = originals.get(message) || message;
  if (original === "Action cancelled") {
    if (!answered || answered.why === "stop") return;
    return end("notice", unanswered(answered.why, answered.effect, tr));
  }
  if (original === "Paused · You took control")
    return end("notice", tookOver());
  // There is nothing to carry on, set up or switch to in local-only mode.
  if (waylandOnly)
    return end("notice", {
      title: tr(
        original.startsWith("Paused · ") ? "Paused" : "That didn’t work",
      ),
      text: original.startsWith("Paused · ")
        ? tr(message).replace(/^[^·]+· /, "")
        : tr(message),
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (original.startsWith("Paused · ") || original === "Cancelled")
    return end("notice", {
      title: tr("Paused"),
      text: tr(message).replace(/^[^·]+· /, ""),
      left: { label: tr("Stop"), act: "dismiss" },
      right: { label: tr("Carry on"), act: "carry" },
    });
  end(
    "notice",
    trouble(message, {
      original,
      connection: provider(),
      platform: process.platform,
      tr,
    }),
  );
}
const primary = () => screen.getPrimaryDisplay();
// On GNOME the person picks which display to share.
const shared = () => {
  if (!driver.gnome) return primary();
  const display = portalDisplay(screen.getAllDisplays(), driver.portal.bounds);
  if (!display) throw Error("Can't verify the display selected in GNOME.");
  return display;
};
const apiKey = () => readKey(provider(), config, safeStorage, providerEnv);
// Paused because the person's own hands are on the same window.
const tookOver = () => ({
  title: tr("Paused"),
  text: tr("You took over."),
  left: { label: tr("Stop"), act: "dismiss" },
  right: { label: tr("Carry on"), act: "carry" },
});
// The window Opensky works in while the person keeps using the Mac. Null
// until the app is ready, and where CUA Driver can't run.
let bg = null,
  bgStart,
  bgMode = false;
const inWindow = () => bgMode && !!bg?.target && bg.view === "window";
// Apps that turned down a click or a scroll in the background, until quit.
const screenOnly = new Set();
const desktopAccess = platformAccess();
const guard = new Guard({
  // In a window, controls are read from that window, in front or not.
  access: {
    close: () => desktopAccess.close(),
    run: (method, target = {}) =>
      desktopAccess.run(
        method,
        inWindow()
          ? { ...target, pid: bg.target.pid, frame: bg.target.bounds }
          : target,
      ),
  },
  bounds: () => {
    if (inWindow()) return bg.target.bounds;
    if (
      compositor ||
      (mac && !systemPreferences.isTrustedAccessibilityClient(false))
    )
      return null;
    const display = primary();
    if (mac) return display.bounds;
    if (linux && display.scaleFactor !== 1) return null;
    return linux
      ? display.bounds
      : screen.dipToScreenRect(null, display.bounds);
  },
  showLabel: (s) => mark(inWindow() ? onDisplay(s) : s),
  read: () => (inWindow() ? bg.frame() : media("frame")),
  front: () =>
    inWindow()
      ? {
          id: bg.target.bundle || bg.target.app,
          name: bg.target.app,
          pid: bg.target.pid,
        }
      : frontApp(),
  area: () =>
    mac && !inWindow()
      ? windowArea(frontWindowPlace(frontApp()?.pid), primary().bounds)
      : null,
  approve: async (proposal) => {
    let keyboard = false;
    const spoken = await canHearAnswer(proposal.signal);
    const allowed = await approve(proposal, tr, {
      locale,
      display: shared(),
      anchor: driver.gnome ? undefined : layout.anchor(),
      globalKeys: !driver.gnome,
      listen: spoken ? listenForAnswer : undefined,
      onEnd: (why, question) => {
        answered = { why, question, effect: proposal.kind };
      },
      onStop: () => stop(),
      onVisible: (visible) => {
        ui("review", visible);
        visibility.review(visible);
      },
      onShortcut: () => {
        keyboard = true;
      },
    });
    if (allowed && keyboard && driver.waitForApprovalRelease) {
      const origin = screen.getCursorScreenPoint();
      const window = driver.active();
      await driver.waitForApprovalRelease({
        signal: proposal.signal,
        interrupted: () =>
          bar.isDestroyed() ||
          bar.isFocused() ||
          !window ||
          driver.active() !== window ||
          tookMouse(origin, screen.getCursorScreenPoint()),
      });
    }
    // On a Mac a click on the review makes Opensky the active app, and macOS
    // then gives the keyboard to the bar. That click belongs to the review, so
    // give the keyboard back and hide a bar that was shown only for it.
    if (allowed && !keyboard && mac && !bar.isDestroyed() && holdsKeyboard()) {
      await giveBack();
      visibility?.review(false);
    }
    // The click on Allow belongs to the review. Subsequent input still pauses.
    if (allowed && driver.gnome && !proposal.signal.aborted)
      await driver.reviewed();
    return allowed;
  },
  reviewMode,
  patchMatches,
});
function reviewMode() {
  return reviewLevel(config);
}
// The answer to a question is always recognized on this computer. Without a
// speech server here, people click or use the keys. It never goes to an AI.
let answer, answered;
async function canHearAnswer(signal) {
  if (!voice || !whisperLanguage(config.language)) return false;
  return Promise.race([
    ready("whisper", fetch, signal).then(
      () => true,
      () => false,
    ),
    delay(600).then(() => false),
  ]);
}
function listenForAnswer({ words, answer: reply, level }) {
  const language = languageCode(config.language);
  const heard = new Answer({
    rate: live?.rate || 24000,
    words,
    level,
    answer: reply,
    transcribe: (audio, signal) =>
      transcribe(audio, fetch, signal, language, tr),
  });
  answer = heard;
  return {
    close() {
      heard.close();
      if (answer === heard) answer = null;
    },
  };
}
const numbers = new Numbers({
  guard,
  size: () => primary().bounds,
  show: (points) => mark({ action: "numbers", points }),
  hide: clearOverlay,
  click: (step) => act([step]),
  expire: () => {
    if (!busy && !voice) globalShortcut.unregister("Escape");
    if (!busy) end("note", tr("Numbers hidden."));
  },
});
let numberedEpoch;
async function navigate(command) {
  shortcuts.reset();
  if (command === "show" && voice && !live?.speech?.recognize)
    return tr("Stop live sharing before showing numbers.");
  const token = (numberedEpoch = epoch);
  try {
    if (command === "show" || Number.isInteger(command)) visibility.park();
    return tr(await numbers.run(command));
  } finally {
    if (numberedEpoch === token) numberedEpoch = undefined;
  }
}
const permissionState = () =>
  permissions(
    process.platform,
    systemPreferences,
    driver.hypr,
    undefined,
    undefined,
    driver.gnome,
  );
const login = new Login({ app });
const updates = new Updates({
  tr,
  app,
  shell,
  busy: () => busy || voice,
  beforeRestart: () => stop(),
  // The bar asks, so the answer is one of its two buttons.
  ask: async ({ title, text, action }) => {
    await show();
    confirmUpdate?.(false);
    return new Promise((resolve) => {
      confirmUpdate = resolve;
      end("notice", {
        title,
        text,
        ...(action && { left: { label: tr("Later"), act: "dismiss" } }),
        right: action
          ? { label: action, act: "update" }
          : { label: tr("OK"), act: "dismiss" },
      });
    });
  },
  // An update is waiting, or was taken back.
  offered: () => {
    presence?.refresh();
    if (bar?.isVisible()) updates.offer ? tellNews() : ui("offer");
  },
  progress: (text, percent) => {
    updateProgress = text;
    if (percent !== undefined)
      ui("update", { title: text, text: tr("You can keep working."), percent });
    refreshSettings();
  },
});
let updateProgress = "";
// What the bar mentions when it has nothing else to say, one at a time. That it
// asks less since the update, that it keeps itself up to date, and then each
// update that’s waiting.
let quietOpen = false;
function tellNews() {
  if (waylandOnly || !config.onboarded || setup?.active) return;
  // They’ve read enough when setup closes. It waits for the next time.
  if (quietOpen) return void (quietOpen = false);
  if (config.asksLess === false)
    return ui("offer", {
      title: tr("Opensky asks less now"),
      text: tr(
        "It checks with you only when it matters, like before paying or deleting. You can go back to approving every step.",
      ),
      seen: "asks:seen",
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  if (updates.shouldTell(config.automaticUpdates))
    return ui("offer", {
      ...(updates.installs()
        ? {
            title: tr("Opensky keeps itself up to date"),
            text: tr(
              "Once a day, it gets new versions from GitHub and installs them when you quit. GitHub sees your internet address, but nothing you say or do.",
            ),
          }
        : {
            title: tr("Opensky checks for updates"),
            text: tr(
              "Once a day, it asks GitHub if there’s a new version. GitHub sees your internet address, but nothing you say or do.",
            ),
          }),
      seen: "daily:on",
      left: { label: tr("Turn off"), act: "daily:off" },
      right: { label: tr("Keep on"), act: "dismiss" },
    });
  const update = updates.offer;
  if (!update) return;
  const { version } = update;
  ui("offer", {
    ...(updates.ready
      ? {
          title: tr("Opensky {version} is ready", { version }),
          text: tr("It restarts in a few seconds and keeps your settings."),
          right: { label: tr("Restart"), act: "update:restart" },
        }
      : {
          title: tr("Opensky {version} is available", { version }),
          text: tr("This copy can’t update itself. Download the new one."),
          right: { label: tr("View release"), act: "update:page" },
        }),
    close: "update:later",
    left: { label: tr("Later"), act: "update:later" },
  });
}
async function checkForUpdates() {
  await updates.check();
}
function write(next) {
  fs.writeFileSync(configPath, JSON.stringify(next), { mode: 0o600 });
  config = next;
}
// The text of a setting's window never decides more than that setting.
function change(name, value) {
  const next = setOption(config, name, value);
  if (name === "autoListen" && value && config.voice === false)
    throw Error("Turn on Voice first.");
  write(next);
  if (name === "automaticUpdates") updates.schedule(value);
  if (name === "show") applyPresence();
  if (name.startsWith("words") || ["showMyWords", "replyStay"].includes(name)) {
    say(wordsLook());
    placeWords();
  }
  if (["keepButton", "wordsReset"].includes(name)) restPill();
  // These shape a session, so the next request starts a new one.
  if (
    ["language", "preferences", "speed", "localVoice", "voice"].includes(name)
  )
    stop();
  refreshSettings();
  return settings();
}
function settings() {
  if (waylandOnly)
    return {
      wayland: true,
      locale,
      platform: process.platform,
      language: languageCode(config.language),
      languages: languageCatalog(),
    };
  // A broken autostart path must not stop the rest of Settings from loading.
  const loginStatus = login.status();
  const connection = provider();
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    automaticUpdates: config.automaticUpdates !== false,
    updatesItself: updates.installs(),
    updateProgress,
    provider: connection,
    configured: configured(),
    model: modelSettings(config, providerEnv)[connection] || chosen,
    models: modelSettings(config, providerEnv),
    locale,
    credentials: credentials(config, providerEnv),
    customBaseUrl: config.customBaseUrl || "",
    // Who turns speech into text: this computer or the AI itself.
    hears: hearsDirectly() ? "ai" : "here",
    language: languageCode(config.language),
    languages: languageCatalog(),
    preferences: config.preferences || "",
    slow: !!config.slow,
    reviewMode: reviewMode(),
    shareControls: config.shareControls === true,
    // Only these desktops can name their buttons.
    controlNames: !driver.hypr && !driver.gnome,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    shortcutKeys: labels(shortcut),
    shortcutFixed: !!driver.gnome,
    show: config.show || "both",
    wordsSize: config.wordsSize || "medium",
    showMyWords: config.showMyWords !== false,
    replyStay: config.replyStay || "while",
    wordsPlace: config.wordsPlace || "top",
    keepButton: config.keepButton !== false,
    keepListening: config.keepListening !== false,
    background: config.background !== false,
    backgroundAvailable: !!bg?.cua.available(),
    agentRequests: config.agentRequests === true,
    startAtLogin: loginStatus.enabled,
    startAtLoginAvailable: loginStatus.available,
    startAtLoginError: loginStatus.error,
    startedAtLogin,
    voice: config.voice !== false,
    autoListen: listensOnOpen(config, {
      voiceHere: !!whisper,
      direct: hearsDirectly(),
    }),
    packagedVoice: !!whisper,
    onboarded: !!config.onboarded,
    setupStep: config.setupStep || "",
    platform: process.platform,
    hypr: !!driver.hypr,
    gnome: !!driver.gnome,
    permissions: permissionState(),
  };
}
function hearsDirectly() {
  const id = provider();
  return (
    isLive(id) ||
    (id === "openrouter" && !!config.routerAudio) ||
    (id === "chatgpt" && !config.localVoice)
  );
}
function refreshSettings() {
  if (waylandOnly) return;
  const data = settings();
  ui("prefs", data);
  setup?.send("prefs", data);
}
// Handlers answer only Opensky's own bar and setup window, never a frame
// inside them.
const ours = (event) =>
  setup?.owns(event) ||
  (bar &&
    !bar.isDestroyed() &&
    event.sender === bar.webContents &&
    event.senderFrame === bar.webContents.mainFrame);
function handle(name, fn) {
  setupHandler(name, (event, ...args) => {
    if (!ours(event)) throw Error("Unknown window.");
    return fn(...args);
  });
}
handle("set", change);
handle("account", (login) => account(login === true));
handle("checkUpdates", checkForUpdates);
handle("startAtLogin", (enabled) => {
  if (typeof enabled !== "boolean") throw Error("Choose on or off.");
  login.set(enabled);
  refreshSettings();
  return settings();
});
handle("openLink", (address) => {
  const url = URL.parse(address);
  if (url?.protocol !== "https:" || url.username || url.password)
    throw Error("Opensky only opens secure web addresses.");
  return shell.openExternal(url.href);
});
handle("openSetup", (step) => setup.open(step));
// Setup reports where it is. Once somebody reaches the practice, Opensky is
// ready to use, so closing the window there doesn't start it over next time.
const onboard = (next) => ({
  ...next,
  onboarded: true,
  reviewMode: next.reviewMode || reviewMode(),
});
function remember(step) {
  const next = setOption(config, "setupStep", step);
  write(["practice", "ready"].includes(step) ? onboard(next) : next);
  presence?.refresh();
}
handle("setup", async (action, value) => {
  if (action === "begin") return setup.begin();
  if (action === "card") return setup.card;
  if (action === "helperKind") return setup.kind;
  if (action === "helper" && ["ctl", "scr"].includes(value))
    return setup.showHelper(value);
  if (action === "listen") {
    if (!whisperLanguage(config.language)) throw Error("Typing only.");
    await ready("whisper");
    // Loading takes a moment. Never listen once they've left that screen.
    if (setup.step !== "voice") return;
    setup.startTrial();
    bar.showInactive();
    return ui("listen");
  }
  if (action === "quiet") return setup.stopTrial();
  if (action === "showBar") return show();
  if (action === "finish") {
    const next = onboard(config);
    delete next.setupStep;
    write(next);
    setup.close();
    refreshSettings();
    quietOpen = true;
    return show();
  }
});
// ChatGPT's own sign-in program. People who already have one keep it.
handle("connector", async () => {
  try {
    return void codex.command();
  } catch {
    let last = 0;
    await installConnector({
      progress: (done, total) => {
        if (done < total && Date.now() - last < 150) return;
        last = Date.now();
        setup.send("connector", { done, total });
      },
    }).catch((error) => {
      throw Error(
        {
          space: "There isn’t enough free space for the ChatGPT connector.",
          changed:
            "The ChatGPT connector didn’t arrive intact, so Opensky threw it away. Try again.",
        }[error.kind] ||
          "The ChatGPT connector couldn’t be downloaded. Check your internet connection.",
      );
    });
  }
});
handle("onDevice", (action) => {
  if (action === "download") onDevice.download();
  else if (action === "cancel") onDevice.cancel();
  return onDevice.state();
});
handle("shortcut", async (action, value) => {
  if (action === "record") hotkey.pause();
  else if (action === "cancel") hotkey.resume();
  else if (action === "change") {
    const result = await hotkey.change(value);
    if (result.value) {
      shortcut = result.value;
      write({ ...config, shortcut });
      refreshSettings();
    }
    return result.error ? { ...result, keys: labels(value) } : result;
  }
});
// Connect only after the service accepted the key. Until then, the AI that
// worked before stays in place.
handle("connect", async (choice) => {
  const { connection, model, key = "", address } = choice || {};
  if (typeof key !== "string" || typeof model !== "string")
    throw Error("Choose a model first.");
  const same = connection === provider() && config.provider;
  const prefs = {
    ...config,
    provider: connection,
    model,
    key: key.trim(),
    baseUrl: address ?? config.customBaseUrl,
    preferences: config.preferences || "",
    reviewMode: reviewMode(),
    // A new AI never inherits permission to read names, or to be sent sound
    // as soon as the bar opens. A “no” to listening stays a no.
    autoListen: same || !config.autoListen ? config.autoListen : undefined,
    shareControls: same ? config.shareControls : false,
  };
  // Check the form first, so a key is only ever sent to its own service.
  const next = saveConfig(config, prefs, safeStorage, providerEnv);
  const secret = readKey(connection, next, safeStorage, providerEnv);
  if (slots[connection] && connection !== "custom" && (key || !same))
    await checkKey(connection, model, secret).catch((error) => {
      throw error.text ? Error(tr(error.text, error.values)) : error;
    });
  // Speech stays here whenever Opensky brings its own speech server.
  next.routerAudio =
    connection === "openrouter" &&
    !whisper &&
    !!routerList?.find((m) => m.id === model)?.audio;
  next.onboarded = !!config.onboarded;
  const before = reviewMode();
  write(next);
  chosen = "";
  stop();
  refreshSettings();
  // “Never ask” was a choice for the AI they had. Say that it ended.
  if (next.reviewMode !== before)
    end("notice", {
      title: tr("Opensky asks again"),
      text: tr(
        "You switched AI, so it checks with you before anything that matters.",
      ),
      left: { label: tr("Change"), act: "settings", page: "ask" },
      right: { label: tr("OK"), act: "dismiss" },
    });
  return settings();
});
handle("forgetKey", () => {
  const slot = slots[provider()];
  if (!slot) return settings();
  const next = { ...config };
  if (next.autoListen) delete next.autoListen;
  delete next[slot];
  write(next);
  stop();
  refreshSettings();
  return settings();
});
handle("inspectServer", (address, key, name) =>
  inspectServer(
    address,
    typeof key === "string" && key ? key.trim() : readSavedServerKey(address),
    fetch,
    name,
  ).catch((error) => {
    throw error.text ? Error(tr(error.text, error.values)) : error;
  }),
);
// A saved key belongs to one address and is never sent to another.
function readSavedServerKey(address) {
  const next = { ...config, customBaseUrl: normalizeBaseUrl(address) };
  return readKey("custom", next, safeStorage, providerEnv) || "";
}
let routerList;
// Everything the current service offers, for people who want another model.
handle("models", async () => {
  const id = provider();
  const list = {
    openrouter: async () => (routerList = await catalog()),
    trustedrouter: trustedRouterModels,
    vercel: gatewayModels,
    deepseek: async () =>
      deepseekModels(readKey("deepseek", config, safeStorage, providerEnv)),
    chatgpt: () => account(false),
    ollama: async () =>
      (await discover("ollama", fetch, false)).models.map((id) => ({ id })),
    custom: async () =>
      (
        await inspectServer(
          config.customBaseUrl,
          readSavedServerKey(config.customBaseUrl),
        )
      ).models.filter((m) => m.sees !== false),
  }[id];
  return list ? (await list()).map((m) => ({ id: m.id })) : [];
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
const oldAccess =
  mac && app.isPackaged
    ? new OldAccess(path.join(process.resourcesPath, "../Info.plist"))
    : null;
handle("permissions", async (action) => {
  // Only for something that's off, and only after a press on its button.
  const off = { input: "allow", screen: "allow", mic: "settings" }[action];
  const cleared =
    off && oldAccess && permissionState()[action] === off
      ? await oldAccess.clear(action)
      : false;
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "input" && driver.gnome) await testSharing();
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  // Ask with the system's own prompt. A “no” comes back as the new state.
  if (action === "askMic" && mac)
    await requestMicrophone(systemPreferences, null).catch(() => {});
  if (action === "mic" && mac)
    // With the old entry gone, macOS can ask again in its own window.
    await requestMicrophone(
      systemPreferences,
      cleared && permissionState().mic === "allow" ? null : openMicrophone,
    ).catch(() => {});
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");
  if (action === "help" && linux)
    shell.openExternal(
      "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
    );
  return permissionState();
});
// One check for everything. The picture is measured here and then dropped.
handle("testAccess", async () => {
  if (driver.gnome) await testSharing();
  const frame = await media("frame");
  const image = nativeImage.createFromDataURL(frame);
  if (image.isEmpty()) throw Error("Opensky couldn’t see the screen.");
  if (!busy && !voice) ui("release");
  const state = permissionState();
  if (config.voice !== false && !hearsDirectly() && !linux)
    await ready("whisper");
  refreshSettings();
  return state;
});
const layout = new BarBounds();
function position(size) {
  const bounds = bar.getBounds();
  const next = layout.fit(screen, bounds, size);
  if (Object.keys(next).some((key) => next[key] !== bounds[key]))
    bar.setBounds(next);
  // macOS draws the shadow from the shape of the window's contents.
  if (mac) bar.invalidateShadow();
  placeWords();
}
// The icon, the shortcut and a second launch all lead here.
function open() {
  if (waylandOnly || config.onboarded)
    return show({
      listen: listensOnOpen(config, {
        voiceHere: !!whisper,
        direct: hearsDirectly(),
      }),
    });
  if (setup.active) return setup.returnToWindow();
  return setup.open(config.setupStep || "welcome");
}
// What the menu says. Trouble comes first, with the way to fix it.
function presenceState() {
  const state = {
    tr,
    keys: labels(shortcut),
    busy: busy || reviewing(),
    listening: waylandOnly || config.voice === false ? undefined : voice,
    updates: !waylandOnly,
    updateReady: !!updates.ready,
    settings: !waylandOnly,
    text: tr("Ready"),
  };
  if (waylandOnly) return state;
  const off = (text, label, id) =>
    Object.assign(state, { kind: "warn", text: tr(text), fix: { id, label } });
  const { mic, input, screen } = permissionState();
  if (reviewing())
    Object.assign(state, { kind: "warn", text: tr("Waiting for you") });
  else if (busy)
    Object.assign(state, { kind: "busy", text: doingNow || tr("Working") });
  else if (voice) Object.assign(state, { kind: "busy", text: tr("Listening") });
  else if (!config.onboarded)
    off("Setup isn’t finished", tr("Finish setup"), "setup");
  else if (config.voice !== false && ["settings", "restricted"].includes(mic)) {
    off("Microphone is off", tr("Turn on microphone"), "mic");
    state.listening = undefined;
  } else if (mac && (input !== "ready" || screen !== "ready"))
    off("Some access is off", tr("Turn on access"), "access");
  return state;
}
function applyPresence() {
  presence.apply(config.show || "both");
}
function choose(id) {
  if (id === "stop") return stop();
  if (id === "quit") return app.quit();
  if (id === "updates") return checkForUpdates();
  if (id === "setup") return open();
  if (id === "access") return setup.open("access");
  if (id === "mic") return openMicrophone();
  if (id === "show") return open();
  if (id === "listen") return show({ listen: true });
  show();
  if (id === "settings") ui("open", "main");
}
// The shortcut and the menu bar icon are the microphone: on, then off.
function toggleListening() {
  if (waylandOnly || !config.onboarded || setup?.active) return open();
  if (voice || busy) {
    stop();
    return end("note", tr("Stopped."));
  }
  show({ listen: true });
}
// Stop and Esc end the work. Opensky keeps listening if it was, so the next
// thing said is heard. Pressed again, they end listening too.
function halt() {
  const working =
    voice &&
    busy &&
    !!live?.speech?.recognize &&
    !reviewing() &&
    config.keepListening !== false;
  if (working) {
    live.interrupt();
    finish("", "quiet");
  } else stop();
  end("note", tr("Stopped."));
}
// With “Keep the button on screen” off, it leaves when there's nothing to do.
let restTimer;
function restPill() {
  clearTimeout(restTimer);
  if (config.keepButton !== false || !bar || bar.isDestroyed()) return;
  restTimer = setTimeout(() => {
    if (voice || busy || noticeOpen || reviewing() || bar.isDestroyed()) return;
    if (!bar.isFocused()) bar.hide();
  }, 2600);
}
// Opening the bar starts listening. Coming back to one that was only out of
// the way, or opening it for something else, doesn't.
// The button never takes the keyboard. People keep typing where they were.
async function show({ listen = false } = {}) {
  if (!bar || bar.isDestroyed()) return;
  clearTimeout(restTimer);
  if (visibility) visibility.parked = false;
  if (!bar.isFocused()) {
    if (waylandOnly) {
      if (busy) stop();
      const { signal } = guard;
      const target = await wayland.target(signal).catch((error) => ({ error }));
      if (signal.aborted || bar.isDestroyed()) return;
      previous = target;
    } else if (mac) previous = otherApp() ?? previous;
    else previous = driver.active?.();
  }
  // Only the local-only mode on Wayland needs the bar to hold the keyboard.
  if (waylandOnly) {
    bar.show();
    bar.focus();
  } else if (!bar.isVisible()) bar.showInactive();
  if (waylandOnly && previous?.error) problem(previous.error.message);
  tellNews();
  if (listen && !busy && !voice && !setup?.active && config.voice !== false)
    ui("listen");
  else restPill();
}
// The bar stays above other windows, so it would cover GNOME's dialog.
async function share() {
  if (!driver.gnome) return;
  const token = epoch;
  if (!driver.ready() && bar.isVisible()) {
    visibility.parked = true;
    bar.hide();
  }
  try {
    await driver.open();
  } finally {
    // After Stop, the bar may be hidden for the next request instead.
    if (token === epoch) visibility.restore();
  }
}
// Checking the permission isn't a reason to keep sharing.
async function testSharing() {
  const token = epoch;
  try {
    await share();
    await capture();
  } finally {
    if (token === epoch) {
      if (!busy && !voice) driver.close();
      show({ listen: false });
    }
  }
}
// Settings is the one place where the bar has the keyboard. A sound in the
// room mustn't pause anything then, and a request with words in it closes
// Settings and hands the keyboard back.
let holding = false;
// The app people were using, never Opensky itself.
function otherApp() {
  const app = frontApp();
  return app && app.pid !== process.pid ? app : null;
}
// On a Mac a click on any Opensky window, like Carry on, makes Opensky the
// active app. macOS can then give the keyboard to the bar at any moment, and
// Opensky would take that for a takeover.
function holdsKeyboard() {
  if (bar.isFocused()) return true;
  const app = mac && frontApp();
  return !!app && app.pid === process.pid;
}
const refocus = (target) =>
  mac ? activateApp(target) : driver.focus?.(target);
// Hand the keyboard back and, on a Mac, wait until that app has it.
async function giveBack() {
  const forced = letGo(bar, previous, refocus);
  for (let i = 0; mac && previous && i < 10 && !otherApp(); i++)
    await delay(30);
  return forced;
}
function handBack() {
  if (!holding) return;
  holding = false;
  if (!bar || bar.isDestroyed() || !holdsKeyboard()) return;
  letGo(bar, previous, refocus);
}
async function release() {
  await share();
  if (!bar || bar.isDestroyed()) return;
  if (!holdsKeyboard()) {
    if (driver.gnome) await driver.release();
    return;
  }
  if (driver.hypr) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    if (driver.gnome) await driver.release();
    return;
  }
  return giveBack();
}
function watchEscape() {
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      const now = Date.now();
      // Esc stops the work and keeps listening. Twice stops listening too.
      if (now - escapeTime < 1000) {
        stop();
        end("note", tr("Stopped."));
      } else {
        halt();
        if (voice) {
          watchEscape();
          clearTimeout(escapeTimer);
          escapeTimer = setTimeout(() => {
            if (!busy && !numbers.active) globalShortcut.unregister("Escape");
          }, 1050);
        }
      }
      escapeTime = now;
    });
}
function clearOverlay() {
  clearTimeout(clearMarks);
  clearTimeout(pointerTimer);
  if (overlay && !overlay.isDestroyed()) {
    overlay.hide();
    if (pointing) overlay.setContentProtection(false);
    pointing = false;
    overlay.webContents.send("clear");
  }
}
const sharing = createShare(async () => {
  const selected = driver.gnome && driver.portal.bounds;
  if (driver.gnome && !selected) return null;
  const sources = await desktopCapturer.getSources({
    types: ["screen"],
    thumbnailSize: { width: 0, height: 0 },
  });
  if (!driver.gnome)
    return primarySource(sources, primary().id, driver.primaryScreen);
  return selected === driver.portal.bounds
    ? portalSource(sources, screen.getAllDisplays(), selected)
    : null;
});
function cancel() {
  // Whisper interrupts at speech onset, before we know the next command.
  guard.reset(numbers.active);
  disarm();
  epoch++;
  ui("cancel");
  if (!numbers.active) clearOverlay();
}
function stop(message = "") {
  numbers.clear();
  shortcuts.reset();
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  cancel();
  sharing.end();
  live?.close();
  live = null;
  // Ends GNOME's screen sharing. Only a new command or voice session opens it.
  driver.close?.();
  // Release the OCR pool with the session; a new one is built on demand.
  closeLabelWorker();
  // A pause isn't a reason to stop hearing the person. They can say
  // “carry on”, or ask for something else.
  const resume =
    voice &&
    !!message &&
    config.keepListening !== false &&
    (originals.get(message) || message).startsWith("Paused · ");
  voice = busy = holding = false;
  bg?.end();
  shield(false);
  visibility?.restore();
  presence?.setToolTip("Opensky");
  globalShortcut.unregister("Escape");
  ui("reset");
  // Words that were still being heard belong to nothing now.
  say({ kind: "you", text: "" });
  if (message) problem(message);
  if (resume) setTimeout(() => !voice && !busy && ui("listen"), 200);
  else restPill();
}
function listeningTip() {
  return liveModels[provider()] || provider() === "minicpm"
    ? tr("Opensky · Sharing screen and microphone")
    : tr("Opensky · Listening");
}
function finish(message, kind = "done") {
  if (guard.unverified || guard.unverifiedClick) {
    kind = "notice";
    message = unsure(tr);
  }
  guard.reset(numbers.active);
  restPointer();
  visibility?.restore();
  presence?.setToolTip(voice ? listeningTip() : "Opensky");
  disarm();
  busy = false;
  bg?.end();
  shield(false);
  end(kind, message);
  ui("busy", false);
  // Esc belongs to the person's apps again, also while Opensky listens.
  if (!numbers.active) globalShortcut.unregister("Escape");
  if (!voice) {
    restPill();
    ui("release");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  compositor ? driver.cursor() : screen.getCursorScreenPoint();
// On a Mac and on Windows, Opensky has its own pointer, so people can keep
// using their mouse. On Linux it still drives the only one there is, and
// moving that takes over.
const ownPointer = !linux;
const pointer = new Pointer({
  driver,
  cursor: () => screen.getCursorScreenPoint(),
  toScreen: (p) => (mac ? p : screen.dipToScreenPoint(p)),
});
const tookMouse = (from, to) =>
  !ownPointer && movedDuringAction(config.pointerMode, from, to);
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
function arm() {
  disarm();
  const moved = watchMovement(config.pointerMode);
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current;
      try {
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      // While the AI thinks, nothing is sent, so typing elsewhere is fine.
      // Linux has one pointer and one keyboard focus, so there it pauses.
      if (
        (!ownPointer && (moved(current) || driver.typing())) ||
        (bar.isFocused() && !holding)
      ) {
        live?.interrupt();
        finish(tookOver(), "notice");
      }
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
ipcMain.on("result", (_, id, value, error) => requests.get(id)?.(value, error));
async function capture() {
  const output = await driver.monitor();
  const shot = await driver.screenshot(output.name);
  const img = driver.gnome
    ? nativeImage.createFromBitmap(shot.image, {
        width: shot.width,
        height: shot.height,
      })
    : nativeImage.createFromBuffer(shot);
  if (img.isEmpty()) throw Error("No screen image from the desktop.");
  return img;
}
// Every picture of the screen, without Opensky's own pointer in it.
const media = (kind, arg) =>
  unseen && kind !== "record"
    ? unseen.read(() => takeMedia(kind, arg))
    : takeMedia(kind, arg);
async function takeMedia(kind, arg) {
  if (driver.gnome && kind === "record") shared();
  if (compositor && kind !== "record") {
    let img = await capture();
    const { width, height } = img.getSize();
    if (kind === "crop") {
      const x = Math.floor((width * arg.x) / 1000),
        y = Math.floor((height * arg.y) / 1000);
      return img
        .crop({
          x,
          y,
          width: Math.max(1, Math.floor((width * arg.w) / 1000)),
          height: Math.max(1, Math.floor((height * arg.h) / 1000)),
        })
        .toDataURL();
    }
    if (Math.max(width, height) > 1440)
      img = img.resize(width >= height ? { width: 1440 } : { height: 1440 });
    return "data:image/jpeg;base64," + img.toJPEG(78).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(
      () => requests.get(id)?.(null, "Screen capture timed out."),
      25000,
    );
    requests.set(id, (value, error) => {
      clearTimeout(timer);
      requests.delete(id);
      if (error) reject(Error(error));
      else resolve(value);
    });
    ui("media", { id, kind, arg, fresh: driver.gnome && kind === "record" });
  });
}
function mark(s) {
  if (!overlay || overlay.isDestroyed()) return;
  if (!overlay.isVisible()) overlay.setBounds(shared().bounds);
  overlay.showInactive();
  overlay.webContents.send("mark", s);
  clearTimeout(clearMarks);
  clearTimeout(pointerTimer);
  if (s.action !== "numbers") clearMarks = setTimeout(clearOverlay, 7000);
}
// Opensky's own pointer glides to where it's about to act. It's kept out of
// screenshots, or the check that nothing changed there would see it.
let pointing = false,
  pointerTimer,
  unseen;
async function showPointer({ x, y }) {
  if (!overlay || overlay.isDestroyed()) return;
  clearTimeout(pointerTimer);
  clearTimeout(clearMarks);
  if (!overlay.isVisible()) overlay.setBounds(shared().bounds);
  pointing = true;
  overlay.setContentProtection(true);
  overlay.showInactive();
  const slow = !!config.slow;
  overlay.webContents.send("mark", { action: "pointer", x, y, slow });
  await delay(slow ? 720 : 220);
}
function tapPointer() {
  if (pointing) overlay.webContents.send("mark", { action: "tap" });
}
// It stays between steps and leaves soon after the work ends.
function restPointer() {
  if (!pointing) return;
  clearTimeout(pointerTimer);
  pointerTimer = setTimeout(clearOverlay, 900);
}
// “Browser” means the one this Mac opens links with.
function macProgram(name) {
  if (!mac) return;
  if (name === "browser")
    return app.getApplicationNameForProtocol("https://") || programs.browser[0];
  return macApps[name] ?? programs[name][0];
}
async function openProgram(name) {
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (linux) return driver.launch(name);
  if (process.platform === "win32" && windowsApps.includes(name))
    return openWindowsApp(name);
  const target = macProgram(name) ?? programs[name][1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
// What the bar says while something happens. Never the words being typed.
function doing({ action, text }) {
  if (action === "open")
    return tr("Opening {name}", {
      name: text.replace(/^\w/, (c) => c.toUpperCase()),
    });
  return tr(
    {
      move: "Moving the mouse",
      click: "Clicking",
      double_click: "Clicking",
      right_click: "Clicking",
      type: "Typing",
      press: "Pressing keys",
      scroll: "Scrolling",
      copy_region: "Taking a screenshot",
      record: "Recording",
      switch: "Switching windows",
    }[action] || "Working",
  );
}
// Connections report these steps in English. Anything else is a reply that
// is still being written.
const steps = {
  "Transcribing locally…": "Working",
  "Looking…": "Looking at your screen",
  "Thinking…": "Thinking",
  "Thinking locally…": "Thinking",
  "Checking…": "Checking the result",
  "Connecting to ChatGPT…": "Connecting to ChatGPT",
};
function progress(text) {
  if (text === "Listening…") {
    // The speaker can interrupt a request while its screenshot is in flight.
    visibility?.restore();
    return ui("listening");
  }
  // A sound may turn out to be nothing. The button keeps showing the voice.
  if (text === "Transcribing locally…") return void (doingNow = tr("Working"));
  if (Object.hasOwn(steps, text)) return status(tr(steps[text]));
  // Nothing is shown until the reply is more than “that wasn't for me”.
  if (Live.maybeOverheard(text)) return;
  say({ kind: "reply", text, final: false });
  ui("answering");
}
let executing;
async function act(steps, localOnly = false) {
  validate(steps);
  handBack();
  await bgStart;
  if (
    !steps.every((s) =>
      ["label", "line", "box", "wait", "switch"].includes(s.action),
    )
  )
    acted = true;
  return runBatch(steps, localOnly);
}
// Other apps and agents can change the screen while the model decides. Then
// the check right before a click or key stops that step, and nothing more is
// sent. The model gets a fresh look and carries on from what it shows. If the
// screen changes there three times in a row, Opensky pauses as before.
const targetChanged = "Paused · The target changed. Ask again.";
// The app didn't answer a press in time, or the button was no longer the one
// in the picture. Opensky never presses it again by itself. The model sees
// the new screen and decides.
const unconfirmed =
  "Paused · Couldn’t confirm this button. No second click was sent.";
let lookedAgain = 0;
async function actForModel(steps, localOnly) {
  try {
    const result = await act(steps, localOnly);
    lookedAgain = 0;
    return result;
  } catch (e) {
    const message = e?.message;
    const says = (text) =>
      message === text ||
      message === tr(text) ||
      originals.get(message) === text;
    const unsure = says(unconfirmed);
    if (localOnly || !(unsure || says(targetChanged)) || ++lookedAgain > 2) {
      lookedAgain = 0;
      throw e;
    }
    const { step = 0, result = "", started = false } = e.progress ?? {};
    // "Never repeat a failing action" is in the instructions. This one didn’t
    // fail, so the model may do it again once the new screen still shows it.
    const note = unsure
      ? "Opensky couldn’t confirm that the button in step " +
        (step + 1) +
        " was pressed, and sent nothing after it. It may or may not have been pressed. Check the new screen first, and only press it again if the screen shows that it wasn’t."
      : started
        ? "The screen changed while step " +
          (step + 1) +
          " was typing, so only part of the text went in and nothing more was sent. Check the new screen before you continue."
        : "The screen changed before step " +
          (step + 1) +
          ", so nothing from that step on was sent. That step didn’t fail. Check the new screen, and if the target is still there, do the remaining steps again.";
    return [result, note].filter(Boolean).join(" ");
  }
}
// A workflow resolves names as the desktop changes. Keep ownership of the
// desktop and the expected pointer for the entire sequence, including waits.
async function runBatch(steps, localOnly, resolveStep) {
  if (executing === epoch || reviewing())
    throw Error("Paused · Another action is pending.");
  const token = (executing = epoch);
  try {
    return await execute(steps, localOnly, resolveStep);
  } finally {
    if (executing === token) executing = undefined;
  }
}
async function keyboardTarget(signal, expected) {
  signal.throwIfAborted();
  let target;
  if (process.platform === "win32") target = driver.active();
  else if (mac) target = await settledWindow(frontWindow, expected, delay);
  else if (driver.keyboardTarget) target = await driver.keyboardTarget(signal);
  else return null;
  signal.throwIfAborted();
  if (!target) throw Error(tr("Paused · The target changed. Ask again."));
  return target;
}
// Remembers how far a batch got, so the model can carry on from there.
async function execute(steps, localOnly, resolveStep) {
  const progress = { step: 0, result: "" };
  try {
    return await executeSteps(steps, localOnly, resolveStep, progress);
  } catch (e) {
    if (e instanceof Error) e.progress = progress;
    throw e;
  }
}
// Wait until the person's hands leave the keyboard for a moment. Only a Mac
// can tell when the last key was pressed. Elsewhere typing pauses at once.
async function quietHands(token) {
  if (!driver.typedLately) return false;
  status(tr("Waiting for your keyboard"));
  for (let i = 0; i < 80; i++) {
    await delay(100);
    if (token !== epoch) throw Error("Cancelled");
    if (!driver.typedLately(650)) return true;
  }
  return false;
}
// What Opensky can do inside one window without the real mouse or keyboard.
const windowActions = [
  "move",
  "click",
  "double_click",
  "right_click",
  "scroll",
  "type",
  "press",
  "open",
  "label",
  "box",
  "line",
  "copy_region",
];
// A place in the window, as a place on the screen that Opensky draws on.
function onDisplay(s) {
  const b = bg.target.bounds;
  const d = shared().bounds;
  const within = (n) => Math.min(1000, Math.max(0, n));
  const out = { ...s };
  if (s.x != null) {
    out.x = within(((b.x - d.x + (s.x * b.width) / 1000) * 1000) / d.width);
    out.y = within(((b.y - d.y + (s.y * b.height) / 1000) * 1000) / d.height);
  }
  if (s.w != null) out.w = Math.min(1000 - out.x, (s.w * b.width) / d.width);
  if (s.h != null) out.h = Math.min(1000 - out.y, (s.h * b.height) / d.height);
  return out;
}
// Opensky's pointer shows where it acts, unless another app's window covers
// that spot. Then there's nothing to point at.
async function pointInWindow(s) {
  if (s.x == null) return;
  const b = bg.target.bounds;
  const at = {
    x: b.x + (s.x * b.width) / 1000,
    y: b.y + (s.y * b.height) / 1000,
  };
  const hidden = await bg.covered(at).catch(() => false);
  if (hidden || !inWindow()) return;
  await showPointer(onDisplay(s));
}
// Moving to another window, or to the whole screen and back.
async function switchView(text) {
  if (!bg || !bgMode)
    return "Opensky works on the whole screen here. Use open or click instead.";
  guard.moved();
  try {
    return await bg.switchTo(text);
  } catch (e) {
    return e.message + " Use a name from the list of other windows.";
  }
}
async function windowStep(s, { check, review, more }) {
  const localOnly = false;
  const a = s.action;
  if (a.includes("click") && s.x == null)
    return { note: "A click in a window needs x and y.", stop: true };
  const token = epoch;
  const live = () => {
    if (token !== epoch) throw Error("Cancelled");
  };
  status(doing(s));
  if (a === "switch") return { note: await switchView(s.text), stop: more };
  if (["label", "box", "line"].includes(a)) {
    mark(onDisplay(s));
    return {};
  }
  if (a === "copy_region") {
    const data = await bg.crop(s);
    live();
    const prefix = "data:image/png;base64,";
    if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
    const image = new Blob([Buffer.from(data.slice(prefix.length), "base64")], {
      type: "image/png",
    });
    await clipboard.write([new ClipboardItem({ "image/png": image })]);
    return { note: localOnly ? tr("Screenshot copied") : "Screenshot copied" };
  }
  if (a === "open") {
    guard.moved();
    if (folders.includes(s.text)) {
      await openProgram(s.text);
      await delay(400);
      live();
      return { note: await switchView("Finder"), stop: more };
    }
    const name = macProgram(s.text);
    try {
      return { note: await bg.open(name), stop: more };
    } catch {
      // Some apps only show a window once they're in front.
      await openProgram(s.text);
      await delay(700);
      live();
      const note = await bg.switchTo(name).catch(() => bg.switchTo("screen"));
      return { note, stop: more };
    }
  }
  const view = bg.target.windowId;
  // Steps were planned for this window. In another one they'd land anywhere.
  const moved = () => bg.target?.windowId !== view || !inWindow();
  const shown = a === "move" || a.includes("click") ? pointInWindow(s) : null;
  const before = localOnly
    ? {}
    : await guard.before(s, check, { requireReview: review, fresh: 300 });
  live();
  let note = "",
    arrived = !!before.pressed;
  await shown?.catch(() => {});
  if (before.pressed) tapPointer();
  else {
    if (a.includes("click")) tapPointer();
    const sent = await bg.act(s, { check: async () => live() });
    live();
    note = sent.note;
    if (!sent.delivered) {
      guard.moved();
      // Some apps only take a click or a scroll from the real pointer.
      // Remember that, and carry on with the whole screen.
      if (a.includes("click") || a === "scroll") {
        if (bg.target.bundle) screenOnly.add(bg.target.bundle);
        await bg.switchTo("screen").catch(() => {});
        note =
          "This window doesn’t take that in the background. Nothing was sent. You now work on the whole screen with the real pointer: find the same place in the next picture and do it there.";
      }
      return {
        note: note + (more ? " Remaining actions were skipped." : ""),
        stop: true,
      };
    }
    arrived = a.includes("click");
    if (a === "type") guard.wrote(s.text);
  }
  if (a === "move") return { note };
  await delay(config.slow ? 250 : 40);
  live();
  if (!localOnly) {
    const feedback = await guard.after(s, more, {
      arrived,
      settle: false,
      whole: true,
    });
    note = [note, feedback].filter(Boolean).join(" ");
  }
  if (moved()) {
    guard.moved();
    if (more)
      note += " The window changed, so the remaining actions were skipped.";
    return { note, stop: true };
  }
  return { note, stop: guard.unverified };
}
async function executeSteps(steps, localOnly, resolveStep, progress) {
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const { signal } = guard;
  const bounds = compositor ? await driver.monitor() : primary().bounds;
  let last = await cursor(),
    result = "";
  const windowed = () => !localOnly && inWindow();
  const check = async (reviewed = false) => {
    if (token !== epoch) throw Error("Cancelled");
    // In its own window Opensky shares nothing with the person's hands.
    if (windowed()) return last;
    const current = await cursor();
    if (reviewed && !ownPointer) last = current;
    if (token !== epoch) throw Error("Cancelled");
    if (tookMouse(last, current) || bar?.isFocused())
      throw Error("Paused · You took control");
    // On the whole screen a click or a key lands in the window in front, and
    // the person's next letters would follow it there. Wait for a gap in
    // their typing. If none comes, pause.
    if (driver.typing() && !(await quietHands(token)))
      throw Error("Paused · You took control");
    return current;
  };
  const add = (note) => {
    if (note) result = [result, note].filter(Boolean).join(" ");
  };
  for (const [index, step] of steps.entries()) {
    let s = step;
    progress.step = index;
    progress.result = result;
    progress.started = false;
    if (resolveStep) {
      await check();
      s = await resolveStep(step, check);
      await check();
      if (!s) continue;
      validate([s]);
    }
    const a = s.action;
    if (token !== epoch) throw Error("Cancelled");
    const pointerInput = a.includes("click") || a === "scroll";
    // Quick commands such as “scroll down” act where the person is, as ever.
    if (a === "switch" || (windowed() && windowActions.includes(a))) {
      const outcome = await windowStep(s, {
        check,
        review: !!resolveStep,
        more: index < steps.length - 1,
      });
      add(outcome.note);
      if (outcome.stop) break;
      continue;
    }
    if (!["label", "line", "box", "open", "record"].includes(a)) await check();
    status(doing(s));
    // Approval may move the pointer. Preserve the original destination for
    // model clicks that omitted a position. Explicit built-in commands keep
    // their existing behavior, including the local scroll shortcut.
    if (!localOnly && a.includes("click") && s.x == null) {
      const x = ((last.x - bounds.x) * 1000) / bounds.width,
        y = ((last.y - bounds.y) * 1000) / bounds.height;
      if (!(x >= 0 && y >= 0 && x < 1000 && y < 1000))
        throw Error("Pointer outside the primary display.");
      s = { ...s, x, y };
    }
    // Bind each key step before review. An earlier click may legitimately
    // select a window, but approval must never transfer to another one.
    const target =
      a === "type" || a === "press" ? await keyboardTarget(signal) : null;
    const checkKeys = async () => {
      if (
        target &&
        process.platform !== "win32" &&
        (await keyboardTarget(signal, target)) !== target
      )
        throw Error(tr("Paused · The target changed. Ask again."));
      // A focus lookup can itself await a helper. Check takeover again.
      await check();
      if (process.platform === "win32" && driver.active() !== target)
        throw Error(tr("Paused · The target changed. Ask again."));
    };
    // It arrives while the target is checked, and before any question.
    const shown =
      ownPointer && s.x != null && (a === "move" || pointerInput)
        ? showPointer(s)
        : null;
    const before = localOnly
      ? {}
      : await guard.before(s, check, { requireReview: !!resolveStep });
    if (token !== epoch) throw Error("Cancelled");
    let arrived = false;
    const verify = async () => {
      if (localOnly) return;
      if (token !== epoch) throw Error("Cancelled");
      const feedback = await guard.after(s, index < steps.length - 1, {
        arrived,
        settle: true,
      });
      if (feedback) result = [result, feedback].filter(Boolean).join(" ");
    };
    if (before.pressed) {
      tapPointer();
      await delay(55);
      // The app took the press, so the click arrived. What follows in the
      // same batch may go on, such as the next key of a calculator.
      arrived = true;
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (["label", "box", "line"].includes(a)) {
      mark(s);
      continue;
    }
    if (a === "copy_region") {
      const data = await media("crop", s);
      await check();
      const prefix = "data:image/png;base64,";
      if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
      const image = new Blob(
        [Buffer.from(data.slice(prefix.length), "base64")],
        {
          type: "image/png",
        },
      );
      await clipboard.write([new ClipboardItem({ "image/png": image })]);
      result = localOnly ? tr("Screenshot copied") : "Screenshot copied";
      continue;
    }
    if (a === "record") {
      ui("record", s.seconds);
      const data = await media("record", s.seconds);
      if (token !== epoch) return;
      const file = path.join(
        app.getPath("videos"),
        "Opensky-" + Date.now() + ".webm",
      );
      await fs.promises.writeFile(file, Buffer.from(data));
      result = localOnly
        ? tr(mac ? "Saved to Movies" : "Saved to Videos")
        : "Saved " + path.basename(file);
      continue;
    }
    if (a === "open") {
      await openProgram(s.text);
      if (!localOnly) await delay(180);
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (a === "wait") {
      await delay(300);
      continue;
    }
    if (mac && !systemPreferences.isTrustedAccessibilityClient(false))
      throw Error("Allow Accessibility in Settings to control apps.");
    const p = s.x != null &&
      (a === "move" || pointerInput) && {
        x:
          bounds.x +
          Math.min(bounds.width - 1, Math.round((s.x * bounds.width) / 1000)),
        y:
          bounds.y +
          Math.min(bounds.height - 1, Math.round((s.y * bounds.height) / 1000)),
      };
    if (ownPointer && (a === "move" || pointerInput)) {
      // Without a place, it means where the person is pointing.
      const at = p || (await check());
      if (p) last = p;
      await shown;
      await check();
      if (pointerInput && visibility.park(at)) await delay(35);
      if (a.includes("click") && !localOnly) await guard.recheck(before, s);
      const send = (place) => {
        if (a === "scroll") return driver.scroll(s.dy);
        tapPointer();
        return driver.click(
          place,
          a === "right_click" ? "right" : "left",
          a === "double_click" ? 2 : 1,
        );
      };
      if (p && pointerInput) {
        await pointer.borrow(at, check, send);
        arrived = true;
      } else {
        await pointer.free(check);
        // Hovering only works while the real pointer stays there.
        if (pointerInput) await send(pointer.toScreen(at));
        else await driver.move(pointer.toScreen(at));
      }
    } else if (p) {
      const start = last;
      const frames = config.slow ? 16 : 1;
      for (let i = 1; i <= frames; i++) {
        await check();
        last = {
          x: Math.round(start.x + ((p.x - start.x) * i) / frames),
          y: Math.round(start.y + ((p.y - start.y) * i) / frames),
        };
        await driver.move(compositor ? last : screen.dipToScreenPoint(last));
        if (frames > 1) await delay(12);
      }
      if (a.includes("click")) await delay(15);
      if (a.includes("click")) await check();
    }
    if (!ownPointer && pointerInput) {
      if (visibility.park(last)) {
        await delay(35);
        await check();
      }
      if (a.includes("click")) {
        if (!localOnly) {
          await guard.recheck(before, s);
          await check();
        }
        await driver.click(
          last,
          a === "right_click" ? "right" : "left",
          a === "double_click" ? 2 : 1,
        );
      }
      if (a === "scroll") {
        await check();
        await driver.scroll(s.dy);
      }
    }
    if (a === "press") {
      await checkKeys();
      // Otherwise our global stop shortcut intercepts Escape before it
      // reaches the active app (e.g. leaving a text box in Excalidraw).
      const sendEscape =
        s.text.trim().toLowerCase() === "escape" &&
        globalShortcut.isRegistered("Escape");
      if (sendEscape) globalShortcut.unregister("Escape");
      try {
        await driver.press(s.text, signal);
      } finally {
        // The key takes a moment to reach the app. Put the stop shortcut
        // back after that, or it takes this Escape for the person's own.
        if (sendEscape)
          setTimeout(() => token === epoch && busy && watchEscape(), 350);
      }
    }
    if (a === "type" && driver.gnome && !(await driver.typable(s.text)))
      // Terminals paste from the selection, other apps from the clipboard.
      await paste(s.text, {
        places: [clipboard, clipboard.selection],
        ClipboardItem,
        signal,
        beforeSend: async () => {
          await delay(60);
          await checkKeys();
        },
        send: async () => {
          await driver.paste();
          await delay(250);
        },
      });
    else if (a === "type" && process.platform === "win32")
      await typeWindowsText(
        s.text,
        driver,
        check,
        (ms) => {
          if (!localOnly && token === epoch) live?.typingPause?.(ms);
          return delay(ms);
        },
        target,
      );
    else if (a === "type") {
      for (const chunk of linux && !driver.gnome
        ? [s.text]
        : s.text.match(/.{1,60}/gsu)) {
        await checkKeys();
        await driver.type(chunk, signal);
        progress.started = true;
        await delay(12);
      }
    }
    if (a === "type") guard.wrote(s.text);
    if (!localOnly) await delay(config.slow ? 250 : 55);
    await verify();
    if (guard.unverified) break;
  }
  return result;
}
// Each request starts in the window the person is in, or in the app they
// named. Opensky then works there without their mouse or keyboard. Saved
// workflows and numbered controls were made for the whole screen.
function beginRequest(text, here = false) {
  handBack();
  bgMode = false;
  guard.moved();
  const whole =
    here ||
    !mac ||
    !!quickStep(text, config.language) ||
    !bg ||
    config.background === false ||
    isWorkflow(text) ||
    numbers.active ||
    numberCommand(text, numbers.active, config.language) !== undefined;
  bgStart = whole
    ? null
    : (async () => {
        if (!(await bg.ready())) return;
        // Opensky draws its own pointer, so the driver's stays off.
        bg.cursor(false);
        bgMode = !!(await bg.begin(text));
        if (bgMode && screenOnly.has(bg.target.bundle))
          await bg.switchTo("screen");
      })().catch(() => {
        bgMode = false;
      });
}
// A window that closed leaves the whole screen to work on.
async function windowFrame() {
  try {
    return await bg.frame();
  } catch (e) {
    if (e?.message !== CLOSED) bgMode = false;
    if (e?.message === CLOSED) await bg.switchTo("screen").catch(() => {});
    guard.moved();
    return media("frame");
  }
}
// Tells the AI where it is. App names always. Window titles can hold private
// text, so they follow the same choice as button names.
async function viewHint() {
  if (!bg || !bgMode) return "";
  const titles = config.shareControls === true;
  const others = await bg.others().catch(() => []);
  const list = [
    ...new Set(
      others.map(({ app, title }) =>
        titles && title ? app + " (" + title + ")" : app,
      ),
    ),
  ].slice(0, 10);
  const note = bg.pendingNote || "";
  bg.pendingNote = "";
  if (!inWindow())
    return (
      "This is the whole screen. Clicks here use the real pointer. Use switch with an app name to work inside one window again." +
      (list.length ? " Windows: " + list.join(", ") + "." : "")
    );
  const { app, title } = bg.target;
  return [
    note,
    "This picture is only the " +
      app +
      " window" +
      (titles && title ? " “" + title.slice(0, 60) + "”" : "") +
      ". Positions 0 to 1000 are inside this window. You work in it in the background, so the person keeps their mouse, keyboard and the app in front.",
    list.length
      ? "Other windows: " +
        list.join(", ") +
        ". Use switch with one of these names to work there."
      : "",
    'Use switch "screen" only for the menu bar, the Dock or dragging between windows.',
  ]
    .filter(Boolean)
    .join(" ");
}
const carryWords =
  /^(?:carry on|continue|keep going|go ahead|go on|resume|yes|yes please|yeah|do it)$/;
let carryOffered = false;
// The model ChatGPT picked when nobody chose one.
let chosen = "";
function configured() {
  return Boolean(config.provider || availableKey(config, providerEnv));
}
function connect() {
  if (waylandOnly) throw Error(tr(localOnlyMessage));
  if (!configured())
    throw Error(
      tr(
        "Choose a connection in Settings and save before sharing your screen.",
      ),
    );
  clearTimeout(idleTimer);
  if (live) return live;
  const mode = provider();
  const key = apiKey();
  if (slots[mode] && mode !== "custom" && !key)
    throw Error("Check your " + serviceName(mode) + " API key.");
  const Client = {
    chatgpt: Subscription,
    openai: OpenAI,
    google: Google,
    api: Live,
    gemini: Gemini,
    routerlive: Gemini,
    here: LocalVision,
    ollama: LocalVision,
    studio: LocalVision,
    minicpm: MiniCPM,
    openrouter: config.routerAudio ? OpenRouter : OpenRouterText,
    trustedrouter: TrustedRouter,
    vercel: Vercel,
    deepseek: DeepSeek,
    custom: CustomGateway,
  }[mode];
  let settled;
  function prepare() {
    handBack();
    if (reviewing()) return;
    if (!mac && words && !words.isDestroyed()) words.hide();
    // On a Mac the button stays where it is and is left out of the picture.
    if (mac ? shield(true) : visibility.park()) {
      presence?.setToolTip(voice ? listeningTip() : tr("Opensky · Working"));
      settled = delay(55);
    }
  }
  return (live = new Client(key, {
    prepare,
    tr: trace,
    provider: mode,
    model: modelSettings(config, providerEnv)[mode],
    ...(mode === "custom" ? { baseUrl: config.customBaseUrl } : {}),
    ...(mode === "here" ? { server: () => onDevice.start() } : {}),
    speed: config.speed,
    selected: (model) => {
      chosen = model;
      refreshSettings();
    },
    audioEnabled: !!config.routerAudio,
    localVoice: mode === "chatgpt" && !!config.localVoice,
    language: languageCode(config.language),
    preferences: [languageInstructions(config.language), config.preferences]
      .filter(Boolean)
      .join("\n"),
    cancel,
    shortcuts,
    workflow: (text) => {
      // “Carry on” answers the pause that is on screen.
      if (carryOffered && request && carryWords.test(spoken(text)))
        return delay(0).then(() => (carry("carry"), ""));
      request = text;
      acted = false;
      lookedAgain = 0;
      beginRequest(text);
      return isWorkflow(text) ? runWorkflow(text, true) : undefined;
    },
    observe: async (frame, share = true) => {
      const names = await guard.observe(
        frame,
        share && config.shareControls === true,
      );
      return [names, frame && (await viewHint())].filter(Boolean).join("\n");
    },
    point: async (text) => {
      await bgStart;
      return guard.point(text, config.language);
    },
    partial: (text) => say({ kind: "you", text }),
    numbers: (text) => {
      const command = numberCommand(text, numbers.active, config.language);
      if (command !== undefined) return navigate(command);
      numbers.clear();
    },
    act: (steps, localOnly) =>
      actForModel(steps, !!localOnly && !steps.some((s) => needsReview(s))),
    // After doing something, a few words are enough. An answer stays open.
    done: (message) =>
      message.startsWith("Paused · ")
        ? stop(message)
        : // A video or someone else in the room. Keep listening, say nothing.
          Live.overheard(message)
          ? finish("", "quiet")
          : finish(
              tr(message),
              acted && message.length <= 48 && !/[\n?]/.test(message)
                ? "done"
                : "reply",
            ),
    // A cough or a keyboard isn't a request. Keep listening, say nothing.
    missed: () => finish("", "quiet"),
    preview: () => visibility?.restore(),
    error: stop,
    status: (text) => {
      // Hearing a voice isn't work yet. Esc stays with the person's apps.
      if (text === "Listening…") return progress(text);
      busy = true;
      ui("busy", true);
      // Until a sound turns out to be words, Esc stays with their apps too.
      if (text !== "Transcribing locally…") watchEscape();
      progress(text);
    },
    // Words that follow a short pause belong to the same request, as long
    // as nothing was done about it yet.
    untouched: () => !acted,
    frame: async (background = false) => {
      const token = epoch;
      await bgStart;
      if (token !== epoch) return "";
      // A picture of one window has nothing of Opensky in it.
      if (inWindow()) shield(false);
      // Keep the sharing indicator and Stop button visible between commands.
      else if (background !== true) prepare();
      await settled;
      if (token !== epoch || reviewing()) return "";
      const count = reviewCount();
      const frame =
        (background !== true && guard.takeFrame()) ||
        (inWindow() ? await windowFrame() : await media("frame"));
      return token === epoch && count === reviewCount() && !reviewing()
        ? frame
        : "";
    },
    arm,
  }));
}
ipcMain.handle("settings", settings);
const links = {
  openai: "https://platform.openai.com/api-keys",
  google: "https://aistudio.google.com/apikey",
  openrouter: "https://openrouter.ai/settings/keys",
  vercel:
    "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
  deepseek: "https://platform.deepseek.com/api_keys",
  trustedrouter: "https://trustedrouter.com/console/api-keys",
  voiceGuide: "https://github.com/saadkamal/opensky/blob/main/docs/linux.md",
};
handle("getKey", (id) => {
  if (Object.hasOwn(links, id)) return shell.openExternal(links[id]);
});
ipcMain.on("resize", (event, width, height) => {
  if (
    !bar ||
    bar.isDestroyed() ||
    event.sender !== bar.webContents ||
    !Number.isFinite(width) ||
    !Number.isFinite(height)
  )
    return;
  position({ width, height });
});
ipcMain.on("stop", (event, reason) => {
  if (setup?.trial) return setup.failedTrial();
  if (event.sender === bar?.webContents && reason === "microphone")
    return stop("Voice stopped. Check your microphone and try again.");
  // The button says Stop while Opensky works and while it listens.
  if (event.sender === bar?.webContents && busy) return halt();
  stop();
});
ipcMain.on("quit", (event) => {
  if (event.sender === bar?.webContents) app.quit();
});
ipcMain.on("hide", (event) => {
  if (event.sender !== bar?.webContents) return;
  stop();
  if (!bar.isDestroyed()) bar.hide();
});
// Settings is the only place that needs the keyboard. The button itself never
// takes it, so a click on it can't interrupt what the person is typing.
ipcMain.on("keys", (event, on) => {
  if (event.sender !== bar?.webContents || bar.isDestroyed()) return;
  holding = on === true;
  if (on === true) {
    clearTimeout(restTimer);
    bar.setFocusable(true);
    bar.show();
    bar.focus();
    return;
  }
  const had = holdsKeyboard();
  bar.blur();
  bar.setFocusable(false);
  if (had) refocus(previous);
  restPill();
});
// The words on screen report their size, and whether a click may reach them.
const fromWords = (event) =>
  !!words && !words.isDestroyed() && event.sender === words.webContents;
ipcMain.on("words:size", (event, width, height) => {
  if (!fromWords(event)) return;
  wordsBox = {
    width: Number.isFinite(width) ? Math.max(0, width) : 0,
    height: Number.isFinite(height) ? Math.max(0, height) : 0,
  };
  placeWords();
});
ipcMain.on("words:hold", (event, on) => {
  if (fromWords(event))
    words.setIgnoreMouseEvents(on !== true, { forward: true });
});
ipcMain.on("words:dismiss", (event) => {
  if (fromWords(event)) say({ kind: "clear" });
});
ipcMain.on("words:link", (event, address) => {
  if (!fromWords(event)) return;
  const url = URL.parse(String(address));
  if (url?.protocol === "https:" && !url.username && !url.password)
    shell.openExternal(url.href);
});
ipcMain.on("audio", (_, bytes) => {
  if (setup?.trial) return setup.audio(bytes);
  if (!voice) return;
  // While a question is open, nothing said reaches the AI.
  if (reviewing()) answer?.audio(bytes);
  else live?.audio(bytes);
});
ipcMain.handle("voice", async (event) => {
  if (event.sender !== bar?.webContents) return;
  // Trying the voice in setup uses the same microphone, and nothing else.
  if (setup?.trial) {
    if (mac) {
      const { trial } = setup;
      const allowed = await requestMicrophone(systemPreferences, null).then(
        () => true,
        () => false,
      );
      if (setup.trial !== trial) return;
      if (!allowed) return setup.failedTrial("microphone");
    }
    return { capture: false, rate: 16000 };
  }
  const requested = epoch;
  try {
    return await startListening(requested);
  } catch (error) {
    if (requested === epoch) stop(error.message);
  }
});
async function startListening(requested) {
  if (waylandOnly) throw Error(localOnlyMessage);
  if (config.voice === false) return;
  if (!configured()) {
    setup.open("ai");
    return;
  }
  if (!hearsDirectly() && !whisperLanguage(config.language))
    throw Error(
      "Opensky can’t turn this language into text on this computer yet. Choose another language.",
    );
  if (mac) await requestMicrophone(systemPreferences, null);
  if (requested !== epoch) return;
  // After a pause the request is kept, so “carry on” has something to do.
  if (!carryOffered) request = "";
  const client = connect();
  if (requested !== epoch) return;
  if (!client.speech?.recognize) numbers.clear();
  if (client.voiceReady) {
    watchEscape();
    busy = true;
    ui("busy", true);
    status(
      hearsDirectly()
        ? tr("Connecting to {service}", { service: serviceName(provider()) })
        : tr("Starting voice…"),
    );
    try {
      await client.voiceReady();
    } catch (error) {
      if (requested !== epoch) return;
      stop();
      if (!(error instanceof WhisperUnavailable)) throw error;
      end("notice", {
        title: tr("Voice couldn’t start"),
        text: tr(error.text, { url: endpoint("whisper") }),
        left: { label: tr("Stop"), act: "dismiss" },
        right: { label: tr("Try again"), act: "listen" },
      });
      return;
    }
    busy = false;
  }
  if (requested !== epoch) return;
  const target = previous;
  let forced = false;
  try {
    forced = await release();
  } catch (e) {
    // Stop closes the GNOME session that release() was waiting for.
    if (requested === epoch) throw e;
  }
  if (requested !== epoch) return;
  // Windows wouldn't let go of the bar at first. Make sure that the window
  // people came from has the keyboard. A later refocus still interrupts.
  if (forced && (!target || bar.isFocused() || driver.active() !== target)) {
    stop("Paused · Click the window you want to use, then try again.");
    return;
  }
  voice = true;
  clearTimeout(restTimer);
  ui("busy", false);
  presence?.setToolTip(listeningTip());
  // Esc isn't taken while Opensky only listens. People leave it listening all
  // day, and their apps need that key.
  if (!busy) globalShortcut.unregister("Escape");
  // The driver starts now, so the first request doesn't wait for it.
  if (mac && bg && config.background !== false) bg.ready().catch(() => {});
  // In a window there's no need to keep a picture of the whole screen
  // running. It starts the first time the whole screen is asked for.
  const windows = mac && !!bg && config.background !== false;
  return {
    capture: !compositor && !(windows && bg.cua.available()),
    rate: client.rate || 24000,
  };
}
// Prepare the local CLI during typing. No microphone, frames or prompt are sent.
ipcMain.on("warm", () => {
  if (
    waylandOnly ||
    !configured() ||
    provider() !== "chatgpt" ||
    live ||
    busy ||
    voice
  )
    return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch {
    // Reported when they send the request.
  }
});
function runWorkflow(input, voice, failed) {
  shortcuts.reset();
  numbers.clear();
  return workflow(input, {
    directory: app.getPath("userData"),
    voice,
    guard,
    run: (steps, resolveStep) => {
      // The bar can retain focus on Windows when no other window is open.
      // Pure labels use the same validated path as a direct overlay command.
      // Even one non-label step requires takeover checks from the start.
      if (steps.every((step) => step.action === "label")) return act(steps);
      return runBatch(steps, false, resolveStep);
    },
  }).catch((error) => {
    failed?.();
    return error.message;
  });
}
// Only direct bar submissions can run these commands. Never fall through
// to model requests, numbered controls or the normal desktop driver.
async function waylandCommand(event, input) {
  if (!bar?.isFocused() || event.sender !== bar.webContents) return;
  const step = shortcuts.match(input, config.language);
  if (!["scroll", "copy_region", "open", "label"].includes(step?.action))
    return end("note", tr(localOnlyMessage));
  cancel();
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    validate([step]);
    if (step.action === "open" || step.action === "label") {
      bar.hide();
      if (step.action === "open") await openProgram(step.text);
      else mark(step);
    } else {
      if (previous?.error) throw previous.error;
      if (!previous) throw Error("Focus a window before opening Opensky.");
      await wayland.send(step, previous, guard.signal, () => {
        if (!bar.isFocused() || !previous)
          throw Error("Paused · The target changed. Ask again.");
        bar.hide();
      });
    }
    if (token !== epoch) return;
    shortcuts.completed(step);
    finish(tr(step.action === "copy_region" ? "Screenshot copied" : "Done"));
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
async function waitInputRelease(token) {
  const origin = screen.getCursorScreenPoint();
  const window = driver.active?.();
  await driver.waitForEnterRelease({
    signal: guard.signal,
    interrupted: () =>
      token !== epoch ||
      bar?.isDestroyed() ||
      bar?.isFocused() ||
      !window ||
      driver.active?.() !== window ||
      tookMouse(origin, screen.getCursorScreenPoint()),
  });
}
// A request in words, from another program on this computer:
// Opensky --ask "open the calculator". It runs exactly like a spoken one, with
// the same questions before anything that matters. Off until turned on.
async function ask(input) {
  if (typeof input !== "string" || !input.trim()) return;
  const text = input.trim().slice(0, 2000);
  // The local-only mode on Wayland takes its few commands this way too.
  if (waylandOnly) {
    await show();
    return waylandCommand({ sender: bar.webContents }, text);
  }
  if (!config.onboarded || config.agentRequests !== true) return;
  if (!bar.isVisible()) bar.showInactive();
  say({ kind: "you", text });
  return command(text);
}
function command(input) {
  request = input;
  return run(input);
}
function asked(argv) {
  const joined = argv.find((arg) => arg.startsWith("--ask="));
  if (joined) return joined.slice(6);
  const at = argv.indexOf("--ask");
  const next = at >= 0 ? argv[at + 1] : "";
  return typeof next === "string" && !next.startsWith("--") ? next : "";
}
function carry(act) {
  // A live conversation has no words to repeat.
  if (!request) return ui("listen");
  const local =
    shortcuts.match(request, config.language) || isWorkflow(request);
  run(
    act === "retry" || local
      ? request
      : "Carry on with this request. Part of it may already be done, so look at the screen first: " +
          request,
  );
}
// Buttons in the bar only name a step. They never carry a request or approve.
let confirmUpdate;
ipcMain.on("next", (event, act) => {
  if (event.sender !== bar?.webContents || typeof act !== "string") return;
  const answer = confirmUpdate;
  confirmUpdate = null;
  answer?.(act === "update");
  if (waylandOnly) return;
  if (act === "asks:seen") return write({ ...config, asksLess: true });
  if (act === "daily:on") {
    // The message is on screen, so checks can start. Seeing an old one must
    // not undo a choice made in Settings since.
    if (typeof config.automaticUpdates !== "boolean")
      change("automaticUpdates", true);
    return;
  }
  if (act === "daily:off") return void change("automaticUpdates", false);
  if (act === "update:later") return updates.later();
  if (act === "update:page") return updates.page();
  if (act === "update:restart") return updates.restart();
  if (act.startsWith("setup:")) return setup.open(act.slice(6));
  noticeOpen = carryOffered = false;
  if (act === "listen") return ui("listen");
  if (act !== "retry" && act !== "carry") return void restPill();
  carry(act);
});
async function run(input) {
  acted = false;
  const command = numberCommand(input, numbers.active, config.language);
  if (command === undefined) numbers.clear();
  const step =
    command === undefined
      ? shortcuts.match(input, config.language)
      : { action: "numbers", command };
  const target = !step && pointTarget(input, config.language);
  const saved = isWorkflow(input);
  // File operations stay local on GNOME. Replay still requests sharing.
  const localWorkflow = driver.gnome && saved && managesWorkflows(input);
  if (!saved && !step && !configured() && !target) {
    setup.open("ai");
    return;
  }
  if (live) live.interrupt();
  else cancel();
  watchEscape();
  clearTimeout(idleTimer);
  clearTimeout(restTimer);
  beginRequest(input, !!(saved || step));
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    // Only grant a release window to Enter already held at submission.
    // A button submit or a later keypress must use the normal input guard.
    const enterHeld = driver.enterHeld?.();
    // Wayland has no local control map. Don't open GNOME's screen-sharing
    // dialog just to report that a number command has no matching control.
    if (!localWorkflow && (command === undefined || !compositor))
      await release();
    if (token !== epoch) return;
    if (enterHeld) {
      await waitInputRelease(token);
      if (token !== epoch) return;
    }

    if (saved) {
      await delay(35);
      if (token !== epoch) return;
      const { signal } = guard;
      let kind = "done";
      const result = await runWorkflow(input, false, () => (kind = "reply"));
      if (token !== epoch || signal.aborted) return;
      // Taking over pauses a workflow like any other request.
      if (result.startsWith("Paused · ")) stop(result);
      else finish(tr(result), kind);
    } else if (step) {
      if (!["label", "open", "record"].includes(step.action)) await delay(35);
      if (token !== epoch) return;
      const result =
        step.action === "numbers"
          ? await navigate(step.command)
          : await act([step], true);
      if (token === epoch) {
        shortcuts.completed(step);
        const done = tr("Done");
        // Advice about the numbers isn't a success. It goes in the bar.
        const note = step.action === "numbers" && result && result !== done;
        finish(result || done, note ? "note" : "done");
      }
    } else {
      if (target) {
        arm();
        status(tr("Looking at your screen"));
        await bgStart;
      }
      if (await guard.point(input, config.language)) {
        if (token === epoch) finish(tr("Marked"));
        return;
      }
      if (token !== epoch) return;
      if (!configured()) {
        finish(tr("Couldn’t find that on your screen."), "reply");
        return;
      }
      const client = connect();
      const request = client.ask(input);
      // Realtime starts its own epoch synchronously inside ask().
      const requestEpoch = epoch;
      await request.catch((e) => {
        if (requestEpoch === epoch) client.fail(e.message);
      });
    }
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
}
function windowFor(file, options) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  win.setAlwaysOnTop(true, "floating");
  everywhere(win);
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"));
  return win;
}
function cleanup() {
  numbers.clear();
  guard.reset();
  epoch++;
  disarm();
  stopActiveWatch?.();
  stopActiveWatch = null;
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearTimeout(clearMarks);
  updates.close();
  driver.close?.();
  closeLabelWorker();
  live?.close();
  live = null;
  auth?.close();
  auth = null;
  whisper?.close();
  onDevice?.close();
  setup?.close();
  bg?.close();
  bg = null;
  if (words && !words.isDestroyed()) words.destroy();
}
if (relaunch) {
  app.relaunch({
    // An AppImage unmounts its own executable when it exits.
    execPath: process.env.APPIMAGE || process.execPath,
    args: [...process.argv.slice(1), "--ozone-platform=x11"],
  });
  app.exit();
} else if (
  !app.requestSingleInstanceLock({ waylandOnly, ask: asked(process.argv) }) ||
  process.argv.includes("--stop")
)
  app.quit();
else
  app.whenReady().then(() => {
    startedAtLogin = login.launchedAtLogin();
    locale = language(app.getPreferredSystemLanguages()[0] || app.getLocale());
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (driver.gnome) {
      const file = path.join(app.getPath("userData"), "gnome-session");
      driver.portal.token = {
        load: () => {
          try {
            return fs.readFileSync(file, "utf8");
          } catch {
            return null;
          }
        },
        save: (token) => fs.writeFileSync(file, token, { mode: 0o600 }),
      };
      // GNOME has its own stop button. Stop listening too, not just sharing.
      driver.portal.ended = (message) => {
        if (busy || voice) stop(message);
      };
    }
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object")
          config = waylandOnly ? { language: saved.language } : askLess(saved);
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    packagedWhisper();
    useConnectorFolder(path.join(app.getPath("userData"), "connector"));
    // Voice works with every model here. Keep the choice of anyone who made one.
    if (whisper) config = { localVoice: true, ...config };
    session.defaultSession.setDisplayMediaRequestHandler((req, callback) => {
      if (waylandOnly || req.frame !== bar.webContents.mainFrame)
        return callback(null);
      sharing.answer(callback);
    });
    // GNOME forgets skipTaskbar when a window hides, then announces that it
    // “is ready” each time it returns. A toolbar never gets that notification.
    const type = driver.gnome ? { type: "toolbar" } : {};
    overlay = windowFor("overlay", {
      focusable: false,
      // A Mac keeps a window below the menu bar unless it may be larger than
      // the screen. Then every mark would sit a menu bar's height too low.
      ...(mac ? { type: "panel", enableLargerThanScreen: true } : type),
      ...primary().bounds,
    });
    overlay.setIgnoreMouseEvents(true);
    if (process.platform === "win32") {
      overlay.setContentProtection(true);
      const needed = !driver.leftOut(overlay.getNativeWindowHandle());
      overlay.setContentProtection(false);
      unseen = new Unseen({ win: overlay, needed, showing: () => pointing });
    }
    words = windowFor("words", {
      focusable: false,
      width: 10,
      height: 10,
      ...(mac ? { type: "panel" } : type),
      webPreferences: {
        preload: path.join(__dirname, "words-preload.js"),
        sandbox: true,
        contextIsolation: true,
        backgroundThrottling: false,
      },
    });
    words.setIgnoreMouseEvents(true, { forward: true });
    toWords = mail(words.webContents);
    say(wordsLook());
    // The button never takes the keyboard, so a click on it leaves the app
    // people are in exactly as it was. Settings asks for the keyboard.
    bar = windowFor("bar", {
      ...compact,
      focusable: waylandOnly,
      acceptFirstMouse: true,
      ...(mac ? { type: "panel" } : type),
    });
    toBar = mail(bar.webContents);
    bar.on("moved", placeWords);
    bar.on("show", placeWords);
    bar.on("hide", placeWords);
    if (mac && !waylandOnly) {
      const support = app.getPath("userData");
      // A socket's address can't be longer than 104 characters.
      const home = path.join(
        support.length < 80 ? support : app.getPath("temp"),
        "cua",
      );
      const frames = path.join(home, "frames");
      fs.mkdirSync(frames, { recursive: true, mode: 0o700 });
      bg = new Background({
        cua: new Cua({
          binary: app.isPackaged
            ? path.join(process.resourcesPath, "cua", "cua-driver")
            : path.join(
                __dirname,
                "../vendor/cua/mac-" + process.arch,
                "cua-driver",
              ),
          home,
          socket: path.join(home, "s.sock"),
        }),
        // With Opensky itself in front, the app the person came from.
        front: () => otherApp() ?? previous,
        own: process.pid,
        tmp: frames,
        crop: (png, rect) =>
          nativeImage.createFromBuffer(png).crop(rect).toPNG(),
      });
    }
    visibility = new Visibility(bar);
    if (waylandOnly)
      bar.on("blur", () => {
        previous = undefined;
      });
    bar.setBounds(layout.place(primary().workArea, null));
    if (process.platform === "win32")
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = driver.active();
      });
    // Remember the last app people used, so a click on Carry on or Allow
    // gives the keyboard back to it and not to an app used long before.
    else if (mac)
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = otherApp() ?? previous;
      });
    if (!waylandOnly) {
      onDevice = new OnDevice({
        programs: packagedPrograms("llama"),
        folder: path.join(app.getPath("userData"), "models"),
        changed: (state) => setup?.send("onDevice", state),
      });
      setup = new Setup({
        permissions: permissionState,
        transcribe: (audio, signal) =>
          transcribe(audio, fetch, signal, languageCode(config.language), tr),
        isScroll: (text) =>
          shortcuts.match(text, config.language)?.action === "scroll",
        stopListening: () => {
          ui("reset");
          bar.hide();
        },
        showBar: show,
        remember,
      });
    }
    // The shortcut is the microphone button: once to listen, again to stop.
    const toggle = () => {
      if (setup?.pressed()) return;
      toggleListening();
    };
    hotkey = new Hotkey(globalShortcut, toggle);
    // GNOME and the Wayland-only mode set their shortcut in the desktop.
    if (!driver.gnome && !waylandOnly)
      hotkey.start(config.shortcut).then((value) => {
        shortcut = value;
        refreshSettings();
        presence.refresh();
      });
    presence = new Presence({
      state: presenceState,
      choose,
      open,
      toggle: toggleListening,
      tr,
    });
    applyPresence();
    if (!waylandOnly) updates.schedule(config.automaticUpdates);
    // macOS activates the app on its first launch. That must not reveal a
    // login start; a later Dock click still opens the bar.
    app.on("activate", (_, visible) => {
      if (setup?.active) return visible ? undefined : setup.returnToWindow();
      if (!startedAtLogin || barReady) open();
    });
    app.on("second-instance", (_, argv, _cwd, data) => {
      if (argv.includes("--stop")) stop();
      else if (data?.ask || asked(argv)) {
        if (Boolean(data?.waylandOnly) === waylandOnly)
          ask(data?.ask || asked(argv));
      } else if (argv.includes("--settings") && !waylandOnly)
        choose("settings");
      else if (
        !argv.includes(LOGIN_FLAG) &&
        Boolean(data?.waylandOnly) === waylandOnly
      )
        open();
    });
    function displayChanged(_event, _display, changed) {
      if (bar.isDestroyed()) return;
      if (
        screenChanged(changed) &&
        (busy || reviewing() || numbers.active || numberedEpoch === epoch)
      )
        stop(tr("Display changed. Ask again."));
      position();
      placeWords();
    }
    screen.on("display-metrics-changed", displayChanged);
    screen.on("display-removed", displayChanged);
    if (waylandOnly) screen.on("display-added", displayChanged);
    // A login launch waits in the tray; the shortcut and tray menu still work.
    bar.once("ready-to-show", () => {
      barReady = true;
      if (!waylandOnly && !config.onboarded)
        return startedAtLogin
          ? undefined
          : setup.open(config.setupStep || "welcome");
      // A login launch stays quiet: the button is there, and nothing listens.
      if (startedAtLogin)
        return config.keepButton !== false
          ? show({ listen: false })
          : undefined;
      if (process.argv.includes("--settings") && !waylandOnly)
        return choose("settings");
      if (asked(process.argv)) return ask(asked(process.argv));
      visibility.showOnReady(open, voice);
    });
    bar.on("closed", () => {
      cleanup();
      app.quit();
    });
  });
app.on("will-quit", () => {
  cleanup();
  globalShortcut.unregisterAll();
});
// Tests send a request in words the way --ask does.
if (typeof module === "object") module.exports = { command };
