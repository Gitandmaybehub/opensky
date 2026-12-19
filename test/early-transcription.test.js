const test = require("node:test");
const assert = require("node:assert/strict");
const { setImmediate: tick } = require("node:timers/promises");
const { endpoint } = require("../app/local-services");
const LocalVision = require("../app/local-vision");
const { Vercel, CustomGateway } = require("../app/vercel");
const { OpenRouter } = require("../app/openrouter");

function setup(Client, recognize, partial) {
  const actions = [],
    signals = [],
    errors = [];
  const client = new Client(
    null,
    {
      baseUrl: "https://gateway.example.com/v1",
      partial,
      arm() {},
      cancel() {},
      status() {},
      done() {},
      error: (message) => errors.push(message),
      frame: assert.fail,
      act: async (steps, local) => {
        assert.equal(local, true);
        actions.push(...steps);
      },
    },
    async (url, options) => {
      signals.push(options.signal);
      assert.equal(url, endpoint("whisper") + "/inference");
      const text = await recognize(signals.length);
      return Response.json({ text });
    },
  );
  const input = (n, loud = false) => {
    const frame = Buffer.alloc(client.rate / 25, loud ? 20 : 0);
    for (let i = 0; i < n; i++) client.audio(frame);
  };
  input(10, true);
  return { client, input, actions, signals, errors };
}

test("a pause before a filename keeps the bar visible and the command intact", async () => {
  const { Speech } = require("../app/speech");
  const submitted = [];
  let hidden = 0;
  const speech = new Speech(
    () => {},
    (clip) => submitted.push(Buffer.from(clip.split(",")[1], "base64")),
    () => hidden++,
    16000,
  );
  const signals = [];
  speech.useLocalTranscription(async (_, signal) => {
    signals.push(signal);
    return "sample";
  });
  const blocks = (count, level = 0) => {
    for (let i = 0; i < count; i++) speech.push(Buffer.alloc(640, level));
  };
  blocks(30, 20);
  blocks(6);
  assert.equal(hidden, 0);
  blocks(29); // 700 ms of silence in total
  await tick();
  assert.equal(submitted.length, 0);
  blocks(25, 25);
  assert.equal(signals[0].aborted, true);
  blocks(49);
  assert.equal(submitted.length, 0);
  blocks(1);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].length, 44 + (30 + 35 + 25 + 50) * 640);
  assert.equal(hidden, 0);
});

for (const Client of [LocalVision, Vercel, CustomGateway]) {
  test(
    Client.name +
      " explains an empty Whisper result and accepts the next command",
    async () => {
      const replies = [],
        previews = [];
      const transcripts = ["open docs", "[BLANK_AUDIO]", "   ", "Scroll down."];
      const { client, input, actions, signals, errors } = setup(
        Client,
        (n) => transcripts[n - 1],
        (text) => previews.push(text),
      );
      client.done = (text) => replies.push(text);
      // Speak long enough to show a preview before the pause.
      input(12, true);
      await tick();
      assert.deepEqual(previews, ["open docs"]);
      input(49);
      await tick();
      assert.deepEqual(replies, []);
      input(1);
      await tick();
      assert.equal(signals.length, 3);
      assert.deepEqual(actions, []);
      assert.deepEqual(previews, ["open docs", ""]);
      assert.deepEqual(replies, [
        "Whisper didn’t recognize a command. Try again.",
      ]);

      input(10, true);
      input(50);
      await tick();
      assert.deepEqual(previews, ["open docs", "", "Scroll down"]);
      assert.deepEqual(actions, [{ action: "scroll", dy: 600 }]);
      assert.deepEqual(errors, []);
    },
  );

  test(
    Client.name + " transcribes locally during the pause and waits to act",
    async () => {
      const { input, signals, actions, errors } = setup(
        Client,
        () => "Scroll down.",
      );
      input(5);
      assert.equal(signals.length, 0);
      input(44);
      await tick();
      assert.equal(signals.length, 1);
      assert.deepEqual(actions, []);
      input(1);
      await tick();
      assert.deepEqual(actions, [{ action: "scroll", dy: 600 }]);
      assert.equal(signals.length, 1);
      assert.deepEqual(errors, []);
    },
  );

  test(
    Client.name + " reports an early Whisper timeout once without retrying",
    async () => {
      const late = Promise.withResolvers();
      const { client, input, signals, actions, errors } = setup(
        Client,
        () => late.promise,
      );
      const { translate } = require("../app/i18n");
      client.tr = (key, values) => translate("zh-Hans", key, values);
      input(50);
      late.reject(new DOMException("deadline", "TimeoutError"));
      await tick();
      assert.equal(signals.length, 1);
      assert.deepEqual(actions, []);
      assert.deepEqual(errors, [
        "本地 Whisper 超过 30 秒未完成识别。请缩短指令或换用更小的 Whisper 模型。",
      ]);
    },
  );

  test(
    Client.name + " drops the first transcript when speech resumes",
    async () => {
      const { input, signals, actions, errors } = setup(Client, (n) =>
        n === 1 ? "Click." : "Scroll up.",
      );
      input(49);
      await tick();
      input(5, true);
      assert(signals[0].aborted);
      input(50);
      await tick();
      assert.deepEqual(actions, [{ action: "scroll", dy: -600 }]);
      assert.equal(signals.length, 2);
      assert.deepEqual(errors, []);
    },
  );

  test(
    Client.name + " cancels a late transcript before and after the pause",
    async () => {
      for (const quiet of [6, 50]) {
        const late = Promise.withResolvers();
        const { client, input, signals, actions, errors } = setup(
          Client,
          () => late.promise,
        );
        input(quiet);
        client.close();
        late.resolve("Click.");
        await tick();
        assert.equal(signals.length, 1);
        assert(signals[0].aborted);
        assert.deepEqual(actions, []);
        assert.deepEqual(errors, []);
      }
    },
  );
}

test("a Simplified Whisper transcript stays local with Traditional Chinese selected", async () => {
  const { client, input, actions, errors } = setup(
    CustomGateway,
    () => "向下滚动。",
  );
  client.language = "zh-Hant";
  input(50);
  await tick();
  assert.deepEqual(errors, []);
  assert.deepEqual(actions, [{ action: "scroll", dy: 600 }]);
});

test("a Chinese Chrome transcript opens locally without a frame or gateway request", async () => {
  const { client, input, signals, actions, errors } = setup(
    CustomGateway,
    () => "打开 Chrome。",
  );
  client.language = "zh-Hant";
  input(50);
  await tick();
  assert.deepEqual(errors, []);
  assert.equal(signals.length, 1);
  assert.deepEqual(actions, [{ action: "open", text: "chrome" }]);
});

test("an early timeout is discarded if the speaker resumes", async () => {
  const { input, signals, actions, errors } = setup(LocalVision, (n) => {
    if (n === 1) throw new DOMException("deadline", "TimeoutError");
    return "Scroll down.";
  });
  input(6);
  await tick();
  assert.deepEqual(errors, []);
  input(5, true);
  input(50);
  await tick();
  assert.equal(signals.length, 2);
  assert.deepEqual(errors, []);
  assert.deepEqual(actions, [{ action: "scroll", dy: 600 }]);
});

test("a failed early request retries only the completed clip", async () => {
  const { input, signals, actions, errors } = setup(LocalVision, (n) => {
    if (n === 1) throw Error("transient");
    return "Scroll down.";
  });
  input(49);
  await tick();
  assert.equal(signals.length, 1);
  input(1);
  await tick();
  assert.equal(signals.length, 2);
  assert.deepEqual(actions, [{ action: "scroll", dy: 600 }]);
  assert.deepEqual(errors, []);
});

test("long speech and repeated pauses bound the amount of early local work", async () => {
  for (const long of [true, false]) {
    const { input, signals, actions } = setup(LocalVision, () => "Scroll up.");
    // A minute of talking with short breaths still gets early work.
    if (long)
      for (let i = 0; i < 300; i++) {
        input(9, true);
        input(1);
      }
    for (let pause = 0; pause < 10; pause++) {
      input(8);
      input(4, true);
    }
    await tick();
    assert.equal(signals.length, 8);
    assert(signals.every((s) => s.aborted));
    assert.deepEqual(actions, []);
    input(50);
    await tick();
    // The last pause gets one look at the final 6 s, then the whole clip.
    assert.equal(signals.length, 10);
    assert.equal(signals[8].aborted, true);
    assert.deepEqual(actions, [{ action: "scroll", dy: -600 }]);
  }
});

test("speech reports partial text while the user speaks", async () => {
  const { Speech } = require("../app/speech");
  const partials = [];
  const speech = new Speech(
    () => {},
    () => {},
    undefined,
    16000,
  );
  speech.useLocalTranscription(
    async () => "open discord",
    (text) => partials.push(text),
  );
  const loud = Buffer.alloc(16000 / 25, 20);
  for (let i = 0; i < 20; i++) speech.push(loud);
  await tick();
  assert.deepEqual(partials, ["open discord"]);
});

test("a remote audio provider gets no speculative request", async () => {
  const { client, input, signals, actions } = setup(OpenRouter, assert.fail);
  input(client.speech.pauseBlocks - 1);
  await tick();
  client.close();
  assert.equal(signals.length, 0);
  assert.deepEqual(actions, []);
});
