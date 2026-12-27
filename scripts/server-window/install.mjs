// Installs the "T3 Code" app that opens the T3 on dev-box (main.cjs) and makes it the only T3 in Windows search.
// `node install.mjs` builds it; `--swap` also renames the PC's own T3 launcher to "Old PC chats" and repoints the Start menu.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

const here = import.meta.dirname;
const repo = NodePath.resolve(here, "../..");
const local = process.env.LOCALAPPDATA;
const releases = NodePath.join(local, "CustomT3", "releases");
const newest = NodeFS.readdirSync(releases)
  .filter((d) => NodeFS.existsSync(NodePath.join(releases, d, "runtime.txt")))
  .sort()
  .at(-1);
if (!newest) throw new Error(`no T3 release with a runtime under ${releases}`);
const runtime = NodeFS.readFileSync(NodePath.join(releases, newest, "runtime.txt"), "utf8").trim();
const target = NodePath.join(local, "Programs", "T3 Code");
const exe = NodePath.join(target, "T3 Code.exe");
const icon = NodePath.join(repo, "assets/prod/t3-black-windows.ico");

const link = (from, to) => {
  NodeFS.mkdirSync(to, { recursive: true });
  for (const entry of NodeFS.readdirSync(from, { withFileTypes: true })) {
    if (entry.name === "electron.exe" || entry.name === "default_app.asar") continue;
    const [a, b] = [NodePath.join(from, entry.name), NodePath.join(to, entry.name)];
    if (entry.isDirectory()) link(a, b);
    else if (!NodeFS.existsSync(b)) NodeFS.linkSync(a, b);
  }
};
link(runtime, target);

// A worktree links only part of the shared store, so fall back to the main checkout's copy.
const main = NodePath.dirname(
  NodeChildProcess.execFileSync(
    "git",
    ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8" },
  ).trim(),
);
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
const require = NodeModule.createRequire(NodePath.join(resedit, "package.json"));
const { NtExecutable, NtExecutableResource, Data, Resource } = require(resedit);
const image = NtExecutable.from(NodeFS.readFileSync(NodePath.join(runtime, "electron.exe")), {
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
const version = Resource.VersionInfo.fromEntries(resources.entries)[0];
version.setStringValues(version.getAllLanguagesForStringValues()[0], {
  FileDescription: "T3 Code",
  ProductName: "T3 Code",
  OriginalFilename: "T3 Code.exe",
});
version.outputToResourceEntries(resources.entries);
resources.outputResource(image);
NodeFS.writeFileSync(exe, Buffer.from(image.generate()));

const appDir = NodePath.join(target, "resources", "app");
NodeFS.mkdirSync(appDir, { recursive: true });
for (const f of ["main.cjs", "package.json"])
  NodeFS.copyFileSync(NodePath.join(here, f), NodePath.join(appDir, f));
NodeFS.copyFileSync(icon, NodePath.join(appDir, "icon.ico"));
console.log(`built ${exe}`);

if (process.argv.includes("--swap")) {
  const old = NodePath.join(local, "CustomT3", "Old PC chats.exe");
  const script = `
$ErrorActionPreference='Stop'
$desktop=[Environment]::GetFolderPath('Desktop'); $menu=[Environment]::GetFolderPath('Programs'); $sh=New-Object -ComObject WScript.Shell
if (Test-Path "$desktop\\T3 Code.exe") { Move-Item "$desktop\\T3 Code.exe" '${old}' -Force }
if (Test-Path '${old}') { $o=$sh.CreateShortcut("$menu\\Old PC chats.lnk"); $o.TargetPath='${old}'; $o.Save() }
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
  console.log("swapped: Start menu T3 Code opens the server; the PC's own T3 is Old PC chats");
}
