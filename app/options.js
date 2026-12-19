const { languageCode } = require("./languages");
const { pointerMode } = require("./input-guard");

// Settings apply one at a time, as soon as someone changes them. Each has its
// own check, so a window can't store anything else.
const flag = (value) => typeof value === "boolean";
const options = {
  voice: flag,
  autoListen: flag,
  localVoice: flag,
  slow: flag,
  shareControls: flag,
  automaticUpdates: flag,
  reviewMode: (value) => ["matters", "all", "never"].includes(value),
  speed: (value) => ["", "priority", "ultrafast"].includes(value),
  pointerMode: (value) => value === pointerMode(value),
  language: (value) =>
    typeof value === "string" && languageCode(value) === value,
  preferences: (value) => typeof value === "string" && value.length <= 3000,
  show: (value) => ["bar", "dock", "both"].includes(value),
  wordsSize: (value) => ["small", "medium", "large"].includes(value),
  showMyWords: flag,
  replyStay: (value) => ["while", "click"].includes(value),
  wordsPlace: (value) => ["top", "bottom"].includes(value),
  keepButton: flag,
  keepListening: flag,
  background: flag,
  agentRequests: flag,
  setupStep: (value) =>
    typeof value === "string" && /^[a-z]{1,20}$/.test(value),
};
// How words look on the screen. Reset puts all of these back.
const wordsOptions = [
  "wordsSize",
  "showMyWords",
  "replyStay",
  "wordsPlace",
  "keepButton",
];
function setOption(config, name, value) {
  if (name === "wordsReset" && value === true) {
    const next = { ...config };
    for (const key of wordsOptions) delete next[key];
    return next;
  }
  if (!Object.hasOwn(options, name) || !options[name](value))
    throw Error("That setting couldn’t be changed.");
  const next = { ...config, [name]: value };
  // This is their own choice now, so an update leaves it alone.
  if (name === "reviewMode") next.asksLess = true;
  return next;
}
module.exports = { setOption, wordsOptions };
