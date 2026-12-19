// Render only the isolated Opensky windows. Never capture the user's desktop.
const { app, BrowserWindow, shell, systemPreferences } = require("electron");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-gallery-"));
app.setPath("userData", dir);
app.setVersion(require("../package.json").version);
app.getPreferredSystemLanguages = () => ["en-US"];
for (const name of [
  "OPENAI_API_KEY",
  "AI_GATEWAY_API_KEY",
  "OPENSKY_CUSTOM_API_KEY",
  "OPENSKY_CUSTOM_BASE_URL",
  "OPENROUTER_API_KEY",
  "DEEPSEEK_API_KEY",
  "TRUSTEDROUTER_API_KEY",
  "GEMINI_API_KEY",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "OPENSKY_MODEL",
])
  delete process.env[name];
const output =
  process.argv[2] || path.resolve(__dirname, "../docs/screenshots");
fs.mkdirSync(output, { recursive: true });
// Deterministic sample provider metadata. No real key, login, prompt or audio.
require("../app/codex").Server = class {
  async account() {
    return true;
  }
  async request() {
    return {
      data: [
        {
          model: "gpt-6.3-astra",
          serviceTiers: [{ id: "priority", name: "Fast" }],
          inputModalities: ["image", "audio"],
          isDefault: true,
        },
        {
          model: "gpt-6.1-terra",
          serviceTiers: [],
          inputModalities: ["image"],
        },
      ],
    };
  }
  close() {}
};
require("../app/login").Login.prototype.status = () => ({
  available: true,
  enabled: false,
  error: "",
});
// Every permission looks granted. Nothing asks the system or opens a page.
shell.openExternal = async () => {};
if (process.platform === "darwin") {
  systemPreferences.getMediaAccessStatus = () => "granted";
  systemPreferences.isTrustedAccessibilityClient = () => true;
}
fs.writeFileSync(
  path.join(dir, "preferences.json"),
  JSON.stringify({
    onboarded: true,
    provider: "chatgpt",
    models: { chatgpt: "gpt-6.1-terra" },
    model: "gpt-6.1-terra",
    reviewMode: "matters",
    localVoice: true,
  }),
);
require("../app/main");
app
  .whenReady()
  .then(async () => {
    await wait(950);
    const find = (name) =>
      BrowserWindow.getAllWindows().find((w) =>
        w.webContents.getURL().endsWith(`/${name}.html`),
      );
    async function shot(name, page, code) {
      const win = find(page);
      await win.webContents.executeJavaScript(code + ";0", true);
      await wait(1600);
      // Two pixels a point from any display, so the pictures are as sharp
      // from an ordinary monitor as from a Retina one.
      const tools = win.webContents.debugger;
      if (!tools.isAttached()) tools.attach("1.3");
      const [width, height] = win.getContentSize();
      await tools.sendCommand("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: false,
      });
      await tools.sendCommand("Emulation.setDefaultBackgroundColorOverride", {
        color: { r: 0, g: 0, b: 0, a: 0 },
      });
      await wait(150);
      const { data } = await tools.sendCommand("Page.captureScreenshot", {
        format: "png",
      });
      await tools.sendCommand("Emulation.clearDeviceMetricsOverride");
      const png = Buffer.from(data, "base64");
      if (png.length < 500) throw Error("Empty capture: " + name);
      fs.writeFileSync(path.join(output, name + ".png"), png);
      console.log(name, { width: width * 2, height: height * 2 });
    }
    await shot("bar", "bar", 'show("idle")');
    await shot("bar-working", "bar", 'show("working", "Reading your budget")');
    // The words window, as it looks once a reply has finished typing. Its
    // page is sized by the main process, so wait for that before the picture.
    const typed = (kind, text) =>
      find("words").webContents.send("words", { kind, text, final: true });
    typed(
      "reply",
      "You’re **$205 over** this month. Nearly all of it is groceries and eating out.",
    );
    await wait(2600);
    await shot("words-reply", "words", "0");
    typed("clear");
    // Settings opens under a pill that is at rest.
    await find("bar").webContents.executeJavaScript('show("idle");0', true);
    for (const page of [
      "main",
      "ai",
      "voice",
      "onscreen",
      "ask",
      "access",
      "more",
    ])
      await shot("settings-" + page, "bar", `openSettings("${page}")`);
    await find("bar").webContents.executeJavaScript(
      'closeSettings();sky.invoke("openSetup","welcome");0',
    );
    await wait(1200);
    for (const step of ["welcome", "ai", "key", "access", "shortcut", "ready"])
      await shot("setup-" + step, "setup", `go("${step}")`);
    app.exit();
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
