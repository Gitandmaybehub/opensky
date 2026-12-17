// Tells the person's own keyboard and mouse apart from input that other
// programs send. Other agents can type and click on the same Mac while
// Opensky works, and only the person's own hands should pause it.
// Events from a real device name no sending process. Anything another program
// sends carries its process ID, including Opensky's own clicks and keys.
const KEY_DOWN = 10;
const DOWN = { 1: 0, 3: 1, 25: 2 };
const UP = { 2: 0, 4: 1, 26: 2 };

class Hands {
  constructor(now = () => performance.now()) {
    this.now = now;
    this.key = -Infinity;
    this.buttons = new Set();
  }
  // `button` only matters for the third and later mouse buttons.
  seen(type, pid, button = 2) {
    if (pid !== 0) return;
    if (type === KEY_DOWN) this.key = this.now();
    else if (type in DOWN) this.buttons.add(Math.max(DOWN[type], button));
    else if (type in UP) this.buttons.delete(Math.max(UP[type], button));
  }
  // The system's own timer still decides how recent a key must be. This only
  // asks whether the person pressed one lately. The window covers the time the
  // event takes to reach Opensky.
  typed(within = 250) {
    return this.now() - this.key < within;
  }
  holds(button) {
    return this.buttons.has(button);
  }
}

module.exports = { Hands };
