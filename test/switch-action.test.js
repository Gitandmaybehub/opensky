const test = require("node:test");
const assert = require("node:assert/strict");
const { validate, local, macApps, programs, tool } = require("../app/commands");

test("switch names a window, the screen, or back", () => {
  for (const text of ["Notes", "screen", "back", "Shopping list"])
    assert.doesNotThrow(() => validate([{ action: "switch", text }]));
  for (const text of ["", undefined, 42, "x".repeat(121)])
    assert.throws(
      () => validate([{ action: "switch", text }]),
      /Invalid text/,
      String(text),
    );
  assert.doesNotThrow(() =>
    validate([{ action: "switch", text: "x".repeat(120) }]),
  );
  const action = tool.parameters.properties.steps.items.properties.action;
  assert.ok(action.enum.includes("switch"));
});

test("open accepts the browser by any of its usual names", () => {
  for (const text of ["browser", "Browser", "safari", "Safari.app"])
    assert.doesNotThrow(() => validate([{ action: "open", text }]), text);
  assert.throws(
    () => validate([{ action: "open", text: "rm -rf" }]),
    /Unsupported app/,
  );
});

test("“open Maps” and other Mac apps work on a Mac only", () => {
  assert.deepEqual(local("open maps", "en", "darwin"), {
    action: "open",
    text: "maps",
  });
  assert.deepEqual(local("Open WhatsApp.", "en", "darwin"), {
    action: "open",
    text: "whatsapp",
  });
  assert.deepEqual(local("open apple maps", "en", "darwin"), {
    action: "open",
    text: "maps",
  });
  assert.deepEqual(local("open imessage", "en", "darwin"), {
    action: "open",
    text: "messages",
  });
  // A folder named like an app is not opened as one.
  assert.equal(local("open the maps folder", "en", "darwin"), undefined);
  for (const platform of ["win32", "linux"])
    assert.equal(local("open maps", "en", platform), undefined, platform);
  // The list holds names that macOS can open, and none hides a program
  // that already exists.
  for (const [name, app] of Object.entries(macApps)) {
    assert.equal(name, name.toLowerCase());
    assert.equal(typeof app, "string");
    assert.ok(app.length > 0);
    assert.equal(Object.hasOwn(programs, name), false, name);
  }
});

test(
  "a Mac app the model asks for passes the check on a Mac",
  { skip: process.platform !== "darwin" },
  () => {
    for (const text of ["maps", "Messages", "Microsoft PowerPoint", "zoom"])
      assert.doesNotThrow(() => validate([{ action: "open", text }]), text);
  },
);
