// Starts CUA Driver (trycua/cua, MIT) as a private child of Opensky and talks
// to it over its stdio MCP proxy. Embedded mode: the driver uses Opensky's own
// Accessibility and Screen Recording permissions and never asks for its own.
// Arguments and results can hold screen content, so nothing here is logged.
const childProcess = require("node:child_process");
const fs = require("node:fs");
const { dirname, join } = require("node:path");

const RESTART_MS = 5000;
const READY_MS = 4000;

function failure(message, code, detail = {}) {
  const error = Error(message);
  error.code = code;
  error.detail = detail;
  return error;
}

class Cua {
  constructor({
    binary,
    home,
    socket,
    spawn = childProcess.spawn,
    session = "opensky",
    exists = (file) => fs.existsSync(file),
  }) {
    this.binary = binary;
    this.home = home;
    this.socket = socket;
    this.spawnChild = spawn;
    this.session = session;
    this.exists = exists;
    this.pending = new Map();
    this.nextId = 1;
    this.lastStart = -Infinity;
    this.closed = false;
  }

  available() {
    try {
      fs.accessSync(this.binary, fs.constants.X_OK);
      return fs.statSync(this.binary).isFile();
    } catch {
      return false;
    }
  }

  get running() {
    return Boolean(this.proxy && this.ready);
  }

  env() {
    const home = this.home;
    return {
      ...process.env,
      CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
      CUA_TELEMETRY_ENABLED: "false",
      CUA_DRIVER_RS_UPDATE_CHECK: "false",
      // The display sleeps when the person's own settings say so.
      CUA_DRIVER_KEEP_DISPLAY_AWAKE: "0",
      CUA_DRIVER_RS_PERMISSIONS_GATE: "0",
      CUA_DRIVER_RS_PERMISSIONS_PANEL: "0",
      CUA_DRIVER_EMBEDDED: "1",
      CUA_DRIVER_RS_HOME: home,
      CUA_DRIVER_TELEMETRY_HOME: home,
    };
  }

  // Resolves true when the driver answers, false when it can't start.
  start() {
    if (this.running) return Promise.resolve(true);
    if (this.starting) return this.starting;
    const now = performance.now();
    if (now - this.lastStart < RESTART_MS) return Promise.resolve(false);
    this.lastStart = now;
    this.closed = false;
    this.starting = this.launch()
      .catch(() => {
        this.stop();
        return false;
      })
      .finally(() => (this.starting = null));
    return this.starting;
  }

  async launch() {
    if (!this.binary || !this.socket || !this.home) return false;
    fs.mkdirSync(this.home, { recursive: true });
    fs.mkdirSync(dirname(this.socket), { recursive: true });
    // A socket left by a crash would make the proxy talk to nothing.
    fs.rmSync(this.socket, { force: true });
    const options = { env: this.env(), stdio: ["pipe", "ignore", "ignore"] };
    // The daemon reads nothing, but it exits when this pipe closes, so a
    // crashed Opensky never leaves it running.
    const daemon = this.spawnChild(
      this.binary,
      [
        "serve",
        "--socket",
        this.socket,
        "--embedded",
        "--no-permissions-gate",
        "--pid-file",
        join(this.home, "cua-driver.pid"),
      ],
      options,
    );
    this.daemon = daemon;
    daemon.on("error", () => this.died(daemon));
    daemon.once("exit", () => this.died(daemon));
    const until = performance.now() + READY_MS;
    while (!this.exists(this.socket)) {
      if (this.daemon !== daemon || performance.now() > until) return false;
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    const proxy = this.spawnChild(
      this.binary,
      ["mcp", "--socket", this.socket, "--embedded"],
      { env: this.env(), stdio: ["pipe", "pipe", "ignore"] },
    );
    this.proxy = proxy;
    this.buffer = [];
    proxy.on("error", () => this.died(proxy));
    proxy.once("exit", () => this.died(proxy));
    proxy.stdin.on("error", () => this.died(proxy));
    proxy.stdout.on("data", (chunk) => this.receive(chunk));
    if (!this.exitHook) {
      this.exitHook = () => this.close();
      process.once("exit", this.exitHook);
    }
    await this.request(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "opensky", version: "1" },
      },
      READY_MS,
    );
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.ready = true;
    return true;
  }

  receive(chunk) {
    // Screenshots can make one line several megabytes. Join pieces once.
    let text = chunk.toString("utf8");
    let end;
    while ((end = text.indexOf("\n")) >= 0) {
      this.buffer.push(text.slice(0, end));
      const line = this.buffer.join("");
      this.buffer = [];
      text = text.slice(end + 1);
      this.message(line);
    }
    if (text) this.buffer.push(text);
  }

  message(line) {
    if (!line.trim()) return;
    let data;
    try {
      data = JSON.parse(line);
    } catch {
      return;
    }
    const waiting = this.pending.get(data?.id);
    if (!waiting) return;
    this.pending.delete(data.id);
    waiting.settle();
    if (data.error)
      return waiting.reject(
        failure(
          String(data.error.message || "The driver refused the call."),
          String(data.error.code ?? "error"),
          data.error.data ?? {},
        ),
      );
    const result = data.result ?? {};
    const detail = result.structuredContent ?? {};
    if (result.isError) {
      const text = (result.content || []).find((c) => c.type === "text")?.text;
      return waiting.reject(
        failure(
          String(text || detail.hint || detail.message || "Refused."),
          String(detail.code || detail.error?.code || "error"),
          detail,
        ),
      );
    }
    waiting.resolve(waiting.raw ? result : detail);
  }

  write(data) {
    if (!this.proxy?.stdin?.writable) return false;
    this.proxy.stdin.write(JSON.stringify(data) + "\n");
    return true;
  }

  request(method, params, timeout = 8000, signal, raw = false) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted)
        return reject(failure("Cancelled.", "cancelled", {}));
      const id = this.nextId++;
      const abort = () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(failure("Cancelled.", "cancelled", {}));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        reject(failure("The driver did not answer in time.", "timeout", {}));
      }, timeout);
      timer.unref?.();
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        raw,
        settle() {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        },
      });
      if (!this.write({ jsonrpc: "2.0", id, method, params })) {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        reject(failure("The driver is not running.", "closed", {}));
      }
    });
  }

  // Resolves the tool's structured result. Rejects with .code and .detail.
  async call(tool, args = {}, { timeout = 8000, signal, raw = false } = {}) {
    if (!this.running && !(await this.start()))
      throw failure("The driver is not running.", "closed", {});
    return this.request(
      "tools/call",
      { name: tool, arguments: { ...args, session: this.session } },
      timeout,
      signal,
      raw,
    );
  }

  died(child) {
    if (child !== this.proxy && child !== this.daemon) return;
    this.stop();
  }

  // Ends both children and fails every call that is still waiting.
  stop() {
    const { proxy, daemon } = this;
    this.proxy = this.daemon = null;
    this.ready = false;
    for (const child of [proxy, daemon])
      try {
        child?.stdin?.destroy?.();
        if (child && child.exitCode == null && !child.killed) child.kill();
      } catch {}
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const item of waiting) {
      if (!item) continue;
      item.settle();
      item.reject(failure("The driver stopped.", "closed", {}));
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.running)
      this.write({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name: "end_session", arguments: { session: this.session } },
      });
    this.stop();
    try {
      if (this.socket) fs.rmSync(this.socket, { force: true });
    } catch {}
    if (this.exitHook) {
      process.removeListener("exit", this.exitHook);
      this.exitHook = null;
    }
  }
}

module.exports = { Cua };
