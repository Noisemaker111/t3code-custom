// Looks for this server's logins in a box image before it is saved, by file name and by value.
// The image is given hashes of the values, never the values. Nothing found is printed but its path.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const WORD = /[A-Za-z0-9_.-]{16,}/g;
const LOGIN_NAME = /key|token|secret|password|credential|auth|bearer/i;
const LARGEST = 32 << 20;
const FILES = [
  ".secrets",
  ".cli-proxy-api",
  ".ssh",
  ".claude/.credentials.json",
  ".claude.json",
  ".codex/auth.json",
  ".config/gh/hosts.yml",
  ".config/opencode/service.json",
  ".git-credentials",
  ".local/share/opencode",
  ".netrc",
  ".npmrc",
  ".t3/userdata/boxes/key",
  ".t3/userdata/providers",
  ".t3/userdata/secrets",
  "cliproxyapi",
];
const NAMES =
  /^(\.credentials\.json|auth\.json|access-key\.txt|.*-(api-)?key\.txt|hosts\.yml|\.git-credentials|\.netrc|service\.json|.*oauth.*token.*|(id|.*)_(rsa|ed25519|ecdsa)|\.env(\.local)?)$/;
const FOLDERS = /^(\.secrets|\.cli-proxy-api|\.ssh|cliproxyapi)$/;

const hash = (word) => NodeCrypto.createHash("sha256").update(word).digest("hex").slice(0, 24);
/** A value made for a machine, not a word or a version. */
const isValue = (word) => /[0-9]/.test(word) && /[A-Za-z]/.test(word);

function* filesIn(path, skip) {
  const info = NodeFS.lstatSync(path, { throwIfNoEntry: false });
  if (info?.isFile()) yield [path, info];
  if (!info?.isDirectory()) return;
  let names = [];
  try {
    names = NodeFS.readdirSync(path);
  } catch {} // Not readable by the box's user, so not something this server's copy put there.
  for (const name of names) if (!skip.has(name)) yield* filesIn(NodePath.join(path, name), skip);
}

const words = (text) => (text.match(WORD) ?? []).filter(isValue);

function loginsInJson(value, named, out) {
  if (typeof value === "string" && named) out.push(...words(value));
  if (value === null || typeof value !== "object") return;
  for (const [name, inner] of Object.entries(value)) {
    loginsInJson(inner, named || LOGIN_NAME.test(name), out);
  }
}

/** Hashes of every login value this server's own files hold. */
export function loginHashes(home) {
  const out = [];
  const skip = new Set(["logs", "log", "repos", "snapshot", "static", "skills", "brain"]);
  for (const rel of FILES) {
    for (const [file, info] of filesIn(NodePath.join(home, rel), skip)) {
      if (info.size > 1 << 20 || /\.pub$|known_hosts|authorized_keys|\.db/.test(file)) continue;
      const text = NodeFS.readFileSync(file, "utf8");
      try {
        loginsInJson(JSON.parse(text), false, out);
        continue;
      } catch {} // Not JSON: keys on their own, or lines that name one.
      const whole = /\.txt$|key$|_ed25519$|_rsa$|token$|github-app\.pem$/.test(file);
      for (const line of text.split("\n")) {
        if (whole || LOGIN_NAME.test(line) || /^\s*- /.test(line)) out.push(...words(line));
      }
    }
  }
  return [...new Set(out)].map(hash);
}

/** Paths under `roots` that are named like a login or hold one of the values. */
export function findLogins(roots, hashes) {
  const known = new Set(hashes);
  const found = [];
  for (const root of roots) {
    for (const [file, info] of filesIn(root, new Set(["proc", "sys"]))) {
      const packaged = /[\\/](node_modules|installs|toolchains)[\\/]/.test(file);
      const named =
        NAMES.test(NodePath.basename(file)) ||
        NodePath.dirname(file)
          .split(NodePath.sep)
          .some((part) => FOLDERS.test(part));
      if (named && !packaged && info.size > 0) found.push(`${file} (by name)`);
      if (info.size > LARGEST || /\.(pack|idx|rev)$/.test(file)) continue;
      let text = "";
      try {
        text = NodeFS.readFileSync(file, "latin1");
      } catch {
        continue;
      }
      if (words(text).some((word) => known.has(hash(word)))) found.push(`${file} (by value)`);
    }
  }
  return found;
}

if (process.argv[2] === "scan") {
  const hashes = JSON.parse(NodeFS.readFileSync(0, "utf8"));
  console.log(JSON.stringify(findLogins(process.argv.slice(3), hashes)));
}
