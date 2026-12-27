// Installs the "T3 Code" app that opens the T3 on dev-box (main.cjs): the official Electron build of the version
// apps/desktop names, with our icon and name. `node install.mjs` installs it and points the Start menu at it;
// `node install.mjs --to <folder>` only builds it in that folder.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const here = import.meta.dirname;
const repo = NodePath.resolve(here, "../..");
const to = process.argv.indexOf("--to");
if (to >= 0 && !process.argv[to + 1]) throw new Error("--to needs a folder");
const target =
  to >= 0
    ? NodePath.resolve(process.argv[to + 1])
    : NodePath.join(process.env.LOCALAPPDATA, "Programs", "T3 Code");
const exe = NodePath.join(target, "T3 Code.exe");
const icon = NodePath.join(repo, "assets/prod/t3-black-windows.ico");

// Windows locks a running program: say so before downloading anything.
if (NodeFS.existsSync(exe)) {
  try {
    NodeFS.closeSync(NodeFS.openSync(exe, "r+"));
  } catch (error) {
    throw new Error(`close T3 Code first: ${exe} is in use`, { cause: error });
  }
}

// A worktree links only part of the shared store, so fall back to the main checkout's copy.
const main = NodePath.dirname(
  NodeChildProcess.execFileSync(
    "git",
    ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  ).trim(),
);
const installed = (path) =>
  [repo, main].map((d) => NodePath.join(d, path)).find((d) => NodeFS.existsSync(d));

// The version comes from apps/desktop, its checksum from the electron package the lockfile pins.
const wanted = JSON.parse(
  NodeFS.readFileSync(NodePath.join(repo, "apps/desktop/package.json"), "utf8"),
).dependencies.electron;
const checksums = installed("apps/desktop/node_modules/electron/checksums.json");
if (!checksums) throw new Error("electron is not installed: run pnpm install in the main checkout");
const zipName = `electron-v${wanted}-win32-x64.zip`;
const sha256 = JSON.parse(NodeFS.readFileSync(checksums, "utf8"))[zipName];
if (!sha256) throw new Error(`no checksum for ${zipName}: run pnpm install in the main checkout`);

const resedit = [repo, main]
  .map((d) => NodePath.join(d, "node_modules/.pnpm"))
  .flatMap((d) =>
    NodeFS.existsSync(d)
      ? NodeFS.readdirSync(d)
          .filter((n) => n.startsWith("resedit@"))
          .map((n) => NodePath.join(d, n, "node_modules/resedit"))
      : [],
  )
  .find((d) => NodeFS.existsSync(NodePath.join(d, "package.json")));
if (!resedit) throw new Error("resedit is not installed: run pnpm install in the main checkout");

const url = `https://github.com/electron/electron/releases/download/v${wanted}/${zipName}`;
console.log(`downloading ${url}`);
const response = await fetch(url);
if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
const zip = Buffer.from(await response.arrayBuffer());
if (NodeCrypto.createHash("sha256").update(zip).digest("hex") !== sha256)
  throw new Error(`${zipName} does not match its checksum`);

const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-electron-"));
const unpacked = NodePath.join(scratch, "electron");
try {
  NodeFS.mkdirSync(unpacked);
  NodeFS.writeFileSync(NodePath.join(scratch, zipName), zip);
  // Windows' own tar reads zip files; Git's does not.
  NodeChildProcess.execFileSync(
    NodePath.join(process.env.SystemRoot, "System32", "tar.exe"),
    ["-xf", NodePath.join(scratch, zipName), "-C", unpacked],
    { stdio: "inherit" },
  );
  NodeFS.cpSync(unpacked, target, {
    recursive: true,
    filter: (from) => !["electron.exe", "default_app.asar"].includes(NodePath.basename(from)),
  });

  const require = NodeModule.createRequire(NodePath.join(resedit, "package.json"));
  const { NtExecutable, NtExecutableResource, Data, Resource } = require(resedit);
  const image = NtExecutable.from(NodeFS.readFileSync(NodePath.join(unpacked, "electron.exe")), {
    ignoreCert: true,
  });
  const resources = NtExecutableResource.from(image);
  const group = Resource.IconGroupEntry.fromEntries(resources.entries)[0];
  Resource.IconGroupEntry.replaceIconsForResource(
    resources.entries,
    group.id,
    group.lang,
    Data.IconFile.from(NodeFS.readFileSync(icon)).icons.map((i) => i.data),
  );
  const versionInfo = Resource.VersionInfo.fromEntries(resources.entries)[0];
  versionInfo.setStringValues(versionInfo.getAllLanguagesForStringValues()[0], {
    FileDescription: "T3 Code",
    ProductName: "T3 Code",
    OriginalFilename: "T3 Code.exe",
  });
  versionInfo.outputToResourceEntries(resources.entries);
  resources.outputResource(image);
  NodeFS.writeFileSync(exe, Buffer.from(image.generate()));
} finally {
  NodeFS.rmSync(scratch, { recursive: true, force: true });
}

const appDir = NodePath.join(target, "resources", "app");
NodeFS.mkdirSync(appDir, { recursive: true });
for (const f of ["main.cjs", "package.json"])
  NodeFS.copyFileSync(NodePath.join(here, f), NodePath.join(appDir, f));
NodeFS.copyFileSync(icon, NodePath.join(appDir, "icon.ico"));
console.log(`built ${exe} (Electron ${wanted})`);

if (to < 0) {
  const script = `
$ErrorActionPreference='Stop'
$menu=[Environment]::GetFolderPath('Programs'); $sh=New-Object -ComObject WScript.Shell
$s=$sh.CreateShortcut("$menu\\T3 Code.lnk"); $s.TargetPath='${exe}'; $s.Arguments=''; $s.WorkingDirectory='${target}'; $s.IconLocation='${exe},0'; $s.Description='T3 on the server'; $s.Save()
`;
  NodeChildProcess.execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    { stdio: ["ignore", "inherit", "ignore"] },
  );
}
