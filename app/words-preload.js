// The words window only hears "words" and can only report its size, whether
// the pointer may reach it, a dismissal and a web address to open.
const { contextBridge, ipcRenderer: ipc } = require("electron");
const names = ["words:size", "words:hold", "words:dismiss", "words:link"];
contextBridge.exposeInMainWorld("words", {
  on: (fn) => {
    ipc.on("words", (_, data) => fn(data));
  },
  send: (name, ...args) => {
    if (!names.includes(name)) return;
    if (
      name === "words:link" &&
      !(typeof args[0] === "string" && args[0].startsWith("https://"))
    )
      return;
    ipc.send(name, ...args);
  },
});
