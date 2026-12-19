// Fetches CUA Driver (trycua/cua, MIT) for the macOS installer. Pinned: the
// release tarball and the license must match their SHA-256 before anything
// is written. The universal binary serves both arm64 and x64, thinned with
// lipo when it is installed.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { digest, os } = require("./native-build");

const version = "0.76.7";
const tag = "cua-driver-rs-v" + version;
const release = {
  url:
    "https://github.com/trycua/cua/releases/download/" +
    tag +
    "/cua-driver-rs-" +
    version +
    "-darwin-universal-binary.tar.gz",
  sha256: "71958881656f428ef9eb868fc7ef5add47199fdfe432fb942b557714dff6a7da",
};
const license = {
  url: "https://raw.githubusercontent.com/trycua/cua/" + tag + "/LICENSE.md",
  sha256: "c0779290c1d4783169aa3dbfb55feb505e563ef8a004bbf55298ceffcfbda8d9",
};
const arches = { arm64: "arm64", x64: "x86_64" };

async function fetchPinned({ url, sha256 }, what) {
  const res = await fetch(url);
  if (!res.ok) throw Error(what + " download returned " + res.status + ".");
  const data = Buffer.from(await res.arrayBuffer());
  if (digest(data) !== sha256)
    throw Error("The downloaded " + what + " does not match its checksum.");
  return data;
}

function run(program, args) {
  const { status, error } = spawnSync(program, args, { stdio: "inherit" });
  if (error) throw error;
  if (status) throw Error(program + " exited with " + status + ".");
}

const hasLipo = () => !spawnSync("lipo", ["-info", "/bin/ls"]).error;

// One stamp per arch says which tarball each binary came from, since a
// thinned binary has a different hash from the one in the tarball.
async function main() {
  if (os !== "mac") {
    console.log("CUA Driver is packaged on macOS only.");
    return;
  }
  const outputs = Object.keys(arches).map((arch) => ({
    arch,
    dir: join(__dirname, "..", "vendor", "cua", "mac-" + arch),
  }));
  const stampFor = (dir) => join(dir, ".release");
  const binaryOk = (dir) => {
    try {
      const stamp = JSON.parse(fs.readFileSync(stampFor(dir), "utf8"));
      return (
        stamp.release === release.sha256 &&
        digest(fs.readFileSync(join(dir, "cua-driver"))) === stamp.binary &&
        digest(fs.readFileSync(join(dir, "LICENSE"))) === license.sha256
      );
    } catch {
      return false;
    }
  };
  if (outputs.every(({ dir }) => binaryOk(dir))) {
    console.log("CUA Driver " + version + " is up to date in vendor/cua");
    return;
  }
  console.log("Downloading CUA Driver " + version);
  const tarball = await fetchPinned(release, "CUA Driver release");
  const text = await fetchPinned(license, "CUA Driver license");
  const work = fs.mkdtempSync(join(tmpdir(), "opensky-cua-"));
  try {
    const archive = join(work, "cua.tar.gz");
    fs.writeFileSync(archive, tarball);
    run("tar", ["-xzf", archive, "-C", work, "cua-driver"]);
    const universal = join(work, "cua-driver");
    const lipo = hasLipo();
    for (const { arch, dir } of outputs) {
      fs.mkdirSync(dir, { recursive: true });
      const binary = join(dir, "cua-driver");
      fs.rmSync(binary, { force: true });
      if (lipo)
        run("lipo", [universal, "-thin", arches[arch], "-output", binary]);
      else fs.copyFileSync(universal, binary);
      fs.chmodSync(binary, 0o755);
      fs.writeFileSync(join(dir, "LICENSE"), text);
      fs.writeFileSync(
        stampFor(dir),
        JSON.stringify({
          release: release.sha256,
          binary: digest(fs.readFileSync(binary)),
        }),
      );
    }
    console.log("CUA Driver " + version + " is in vendor/cua");
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
