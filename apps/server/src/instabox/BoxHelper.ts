/**
 * Run with `node` on both the server and the box, so both describe a checkout the same way. JSON in and
 * out, except the git packs. Text because a box has no copy of this repository: no backticks inside.
 */
export const BOX_HELPER = String.raw`
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";

const [command, argument] = process.argv.slice(2);
const ADMIN_FILES = ["HEAD", "MERGE_HEAD", "MERGE_MSG", "MERGE_MODE", "CHERRY_PICK_HEAD", "REVERT_HEAD", "ORIG_HEAD", "SQUASH_MSG"];
const ADMIN_FOLDERS = ["rebase-merge", "rebase-apply", "sequencer"];
const IGNORED_FOLDER_BYTES = 20 * 1024 * 1024;
const IGNORED_FOLDER_FILES = 2000;
/** Build/cache directories that are never synced when ignored or in plain folders. */
const SKIP_IGNORED_DIRS = new Set([
  "node_modules", ".git", ".blood", ".cache", ".vite-plus", ".runs",
  ".next", ".nuxt", ".turbo", "__pycache__", ".pytest_cache",
  ".mypy_cache", ".ruff_cache", ".gradle", ".venv", "venv", "target",
]);
const isCoreDump = (rel) => {
  const name = path.basename(rel);
  return name === "core" || /^core\.\d+$/.test(name);
};
const CHECKOUT_DEPTH = 4;
/** Programs that walk whole folders. One that does not name a project is not looking for that project. */
const SEARCHERS = ["grep", "rg", "ripgrep", "ugrep", "ag", "find", "fd", "fdfind", "du", "tree", "ls", "wc"];
/** A program that opens this many projects, each within this time of the last, is going through them all. */
const SWEEP_PROJECTS = 3;
const SWEEP_GAP_MS = 2000;
/** Folders watched for changes at most; each takes a little of the box's memory. */
const WATCHED_FOLDERS = 50000;
const WATCH_SETTLE_MS = 200;

const fail = (text) => { process.stderr.write(text + "\n"); process.exit(1); };
const run = (root, args, options = {}) => spawnSync("git", ["-C", root, ...args], { maxBuffer: 1 << 30, ...options });
const git = (root, args, options) => {
  const r = run(root, args, options);
  if (r.status !== 0) fail("git " + args.slice(0, 3).join(" ") + " in " + root + ": " + String(r.stderr ?? r.error).trim().slice(0, 600));
  return r.stdout;
};
const zlist = (buffer) => buffer.toString("utf8").split("\0").filter(Boolean);
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".new", JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(file + ".new", file);
};
const request = () => JSON.parse(fs.readFileSync(0, "utf8"));
const readSome = (buffer, from, length) => {
  for (;;) {
    try { return fs.readSync(0, buffer, from, length, null); }
    catch (error) {
      if (error.code === "EOF") return 0;
      if (error.code !== "EAGAIN") throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
};
const readExactly = (length) => {
  const buffer = Buffer.alloc(length);
  for (let at = 0; at < length;) {
    const read = readSome(buffer, at, length - at);
    if (read === 0) fail("the other side stopped sending");
    at += read;
  }
  return buffer;
};
const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };

const signature = (file, info) =>
  info.isSymbolicLink() ? "l:" + fs.readlinkSync(file)
  : info.isFile() ? "f:" + info.size + ":" + Math.trunc(info.mtimeMs) + ":" + (info.mode & 0o100 ? 1 : 0)
  : null;

function places(root) {
  const r = run(root, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"]);
  if (r.status !== 0) return null;
  const [top, gitDir, commonDir] = r.stdout.toString("utf8").trim().split("\n");
  return { top, gitDir, commonDir };
}

/** Small ignored folders (local settings, rules) travel; big ones are builds and installs, which each side makes itself. */
function ignoredFolder(root, rel, files) {
  const found = [];
  let bytes = 0;
  const queue = [rel];
  while (queue.length > 0) {
    const dir = queue.pop();
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      const child = dir + entry.name;
      if (entry.isDirectory()) {
        if (SKIP_IGNORED_DIRS.has(entry.name)) return false;
        queue.push(child + "/");
        continue;
      }
      const full = path.join(root, child);
      if (isCoreDump(child)) continue;
      const info = lstat(full);
      if (!info) continue;
      if (info.isSymbolicLink()) {
        // A link into a machine's own cache means nothing on the other machine.
        const target = path.resolve(path.dirname(full), fs.readlinkSync(full));
        if (!target.startsWith(root + path.sep)) continue;
      }
      const sign = signature(full, info);
      if (!sign) continue;
      bytes += info.size;
      found.push([child, sign]);
      if (bytes > IGNORED_FOLDER_BYTES || found.length > IGNORED_FOLDER_FILES) return false;
    }
  }
  for (const [name, sign] of found) files[name] = sign;
  return true;
}

/** Loose files of a folder that is not a checkout. The checkouts inside it are described one by one. */
function describePlain(root) {
  const files = {};
  const left = [];
  for (const top of fs.readdirSync(root)) {
    const found = [];
    let bytes = 0;
    const queue = [top];
    while (queue.length > 0) {
      const rel = queue.pop();
      const file = path.join(root, rel);
      const info = lstat(file);
      if (info?.isDirectory()) {
        // A project of the server's that has not come over.
        if ((info.mode & 0o777) === 0) continue;
        if (SKIP_IGNORED_DIRS.has(path.basename(rel)) || lstat(path.join(file, ".git")) !== null) continue;
        for (const name of fs.readdirSync(file)) queue.push(rel + "/" + name);
        continue;
      }
      const sign = !isCoreDump(rel) && info && signature(file, info);
      if (!sign) continue;
      bytes += info.size;
      found.push([rel, sign]);
      if (bytes > IGNORED_FOLDER_BYTES || found.length > IGNORED_FOLDER_FILES) break;
    }
    if (bytes > IGNORED_FOLDER_BYTES || found.length > IGNORED_FOLDER_FILES) { left.push(top); continue; }
    for (const [name, sign] of found) files[name] = sign;
  }
  return { files, left, refs: {}, admin: {}, index: "" };
}

/** Checkouts under some folders, without looking inside one for more. */
function checkoutsUnder(folders) {
  const found = [];
  const queue = folders.map((dir) => [dir, 0]);
  while (queue.length > 0) {
    const [dir, depth] = queue.pop();
    if (lstat(path.join(dir, ".git")) !== null) {
      const where = places(dir);
      if (where !== null && where.top === dir) found.push({ root: dir, ...where });
      continue;
    }
    if (depth === CHECKOUT_DEPTH) continue;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
    for (const entry of entries) if (entry.isDirectory() && entry.name !== "node_modules") queue.push([path.join(dir, entry.name), depth + 1]);
  }
  return found;
}

function refsOf(root) {
  const refs = {};
  for (const line of git(root, ["for-each-ref", "--format=%(objectname) %(symref) %(refname)", "refs/heads", "refs/tags", "refs/remotes", "refs/stash"]).toString("utf8").split("\n")) {
    const match = /^([0-9a-f]+)  (.+)$/.exec(line);
    if (match) refs[match[2]] = match[1];
  }
  return refs;
}

/** Commits where this repository's history starts, because it was fetched shallow. */
function shallowCommitsOf(commonDir) {
  try {
    return fs.readFileSync(path.join(commonDir, "shallow"), "utf8").split("\n").map((line) => line.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Refs a fetch moves too, so a copy of one that lost a race is only an older answer from GitHub. */
const FETCHED = /^refs\/(remotes|tags)\//;

/**
 * Moves refs. Every worktree and every fetch of a repository shares them, so one may have moved since it
 * was scanned: it stays as it is, and what it is now is returned.
 */
function moveRefs(root, refs, message) {
  if (refs.length === 0) return {};
  // Deleting a ref another symbolic ref points at would leave that ref dangling; remove it too.
  const deleting = new Set(refs.filter((ref) => ref.value === null).map((ref) => ref.name));
  if (deleting.size > 0) {
    const listed = run(root, ["for-each-ref", "--format=%(symref) %(refname)", "refs/"]);
    if (listed.status === 0) {
      const links = [];
      for (const text of listed.stdout.toString("utf8").split("\n")) {
        const at = text.indexOf(" ");
        if (at > 0) links.push([text.slice(0, at), text.slice(at + 1)]);
      }
      let grew = true;
      while (grew) {
        grew = false;
        for (const [target, name] of links) {
          if (deleting.has(target) && !deleting.has(name)) {
            deleting.add(name);
            refs = [...refs, { name, value: null }];
            grew = true;
          }
        }
      }
    }
  }
  const line = ({ name, value, old }) => value === null ? "delete " + name + (old ? " " + old : "") : "update " + name + " " + value + (old === undefined ? "" : " " + (old ?? "0".repeat(value.length)));
  const move = (some) => run(root, ["-c", "core.filesRefLockTimeout=5000", "-c", "core.packedRefsTimeout=5000", "update-ref", "--stdin", "--no-deref", "-m", message], { input: some.map(line).join("\n") + "\n" });
  if (move(refs).status === 0) return {};
  const moved = {};
  for (const ref of refs) {
    const r = move([ref]);
    if (r.status === 0) continue;
    const read = run(root, ["rev-parse", "--verify", "-q", ref.name]);
    const now = read.status === 0 ? read.stdout.toString().trim() : null;
    if (now === ref.value) continue;
    if (!FETCHED.test(ref.name) && (ref.old === undefined || now === ref.old)) fail("git update-ref " + ref.name + " in " + root + ": " + String(r.stderr).trim().slice(0, 600));
    moved[ref.name] = now;
  }
  return moved;
}

function describe(root, where) {
  const files = {};
  for (const rel of new Set(zlist(git(root, ["ls-files", "-z", "--cached"])))) {
    if (rel.endsWith("/")) continue;
    const info = lstat(path.join(root, rel));
    const sign = info && signature(path.join(root, rel), info);
    if (sign) files[rel] = sign;
  }
  for (const rel of new Set(zlist(git(root, ["ls-files", "-z", "--others", "--exclude-standard"])))) {
    if (rel.endsWith("/") || isCoreDump(rel)) continue;
    const info = lstat(path.join(root, rel));
    const sign = info && signature(path.join(root, rel), info);
    if (sign) files[rel] = sign;
  }
  const left = [];
  for (const rel of zlist(git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"]))) {
    if (rel.endsWith("/")) {
      let kept = false;
      try { kept = !SKIP_IGNORED_DIRS.has(path.basename(rel)) && ignoredFolder(root, rel, files); } catch {}
      if (!kept) left.push(rel);
      continue;
    }
    if (isCoreDump(rel)) { left.push(rel); continue; }
    const file = path.join(root, rel);
    const info = lstat(file);
    if (!info) continue;
    if (info.isSymbolicLink()) {
      // A link into a machine's own cache means nothing on the other machine.
      const target = path.resolve(path.dirname(file), fs.readlinkSync(file));
      if (!target.startsWith(root + path.sep)) { left.push(rel); continue; }
    }
    if (info.size > IGNORED_FOLDER_BYTES) { left.push(rel); continue; }
    const sign = signature(file, info);
    if (sign) files[rel] = sign;
  }
  const refs = refsOf(root);
  const admin = {};
  const keep = (rel) => {
    const info = lstat(path.join(where.gitDir, rel));
    if (info?.isFile()) admin[rel] = fs.readFileSync(path.join(where.gitDir, rel)).toString("base64");
    if (info?.isDirectory()) for (const name of fs.readdirSync(path.join(where.gitDir, rel))) keep(rel + "/" + name);
  };
  for (const name of [...ADMIN_FILES, ...ADMIN_FOLDERS]) keep(name);
  const index = createHash("sha1").update(git(root, ["ls-files", "--stage", "-z"])).digest("hex");
  return { files, left, refs, admin, index };
}

const elsewhere = (root) => {
  const out = [];
  let tree = "";
  for (const line of git(root, ["worktree", "list", "--porcelain"]).toString("utf8").split("\n")) {
    if (line.startsWith("worktree ")) tree = line.slice(9);
    if (line.startsWith("branch ") && tree !== root) out.push(line.slice(7));
  }
  return out;
};

const headOf = (root) => { const r = run(root, ["rev-parse", "--verify", "-q", "HEAD"]); return r.status === 0 ? r.stdout.toString().trim() : null; };

/**
 * Lays out an empty checkout that points at the same git folder as the other machine's. A box's settings
 * are not trusted here (git runs programs its config names), so only its remotes and branches count.
 */
function ensure(root, { gitDir, commonDir, config, exclude, head, untrusted }) {
  const existed = fs.existsSync(path.join(commonDir, "HEAD"));
  if (untrusted && (path.basename(commonDir) !== ".git" || (gitDir === commonDir ? gitDir !== path.join(root, ".git") : path.dirname(gitDir) !== path.join(commonDir, "worktrees")))) {
    fail(root + " keeps its git data in an unusual place, so it stays in the box");
  }
  if (!existed) {
    fs.mkdirSync(path.dirname(commonDir), { recursive: true });
    const r = spawnSync("git", ["init", "-q", ...(commonDir.endsWith("/.git") ? [path.dirname(commonDir)] : ["--bare", commonDir])]);
    if (r.status !== 0) fail("git init: " + r.stderr);
  }
  if (!untrusted) {
    fs.writeFileSync(path.join(commonDir, "config"), Buffer.from(config, "base64"));
    fs.mkdirSync(path.join(commonDir, "info"), { recursive: true });
    fs.writeFileSync(path.join(commonDir, "info/exclude"), Buffer.from(exclude, "base64"));
  } else if (!existed) {
    const listed = spawnSync("git", ["config", "-f", "-", "--no-includes", "-z", "--list"], { input: Buffer.from(config, "base64") });
    for (const entry of zlist(listed.stdout)) {
      const at = entry.indexOf("\n");
      if (/^(remote\..+\.(url|fetch)|branch\..+\.(remote|merge))$/.test(entry.slice(0, at))) {
        spawnSync("git", ["--git-dir", commonDir, "config", "--add", entry.slice(0, at), entry.slice(at + 1)]);
      }
    }
  }
  fs.mkdirSync(root, { recursive: true });
  if (gitDir !== commonDir) {
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, "commondir"), path.relative(gitDir, commonDir) + "\n");
    fs.writeFileSync(path.join(gitDir, "gitdir"), path.join(root, ".git") + "\n");
    fs.writeFileSync(path.join(root, ".git"), "gitdir: " + gitDir + "\n");
  }
  fs.writeFileSync(path.join(gitDir, "HEAD"), Buffer.from(head, "base64"));
}

function scanOf({ root, state, layout, plain, afresh }) {
  const base = afresh ? null : readJson(path.join(state, "base.json"));
  if (plain && layout) fs.mkdirSync(root, { recursive: true });
  const exists = fs.existsSync(root);
  let where = !exists ? null : plain ? { top: root, gitDir: "", commonDir: "" } : places(root);
  if (where !== null && where.top !== root) where = null;
  // An image carries projects' git history with nothing checked out.
  if (!plain && where !== null && base === null && layout && !fs.existsSync(path.join(where.gitDir, "index"))) where = null;
  if (where === null) {
    if (layout?.untrusted && exists && fs.readdirSync(root).some((name) => name !== ".git")) fail(root + " was made in the box, but the server has something else there");
    if (base !== null || !layout) return { missing: true, hadBase: base !== null, refs: {}, shallowCommits: [] };
    ensure(root, layout);
    return { missing: true, hadBase: false, refs: refsOf(root), shallowCommits: plain ? [] : shallowCommitsOf(layout.commonDir) };
  }
  const now = plain ? describePlain(root) : describe(root, where);
  writeJson(path.join(state, "scan.json"), now);
  const changed = {};
  for (const [rel, sign] of Object.entries(now.files)) if (base?.files[rel] !== sign) changed[rel] = sign;
  const deleted = base === null ? [] : Object.keys(base.files).filter((rel) => !(rel in now.files) && lstat(path.join(root, rel)) === null);
  // What a checkout of HEAD would not give: only asked for before the box has one.
  const first = base === null && !plain;
  const dirty = first
    ? zlist(git(root, ["--no-optional-locks", "status", "--porcelain", "-z", "--no-renames", "--untracked-files=no"])).map((entry) => entry.slice(3))
    : [];
  const tracked = first ? zlist(git(root, ["ls-files", "-z"])) : [];
  const unclean = new Set(dirty);
  return {
    clean: tracked.filter((rel) => !unclean.has(rel)),
    gone: dirty.filter((rel) => lstat(path.join(root, rel)) === null),
    missing: false, hadBase: base !== null, shallow: !plain && fs.existsSync(path.join(where.commonDir, "shallow")), shallowCommits: plain ? [] : shallowCommitsOf(where.commonDir), where, changed, deleted, left: now.left,
    count: Object.keys(now.files).length, head: plain ? null : headOf(root), elsewhere: plain ? [] : elsewhere(root),
    refs: now.refs, admin: now.admin, index: now.index,
    base: base === null ? null : { refs: base.refs, admin: base.admin, index: base.index },
  };
}

/** Processes of a launch, wherever they moved themselves; of every launch for "*". */
function processesOf(unit) {
  const marker = "T3CODE_BOX_UNIT=" + (unit === "*" ? "" : unit);
  const marked = (entry) => unit === "*" ? entry.startsWith(marker) : entry === marker;
  return fs.readdirSync("/proc").filter((pid) => /^\d+$/.test(pid) && Number(pid) !== process.pid).filter((pid) => {
    try { return fs.readFileSync("/proc/" + pid + "/environ", "latin1").split("\0").some(marked); } catch { return false; }
  });
}

const frozen = (pid) => { try { return /^State:\s+T/m.test(fs.readFileSync("/proc/" + pid + "/status", "utf8")); } catch { return false; } };

/** Ends processes, frozen ones too. How many are left of them. */
function end(find) {
  const signal = (name) => { for (const pid of find()) try { process.kill(Number(pid), name); } catch {} };
  // A frozen agent gave up its chat's lock, so it must not run again to write what it had left.
  for (const pid of find()) try { process.kill(Number(pid), frozen(pid) ? "SIGKILL" : "SIGTERM"); } catch {}
  for (let i = 0; i < 30 && find().length > 0; i++) sleep(100);
  signal("SIGKILL");
  return find().length;
}
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** What the keeper of an agent wrote about the commands that go on without it. */
const JOBS = path.join(path.dirname(process.argv[1]), "jobs");
const recordFile = (unit) => path.join(JOBS, unit, "jobs.json");
const keptUnits = () => fs.existsSync(JOBS) ? fs.readdirSync(JOBS).filter((unit) => fs.existsSync(recordFile(unit))) : [];
const wordsOf = (pid) => { try { return fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0"); } catch { return []; } };
const isKeeper = (pid) => wordsOf(pid).slice(0, 4).some((word) => word.endsWith("/keeper.py"));
function lastOf(file) {
  try {
    const { size } = fs.statSync(file);
    const from = Math.max(0, size - 1500);
    const fd = fs.openSync(file, "r");
    const buffer = Buffer.alloc(size - from);
    fs.readSync(fd, buffer, 0, buffer.length, from);
    fs.closeSync(fd);
    return buffer.toString("utf8");
  } catch { return ""; }
}
/** A unit's commands, or null when nobody asks for them any more. */
function keptOf(unit) {
  const record = readJson(recordFile(unit));
  if (record === null) return null;
  const alive = isKeeper(record.keeper);
  const jobs = record.jobs.map(({ command, output, code, endedAt }) => ({
    command: command.slice(0, 600), output, code: code ?? null,
    // With its keeper gone, as when the box started anew, nobody saw how it ended.
    over: endedAt !== undefined || !alive,
    last: output ? lastOf(output) : "",
  }));
  return { unit, running: jobs.some(({ over }) => !over), jobs };
}

const commands = {
  scan: () => scanOf(request()),

  checkouts: () => checkoutsUnder(request().folders).map((found) => ({
    ...found,
    // Written since this box was set up; anything older came with its image.
    used: (lstat(path.join(found.gitDir, "index"))?.mtimeMs ?? 0) > (lstat(path.join(path.dirname(process.argv[1]), "host_key"))?.mtimeMs ?? 0),
  })),

  layout() {
    const { root } = request();
    const { gitDir, commonDir } = places(root) ?? fail(root + " is not a git checkout");
    const text = (file) => fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : "";
    return {
      gitDir, commonDir, config: text(path.join(commonDir, "config")),
      exclude: text(path.join(commonDir, "info/exclude")), head: text(path.join(gitDir, "HEAD")),
    };
  },

  refs: () => refsOf(request().root),

  /**
   * Whether this checkout already has a commit and its tree, or fetches them from a public remote
   * into its existing object base. Image refs are negotiation tips so the fetch sends only the
   * delta since the prepared image. Leaves refs, index and worktree alone.
   */
  fetchObject() {
    const { root, url, sha, tips, timeoutMs } = request();
    const where = places(root);
    if (where === null) return { present: false, fetched: false, shallow: [], partial: false };
    const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" };
    const partial = spawnSync("git", ["-C", root, "config", "--get-regexp", "^(extensions\\.partialClone|remote\\..*\\.promisor)$"], { env }).stdout.toString().trim() !== "";
    const shallowNow = () => shallowCommitsOf(where.commonDir);
    if (partial) return { present: false, fetched: false, shallow: shallowNow(), partial: true };
    const has = (rev) => spawnSync("git", ["-C", root, "cat-file", "-e", rev], { env }).status === 0;
    const present = has(sha + "^{commit}") && has(sha + "^{tree}");
    if (present || !url || !sha) return { present, fetched: false, shallow: shallowNow(), partial: false };
    const args = ["-C", root, "-c", "credential.helper=", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "fetch", "-q", "--no-tags"];
    for (const tip of Array.isArray(tips) ? tips : []) {
      if (typeof tip === "string" && /^[0-9a-f]{40,64}$/.test(tip)) args.push("--negotiation-tip=" + tip);
    }
    args.push(url, sha);
    const fetched = spawnSync("git", args, {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null" },
      timeout: typeof timeoutMs === "number" ? timeoutMs : 60000,
      maxBuffer: 1 << 24,
    });
    const ok = fetched.status === 0 && has(sha + "^{commit}") && has(sha + "^{tree}");
    return {
      present: ok,
      fetched: fetched.status === 0,
      shallow: shallowNow(),
      partial: false,
      error: ok ? "" : String(fetched.stderr ?? fetched.error ?? "").trim().slice(0, 300),
    };
  },

  /** Everything in a checkout as one commit, without touching its index or branches. */
  capture() {
    const { root, state } = request();
    const head = headOf(root);
    fs.mkdirSync(state, { recursive: true });
    const env = { ...process.env, GIT_INDEX_FILE: path.join(state, "capture-index"), GIT_AUTHOR_NAME: "t3", GIT_AUTHOR_EMAIL: "t3@box", GIT_COMMITTER_NAME: "t3", GIT_COMMITTER_EMAIL: "t3@box" };
    git(root, head === null ? ["read-tree", "--empty"] : ["read-tree", "HEAD"], { env });
    git(root, ["add", "-A"], { env });
    const tree = git(root, ["write-tree"], { env }).toString().trim();
    if (head !== null && git(root, ["rev-parse", "HEAD^{tree}"]).toString().trim() === tree) return { commit: head, content: head };
    const parents = head === null ? [] : ["-p", head];
    const commit = git(root, ["commit-tree", tree, ...parents, "-m", "Work from a thread's box"], { env }).toString().trim();
    return { commit, content: head + " " + tree };
  },

  /**
   * Fills an empty checkout from git history, which leaves only the other side's edits to send. Takes the
   * request's length, the request and a git pack, and answers with a scan: one trip instead of four.
   */
  lay() {
    const size = readExactly(4).readUInt32BE(0);
    const { root, state, refs, admin } = JSON.parse(readExactly(size).toString("utf8"));
    fs.mkdirSync(state, { recursive: true });
    const pack = path.join(state, "pack");
    const file = fs.openSync(pack, "w");
    const chunk = Buffer.alloc(1 << 20);
    let bytes = 0;
    for (let read; (read = readSome(chunk, 0, chunk.length)) > 0; bytes += read) fs.writeSync(file, chunk, 0, read);
    fs.closeSync(file);
    if (bytes > 0) {
      const input = fs.openSync(pack, "r");
      git(root, ["index-pack", "--stdin", "--fix-thin"], { stdio: [input, "ignore", "pipe"] });
      fs.closeSync(input);
    }
    fs.rmSync(pack);
    const where = places(root);
    if (where === null) fail(root + " is not a git checkout");
    moveRefs(root, refs, "t3: laid out");
    fs.writeFileSync(path.join(where.gitDir, "HEAD"), Buffer.from(admin.HEAD, "base64"));
    if (headOf(root) !== null) git(root, ["-c", "core.hooksPath=/dev/null", "reset", "-q", "--hard"]);
    for (const [rel, content] of Object.entries(admin)) {
      fs.mkdirSync(path.dirname(path.join(where.gitDir, rel)), { recursive: true });
      fs.writeFileSync(path.join(where.gitDir, rel), Buffer.from(content, "base64"));
    }
    const now = describe(root, where);
    writeJson(path.join(state, "base.json"), now);
    return scanOf({ root, state });
  },

  /** Is each pair's first commit an ancestor of its second? */
  ancestors() {
    const { root, pairs } = request();
    return pairs.map(([older, newer]) => run(root, ["merge-base", "--is-ancestor", older, newer]).status === 0);
  },

  apply() {
    const { root, state, refs, admin, index, remove, received, plain } = request();
    const where = plain ? { gitDir: root } : places(root);
    if (where === null) fail(root + " is not a git checkout");
    const moved = moveRefs(root, refs, "t3: from the thread's box");
    for (const [rel, content] of Object.entries(admin)) {
      const file = path.join(where.gitDir, rel);
      if (content === null) { fs.rmSync(file, { force: true }); continue; }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".t3new", Buffer.from(content, "base64"));
      fs.renameSync(file + ".t3new", file);
    }
    if (!plain) for (const rel of ADMIN_FOLDERS) try { if (fs.readdirSync(path.join(where.gitDir, rel)).length === 0) fs.rmdirSync(path.join(where.gitDir, rel)); } catch {}
    for (const rel of remove) {
      const file = path.resolve(root, rel);
      if (!file.startsWith(root + path.sep)) fail("refusing to delete outside the checkout: " + rel);
      fs.rmSync(file, { force: true });
      for (let dir = path.dirname(file); dir !== root; dir = path.dirname(dir)) try { fs.rmdirSync(dir); } catch { break; }
    }
    const next = readJson(path.join(state, "scan.json"));
    if (index !== null) {
      // Git's own protocol: whoever creates index.lock may replace the index.
      const lock = path.join(where.gitDir, "index.lock");
      try { fs.copyFileSync(index.file, lock, fs.constants.COPYFILE_EXCL); } catch (error) { fail("the git index is in use: " + error.message); }
      fs.renameSync(lock, path.join(where.gitDir, "index"));
      fs.rmSync(index.file, { force: true });
      next.index = index.hash;
      run(root, ["update-index", "-q", "--refresh"]);
    }
    for (const rel of remove) delete next.files[rel];
    Object.assign(next.files, received);
    // One that moved keeps its scanned value, so the next sync sees that this side moved it.
    for (const { name, value } of refs) if (name in moved) continue; else if (value === null) delete next.refs[name]; else next.refs[name] = value;
    for (const [rel, content] of Object.entries(admin)) if (content === null) delete next.admin[rel]; else next.admin[rel] = content;
    // Built from the scan, not from the disk now, so an edit made since the scan is seen by the next one.
    delete next.left;
    writeJson(path.join(state, "base.json"), next);
    return moved;
  },

  pack() {
    const { root, want, have, index, shallow } = request();
    const blobs = [];
    if (index) {
      const head = headOf(root);
      const raw = head === null
        ? zlist(git(root, ["ls-files", "--stage", "-z"])).map((line) => line.split(" ")[1])
        : zlist(git(root, ["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", "HEAD"])).filter((part) => part.startsWith(":")).map((part) => part.split(" ")[3]);
      const unmerged = zlist(git(root, ["ls-files", "--unmerged", "-z"])).map((line) => line.split(" ")[1]);
      for (const sha of new Set([...raw, ...unmerged])) if (!/^0+$/.test(sha)) blobs.push(sha);
    }
    const known = (list, env = process.env) => {
      if (list.length === 0) return [];
      const out = git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { input: list.join("\n") + "\n", env }).toString("utf8").trim().split("\n");
      return out.filter((line) => !line.endsWith(" missing")).map((line) => line.split(" ")[0]);
    };
    const wanted = known([...want, ...blobs]);
    if (wanted.length === 0) return process.exit(0);
    const child = spawn("git", ["-C", root, "pack-objects", "--revs", "--thin", "--stdout", "--delta-base-offset", "-q"], { stdio: ["pipe", "inherit", "inherit"] });
    // A shallow receiver lacks everything behind its shallow commits, even when it has the commit itself.
    // Tell pack-objects before any wanted revision so its walk stops there instead of excluding those ancestors
    // and deltaing against objects the receiver will not have.
    const shallowLines = known(shallow ?? []).map((sha) => "--shallow " + sha);
    // In a partial clone git downloads what it is asked about and lacks: the whole history, once for every commit only
    // the other side has. Those say nothing about what to leave out here, so they stay unknown.
    child.stdin.end([...shallowLines, ...wanted, "--not", ...known(have, { ...process.env, GIT_NO_LAZY_FETCH: "1" })].join("\n") + "\n");
    child.on("close", (code) => process.exit(code ?? 1));
    return undefined;
  },

  unpack() {
    const root = argument;
    let head = Buffer.alloc(0);
    let child = null;
    process.stdin.on("data", (chunk) => {
      if (child !== null) { if (!child.stdin.write(chunk)) { process.stdin.pause(); child.stdin.once("drain", () => process.stdin.resume()); } return; }
      head = Buffer.concat([head, chunk]);
      if (head.length < 12) return;
      if (head.subarray(0, 4).toString() !== "PACK") fail("expected a git pack, got: " + head.subarray(0, 200).toString("utf8"));
      const few = head.readUInt32BE(8) < 500;
      child = spawn("git", ["-C", root, ...(few ? ["unpack-objects", "-q"] : ["index-pack", "--stdin", "--fix-thin"])], { stdio: ["pipe", "ignore", "inherit"] });
      child.on("close", (code) => process.exit(code ?? 1));
      child.stdin.write(head);
    });
    process.stdin.on("end", () => { if (child === null) process.exit(head.length === 0 ? 0 : 1); child.stdin.end(); });
    return undefined;
  },

  /** Something here opened a project that is only on the server: gets it, or tells that program why not. */
  async open() {
    const root = argument;
    const control = path.dirname(process.argv[1]);
    const text = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
    const unit = spawnSync("systemd-escape", ["-p", "--suffix=automount", root]).stdout.toString().trim();
    const log = spawnSync("sudo", ["-n", "journalctl", "-u", unit, "-n", "1", "-o", "cat"]).stdout.toString();
    const thread = /triggered by (\d+)/.exec(log)?.[1] ?? "none";
    const program = /^Tgid:\s*(\d+)/m.exec(text("/proc/" + thread + "/status"))?.[1] ?? thread;
    const words = text("/proc/" + program + "/cmdline").split("\0");
    let cwd = "";
    try { cwd = fs.readlinkSync("/proc/" + program + "/cwd"); } catch {}
    // Its number and when it started: numbers are used again.
    const key = program + "-" + (text("/proc/" + program + "/stat").split(") ").pop().split(" ")[19] ?? "");
    const notes = path.join(control, "opened");
    fs.mkdirSync(notes, { recursive: true });
    const refuse = (reason, once = false) => {
      // Its own error only says "No such device", so the reason goes where that program's errors go.
      try {
        if (once) fs.writeFileSync(path.join(notes, key + ".told"), "", { flag: "wx" });
        fs.appendFileSync("/proc/" + program + "/fd/2", reason + "\n");
      } catch {}
      fail(reason);
    };

    const name = path.basename(root);
    const named = (cwd + "/").startsWith(root + "/") || words.some((word) => word.split("/").includes(name));
    const file = path.join(notes, key);
    const last = readJson(file);
    const count = last !== null && Date.now() - last.at < SWEEP_GAP_MS ? last.count : 0;
    // One program may open several at the same moment.
    const note = (next) => {
      fs.writeFileSync(file + "." + process.pid, JSON.stringify({ at: Date.now(), count: next }));
      fs.renameSync(file + "." + process.pid, file);
    };
    if ((SEARCHERS.includes(path.basename(words[0])) && !named) || count >= SWEEP_PROJECTS) {
      note(SWEEP_PROJECTS);
      refuse("Projects in " + path.dirname(root) + " come from the server one at a time, when they are used, so a search of all of them stops here. Name the project to search, such as " + root + ".", true);
    }

    const folder = text(path.join(control, "projects")).split("\n").find((dir) => dir !== "" && root.startsWith(dir + "/")) ?? fail("no such project: " + root);
    const plain = path.join(control, "plain" + folder, path.relative(folder, root));
    fs.chmodSync(plain, 0o755);
    const gateway = new URL(text(path.join(control, "gateway")).trim());
    const problem = await new Promise((resolve) => {
      const headers = { authorization: "Basic " + Buffer.from("box:" + gateway.password).toString("base64") };
      const ask = http.request({ host: gateway.hostname, port: gateway.port, method: "POST", path: "/project", headers }, (answer) => {
        const parts = [];
        answer.on("data", (part) => parts.push(part));
        answer.on("end", () => resolve(answer.statusCode === 200 ? null : Buffer.concat(parts).toString("utf8").trim()));
        answer.on("error", (error) => resolve(error.message));
      });
      ask.on("error", (error) => resolve(error.message));
      ask.end(root);
    });
    note(count + 1);
    if (problem === null) return undefined;
    const state = path.join(control, "checkouts", root.replaceAll(/[^A-Za-z0-9]+/g, "-"), "base.json");
    if (!fs.existsSync(state)) fs.chmodSync(plain, 0);
    return refuse(root + " could not be opened: " + problem);
  },

  /**
   * Prints a line when something a save would carry has changed, until its input closes, and "low" with
   * the bytes free once the disk is nearly full. The first line says that it watches. Everything it does not see for sure, such as a build's folder, no save carries.
   */
  watch() {
    const { folders, chats, database, everyMs, reserve, lowBytes, cleanBytes, reserveBytes } = JSON.parse(argument);
    const watched = new Map();
    // Seen, and nothing in them travels.
    const passed = new Set();
    const gitFolders = [];
    let found = new Set();
    let again = false;
    let settling = null;
    let quiet = null;
    let unsaid = false;
    const say = () => {
      if (quiet !== null) { unsaid = true; return; }
      process.stdout.write("\n");
      quiet = setTimeout(() => { quiet = null; if (unsaid) { unsaid = false; say(); } }, everyMs);
    };
    const drop = (dir) => {
      for (const [other, watcher] of watched) if (other === dir || other.startsWith(dir + "/")) { watcher.close(); watched.delete(other); }
    };
    const changed = (dir, event, name) => {
      // Reading the database for a save makes and removes files beside it.
      if (dir === database && !(event === "change" && /^opencode\.db(-wal)?$/.test(name))) return;
      // Git takes one even to read; what it writes gets its real name after.
      if (name?.endsWith(".lock") && gitFolders.some((git) => (dir + "/").startsWith(git + "/"))) return;
      const file = path.join(dir, name ?? "");
      if (event === "rename") {
        if (watched.has(file)) drop(file);
        if (!lstat(file)?.isDirectory()) passed.delete(file);
        else if (!passed.has(file)) { found.add(file); again = true; }
      }
      // A worktree's is a file, and makes a checkout of its folder.
      if (name === ".git") again = true;
      if (name === ".gitignore") { passed.clear(); again = true; }
      settling ??= setTimeout(settle, WATCH_SETTLE_MS);
    };
    const add = (dir) => {
      if (watched.has(dir)) return;
      if (watched.size === WATCHED_FOLDERS) fail("too many folders to watch");
      try {
        const watcher = fs.watch(dir, (event, name) => changed(dir, event, name));
        watcher.on("error", () => drop(dir));
        watched.set(dir, watcher);
      } catch (error) {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") fail(String(error));
      }
    };
    /** Watches a folder and those in it that the check lets through. */
    const under = (from, enter = () => true) => {
      const queue = [from];
      while (queue.length > 0) {
        const dir = queue.pop();
        // Before it is read, so nothing made in between is missed.
        add(dir);
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch {}
        for (const entry of entries) {
          const child = path.join(dir, entry.name);
          if (entry.isDirectory() && enter(child, entry.name)) queue.push(child);
        }
      }
    };
    const checkout = (root) => {
      const where = places(root);
      if (where === null) return;
      const ignored = new Set(zlist(git(root, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"])).filter((rel) => rel.endsWith("/")));
      under(root, (dir, name) => {
        if (SKIP_IGNORED_DIRS.has(name) || lstat(path.join(dir, ".git")) !== null) return false;
        const rel = path.relative(root, dir) + "/";
        try { return !ignored.has(rel) || ignoredFolder(root, rel, {}); } catch { return false; }
      });
      for (const folder of [where.gitDir, where.commonDir]) {
        if (!gitFolders.includes(folder)) gitFolders.push(folder);
        add(folder);
      }
      under(path.join(where.commonDir, "refs"));
      for (const name of ADMIN_FOLDERS) if (lstat(path.join(where.gitDir, name)) !== null) under(path.join(where.gitDir, name));
    };
    const look = () => {
      const roots = new Set();
      for (const folder of folders) {
        const own = places(folder);
        if (own !== null) { roots.add(own.top); continue; }
        under(folder, (dir, name) => name !== "node_modules" && lstat(path.join(dir, ".git")) === null
          && path.relative(folder, dir).split("/").length <= CHECKOUT_DEPTH);
      }
      for (const { root } of checkoutsUnder(folders)) roots.add(root);
      for (const root of roots) checkout(root);
      for (const folder of chats) under(folder);
      if (database) add(database);
    };
    const settle = () => {
      settling = null;
      if (again) {
        const these = found;
        again = false;
        found = new Set();
        look();
        for (const dir of these) if (!watched.has(dir)) passed.add(dir);
      }
      say();
    };
    for (const dir of [...folders, ...chats, ...(database ? [database] : [])]) fs.mkdirSync(dir, { recursive: true });
    process.stdout.on("error", () => process.exit(0));
    process.stdin.on("end", () => process.exit(0)).on("error", () => process.exit(0)).resume();
    // Room for a save in a full box. Kept only while there is plenty; whoever needs it deletes it.
    let low = false;
    let lastClean = 0;
    const space = () => {
      let free;
      try { const disk = fs.statfsSync(path.dirname(reserve)); free = disk.bavail * disk.bsize; } catch { return; }
      if (free < cleanBytes && Date.now() - lastClean >= 10 * 60 * 1000) {
        lastClean = Date.now();
        process.stdout.write("clean\n");
      }
      if (free < lowBytes) {
        if (!low) process.stdout.write("low " + free + "\n");
        low = true;
      } else {
        if (low) process.stdout.write("recovered " + free + "\n");
        low = false;
        if (free > lowBytes + 2 * reserveBytes && lstat(reserve) === null) spawnSync("fallocate", ["-l", String(reserveBytes), reserve], { stdio: "ignore" });
      }
    };
    look();
    say();
    space();
    setInterval(space, 5000);
    return undefined;
  },

  left: () => ({ left: processesOf(argument).length }),

  /** Ends everything a launch left running, wherever it moved itself. Its commands' output stays. */
  reap() {
    const left = end(() => processesOf(argument));
    for (const unit of argument === "*" ? keptUnits() : [argument]) {
      if (fs.existsSync(recordFile(unit))) fs.renameSync(recordFile(unit), path.join(JOBS, unit, "told.json"));
    }
    return { left };
  },

  /** For a new connection: ends what an earlier one left, except agents whose commands go on. */
  takeOver() {
    // An agent just cut off decides within moments whether it leaves commands. One whose connection
    // hangs has not noticed yet.
    const undecided = () => processesOf("*").filter((pid) => isKeeper(pid) && !keptUnits().some((unit) => readJson(recordFile(unit))?.keeper === Number(pid)));
    for (const pid of undecided()) try { process.kill(Number(pid), "SIGHUP"); } catch {}
    for (let i = 0; i < 30 && undecided().length > 0; i++) sleep(100);
    const kept = keptUnits();
    const spared = () => new Set(kept.flatMap((unit) => keptOf(unit)?.running ? processesOf(unit) : []));
    end(() => { const those = spared(); return processesOf("*").filter((pid) => !those.has(pid)); });
    return kept.map(keptOf).filter((one) => one !== null);
  },

  /** Answers once no command of a unit runs any more. */
  async jobs() {
    const connection = process.ppid;
    for (;;) {
      const kept = keptOf(argument);
      if (kept === null || !kept.running) return { kept };
      if (process.ppid !== connection) process.exit(1);
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  },
};

if (!(command in commands)) fail("unknown command: " + command);
const result = await commands[command]();
if (result !== undefined) process.stdout.write(JSON.stringify(result));
`;
