const $ = (id) => document.getElementById(id);
const panel = $("bar");
const wave = new Wave($("wave"));

let prefs,
  // What the pill is doing. Only the main process changes it, except for a
  // voice session that is starting here.
  mode = "idle",
  said = "",
  voice = false,
  audioReady = false,
  busy = false,
  stream,
  context,
  audioTimer,
  doneTimer,
  recordTimer,
  recorder,
  display,
  opening,
  displayVersion = 0,
  version = 0;
const video = document.createElement("video");
video.muted = true;

// The pill is always 240 by 42 and its round button never moves. Only a sheet
// or Settings makes the window larger, and it grows around the pill's top
// center. The window is transparent, so it must never be larger than what is
// drawn.
const compact = { width: 240, height: 42 };
let size = { ...compact };
function resize(width, height) {
  if (width === size.width && height === size.height) return;
  size = { width, height };
  sky.send("resize", width, height);
}
function fit() {
  const open = !$("sheet").hidden || !$("settings").hidden;
  panel.classList.toggle("open", open);
  if (!open) return resize(compact.width, compact.height);
  // A part of a pixel left over would let the page scroll and shift the pill.
  const height = Math.ceil(panel.getBoundingClientRect().height);
  if (height) resize(352, height);
  if (scrollY) scrollTo(0, 0);
}
new ResizeObserver(fit).observe(panel);
// Long pages scroll inside the sheet, so the pill stays in reach.
function setRoom() {
  const room = Math.max(160, (screen.availHeight || 800) - 24);
  $("settings").style.maxHeight = room + "px";
  $("sheet").style.maxHeight = room - 48 + "px";
}
setRoom();

function announce(text) {
  if ($("live").textContent !== text) $("live").textContent = text;
}
const voiceOff = () => !!prefs?.wayland || prefs?.voice === false;
function refresh() {
  const idle = mode === "idle";
  // Anything but rest turns the button into Stop, in the same place.
  const active = voice || busy || !idle;
  panel.classList.toggle("idle", idle);
  panel.classList.toggle("listening", mode === "listening");
  $("wave").hidden = mode !== "listening";
  $("rec").hidden = mode !== "recording";
  $("mark").hidden = !["working", "done"].includes(mode);
  $("mark").className = "st " + (mode === "done" ? "ok" : "go");
  $("said").hidden = mode === "listening";
  $("said").textContent = idle
    ? voiceOff()
      ? tr("Voice is off")
      : "Opensky"
    : said;
  const go = $("go");
  go.classList.toggle("mic", !active);
  go.classList.toggle("stop", active);
  go.replaceChildren(draw(active ? "stop" : "mic"));
  go.title = tr(active ? "Stop" : "Start listening");
  go.setAttribute("aria-label", go.title);
  go.disabled = !active && voiceOff();
  if (mode === "listening") wave.start();
  else wave.stop();
  fit();
}
function show(next, text = "") {
  clearTimeout(doneTimer);
  clearInterval(recordTimer);
  mode = next;
  said = text;
  if (!["idle", "listening"].includes(next)) closeSheet();
  announce(next === "listening" ? tr("Listening") : text);
  refresh();
}
function closeSheet() {
  $("sheet").hidden = true;
  $("sheet").dataset.kind = "";
  $("sheet").replaceChildren();
}
function openSheet(kind, ...nodes) {
  if (!$("settings").hidden) closeSettings();
  $("sheet").replaceChildren(...nodes.filter(Boolean));
  $("sheet").dataset.kind = kind;
  $("sheet").hidden = false;
  $("sheet").scrollTop = 0;
  refresh();
}
// A problem or a decision. The main process sends the words and names the
// action behind each button. Nothing here can approve anything.
function notice({ title, text, left, right, progress }) {
  mode = "idle";
  said = "";
  const button = (kind, b) =>
    btn(kind, b.label, () => {
      closeSheet();
      refresh();
      if (b.act === "settings") openSettings(b.page);
      else if (b.act === "mic") sky.invoke("permissions", "mic").catch(fail);
      else sky.send("next", b.act);
    });
  const buttons = [left && button("sec", left), right && button("pri", right)];
  openSheet(
    "notice",
    h("b.sh", null, title),
    h("p.sp2", { dir: "auto" }, text),
    progress !== undefined &&
      h(".prog", null, h("i", { style: `width:${progress}%` })),
    (left || right) && two(...buttons.filter(Boolean)),
  );
  announce(title + ". " + text);
}
// Something to say when the pill has nothing else to show. It never covers a
// problem or Settings, and never interrupts listening.
let offered,
  closing,
  settled = false;
function offer(data = offered) {
  offered = data;
  if (!data || !settled) return;
  if (voice || busy || starting !== undefined || mode !== "idle") return;
  if (!$("settings").hidden || !$("sheet").hidden) return;
  offered = undefined;
  notice(data);
  $("sheet").dataset.kind = "offer";
  closing = data.close;
  if (data.seen) sky.send("next", data.seen);
}
function fail(e) {
  notice({
    title: tr("That didn’t work"),
    text: tr(reason(e)),
    right: { label: tr("OK"), act: "dismiss" },
  });
}
// Replies, notes and the person's own words are shown by the words window.
// The pill only goes back to listening or rest.
function finish({ kind, text, notice: problem }) {
  clearTimeout(startErrorTimer);
  if (kind === "notice") return notice(problem);
  if (kind !== "done") return show(voice ? "listening" : "idle");
  show("done", text);
  doneTimer = setTimeout(() => {
    if (mode === "done") show(voice ? "listening" : "idle");
  }, 2000);
}

function release() {
  version++;
  releaseDisplay();
}
function releaseDisplay() {
  displayVersion++;
  if (recorder?.state === "recording") recorder.stop();
  display?.getTracks().forEach((t) => t.stop());
  display = null;
  video.srcObject = null;
  frameCanvas.width = 0;
  opening = null;
}
function reset() {
  release();
  clearTimeout(audioTimer);
  context?.close();
  context = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  voice = audioReady = busy = false;
  if (!["idle", "done"].includes(mode)) show("idle");
  refresh();
}
// The Mac can change microphones while Opensky listens: a headset, or the
// microphone of another computer. The stream that was open doesn't always
// follow, and then it only carries silence. So Opensky opens the microphone
// in use now, and lets go of the old one.
const open = {
  audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
};
async function inUse() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.find(
    (d) => d.kind === "audioinput" && d.deviceId === "default",
  )?.label;
}
let microphoneChanged;
navigator.mediaDevices.addEventListener?.("devicechange", () =>
  microphoneChanged?.(),
);
async function startVoice() {
  const v = version;
  const session = await sky.invoke("voice");
  if (v !== version || !session) return;
  voice = true;
  show("listening");
  const mic = await navigator.mediaDevices.getUserMedia(open);
  if (v !== version) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = mic;
  function audioFailed() {
    if (v !== version) return;
    sky.send("stop", "microphone");
    // Drop queued audio and release capture before the main process replies.
    reset();
  }
  const track = mic.getAudioTracks()[0];
  if (!track || track.readyState === "ended") return audioFailed();
  track.onended = audioFailed;
  // Even complete silence produces a block every 20 ms. Start the deadline
  // after permission is granted, and avoid scheduling a timer per block.
  let lastBlock = performance.now();
  function checkAudio() {
    if (v !== version) return;
    const remaining = 5000 - (performance.now() - lastBlock);
    if (remaining <= 0) return audioFailed();
    audioTimer = setTimeout(checkAudio, remaining);
  }
  checkAudio();
  const rate = session.rate || 24000;
  context = new AudioContext({ sampleRate: rate });
  await context.audioWorklet.addModule("audio.js");
  if (v !== version) return;
  const processor = new AudioWorkletNode(context, "pcm");
  processor.onprocessorerror = audioFailed;
  let source,
    quiet = 0,
    following = false,
    seen = await inUse().catch(() => undefined);
  if (v !== version) return;
  async function follow(anyway) {
    if (following || v !== version) return;
    following = true;
    try {
      const now = await inUse();
      if (v !== version || !now || (now === seen && !anyway)) return;
      const next = await navigator.mediaDevices.getUserMedia(open);
      const track = next.getAudioTracks()[0];
      if (v !== version || !track || track.readyState === "ended")
        return next.getTracks().forEach((t) => t.stop());
      seen = now;
      for (const old of stream.getTracks()) old.onended = null;
      track.onended = audioFailed;
      const before = source;
      source = context.createMediaStreamSource(next);
      source.connect(processor);
      before.disconnect();
      const gone = stream;
      stream = next;
      // A microphone can take a while to start. Give it time to be heard.
      lastBlock = performance.now() + 15000;
      gone.getTracks().forEach((t) => t.stop());
    } catch {
      // The microphone that's open stays in use.
    } finally {
      following = false;
    }
  }
  let changed;
  microphoneChanged = () => {
    if (v !== version) return;
    // Plugging in a headset reports several changes in a row.
    clearTimeout(changed);
    changed = setTimeout(follow, 500);
  };
  processor.port.onmessage = ({ data }) => {
    if (!voice || v !== version) return;
    if (data?.byteLength !== rate / 25) return audioFailed();
    // A new microphone keeps the time it was given to start.
    lastBlock = Math.max(lastBlock, performance.now());
    // An open microphone carries a little noise. Pure silence may be a
    // stream that was left behind, so it's opened again after 3 s and 30 s.
    // A microphone that is really muted stays quiet, and is then left alone
    // until the Mac changes to another one.
    if (new Int16Array(data).some(Boolean)) quiet = 0;
    else if (++quiet === 150 || quiet === 1500) follow(true);
    else if (quiet % 1500 === 0) follow();
    if (!audioReady) {
      audioReady = true;
      refresh();
    }
    wave.set(loudness(data));
    sky.send("audio", data);
  };
  source = context.createMediaStreamSource(stream);
  source.connect(processor).connect(context.destination);
  await context.resume();
  if (v === version && session.capture) await capture();
}
// The one button. At rest it starts listening, otherwise it stops.
$("go").onclick = async () => {
  if (voice || busy || mode !== "idle") return sky.send("stop");
  if (voiceOff()) return;
  await beginVoice();
};
// A second press while voice is still connecting would open another
// microphone that Stop never releases.
let starting;
// Stop clears the pill before a startup error shows. Only a new message or
// request may replace that error.
let startErrorTimer;
async function beginVoice() {
  if (starting === version) return;
  clearTimeout(startErrorTimer);
  if ($("sheet").dataset.kind === "offer") closeSheet();
  const requested = (starting = version);
  try {
    await startVoice();
  } catch (e) {
    // Stop can close the AudioContext while addModule is still loading.
    // A cancelled start must never shut down the next recording.
    if (requested !== version) return;
    sky.send("stop");
    startErrorTimer = setTimeout(() => fail(e), 60);
  } finally {
    if (starting === requested) starting = undefined;
  }
}
// Settings is a right-click away, so nothing on the pill moves on hover.
$("row").oncontextmenu = (e) => {
  e.preventDefault();
  if ($("settings").hidden) openSettings();
  else closeSettings();
};
document.onkeydown = (e) => {
  if (e.isComposing || e.key !== "Escape") return;
  if (!$("settings").hidden) settingsBack();
  else if (!$("sheet").hidden) {
    const { kind } = $("sheet").dataset;
    if (kind === "notice") sky.send("next", "dismiss");
    if (kind === "offer" && closing) sky.send("next", closing);
    closeSheet();
    refresh();
  } else sky.send("hide");
};
function capture() {
  if (opening) return opening;
  const v = displayVersion;
  opening = (async () => {
    const s = await navigator.mediaDevices
      .getDisplayMedia({ video: { frameRate: 24 }, audio: false })
      .catch((cause) => {
        if (v !== displayVersion) throw Error("Cancelled");
        throw Error("Opensky couldn’t see the screen.", { cause });
      });
    if (v !== displayVersion) {
      s.getTracks().forEach((t) => t.stop());
      throw Error("Cancelled");
    }
    display = s;
    s.getVideoTracks()[0].onended = () => {
      if (s === display) sky.send("stop");
    };
    video.srcObject = s;
    await video.play();
  })();
  // The next request starts over instead of repeating an old failure.
  opening.catch(() => {
    if (v === displayVersion) releaseDisplay();
  });
  return opening;
}
const frameCanvas = document.createElement("canvas");
async function media(kind, arg, fresh = false) {
  if (fresh) {
    // Bind every GNOME recording to a new verified source. Leave the voice
    // session and any newer recording alone on failure or cancellation.
    releaseDisplay();
    const current = displayVersion;
    try {
      return await media(kind, arg);
    } finally {
      if (current === displayVersion) releaseDisplay();
    }
  }
  await capture();
  if (kind === "record") {
    const parts = [];
    const blob = await new Promise((resolve, reject) => {
      recorder = new MediaRecorder(display, { mimeType: "video/webm" });
      const current = recorder;
      current.ondataavailable = (e) => parts.push(e.data);
      current.onerror = () => reject(Error("Recording failed"));
      current.onstop = () => resolve(new Blob(parts));
      current.start();
      setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, arg * 1000);
    });
    return blob.arrayBuffer();
  }
  const { videoWidth: w, videoHeight: h } = video;
  const c = kind === "crop" ? document.createElement("canvas") : frameCanvas;
  const r = kind === "crop" ? arg : { x: 0, y: 0, w: 1000, h: 1000 };
  const scale = kind === "crop" ? 1 : Math.min(1, 1440 / Math.max(w, h));
  const width = Math.max(1, Math.round(((w * r.w) / 1000) * scale));
  const height = Math.max(1, Math.round(((h * r.h) / 1000) * scale));
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  c.getContext("2d").drawImage(
    video,
    (w * r.x) / 1000,
    (h * r.y) / 1000,
    (w * r.w) / 1000,
    (h * r.h) / 1000,
    0,
    0,
    c.width,
    c.height,
  );
  return kind === "crop" ? c.toDataURL() : c.toDataURL("image/jpeg", 0.78);
}
function record(seconds) {
  const started = performance.now();
  const clock = (s) =>
    Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  const tick = () => {
    said = tr("Recording, {now} of {total}", {
      now: clock(
        Math.min(seconds, Math.floor((performance.now() - started) / 1000)),
      ),
      total: clock(seconds),
    });
    refresh();
  };
  show("recording");
  tick();
  announce(said);
  recordTimer = setInterval(tick, 500);
}
sky.on("ui", async (name, data) => {
  switch (name) {
    case "prefs":
      applyPrefs(data);
      break;
    case "open":
      openSettings(data);
      break;
    case "listen":
      if (!voice) beginVoice();
      break;
    case "review":
      // The question has its own window, right on top of the pill.
      if (data) show("waiting", tr("Waiting for you"));
      else if (mode === "waiting") show(voice ? "listening" : "working");
      break;
    case "status":
      clearTimeout(startErrorTimer);
      if (mode === "waiting" || mode === "recording") break;
      show("working", data);
      break;
    case "listening":
      if (voice) show("listening");
      break;
    case "answering":
      // The reply itself types out in the words window.
      clearTimeout(startErrorTimer);
      if (mode === "waiting" || mode === "recording") break;
      if (mode !== "working" || said !== tr("Answering"))
        show("working", tr("Answering"));
      break;
    case "record":
      record(data);
      break;
    case "end":
      finish(data);
      break;
    case "busy":
      busy = data;
      if (!busy && ["working", "recording", "waiting"].includes(mode))
        show(voice ? "listening" : "idle");
      refresh();
      break;
    case "offer":
      // Nothing to offer any more, for example after a rejected update.
      if (!data && $("sheet").dataset.kind === "offer") closeSheet();
      offer(data ?? null);
      break;
    case "update":
      // Progress stays where it is. Closing it doesn't stop the download.
      if ($("sheet").dataset.kind === "update")
        $("sheet").querySelector(".prog i").style.width = data.percent + "%";
      else if (!data.percent) {
        notice({ ...data, progress: 0 });
        $("sheet").dataset.kind = "update";
      }
      break;
    case "reset":
      reset();
      break;
    case "release":
      release();
      break;
    case "cancel":
      if (recorder?.state === "recording") recorder.stop();
      break;
    case "media":
      try {
        sky.send(
          "result",
          data.id,
          await media(data.kind, data.arg, data.fresh),
        );
      } catch (e) {
        sky.send("result", data.id, null, e.message);
      }
  }
});
refresh();
