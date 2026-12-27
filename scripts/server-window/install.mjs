// Installs the "T3 Code" app that opens the T3 on dev-box (main.cjs) and makes it the only T3 in Windows search.
// `node install.mjs` builds it; `--swap` also renames the PC's own T3 launcher to "Old PC chats" and repoints the Start menu.
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

const here = import.meta.dirname;
const repo = path.resolve(here, "../..");
const local = process.env.LOCALAPPDATA;
const releases = path.join(local, "CustomT3", "releases");
const newest = fs.readdirSync(releases).filter((d) => fs.existsSync(path.join(releases, d, "runtime.txt"))).sort().at(-1);
if (!newest) throw new Error(`no T3 release with a runtime under ${releases}`);
const runtime = fs.readFileSync(path.join(releases, newest, "runtime.txt"), "utf8").trim();
const target = path.join(local, "Programs", "T3 Code");
const exe = path.join(target, "T3 Code.exe");
const icon = path.join(repo, "assets/prod/t3-black-windows.ico");

const link = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (entry.name === "electron.exe" || entry.name === "default_app.asar") continue;
    const [a, b] = [path.join(from, entry.name), path.join(to, entry.name)];
    if (entry.isDirectory()) link(a, b);
    else if (!fs.existsSync(b)) fs.linkSync(a, b);
  }
};
link(runtime, target);

// A worktree links only part of the shared store, so fall back to the main checkout's copy.
const main = path.dirname(execFileSync("git", ["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim());
const resedit = [repo, main]
  .map((d) => path.join(d, "node_modules/.pnpm"))
  .flatMap((d) => (fs.existsSync(d) ? fs.readdirSync(d).filter((n) => n.startsWith("resedit@")).map((n) => path.join(d, n, "node_modules/resedit")) : []))
  .find((d) => fs.existsSync(path.join(d, "package.json")));
if (!resedit) throw new Error("resedit is not installed: run pnpm install in the main checkout");
const require = createRequire(path.join(resedit, "package.json"));
const { NtExecutable, NtExecutableResource, Data, Resource } = require(resedit);
const image = NtExecutable.from(fs.readFileSync(path.join(runtime, "electron.exe")), { ignoreCert: true });
const resources = NtExecutableResource.from(image);
const group = Resource.IconGroupEntry.fromEntries(resources.entries)[0];
Resource.IconGroupEntry.replaceIconsForResource(resources.entries, group.id, group.lang, Data.IconFile.from(fs.readFileSync(icon)).icons.map((i) => i.data));
const version = Resource.VersionInfo.fromEntries(resources.entries)[0];
version.setStringValues(version.getAllLanguagesForStringValues()[0], { FileDescription: "T3 Code", ProductName: "T3 Code", OriginalFilename: "T3 Code.exe" });
version.outputToResourceEntries(resources.entries);
resources.outputResource(image);
fs.writeFileSync(exe, Buffer.from(image.generate()));

const appDir = path.join(target, "resources", "app");
fs.mkdirSync(appDir, { recursive: true });
for (const f of ["main.cjs", "package.json"]) fs.copyFileSync(path.join(here, f), path.join(appDir, f));
fs.copyFileSync(icon, path.join(appDir, "icon.ico"));
console.log(`built ${exe}`);

if (process.argv.includes("--swap")) {
  const old = path.join(local, "CustomT3", "Old PC chats.exe");
  const script = `
$ErrorActionPreference='Stop'
$desktop=[Environment]::GetFolderPath('Desktop'); $menu=[Environment]::GetFolderPath('Programs'); $sh=New-Object -ComObject WScript.Shell
if (Test-Path "$desktop\\T3 Code.exe") { Move-Item "$desktop\\T3 Code.exe" '${old}' -Force }
if (Test-Path '${old}') { $o=$sh.CreateShortcut("$menu\\Old PC chats.lnk"); $o.TargetPath='${old}'; $o.Save() }
$s=$sh.CreateShortcut("$menu\\T3 Code.lnk"); $s.TargetPath='${exe}'; $s.Arguments=''; $s.WorkingDirectory='${target}'; $s.IconLocation='${exe},0'; $s.Description='T3 on the server'; $s.Save()
`;
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { stdio: ["ignore", "inherit", "ignore"] });
  console.log("swapped: Start menu T3 Code opens the server; the PC's own T3 is Old PC chats");
}
