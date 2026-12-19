const test = require("node:test");
const assert = require("node:assert/strict");
const { CustomGateway } = require("../app/vercel");

// A request runs while the microphone stays on. Each sound is turned into
// the next words in the list.
function desk(heard, callbacks = {}) {
  const calls = [],
    answers = [],
    errors = [],
    acted = [];
  let cancels = 0;
  const client = new CustomGateway(
    "sample",
    {
      baseUrl: "http://127.0.0.1:8081/v1",
      model: "vision/model",
      preferences: "",
      arm() {},
      cancel: () => cancels++,
      status() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      act: async (steps, local) => {
        acted.push({ steps, local });
        return "";
      },
      done: (answer) => answers.push(answer),
      error: (message) => errors.push(message),
      ...callbacks,
    },
    (_, options) => {
      const call = { signal: options.signal, body: JSON.parse(options.body) };
      calls.push(call);
      return new Promise((resolve, reject) => {
        call.answer = (content) =>
          resolve(Response.json({ choices: [{ message: { content } }] }));
        options.signal.addEventListener("abort", () =>
          reject(Error("aborted")),
        );
      });
    },
  );
  // Every look at the same sound hears the same words.
  const words = [...heard];
  let now = "";
  client.speech.useLocalTranscription(async () => now);
  const loud = Buffer.alloc(640);
  for (let i = 0; i < loud.length; i += 2) loud.writeInt16LE(12000, i);
  const speak = async () => {
    now = words.shift() ?? "";
    for (let i = 0; i < 6; i++) client.audio(loud);
    for (let i = 0; i < 120; i++) client.audio(Buffer.alloc(640));
    await settle();
  };
  const settle = async () => {
    for (let i = 0; i < 10; i++) await new Promise(setImmediate);
  };
  // The words the model reads in the latest request.
  const said = (call) =>
    call.body.messages
      .at(-1)
      .content.filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
  return {
    client,
    calls,
    answers,
    errors,
    acted,
    speak,
    settle,
    said,
    cancels: () => cancels,
  };
}

test("more words after a pause join the request they belong to", async () => {
  const d = desk(["and make it bigger"]);
  const asked = d.client.ask("Open the notes");
  await d.settle();
  await d.speak();
  await asked;
  assert.equal(d.calls.length, 2);
  assert.equal(d.calls[0].signal.aborted, true);
  assert.equal(d.said(d.calls[1]), "Open the notes and make it bigger");
  d.calls[1].answer("Done.");
  await d.settle();
  assert.deepEqual(d.answers, ["Done."]);
  // The whole request is remembered, so a later “carry on” has all of it.
  assert.equal(
    d.client.history.at(-2).content,
    "Open the notes and make it bigger",
  );
  assert.deepEqual(d.errors, []);
});

test("words added after work started tell the model what it was doing", async () => {
  const d = desk(["actually use the red one"], { untouched: () => false });
  const asked = d.client.ask("Paint the box blue");
  await d.settle();
  await d.speak();
  await asked;
  assert.equal(d.calls.length, 2);
  const text = d.said(d.calls[1]);
  assert.match(text, /Earlier request: “Paint the box blue”/);
  assert.match(text, /New words: “actually use the red one”/);
  assert.match(text, /look at the screen first/);
});

test("“stop”, “cancel” and “never mind” end the work and say so", async () => {
  for (const word of [
    "Stop.",
    "cancel",
    "Never mind",
    "nevermind!",
    "forget it",
  ]) {
    const d = desk([word]);
    const asked = d.client.ask("Open the notes");
    await d.settle();
    await d.speak();
    await asked;
    assert.equal(d.calls.length, 1, word);
    assert.equal(d.calls[0].signal.aborted, true, word);
    assert.deepEqual(d.answers, ["Stopped."], word);
    assert.deepEqual(d.acted, [], word);
    assert.deepEqual(d.errors, [], word);
  }
});

test("a sentence with stop in it is still a request", async () => {
  const d = desk(["stop the music"]);
  const asked = d.client.ask("Open the notes");
  await d.settle();
  await d.speak();
  await asked;
  assert.deepEqual(d.answers, []);
  assert.equal(d.calls.length, 2);
  assert.equal(d.said(d.calls[1]), "Open the notes stop the music");
});

test("after Stop, the next words start fresh", async () => {
  const d = desk(["never mind", "what time is it"]);
  const asked = d.client.ask("Open the notes");
  await d.settle();
  await d.speak();
  await asked;
  await d.speak();
  assert.equal(d.calls.length, 2);
  assert.equal(d.said(d.calls[1]), "what time is it");
});

test("a quick command said during work runs alone", async () => {
  const d = desk(["scroll down"]);
  const asked = d.client.ask("Read me this page");
  await d.settle();
  await d.speak();
  await asked;
  await d.settle();
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].signal.aborted, true);
  assert.equal(d.acted.length, 1);
  assert.equal(d.acted[0].steps[0].action, "scroll");
  assert.equal(d.acted[0].local, true);
  assert.equal(d.answers.length, 1);
  assert.doesNotMatch(d.answers[0], /Read me this page/);
});

test("noise during work changes nothing, and later words still join", async () => {
  const d = desk(["", "in the blue folder"]);
  const asked = d.client.ask("Find my tax file");
  await d.settle();
  await d.speak();
  assert.equal(d.cancels(), 0);
  assert.equal(d.calls.length, 1);
  assert.equal(d.calls[0].signal.aborted, false);
  await d.speak();
  await asked;
  assert.equal(d.calls.length, 2);
  assert.equal(d.said(d.calls[1]), "Find my tax file in the blue folder");
});

test("words that weren't said to Opensky are told apart, and never remembered", async () => {
  const d = desk(["he shoots he scores what a game"]);
  await d.speak();
  assert.equal(d.calls.length, 1);
  // Sound may come from a video or a call. The model is told so.
  assert.match(
    d.calls[0].body.messages[0].content,
    /plainly not meant for you/,
  );
  d.calls[0].answer("[not for me]");
  await d.settle();
  assert.deepEqual(d.answers, ["[not for me]"]);
  assert.deepEqual(d.client.history, []);
  assert.deepEqual(d.errors, []);
});

test("a request another app sent is always a request", async () => {
  const d = desk([]);
  const asked = d.client.ask("Open the notes");
  await d.settle();
  assert.doesNotMatch(
    d.calls[0].body.messages[0].content,
    /plainly not meant for you/,
  );
  d.calls[0].answer("Done.");
  await asked;
});
