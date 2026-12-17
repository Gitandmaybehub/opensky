const test = require("node:test");
const assert = require("node:assert/strict");
const { Hands } = require("../app/hands");

// Events from a real keyboard or mouse name no sending process (0). Another
// agent's keys and clicks carry its process ID.
function clock() {
  const time = { now: 1000 };
  return [time, new Hands(() => time.now)];
}

test("only the person's own key presses count as typing", () => {
  const [time, hands] = clock();
  hands.seen(10, 4242);
  assert.equal(hands.typed(), false);
  hands.seen(10, 0);
  assert.equal(hands.typed(), true);
  time.now += 300;
  assert.equal(hands.typed(), false);
  // A key coming up is not a new key press.
  hands.seen(11, 0);
  assert.equal(hands.typed(), false);
});

test("only the person's own mouse buttons count as held", () => {
  const [, hands] = clock();
  hands.seen(1, 4242, 0);
  hands.seen(3, 4242, 1);
  assert.equal(hands.holds(0), false);
  assert.equal(hands.holds(1), false);
  hands.seen(1, 0, 0);
  hands.seen(3, 0, 1);
  hands.seen(25, 0, 2);
  assert.deepEqual(
    [0, 1, 2].map((b) => hands.holds(b)),
    [true, true, true],
  );
  // Another program can't let go of the person's button either.
  hands.seen(2, 4242, 0);
  assert.equal(hands.holds(0), true);
  hands.seen(2, 0, 0);
  hands.seen(4, 0, 1);
  hands.seen(26, 0, 2);
  assert.deepEqual(
    [0, 1, 2].map((b) => hands.holds(b)),
    [false, false, false],
  );
});
