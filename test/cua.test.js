const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { PassThrough } = require("node:stream");
const { Cua } = require("../app/cua");

// A fake driver. The daemon makes its socket file. The proxy answers
// JSON-RPC lines through respond(message), which returns the reply or
// undefined for no answer.
function driver(t, respond = () => ({})) {
  const dir = fs.mkdtempSync(join(tmpdir(), "opensky-cua-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const socket = join(dir, "run", "cua.sock");
  const spawned = [],
    sent = [];
  function spawn(binary, args, options) {
    const child = new EventEmitter();
    child.args = args;
    child.env = options.env;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      child.killed = true;
      setImmediate(() => child.emit("exit", null, "SIGTERM"));
    };
    spawned.push(child);
    if (args[0] === "serve") setImmediate(() => fs.writeFileSync(socket, ""));
    if (args[0] === "mcp") {
      let text = "";
      child.stdin.on("data", (chunk) => {
        text += chunk;
        let end;
        while ((end = text.indexOf("\n")) >= 0) {
          const message = JSON.parse(text.slice(0, end));
          text = text.slice(end + 1);
          sent.push(message);
          if (message.id == null) continue;
          if (message.method === "initialize") {
            child.stdout.write(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) +
                "\n",
            );
            continue;
          }
          const reply = respond(message, child);
          if (reply !== undefined)
            child.stdout.write(
              JSON.stringify({ jsonrpc: "2.0", id: message.id, ...reply }) +
                "\n",
            );
        }
      });
    }
    return child;
  }
  const cua = new Cua({
    binary: "/bin/sh",
    home: join(dir, "home"),
    socket,
    spawn,
    session: "Opensky",
  });
  t.after(() => cua.close());
  return { cua, spawned, sent, socket, dir };
}
const ok = (structuredContent) => ({ result: { structuredContent } });

test("starts the daemon and the proxy once, privately and without telemetry", async (t) => {
  const { cua, spawned, socket } = driver(t);
  fs.mkdirSync(join(socket, ".."), { recursive: true });
  fs.writeFileSync(socket, "stale");
  const [a, b] = await Promise.all([cua.start(), cua.start()]);
  assert.equal(a, true);
  assert.equal(b, true);
  assert.equal(await cua.start(), true);
  assert.deepEqual(
    spawned.map((c) => c.args[0]),
    ["serve", "mcp"],
  );
  const [daemon, proxy] = spawned;
  assert.ok(daemon.args.includes("--embedded"));
  assert.ok(daemon.args.includes("--no-permissions-gate"));
  assert.deepEqual(proxy.args, ["mcp", "--socket", socket, "--embedded"]);
  for (const child of spawned) {
    assert.equal(child.env.CUA_DRIVER_RS_TELEMETRY_ENABLED, "false");
    assert.equal(child.env.CUA_TELEMETRY_ENABLED, "false");
    assert.equal(child.env.CUA_DRIVER_RS_UPDATE_CHECK, "false");
    assert.equal(child.env.CUA_DRIVER_KEEP_DISPLAY_AWAKE, "0");
    assert.equal(child.env.CUA_DRIVER_EMBEDDED, "1");
    assert.equal(child.env.CUA_DRIVER_RS_PERMISSIONS_GATE, "0");
    assert.match(child.env.CUA_DRIVER_RS_HOME, /home$/);
  }
});

test("labels every call with the session and returns the structured result", async (t) => {
  const { cua, sent } = driver(t, (m) =>
    ok({ echo: m.params.arguments, tool: m.params.name }),
  );
  const result = await cua.call("list_windows", {
    pid: 4,
    session: "someone-else",
  });
  assert.deepEqual(result, {
    echo: { pid: 4, session: "Opensky" },
    tool: "list_windows",
  });
  await cua.call("get_cursor_position");
  const calls = sent.filter((m) => m.method === "tools/call");
  assert.equal(calls.length, 2);
  assert.ok(calls.every((m) => m.params.arguments.session === "Opensky"));
  assert.ok(
    sent.some((m) => m.method === "notifications/initialized" && m.id == null),
  );
});

test("turns driver errors into errors with a code and detail", async (t) => {
  const { cua } = driver(t, (m) =>
    m.params.name === "click"
      ? {
          result: {
            isError: true,
            content: [{ type: "text", text: "No capture yet." }],
            structuredContent: { code: "screenshot_context_missing" },
          },
        }
      : { error: { code: -32602, message: "Bad arguments" } },
  );
  await assert.rejects(cua.call("click", { x: 1, y: 1 }), (error) => {
    assert.equal(error.code, "screenshot_context_missing");
    assert.equal(error.message, "No capture yet.");
    assert.deepEqual(error.detail, { code: "screenshot_context_missing" });
    return true;
  });
  await assert.rejects(cua.call("nothing"), { code: "-32602" });
});

test("times out and cancels a call without a reply", async (t) => {
  const { cua } = driver(t, () => undefined);
  await assert.rejects(cua.call("slow", {}, { timeout: 30 }), {
    code: "timeout",
  });
  const controller = new AbortController();
  const pending = cua.call("slow", {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 5);
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal(cua.pending.size, 0);
});

test("reads a reply split into pieces, larger than a megabyte", async (t) => {
  const big = "x".repeat(3 * 1024 * 1024);
  const { cua } = driver(t, (m, child) => {
    const line =
      JSON.stringify({
        jsonrpc: "2.0",
        id: m.id,
        result: { structuredContent: { big } },
      }) + "\n";
    for (let i = 0; i < line.length; i += 65536)
      child.stdout.write(line.slice(i, i + 65536));
    return undefined;
  });
  const result = await cua.call("get_window_state");
  assert.equal(result.big.length, big.length);
});

test("a driver that dies fails every waiting call, and the next start respawns", async (t) => {
  const { cua, spawned } = driver(t, () => undefined);
  assert.equal(await cua.start(), true);
  const waiting = [cua.call("a"), cua.call("b")];
  await new Promise((resolve) => setImmediate(resolve));
  spawned[1].emit("exit", 1, null);
  for (const call of waiting) await assert.rejects(call, { code: "closed" });
  assert.equal(cua.running, false);
  assert.ok(spawned[0].killed, "the daemon goes down with the proxy");
  // At most one restart every 5 seconds.
  assert.equal(await cua.start(), false);
  cua.lastStart = -Infinity;
  assert.equal(await cua.start(), true);
  assert.deepEqual(
    spawned.map((c) => c.args[0]),
    ["serve", "mcp", "serve", "mcp"],
  );
});

test("start resolves false when the driver can't start, and never throws", async (t) => {
  const { cua } = driver(t);
  cua.spawnChild = () => {
    throw Error("ENOENT");
  };
  assert.equal(await cua.start(), false);
  await assert.rejects(cua.call("x"), { code: "closed" });
});

test("close ends the session, stops both children and removes the socket", async (t) => {
  const { cua, spawned, sent, socket } = driver(t);
  await cua.start();
  assert.ok(fs.existsSync(socket));
  cua.close();
  cua.close();
  assert.ok(spawned.every((c) => c.killed));
  assert.equal(fs.existsSync(socket), false);
  const end = sent.filter((m) => m.params?.name === "end_session");
  assert.equal(end.length, 1);
  assert.equal(end[0].params.arguments.session, "Opensky");
});

test("available checks for a runnable file", (t) => {
  const { cua, dir } = driver(t);
  assert.equal(cua.available(), true);
  cua.binary = join(dir, "missing");
  assert.equal(cua.available(), false);
  const plain = join(dir, "plain");
  fs.writeFileSync(plain, "");
  cua.binary = plain;
  assert.equal(cua.available(), false);
});
