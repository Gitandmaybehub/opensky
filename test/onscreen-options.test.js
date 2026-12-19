const test = require("node:test");
const assert = require("node:assert/strict");
const { setOption, wordsOptions } = require("../app/options");

const refused = /That setting couldn’t be changed/;

test("the On screen settings take only the values Settings offers", () => {
  const good = {
    wordsSize: ["small", "medium", "large"],
    replyStay: ["while", "click"],
    wordsPlace: ["top", "bottom"],
  };
  for (const [name, values] of Object.entries(good)) {
    for (const value of values)
      assert.equal(setOption({}, name, value)[name], value);
    for (const value of ["", "huge", "Top", 1, true, null, undefined])
      assert.throws(() => setOption({}, name, value), refused, name);
  }
});

test("the new switches only take true or false", () => {
  for (const name of [
    "showMyWords",
    "keepButton",
    "keepListening",
    "background",
    "agentRequests",
  ]) {
    assert.equal(setOption({}, name, true)[name], true);
    assert.equal(setOption({}, name, false)[name], false);
    for (const value of ["true", 1, 0, null, undefined, {}])
      assert.throws(() => setOption({}, name, value), refused, name);
  }
});

test("Reset puts back how words look and leaves every other setting alone", () => {
  const config = {
    wordsSize: "large",
    showMyWords: false,
    replyStay: "click",
    wordsPlace: "bottom",
    keepButton: false,
    keepListening: false,
    background: false,
    agentRequests: true,
    voice: true,
    language: "en",
  };
  const next = setOption(config, "wordsReset", true);
  for (const name of wordsOptions)
    assert.equal(Object.hasOwn(next, name), false);
  assert.deepEqual(next, {
    keepListening: false,
    background: false,
    agentRequests: true,
    voice: true,
    language: "en",
  });
  // The old settings object is never changed in place.
  assert.equal(config.wordsSize, "large");
  // Reset is a button. Nothing else turns it on, and it is never stored.
  for (const value of [false, "yes", 1])
    assert.throws(() => setOption(config, "wordsReset", value), refused);
  assert.deepEqual(wordsOptions.sort(), [
    "keepButton",
    "replyStay",
    "showMyWords",
    "wordsPlace",
    "wordsSize",
  ]);
});
