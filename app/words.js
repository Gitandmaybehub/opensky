// Words on the screen. The main process sends what to show and this page
// types it out, then reports its size so the window can fit it exactly.
// Replies are data: they go in as text, never as markup.
const $ = (id) => document.getElementById(id);
// The page's own small builder. Text always goes in as text. It doesn't load
// ui.js, whose names would clash with the "words" bridge.
function h(name, props, ...children) {
  const [tag, ...classes] = name.split(".");
  const node = document.createElement(tag);
  if (classes.length) node.className = classes.join(" ");
  for (const [key, value] of Object.entries(props || {}))
    if (key.startsWith("on")) node[key] = value;
    else node.setAttribute(key, value);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}
// Corner shapes follow the system. Only macOS uses the round ones.
function setPlatform(platform) {
  document.documentElement.classList.toggle("win", platform !== "darwin");
}
const pill = $("pill");
const area = $("text");
const still = matchMedia("(prefers-reduced-motion: reduce)");

let look = { size: "medium", mine: true, stay: "while" },
  // The latest reply and how much of it is on screen.
  target = "",
  shown = 0,
  final = false,
  typer,
  stayTimer,
  stayUntil = 0,
  noteTimer,
  held = false,
  over = false,
  last = "";

// Only bold, list lines and https addresses get any formatting.
function inline(text) {
  return text
    .split(/(\*\*[^*\n]+\*\*|https:\/\/[^\s<>"”)\]]+[^\s<>"”)\].,;:!?])/)
    .filter(Boolean)
    .map((part) =>
      part.startsWith("**") && part.endsWith("**") && part.length > 4
        ? h("b", null, part.slice(2, -2))
        : part.startsWith("https://")
          ? h(
              "a",
              {
                role: "link",
                onclick: (e) => {
                  e.stopPropagation();
                  words.send("words:link", part);
                },
              },
              part,
            )
          : part,
    );
}
function reply(text) {
  const nodes = [];
  let list;
  for (const line of text.split("\n")) {
    const item = /^\s*(?:([-*•])|\d+[.)])\s+(.+)/.exec(line);
    if (item) {
      const kind = item[1] ? "ul" : "ol";
      if (list?.localName !== kind) nodes.push((list = h(kind)));
      list.append(h("li", null, ...inline(item[2])));
      continue;
    }
    list = null;
    const plain = line.trim().replace(/^#{1,6}\s+/, "");
    if (plain) nodes.push(h("p", null, ...inline(plain)));
  }
  return nodes;
}

// Tell the main process how much room the words need, including the shadow.
function report() {
  const empty = $("you").hidden && $("status").hidden && $("reply").hidden;
  pill.hidden = empty && $("note").hidden;
  let width = 0,
    height = 0;
  if (!pill.hidden) {
    const box = pill.getBoundingClientRect();
    const room =
      2 * (parseFloat(getComputedStyle(document.body).paddingLeft) || 18);
    width = Math.ceil(box.width + room);
    height = Math.ceil(box.height + room);
  }
  const key = width + "x" + height;
  if (key !== last) {
    last = key;
    words.send("words:size", width, height);
  }
  hold(final && !$("reply").hidden);
}
function hold(on) {
  if (on === held) return;
  held = on;
  words.send("words:hold", on);
}
function drawReply() {
  const typing = shown < target.length || !final;
  const nodes = reply(target.slice(0, shown));
  if (typing) {
    const dot = h("i.dot", { "aria-hidden": "true" });
    const end = nodes.at(-1);
    const block = end?.localName === "p" ? end : end?.lastChild;
    if (block) block.append(dot);
    else nodes.push(h("p", null, dot));
  }
  $("reply").replaceChildren(...nodes);
  $("reply").hidden = false;
  // Keep the newest line in view while it types. Once it's done, people can
  // scroll back with the wheel.
  if (typing) area.scrollTop = area.scrollHeight;
  report();
}
function type() {
  typer = undefined;
  const waiting = target.length - shown;
  if (waiting > 0) {
    // About 50 letters a second. When a lot is waiting, catch up quickly
    // until about 80 are left, so a long reply doesn't crawl.
    shown += still.matches
      ? waiting
      : waiting > 80
        ? Math.max(4, Math.ceil((waiting - 80) / 10))
        : 1;
    drawReply();
  }
  if (shown < target.length) typer = setTimeout(type, 20);
  else if (final) done();
}
function done() {
  drawReply();
  $("live").textContent = target;
  stayUntil = 0;
  if (look.stay !== "click") wait(6000 + 55 * target.length);
}
function wait(ms) {
  clearTimeout(stayTimer);
  stayUntil = Date.now() + ms;
  if (!over) stayTimer = setTimeout(clear, ms);
}
function clearReply() {
  clearTimeout(typer);
  clearTimeout(stayTimer);
  typer = stayTimer = undefined;
  target = "";
  shown = 0;
  final = false;
  stayUntil = 0;
  $("reply").hidden = true;
  $("reply").replaceChildren();
}
function clearNote() {
  clearTimeout(noteTimer);
  $("note").hidden = true;
  $("note").textContent = "";
}
function setYou(text) {
  $("you").textContent = text;
  $("you").hidden = !text || !look.mine;
}
function clear() {
  clearReply();
  clearNote();
  setYou("");
  $("status").hidden = true;
  $("status").textContent = "";
  report();
}

pill.onclick = () => {
  clear();
  words.send("words:dismiss");
};
// The timer waits while the pointer is over the words.
pill.onmouseenter = () => {
  over = true;
  if (stayUntil) {
    clearTimeout(stayTimer);
    stayUntil = Math.max(1000, stayUntil - Date.now());
  }
};
pill.onmouseleave = () => {
  over = false;
  if (stayUntil) wait(stayUntil);
};

words.on((data) => {
  if (!data || typeof data !== "object") return;
  switch (data.kind) {
    case "look": {
      const size = ["small", "medium", "large"].includes(data.size)
        ? data.size
        : "medium";
      look = { ...data, size, mine: data.mine !== false };
      document.body.className = size;
      document.documentElement.lang = data.locale || "";
      if (data.platform) setPlatform(data.platform);
      if (!look.mine) setYou("");
      report();
      break;
    }
    case "you": {
      const text = typeof data.text === "string" ? data.text : "";
      // A reply that is still typing finishes first. Its words would only be
      // pushed around by these.
      if (text && !final && !$("reply").hidden) break;
      // A new request starts. A finished reply or a note makes room for it.
      if (text && final) clearReply();
      clearNote();
      setYou(text);
      if (!text) {
        $("status").hidden = true;
        $("status").textContent = "";
      }
      report();
      break;
    }
    case "status": {
      const text = typeof data.text === "string" ? data.text : "";
      $("status").textContent = text;
      $("status").hidden = !text || $("reply").hidden === false;
      report();
      break;
    }
    case "reply": {
      const text = typeof data.text === "string" ? data.text : "";
      clearNote();
      setYou("");
      $("status").hidden = true;
      // A new reply, or the model started over.
      if (final || !text.startsWith(target.slice(0, shown))) {
        const keep = final ? 0 : common(text, target.slice(0, shown));
        clearReply();
        shown = keep;
      }
      clearTimeout(stayTimer);
      stayUntil = 0;
      target = text;
      final = !!data.final;
      if (!text && final) {
        clearReply();
        report();
        break;
      }
      clearTimeout(typer);
      type();
      break;
    }
    case "note": {
      const text = typeof data.text === "string" ? data.text : "";
      clearReply();
      setYou("");
      $("status").hidden = true;
      clearNote();
      if (text) {
        $("note").textContent = text;
        $("note").hidden = false;
        $("live").textContent = text;
        noteTimer = setTimeout(() => {
          clearNote();
          report();
        }, 4000);
      }
      report();
      break;
    }
    case "clear":
      clear();
  }
});
function common(a, b) {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}
