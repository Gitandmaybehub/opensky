// The renderer sends 20 ms mono PCM16 blocks at the provider’s native rate.
function wave(data, rate = 24000) {
  const h = Buffer.alloc(44);
  h.write("RIFF");
  h.writeUInt32LE(data.length + 36, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(data.length, 40);
  return "data:audio/wav;base64," + Buffer.concat([h, data]).toString("base64");
}
function level(data) {
  let power = 0;
  for (let i = 0; i < data.length; i += 2) power += data.readInt16LE(i) ** 2;
  return Math.sqrt(power / (data.length / 2));
}
// The fixed loudness used by remote providers and Gemini.
function isLoud(data) {
  let power = 0;
  for (let i = 0; i < data.length; i += 2) power += data.readInt16LE(i) ** 2;
  return power > (data.length / 2) * 380 ** 2;
}
function noTranscript(client) {
  // Clear any provisional words so they don't look like an accepted command.
  client.partial?.("");
  if (client.missed) return client.missed();
  const message = "Whisper didn’t recognize a command. Try again.";
  client.done(client.tr?.(message) ?? message);
}

// Local listening judges loudness against the room. A quiet USB microphone
// puts speech at RMS 400 to 800 and soft syllables at 150 to 300.
const quietest = 100; // Never speech below this, even in a silent room.
const aboveRoom = 3; // Speech is at least this many times the room level.
const firstRoom = 120; // A guess until the room is heard. RMS 300 stays out.
const roomFall = 0.2; // Share of the gap closed by each quieter block.
const roomRise = 1.05 ** (1 / 50); // At most 5% louder per second.
const steadyBlocks = 250; // Five seconds that never got quieter is the room.
// A room with a heater, rain or a video in it is loud much of the time. A
// voice has to stand out from the louder moments of the room, too.
const aboveUsual = 1.5;
const usualShare = 0.9; // Nine blocks in ten are quieter than this.
const usualEvery = 25; // Work it out twice a second.
const onsetWindow = 8;
const onsetVoiced = 5;
const onsetRun = 4; // A key click lasts one or two blocks, a vowel longer.
const preroll = 20; // Keep 0.4 s before the first word.
const unfinishedPause = 125;
const earlyAttempts = 8;
// Short dips between words use those up in about 15 s of talking. After
// that a longer gap gets a look at the last few seconds only, which costs
// the same however long someone has talked. It says whether more is coming.
const tailAfter = 15; // 0.3 s into a pause.
const tailBlocks = 300; // The last 6 s.
const partialEvery = 15; // 0.3 s of new speech between live previews.
const partialLimit = 1500; // Previews stop after 30 s of audio.
const localLimit = 4500; // 90 s per utterance.
// A room that is never quiet for a whole second: a heater, rain, a video.
// There the words themselves say when someone has finished.
const stablePause = 75; // The same words for 1.5 s.
const stableUnfinished = 150;
const wordless = 300; // 6 s of sound without one word isn't speech.
const speechShare = 0.6; // Talking is voiced most of the time. A room isn't.
const plain = (text) =>
  String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

// Words that rarely end a command. A pause after them is a pause to think.
const connectors = new Set(
  (
    "and then but or so because to the a an of in on at for with like um uh " +
    "also plus that which if when my your is are was into from by"
  ).split(" "),
);
function looksUnfinished(text) {
  const said = String(text ?? "").trim();
  if (!said) return false;
  if (/(?:[,，、\-–—]|\.\.\.|…)$/u.test(said)) return true;
  const last = said
    .split(/\s+/)
    .at(-1)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']/gu, "");
  return connectors.has(last);
}
// Whisper closes nearly every clip with a full stop, even one cut off in the
// middle of a sentence. Only the last word says whether more is coming.
function heard(value) {
  return typeof value === "string" ? value : "";
}

class Speech {
  constructor(start, submit, prepare, rate = 24000) {
    this.rate = rate;
    this.pauseBlocks = 18;
    this.prepare = prepare;
    this.start = start;
    this.submit = submit;
    // The room level outlives each utterance.
    this.room = firstRoom;
    this.levels = [];
    this.idle = [];
    this.usual = 0;
    this.sinceUsual = 0;
    this.reset();
  }
  useLocalTranscription(recognize, onPartial) {
    // Leave a second for a breath or a pause while spelling a filename.
    // An early transcript that ends on “and” or “the” stretches it.
    this.pauseBlocks = 50;
    this.recognize = recognize;
    this.onPartial = onPartial;
  }
  unfinished(text) {
    return looksUnfinished(text);
  }
  discardTranscript() {
    this.pending?.controller.abort();
    this.pending = null;
  }
  discardTail() {
    this.tail?.controller.abort();
    this.tail = null;
  }
  discardPartial() {
    this.partialRequest?.controller.abort();
    this.partialRequest = null;
  }
  startPartial() {
    const controller = new AbortController();
    const request = { controller };
    const at = this.parts.length,
      voiced = this.voicedBlocks;
    this.partialRequest = request;
    Promise.resolve(
      this.recognize(
        wave(Buffer.concat(this.parts), this.rate),
        controller.signal,
      ),
    )
      .then((value) => {
        // A submitted or reset utterance clears partialRequest first.
        const text = heard(value).trim();
        if (this.partialRequest !== request) return;
        if (text) this.onPartial(text);
        this.compare(text, at, voiced);
      })
      .catch(() => {})
      .finally(() => {
        if (this.partialRequest === request) this.partialRequest = null;
      });
  }
  // Sound that goes on without a quiet second never ends an utterance by
  // itself. The same words a while later, with little voice in between, mean
  // the person has finished and the rest is the room.
  compare(text, at, voiced) {
    const last = this.words;
    const now = { text, at, voiced };
    if (!last || plain(last.text) !== plain(text))
      return void (this.words = now);
    const blocks = at - last.at;
    if (!text) {
      // No words at all, however loud: this is what the room sounds like.
      // Learn it, let go of the sound, and wait for a voice that stands out.
      if (blocks < wordless) return;
      this.idle = this.heard.slice(-steadyBlocks);
      this.learnUsual();
      const tail = this.parts.slice(-(preroll + onsetWindow));
      // Words from an earlier look at this sound leave the screen with it.
      this.onPartial?.("");
      this.reset();
      this.parts = tail;
      return;
    }
    // Still talking, in words Whisper hears the same way: “ummm”.
    if ((voiced - last.voiced) / blocks >= speechShare)
      return void (this.words = now);
    if (blocks >= (looksUnfinished(text) ? stableUnfinished : stablePause))
      this.finish();
  }
  startEarly() {
    this.attempts++;
    const controller = new AbortController();
    const clip = wave(Buffer.concat(this.parts), this.rate);
    // A timed-out clip already used the full Whisper budget. Report it
    // only if this pause ends the sentence. Other failures can retry.
    const pending = { controller };
    pending.result = Promise.resolve(this.recognize(clip, controller.signal))
      .then((value) => {
        const text = heard(value);
        if (this.pending === pending) this.hint = text;
        return text;
      })
      .catch((error) => {
        if (error?.cause?.name === "TimeoutError") pending.timeout = error;
      });
    this.pending = pending;
  }
  // Only the ending matters here. The whole clip is transcribed once, at the
  // end of the request.
  startTail() {
    const controller = new AbortController();
    const request = { controller };
    this.tail = request;
    const clip = wave(Buffer.concat(this.parts.slice(-tailBlocks)), this.rate);
    Promise.resolve(this.recognize(clip, controller.signal))
      .then((value) => {
        if (this.tail === request) this.hint = heard(value);
      })
      .catch(() => {});
  }
  async transcript(audio, signal, pending) {
    if (pending) {
      const text = await pending.result;
      signal.throwIfAborted();
      if (pending.timeout) throw pending.timeout;
      if (text) return text;
    }
    return heard(await this.recognize(audio, signal));
  }
  reset() {
    this.discardTranscript();
    this.discardPartial();
    this.discardTail();
    this.partialBlocks = 0;
    this.attempts = 0;
    this.parts = [];
    this.recent = [];
    this.hint = null;
    this.words = null;
    this.heard = [];
    this.voicedBlocks = 0;
    this.loud = 0;
    this.quiet = 0;
    this.active = false;
  }
  finish() {
    // The submitted turn now owns cancellation of the local request.
    const pending = this.pending;
    this.pending = null;
    const audio = wave(Buffer.concat(this.parts), this.rate);
    this.reset();
    this.submit(audio, pending);
  }
  begin(prefix, voiced) {
    this.start();
    this.parts = prefix;
    this.active = true;
    this.partialBlocks = voiced;
  }
  push(bytes) {
    const data = Buffer.from(bytes);
    if (data.length !== this.rate / 25) return;
    if (this.recognize) return this.listen(data);
    const loud = isLoud(data);
    this.parts.push(data);
    if (!this.active) {
      if (this.parts.length > 14) this.parts.shift();
      this.loud = loud ? this.loud + 1 : 0;
      if (this.loud >= 4) this.begin(this.parts, 0);
    } else {
      this.quiet = loud ? 0 : this.quiet + 1;
      if (this.quiet === this.pauseBlocks - 7) this.prepare?.();
      if (this.quiet >= this.pauseBlocks || this.parts.length >= 1500)
        this.finish();
    }
  }
  // Follow the room: drop quickly when it gets quieter, rise slowly so long
  // speech never becomes the new room level.
  hearRoom(rms) {
    if (rms < this.room) this.room += (rms - this.room) * roomFall;
    else this.room = Math.min(rms, this.room * roomRise);
    this.room = Math.max(this.room, 10);
    this.levels.push(rms);
    if (this.levels.length > steadyBlocks) this.levels.shift();
    if (this.levels.length === steadyBlocks) {
      // A fan or hum that never dips is the room. Speech rises and falls
      // between words, so it never passes the steadiness check.
      const low = Math.min(...this.levels);
      if (low > this.room && Math.max(...this.levels) < low * 2)
        this.room = low;
    }
  }
  pauseNeeded() {
    return looksUnfinished(this.hint) ? unfinishedPause : this.pauseBlocks;
  }
  // How loud the room gets in the last five seconds in which nobody spoke.
  // The few blocks before a voice is noticed can't move it much.
  hearUsual(rms) {
    this.idle.push(rms);
    if (this.idle.length > steadyBlocks) this.idle.shift();
    if (++this.sinceUsual >= usualEvery) this.learnUsual();
  }
  learnUsual() {
    this.sinceUsual = 0;
    if (this.idle.length < usualEvery) return;
    const sorted = this.idle.slice().sort((a, b) => a - b);
    this.usual = sorted[Math.floor(sorted.length * usualShare)];
  }
  listen(data) {
    const rms = level(data);
    const voiced =
      rms > Math.max(quietest, aboveRoom * this.room, aboveUsual * this.usual);
    this.hearRoom(rms);
    this.parts.push(data);
    if (!this.active) {
      this.hearUsual(rms);
      if (this.parts.length > preroll + onsetWindow) this.parts.shift();
      this.recent.push(voiced);
      if (this.recent.length > onsetWindow) this.recent.shift();
      const count = this.recent.filter(Boolean).length;
      const run =
        this.recent.length >= onsetRun &&
        this.recent.slice(-onsetRun).every(Boolean);
      if (count >= onsetVoiced || run) {
        // Keep 0.4 s before the first voiced block of the window.
        const lead = this.recent.length - this.recent.indexOf(true);
        // What started this is a voice. It doesn't count as the room.
        this.idle.splice(-this.recent.length);
        this.begin(this.parts.slice(-(lead + preroll)), count);
      }
      return;
    }
    this.heard.push(rms);
    if (this.heard.length > steadyBlocks) this.heard.shift();
    if (voiced) {
      // New words make an early transcript of the shorter clip stale.
      if (this.pending) this.discardTranscript();
      if (this.tail) this.discardTail();
      this.hint = null;
      this.quiet = 0;
      this.voicedBlocks++;
      this.partialBlocks++;
      if (
        this.onPartial &&
        this.partialBlocks >= partialEvery &&
        !this.partialRequest &&
        this.parts.length <= partialLimit
      ) {
        this.partialBlocks = 0;
        this.startPartial();
      }
    } else if (++this.quiet === 6 && this.attempts < earlyAttempts) {
      // Keep Listening and Stop visible throughout local dictation. Only
      // Whisper starts early. Actions wait for the end-of-speech boundary.
      this.startEarly();
    } else if (this.quiet === tailAfter && !this.pending && !this.tail) {
      this.startTail();
    }
    if (this.quiet >= this.pauseNeeded() || this.parts.length >= localLimit)
      this.finish();
  }
}
module.exports = { Speech, wave, isLoud, noTranscript, looksUnfinished };
