const fs = require("node:fs");
const { Resvg } = require("@resvg/resvg-js");
for (const [source, target, width] of [
  ["assets/icon.svg", "assets/tray.png", 36],
  ["assets/icon.svg", "assets/icon.png", 1024],
  // The Mac menu bar button. "Template" lets macOS color it for the bar.
  ["assets/wave.svg", "assets/waveTemplate.png", 18],
  ["assets/wave.svg", "assets/waveTemplate@2x.png", 36],
  ["assets/wave-on.svg", "assets/waveOn.png", 18],
  ["assets/wave-on.svg", "assets/waveOn@2x.png", 36],
]) {
  const svg = new Resvg(fs.readFileSync(source), {
    fitTo: { mode: "width", value: width },
    font: { defaultFontFamily: "Arial" },
  });
  fs.writeFileSync(target, svg.render().asPng());
}
