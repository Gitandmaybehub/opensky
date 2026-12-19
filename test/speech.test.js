const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: tick } = require("node:timers/promises");
const { Speech, isLoud, looksUnfinished } = require("../app/speech");

const rate = 16000;
// One 20 ms block of a square wave, so its RMS equals the amplitude.
const block = (amplitude) => {
  const data = Buffer.alloc(rate / 25);
  for (let i = 0; i < data.length; i += 2)
    data.writeInt16LE((i / 2) % 2 ? -amplitude : amplitude, i);
  return data;
};
const settle = async () => {
  for (let i = 0; i < 4; i++) await tick();
};

function listen(recognize = async () => "", onPartial) {
  const submitted = [],
    starts = [];
  const speech = new Speech(
    () => starts.push(true),
    (audio, pending) => submitted.push({ audio, pending }),
    () => assert.fail("prepare is for remote providers"),
    rate,
  );
  speech.useLocalTranscription(recognize, onPartial);
  const push = (count, amplitude) => {
    for (let i = 0; i < count; i++) speech.push(block(amplitude));
  };
  // A quiet room first, as when the microphone opens.
  push(50, 30);
  return { speech, push, submitted, starts };
}
const seconds = (submitted) =>
  (Buffer.from(submitted.audio.split(",")[1], "base64").length - 44) /
  (rate / 25) /
  50;

test("quiet speech is heard and survives short dips", async () => {
  const { push, submitted, starts } = listen(async () => "open my notes");
  for (let i = 0; i < 4; i++) {
    push(40, 300);
    push(10, 160); // A soft syllable.
    push(30, 30); // 0.6 s dip.
  }
  push(40, 300);
  await settle();
  assert.equal(starts.length, 1);
  assert.equal(submitted.length, 0);
  push(50, 30);
  assert.equal(submitted.length, 1);
});

test("a thinking pause after a connector waits 2.5 s", async () => {
  for (const [pause, expected] of [
    [75, 0],
    [125, 1],
  ]) {
    const { push, submitted } = listen(async () => "open notes and");
    push(60, 400);
    push(6, 30);
    await settle();
    push(pause - 7, 30);
    assert.equal(submitted.length, 0);
    push(1, 30);
    assert.equal(submitted.length, expected);
  }
});

test("words that look finished submit after 1 s", async () => {
  const { speech, push, submitted } = listen(async () => "Scroll down");
  push(40, 500);
  push(6, 30);
  await settle();
  push(43, 30);
  assert.equal(submitted.length, 0);
  push(1, 30);
  assert.equal(submitted.length, 1);
  // The early result is handed over so nothing is transcribed twice.
  const signal = new AbortController().signal;
  assert.equal(
    await speech.transcript(submitted[0].audio, signal, submitted[0].pending),
    "Scroll down",
  );
});

test("steady noise and keyboard clicks never start speech", () => {
  const speech = new Speech(
    () => assert.fail("a steady room is not speech"),
    () => {},
    undefined,
    rate,
  );
  speech.useLocalTranscription(async () => "");
  for (let i = 0; i < 1000; i++) speech.push(block(300));

  // A fan that turns on mid-session may sound like a voice for a few
  // seconds, then it becomes the room and stops starting turns.
  const fan = listen();
  fan.push(400, 300);
  assert(fan.starts.length <= 1);
  assert(fan.submitted.length === 1 && seconds(fan.submitted[0]) < 7.5);
  fan.push(1000, 300);
  assert.equal(fan.starts.length, 1);

  const keys = listen();
  for (let i = 0; i < 100; i++) {
    keys.push(i % 3 ? 1 : 2, i % 2 ? 5000 : 900);
    keys.push(4 + (i % 4), 40);
  }
  assert.equal(keys.starts.length, 0);
  assert.equal(keys.submitted.length, 0);
});

test("silence alone never starts and loud speech still works", () => {
  const speech = new Speech(
    () => {},
    () => {},
    undefined,
    rate,
  );
  speech.useLocalTranscription(async () => "");
  for (let i = 0; i < 500; i++) speech.push(Buffer.alloc(rate / 25));
  assert.equal(speech.active, false);
  for (let i = 0; i < 8; i++) speech.push(block(12000));
  assert.equal(speech.active, true);
});

test("partials arrive while talking and one quiet block keeps them", async () => {
  const partials = [];
  let calls = 0;
  const { push } = listen(
    async () => (calls++, "open discord"),
    (text) => partials.push(text),
  );
  push(14, 400);
  push(1, 30);
  push(4, 400);
  await settle();
  assert.equal(calls, 1);
  assert.deepEqual(partials, ["open discord"]);
  push(15, 400);
  await settle();
  assert.deepEqual(partials, ["open discord", "open discord"]);
});

test("a partial that returns after submission is dropped", async () => {
  const late = Promise.withResolvers();
  const partials = [];
  const { push, submitted } = listen(
    (_, signal) => (signal.aborted ? "" : late.promise),
    (text) => partials.push(text),
  );
  push(20, 400);
  push(50, 30);
  assert.equal(submitted.length, 1);
  late.resolve("stale words");
  await settle();
  assert.deepEqual(partials, []);
});

test("a room that is loud much of the time is learned, and a voice is still heard", async () => {
  let said = "";
  const { push, submitted, starts } = listen(
    async () => said,
    () => {},
  );
  // Like a heater or rain: it dips to 60 and swells to 230 all the time.
  const swell = [60, 110, 130, 230, 230, 230, 230, 230, 120, 70];
  const room = async (seconds) => {
    for (let i = 0; i < seconds * 5; i++) {
      for (const level of swell) push(1, level);
      await settle();
    }
  };
  // At first it may take the room for a voice. Without words, it learns.
  await room(20);
  const mistaken = starts.length;
  assert(mistaken <= 2);
  await room(60);
  assert.equal(starts.length, mistaken, "the room no longer starts speech");
  assert.equal(submitted.length, 0);
  // A voice over it is heard, and ends when only the room is left.
  said = "open my notes";
  push(60, 600);
  assert.equal(starts.length, mistaken + 1);
  await room(1.2);
  assert.equal(submitted.length, 1);
  assert(seconds(submitted[0]) < 4);
});

// A room that is never quiet for a second: about a third of the blocks pass
// for voice, and the longest gap between them is 0.2 s.
const room = async (push, blocks) => {
  for (let i = 0; i < blocks; i += 15) {
    push(5, 260);
    push(10, 30);
    await settle();
  }
};

test("in a room that is never quiet, the same words for a while end it", async () => {
  let said = "open my notes";
  const { push, submitted } = listen(
    async () => said,
    () => {},
  );
  push(60, 500);
  await settle();
  await room(push, 60);
  assert.equal(submitted.length, 0, "1.2 s isn't long enough");
  await room(push, 150);
  assert.equal(submitted.length, 1);
  assert(seconds(submitted[0]) < 6);
});

test("words that keep changing, or a voice that keeps going, are never cut", async () => {
  let count = 0;
  const growing = listen(
    async () => "word ".repeat(++count),
    () => {},
  );
  growing.push(60, 500);
  await settle();
  await room(growing.push, 600);
  assert.equal(growing.submitted.length, 0);
  // “Ummm” for five seconds: the words stay the same, the voice doesn't stop.
  const humming = listen(
    async () => "open my notes",
    () => {},
  );
  for (let i = 0; i < 25; i++) {
    humming.push(10, 500);
    await settle();
  }
  assert.equal(humming.submitted.length, 0);
});

test("words that look unfinished wait twice as long in a noisy room", async () => {
  const { push, submitted } = listen(
    async () => "open my notes and",
    () => {},
  );
  push(60, 500);
  await settle();
  await room(push, 120);
  assert.equal(submitted.length, 0);
  await room(push, 180);
  assert.equal(submitted.length, 1);
});

test("sound without words is let go, and a request said into it is heard", async () => {
  let said = "";
  const clips = [];
  const { push, submitted, starts } = listen(
    async (audio) => {
      clips.push(
        (Buffer.from(audio.split(",")[1], "base64").length - 44) / 640,
      );
      return said;
    },
    () => {},
  );
  await room(push, 1500);
  assert.equal(submitted.length, 0);
  assert(starts.length <= 2, "the room is taken for a voice once or twice");
  assert(Math.max(...clips) < 500, "no clip grew past ten seconds");
  said = "what time is it";
  push(50, 500);
  await settle();
  await room(push, 200);
  assert.equal(submitted.length, 1);
  assert(seconds(submitted[0]) < 12);
});

test("words shown for a sound that is let go leave the screen", async () => {
  const shown = [];
  let text = "hello there";
  const { push } = listen(
    async () => text,
    (words) => shown.push(words),
  );
  push(30, 500);
  await settle();
  assert.equal(shown.at(-1), "hello there");
  // From here Whisper hears no words in it, for more than 6 s.
  text = "";
  await room(push, 1500);
  assert.equal(shown.at(-1), "");
});

test("a 40 second utterance is submitted whole", async () => {
  const { push, submitted } = listen(async () => "and");
  for (let i = 0; i < 40; i++) {
    push(40, 500);
    push(10, 30);
  }
  await settle();
  push(125, 30);
  assert.equal(submitted.length, 1);
  assert(seconds(submitted[0]) > 40);
});

// Ten short dips use up the early looks at the whole clip.
const longTalk = (push) => {
  for (let i = 0; i < 10; i++) {
    push(60, 500);
    push(8, 30);
  }
  push(60, 500);
};

test("after a long request, a pause on “and” still waits 2.5 s", async () => {
  const clips = [];
  const { push, submitted } = listen(async (audio) => {
    clips.push(Buffer.from(audio.split(",")[1], "base64").length - 44);
    return "so this should just be a button and";
  });
  longTalk(push);
  await settle();
  clips.length = 0;
  push(15, 30);
  await settle();
  // Only the last 6 s is looked at, however long the request is.
  assert.deepEqual(clips, [300 * (rate / 25)]);
  push(109, 30);
  assert.equal(submitted.length, 0);
  push(1, 30);
  assert.equal(submitted.length, 1);
  assert(seconds(submitted[0]) > 15);
});

test("after a long request, finished words still go after 1 s", async () => {
  const { push, submitted } = listen(async () => "make it a mic button");
  longTalk(push);
  push(15, 30);
  await settle();
  push(34, 30);
  assert.equal(submitted.length, 0);
  push(1, 30);
  assert.equal(submitted.length, 1);
});

test("a look at the ending is dropped when the voice comes back", async () => {
  const waiting = [];
  const { push, submitted } = listen(
    (audio, signal) =>
      new Promise((resolve) => waiting.push({ resolve, signal })),
  );
  longTalk(push);
  waiting.length = 0;
  push(15, 30);
  assert.equal(waiting.length, 1);
  // More words. The answer about the old ending arrives late.
  push(20, 500);
  assert.equal(waiting[0].signal.aborted, true);
  waiting[0].resolve("and");
  await settle();
  push(15, 30);
  waiting.at(-1).resolve("make it blue");
  await settle();
  push(34, 30);
  assert.equal(submitted.length, 0);
  push(1, 30);
  assert.equal(submitted.length, 1);
});

test("the 90 second cap ends a clip that never pauses", () => {
  const { push, submitted } = listen();
  for (let i = 0; i < 100; i++) {
    push(45, 600);
    push(5, 30); // A breath between phrases.
  }
  assert.equal(submitted.length, 1);
  assert.equal(seconds(submitted[0]), 90);
});

test("the clip keeps 0.4 s from before the first word", () => {
  const { push, submitted } = listen();
  push(5, 500);
  push(50, 30);
  assert.equal(submitted.length, 1);
  assert.equal(seconds(submitted[0]), (20 + 5 + 50) / 50);
});

test("unfinished text ends with a connector, comma, dash or ellipsis", () => {
  for (const text of ["open notes and", "Open Notes, ", "type -", "um…"])
    assert.equal(looksUnfinished(text), true, text);
  for (const text of ["open notes", "", "Scroll down.", "brand"])
    assert.equal(looksUnfinished(text), false, text);
  const { speech } = listen();
  assert.equal(speech.unfinished("go to the"), true);
});

test("without Whisper the old fixed rules still apply", () => {
  const events = [];
  const speech = new Speech(
    () => events.push("start"),
    () => events.push("submit"),
    () => events.push("prepare"),
    rate,
  );
  assert.equal(isLoud(block(380)), false);
  assert.equal(isLoud(block(381)), true);
  for (let i = 0; i < 3; i++) speech.push(block(300));
  for (let i = 0; i < 3; i++) speech.push(block(1000));
  assert.deepEqual(events, []);
  speech.push(block(1000));
  assert.deepEqual(events, ["start"]);
  for (let i = 0; i < 11; i++) speech.push(block(0));
  assert.deepEqual(events, ["start", "prepare"]);
  for (let i = 0; i < 6; i++) speech.push(block(0));
  assert.deepEqual(events, ["start", "prepare"]);
  speech.push(block(0));
  assert.deepEqual(events, ["start", "prepare", "submit"]);
});
