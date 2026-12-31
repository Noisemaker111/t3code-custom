#!/usr/bin/env node
// Refreshes the warm image every thread's box starts from. Run on the T3 server: `node scripts/box-snapshot.mjs`.
// Starts a box from the newest image, brings the server's CLIs, toolchains, settings and project git data up to date
// at the same absolute paths, saves it as `t3os-base-<time>`, then removes the images it replaces except the previous
// one. No login, key, chat history or working copy goes into the image; it is not saved if one is found.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  BLOOD_PROGRAMS,
  PROGRAM_RSYNC_FLAGS,
  SERVER_ONLY,
  SETTINGS,
} from "../apps/server/src/instabox/boxHome.ts";
import { BLOOD_STDLIB_SMOKE } from "./box-blood.mjs";
import { loginHashes } from "./box-image-scan.mjs";

const HOME = NodeOS.homedir();
const API = process.env.INSTABOX_API_BASE_URL ?? "https://api.instabox.sh/v1";
const KEY =
  process.env.INSTABOX_API_KEY ??
  NodeFS.readFileSync(NodePath.join(HOME, ".secrets/instabox-api-key.txt"), "utf8").trim();
const PREFIX = "t3os-base";
const STREAMS = 4;
// Named for when filling starts: a box brings over every program changed on the server since then.
const image = `${PREFIX}-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}`;

const api = async (method, route, body) => {
  const response = await fetch(`${API}${route}`, {
    method,
    headers: {
      "X-API-Key": KEY,
      "Content-Type": "application/json",
      "Idempotency-Key": crypto.randomUUID(),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`InstaBox ${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : null;
};

const cli = (...args) =>
  NodeChildProcess.execFileSync(NodePath.join(HOME, ".local/bin/instabox"), args, {
    encoding: "utf8",
    maxBuffer: 1 << 26,
    stdio: ["ignore", "pipe", "inherit"],
    env: {
      ...process.env,
      INSTABOX_API_KEY: KEY,
      INSTABOX_NO_UPDATE_CHECK: "1",
      INSTABOX_NO_TELEMETRY: "1",
      INSTABOX_QUIET: "1",
    },
  });

const images = async () =>
  ((await api("GET", "/snapshots")).snapshots ?? [])
    .filter(
      (s) =>
        (s.name === PREFIX || s.name?.startsWith(`${PREFIX}-`)) &&
        (s.status ?? "ready") === "ready",
    )
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));

/** Programs the image carries. Anything signed in to is left out by not being listed. */
function programs() {
  const out = [
    ".local/bin",
    ".local/opt",
    ...BLOOD_PROGRAMS,
    ".4thwall-githooks",
    ".agents/skills",
  ];
  for (const name of NodeFS.readdirSync(NodePath.join(HOME, ".local/lib/node_modules"))) {
    out.push(`.local/lib/node_modules/${name}`);
  }
  for (const name of NodeFS.readdirSync(NodePath.join(HOME, ".local/share/mise/installs"))) {
    // PowerShell serves the PC's scripts only.
    if (name !== "powershell-core") out.push(`.local/share/mise/installs/${name}`);
  }
  // Any JDK that a program in ~/.local/bin links to.
  for (const name of NodeFS.readdirSync(NodePath.join(HOME, ".local/bin"))) {
    const link = NodePath.join(HOME, ".local/bin", name);
    if (!NodeFS.lstatSync(link).isSymbolicLink()) continue;
    const target = NodePath.relative(
      HOME,
      NodePath.resolve(NodePath.dirname(link), NodeFS.readlinkSync(link)),
    );
    const jdk = /^(\.mmt\/jdks\/[^/]+)\//.exec(target);
    if (jdk && !out.includes(jdk[1])) out.push(jdk[1]);
  }
  return out.filter((rel) => NodeFS.existsSync(NodePath.join(HOME, rel)));
}

const LIST_PROJECTS = `
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const rows = db.prepare("SELECT workspace_root AS root FROM projection_projects WHERE deleted_at IS NULL").all();
  console.log(JSON.stringify(rows.map((row) => row.root)));
`;

/** The shared git folder of every project T3 knows, so a box fetches only what is newer. */
function repositories() {
  const quiet = { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
  const database = NodePath.join(HOME, ".t3/userdata/statev2.sqlite");
  const roots = JSON.parse(
    NodeChildProcess.execFileSync(process.execPath, ["-e", LIST_PROJECTS, database], quiet),
  );
  const found = new Set();
  for (const root of roots) {
    try {
      const args = ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"];
      found.add(NodeChildProcess.execFileSync("git", args, quiet).trim());
    } catch {} // A project folder without git has nothing to bring.
  }
  return [...found]
    .filter((dir) => dir.startsWith(`${HOME}/`))
    .map((dir) => NodePath.relative(HOME, dir));
}

const REPOSITORY_ARGS = [
  "--exclude=/worktrees",
  "--exclude=/refs/t3*",
  "--exclude=/logs",
  "--exclude=*.lock",
  "--exclude=/index",
  "--exclude=/config*",
];

const PREPARE = `set -e
if ! command -v rsync >/dev/null || ! command -v sqlite3 >/dev/null; then
  sudo apt-get update -qq >/dev/null
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq rsync sqlite3 >/dev/null
fi
sudo mkdir -p ${HOME} /data/home-t3
sudo chown t3:t3 /data/home-t3
unit=$(systemd-escape -p --suffix=mount ${HOME})
printf '[Unit]\\nRequiresMountsFor=/data\\n[Mount]\\nWhat=/data/home-t3\\nWhere=${HOME}\\nType=none\\nOptions=bind\\n[Install]\\nWantedBy=multi-user.target\\n' |
  sudo tee /etc/systemd/system/$unit >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now $unit 2>/dev/null
mountpoint -q ${HOME}
if [ -L /usr/include/x86_64-linux-gnu/asm/bitsperlong.h ] && [ ! -f /usr/local/include/asm/bitsperlong.h ]; then
  sudo mkdir -p /usr/local/include/asm
  sudo cp -rL /usr/include/x86_64-linux-gnu/asm/. /usr/local/include/asm/
fi
`;

const started = Date.now();
const log = (text) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${text}`);

const [newest] = await images();
if (!newest) throw new Error(`No ready ${PREFIX} image to build on`);
const name = `box-image-${Date.now().toString(36)}`;
log(`starting ${name} from ${newest.name}`);
const machine = JSON.parse(
  cli("create", "--name", name, "--snapshot", newest.name, "--auto-suspend", "30m", "--json"),
);
try {
  const token = await api("POST", `/machines/${machine.id}/ssh-tokens`, {});
  const ssh = [
    "ssh",
    "-T",
    ...["BatchMode=yes", "StrictHostKeyChecking=no", "UserKnownHostsFile=/dev/null"].flatMap(
      (option) => ["-o", option],
    ),
    "-o",
    "LogLevel=ERROR",
    "-p",
    String(token.port),
  ];
  const host = `${token.token}@${token.host}`;
  const remote = (script) =>
    NodeChildProcess.execFileSync(ssh[0], [...ssh.slice(1), host, script], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
    });
  remote(PREPARE);

  const blood = new Set(BLOOD_PROGRAMS);
  const jobs = [
    // Toolchain archives keep fixed 1970 mtimes, so compare bytes instead of trusting size+mtime.
    ...programs().map((rel) => ({
      rel,
      args: ["--delete", ...PROGRAM_RSYNC_FLAGS, ...(blood.has(rel) ? ["--checksum"] : [])],
    })),
    ...SETTINGS.filter((rel) => NodeFS.existsSync(NodePath.join(HOME, rel))).map((rel) => ({
      rel,
      args: ["--delete", ...SERVER_ONLY.map((file) => `--exclude=/${file}`)],
    })),
    ...repositories().map((rel) => ({ rel, args: REPOSITORY_ARGS })),
  ];
  log(`bringing ${jobs.length} folders up to date`);
  const copy = ({ rel, args }) =>
    new Promise((resolve, reject) => {
      const info = NodeFS.lstatSync(NodePath.join(HOME, rel));
      const slash = info.isDirectory() ? "/" : "";
      const child = NodeChildProcess.spawn(
        "rsync",
        [
          "-a",
          "--relative",
          ...(slash ? args : []),
          "-e",
          ssh.join(" "),
          `${HOME}/./${rel}${slash}`,
          `${host}:${HOME}/`,
        ],
        { stdio: ["ignore", "ignore", "inherit"] },
      );
      child.on("close", (code) =>
        // 24: a file vanished while it was read (a repository repacking); the next refresh has it.
        code === 0 || code === 24 ? resolve() : reject(new Error(`rsync ${rel} failed (${code})`)),
      );
    });
  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: STREAMS }, async () => {
      for (let job; (job = queue.shift());) await copy(job);
    }),
  );

  log("checking the image runs the server's programs");
  const check = `set -e
export HOME=${HOME} PATH=${HOME}/.local/bin:$PATH
claude --version
codex --version
opencode --version
blood --version
${BLOOD_STDLIB_SMOKE}`;
  const versions = (text) =>
    text
      .trim()
      .split("\n")
      .filter((line) => !line.startsWith("[wall]"))
      .join(" | ");
  const here = versions(NodeChildProcess.execFileSync("bash", ["-c", check], { encoding: "utf8" }));
  const there = versions(remote(check));
  if (here !== there) {
    throw new Error(`The image's programs differ.\n  server: ${here}\n  image:  ${there}`);
  }
  log(there);

  remote(`rm -rf ~/.t3box ${SERVER_ONLY.map((rel) => `${HOME}/${rel}`).join(" ")}`);
  log("looking for logins in the image");
  const scanner = NodeFS.readFileSync(new URL("./box-image-scan.mjs", import.meta.url));
  const places = [HOME, "/home", "/data/home", "/root", "/tmp", "/var/tmp", "/etc/environment"];
  const found = JSON.parse(
    NodeChildProcess.execFileSync(
      ssh[0],
      [
        ...ssh.slice(1),
        host,
        `d=$(mktemp -d /dev/shm/scan.XXXX); echo ${scanner.toString("base64")} | base64 -d > $d/scan.mjs; node $d/scan.mjs scan ${places.join(" ")}; rm -rf $d`,
      ],
      {
        encoding: "utf8",
        input: JSON.stringify(loginHashes(HOME)),
        stdio: ["pipe", "pipe", "inherit"],
        maxBuffer: 1 << 26,
      },
    ),
  );
  if (found.length > 0) {
    throw new Error(`Not saved: the image holds what looks like logins.\n  ${found.join("\n  ")}`);
  }
  remote("sync");
  cli(
    "snapshot",
    "save",
    name,
    "--name",
    image,
    "--description",
    "Warm image for T3 thread boxes",
    "--json",
  );
  log(`saved ${image}`);
  // `compute` starts from plain t3os-base, so that one stays.
  for (const old of (await images()).slice(2)) {
    if (old.name !== PREFIX) cli("snapshot", "rm", old.id, "--yes");
  }
} finally {
  cli("rm", name, "--yes");
}
