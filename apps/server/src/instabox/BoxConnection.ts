// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- one long-lived ssh process that rsync, git and agents share.
/**
 * InstaBox's ssh gateway refuses port forwarding, so the box's own sshd runs as a command through it.
 * Agents, git, rsync and the way back to this server's loopback services share that one connection.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeZlib from "node:zlib";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import {
  BLOOD_PROGRAMS,
  officialBloodToolchains,
  PROGRAM_RSYNC_FLAGS,
  SERVER_ONLY,
  SETTINGS,
} from "./boxHome.ts";
import { ghProgram } from "../github/hostGh.ts";
import type { BoxGateway } from "./BoxGateway.ts";
import { type BoxRepositories, repositoriesOf } from "./BoxGitHub.ts";
import { BOX_HELPER } from "./BoxHelper.ts";
import { BOX_KEEPER } from "./BoxKeeper.ts";
import { PLAIN_VIEW, projectsIn, showProjects } from "./BoxProjects.ts";
import { runProcess, tryProcess } from "./boxCommands.ts";
import { BoxCheckoutSync, type BoxLink, type KeptJobs } from "./BoxSync.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const SSH_OPTIONS = [
  "-T",
  ...["BatchMode=yes", "StrictHostKeyChecking=no", "UserKnownHostsFile=/dev/null"].flatMap(
    (option) => ["-o", option],
  ),
];
const SSH_QUIET = [...SSH_OPTIONS, "-o", "LogLevel=ERROR"];
/**
 * Keeps the work of a box from before boxes had images: all of it was in this one folder, which nothing
 * ever saved. Writes no file when the folder is empty.
 */
export async function keepOldWork(
  { host, port, token }: { readonly host: string; readonly port: number; readonly token: string },
  file: string,
): Promise<void> {
  const pack = 'cd /data/workspace 2>/dev/null && [ -n "$(ls -A)" ] || exit 0; tar -cz .';
  const part = `${file}.part`;
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  // Whoever waits for this box's room must not wait for one that never answers.
  const answers = ["ConnectTimeout=20", "ServerAliveInterval=15", "ServerAliveCountMax=4"];
  const options = answers.flatMap((option) => ["-o", option]);
  const ssh = ["ssh", ...SSH_QUIET, ...options, "-p", String(port), `${token}@${host}`, pack];
  await runProcess("sh", ["-c", 'to="$1"; shift; exec "$@" > "$to"', "keep", part, ...ssh]);
  if (NodeFS.statSync(part).size > 0) NodeFS.renameSync(part, file);
  else NodeFS.rmSync(part);
}
/** Says why a connection ended, which the quiet level leaves out. */
const SSH_TELLING = [...SSH_OPTIONS, "-o", "LogLevel=INFO"];
/** How long ssh waits to establish the standalone probe handshake. */
export const PROBE_CONNECT_TIMEOUT_SECONDS = 20;
/**
 * A box that answers nothing for this long, once an agent in it ended, is out of reach.
 * Kept strictly greater than `PROBE_CONNECT_TIMEOUT_SECONDS` so ssh finishes its handshake first.
 */
export const PROBE_MS = (PROBE_CONNECT_TIMEOUT_SECONDS + 10) * 1000;
/** How often this box killed something for want of memory. A container counts its own. */
const OUT_OF_MEMORY = `awk '$1=="oom_kill"{n=$2} END{print n+0}' "$(ls /sys/fs/cgroup/memory.events /proc/vmstat 2>/dev/null | sort -r | head -1)"`;
const CONNECT_ATTEMPTS = 1200;
const OPENCODE = "opencode";
const UNUSED = "unused";
/** Left free in a box, for builds, after a project of a folder comes over. */
const KEPT_FREE_BYTES = 1 << 30;
/** With less free than this, the agent is told while it can still act. */
const LOW_BYTES = 2 * 1024 ** 3;
/** Begin safe cache cleanup before the low-space warning. */
const CLEAN_BYTES = 5 * 1024 ** 3;
/** Set aside in the box, so that a save has room when nothing else is left. */
const RESERVE_BYTES = 512 * 1024 ** 2;
const FULL_DISK = /ENOSPC|No space left on device|disk is full/;
/** How often a box that stays full is cleaned again, and its chat told that its work is not saved. */
const TELL_AGAIN_MS = 10 * 60 * 1000;
/** How the files and folders of one Claude chat start. */
const CLAUDE_CHAT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;
/** Less than this and saving a box fails half way. */
const FULL_MIB = 512;
/** A busy agent writes all the time, and one word about it every few seconds is enough. */
const WATCH_SAYS_MS = 5000;
/** Avoid re-scanning settings and launchers with `find` more often than this per box. */
const SETTINGS_CHECK_MS = 15_000;
const NOT_PREPARED = "t3box-not-prepared";

/** Gigabytes the image already has, so only what changed here since then is worth looking at. */
const PROGRAM_FILES = [
  ".local/bin",
  ".local/lib/node_modules",
  ...BLOOD_PROGRAMS,
  ".4thwall-githooks",
];

/** The few of them that are small and change often, so a box that works for hours gets them too. */
const LAUNCHERS = [".blood/bin", ".blood/prof", ".local/bin", ".4thwall-githooks"];

/** Critical launchers, profiling libs, and instruction/hook configs verified by content on first connect even if older than the image. */
const ALWAYS_VERIFY_ON_FIRST_CONNECT = [
  ".blood/bin/blood",
  ".blood/default",
  ".blood/default/blood",
  ".blood/prof/libprof.so",
  ".blood/prof/libcnt.so",
  ".local/bin/agent-guard",
  ".local/bin/compute",
  ".local/bin/compute-pool",
  ".local/bin/land",
  ".local/bin/openark",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".claude/settings.json",
  ".claude/CLAUDE.md",
  ".config/opencode/opencode.jsonc",
];

const SENT_ALWAYS = ["T3CODE_THREAD_ID", "TOOL_OUTPUT_MASK_OFF"];
/**
 * Every variable an agent gets in a box, by the name it is launched under. Exact names only, and no
 * login: a box reaches models and sites through this server, with placeholders.
 */
const SENT_ENVIRONMENT: Readonly<Record<string, ReadonlyArray<string>>> = {
  claude: [
    "ANTHROPIC_BASE_URL",
    "CLAUDE_AGENT_SDK_VERSION",
    "CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION",
    "CLAUDE_CODE_ENABLE_CFC",
    "CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING",
    "CLAUDE_CODE_ENTRYPOINT",
    "CLAUDE_CODE_PROMPT_CACHE_TTL",
    "CLAUDE_CODE_QUESTION_PREVIEW_FORMAT",
    "CLAUDE_CODE_SDK_READS_SESSION_STATE",
    "CLAUDE_CODE_SDK_READS_STARTUP_MARKS",
    "CLAUDE_CODE_SESSION_KIND",
    "CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL",
    "CLAUDE_CODE_TASK_LIST_ID",
    "CLAUDE_CONFIG_DIR",
    "MCP_CONNECTION_NONBLOCKING",
  ],
  codex: ["CODEX_HOME", "CODEX_INTERNAL_ORIGINATOR_OVERRIDE"],
  opencode: [
    "OPENCODE_CONFIG_CONTENT",
    "OPENCODE_EXPERIMENTAL_OUTPUT_TOKEN_MAX",
    // Made up by T3 for this one server in the box; they open nothing else.
    "OPENCODE_PASSWORD",
    "OPENCODE_SERVER_PASSWORD",
  ],
};
export const sentEnvironment = (agent: string): ReadonlyArray<string> => [
  ...SENT_ALWAYS,
  ...(SENT_ENVIRONMENT[agent] ?? []),
];

export interface BoxAddress {
  readonly machineId: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

/** A box whose disk is nearly full, or with `unsaved` so full that its work could not be saved. */
export interface BoxLowSpace {
  readonly freeBytes: number;
  readonly unsaved: boolean;
}

/** The thread a box serves. A box waiting for a thread has none. */
export interface BoxOwner {
  readonly threadId: string;
  /** This thread's folder on the server, kept when its box is replaced. */
  readonly threadDir: string;
}

export interface BoxLaunch {
  readonly unit: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

// Quotes every argument, including those an SDK appends later, and leaves stdin, stdout and signals to ssh.
export const BOX_LAUNCH_SCRIPT = String.raw`prelude="$1"; count="$2"; shift 2
i=0; remote=""
for arg in "$@"; do
  shift; i=$((i + 1))
  if [ "$i" -le "$count" ]; then set -- "$@" "$arg"; continue; fi
  escaped=$(printf "%s." "$arg" | sed "s/'/'\\\\''/g"); remote="$remote '${"${escaped%.}"}'"
done
exec "$@" "$prelude$remote"`;

/**
 * The box's `~/.profile`. A login shell, which some agents run every command in, starts by setting the
 * image's own PATH: without this it finds a `gh` that is not signed in and the image's older programs.
 */
export const BOX_PROFILE = `[ -z "\${T3CODE_BOX_PATH:-}" ] || export PATH="$T3CODE_BOX_PATH"
`;

/** What a program started in the box finds programs with, in a login shell too. */
export const boxPath = (control: string, path: string | undefined) => {
  const folders = [
    `${control}/bin`,
    ...(path ?? "").split(":"),
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  const joined = [...new Set(folders.filter(Boolean))].join(":");
  return { PATH: joined, T3CODE_BOX_PATH: joined };
};

interface BoxConnectionInput {
  readonly address: BoxAddress;
  readonly home: string;
  /** When the box's image began to be filled; the image has this server's programs from then. */
  readonly imageTime: number;
  /** This box's folder on the server. */
  readonly stateDir: string;
  readonly attachmentsDir: string;
  readonly keyFile: string;
  readonly loopbackPorts: ReadonlyArray<number>;
  readonly gateway: BoxGateway;
  readonly keyFiles: ReadonlyArray<string>;
  /** Nothing has run in the box since its work was last saved. */
  readonly saved: boolean;
}

export class BoxConnection {
  private readonly input: BoxConnectionInput;
  readonly units = new Map<string, BoxLaunch>();
  /** Of those, the agents of an earlier connection whose commands go on or ended meanwhile. */
  readonly kept = new Map<string, KeptJobs>();
  readonly folders = new Set<string>();
  /** Claude's own ids of the chats the thread continues. The folder's other chats stay on the server. */
  readonly chats = new Set<string>();
  /** Milliseconds each step of opening and of the last save took, for the log. */
  readonly timings: Record<string, number> = {};
  readonly sync: BoxCheckoutSync;
  private readonly control: string;
  private readonly socket: string;
  private owner: BoxOwner | null = null;
  /** Nothing has run in the box since every folder was last saved. */
  private untouched: boolean;
  /** What each kind of chat file looked like here when both sides last matched. */
  private readonly seen: Map<string, string>;
  /** The projects each folder shows in the box. */
  private readonly shown = new Map<string, string>();
  /** The GitHub repositories of each checkout the thread works in. */
  private readonly repositories = new Map<string, BoxRepositories>();
  private readonly prepare: string;
  private readonly version: string;
  private master: NodeChildProcess.ChildProcess | null = null;
  /** Settings and programs are over. Every save waits for it, and an agent starts after one. */
  homeReady: Promise<void> = Promise.resolve();
  private failure = "";
  /** Tells when something in the box changed. It ends with the connection. */
  private watcher: NodeChildProcess.ChildProcess | null = null;
  /** What the watcher was started for; one that ended by itself is not started again for the same. */
  private watched = "";
  private watching = false;
  private news = true;
  private low: BoxLowSpace | null = null;
  private toldFull = 0;
  private lastSettingsCheckAt = 0;
  private lastAbsent = "";
  private openCodeRestore: Promise<void> | null = null;

  private constructor(input: BoxConnectionInput) {
    this.input = input;
    this.untouched = input.saved;
    this.seen = new Map(readSeen(input.stateDir));
    this.control = `${input.home}/.t3box`;
    this.socket = NodePath.join(input.stateDir, "s");
    this.prepare = this.prepareScript();
    this.version = NodeCrypto.createHash("sha256").update(this.prepare).digest("hex").slice(0, 16);
    this.sync = new BoxCheckoutSync({
      link: this.link,
      stateDir: input.stateDir,
      machine: input.address.machineId,
    });
  }

  private async timed<A>(step: string, work: Promise<A>): Promise<A> {
    const from = performance.now();
    const result = await work;
    this.timings[step] = Math.round(performance.now() - from);
    return result;
  }

  /** The server's gateway as this box reaches it, with the box's own pass to it. */
  private get gatewayUrl(): string {
    const { gateway, address } = this.input;
    const url = new URL(`http://127.0.0.1:${gateway.port}`);
    url.username = "box";
    url.password = gateway.secretFor(address.machineId);
    return url.href.replace(/\/$/, "");
  }

  private get muxArgs(): ReadonlyArray<string> {
    // Without the shared connection there is nowhere to go; never let ssh look for a host named "box".
    return [...SSH_QUIET, "-S", this.socket, "-o", "ProxyCommand=false"];
  }

  private get link(): BoxLink {
    const command = (script: string) =>
      ["ssh", [...this.muxArgs, "box", script]] as readonly [string, ReadonlyArray<string>];
    return {
      command,
      run: (script, stdin) => runProcess(...command(script), stdin),
      remoteShell: ["ssh", ...this.muxArgs].map(quote).join(" "),
      host: "box",
      stateDir: this.control,
    };
  }

  static async open(
    input: BoxConnectionInput,
    runInBox: (script: string) => Promise<void>,
  ): Promise<BoxConnection> {
    NodeFS.mkdirSync(input.stateDir, { recursive: true, mode: 0o700 });
    if (!NodeFS.existsSync(input.keyFile)) {
      NodeFS.mkdirSync(NodePath.dirname(input.keyFile), { recursive: true, mode: 0o700 });
      await runProcess("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", input.keyFile]);
    }
    const connection = new BoxConnection(input);
    // Marked at its first opening only: a box without the mark may hold an agent's work.
    const opened = ["home", "seen.json"].some((name) =>
      NodeFS.existsSync(NodePath.join(input.stateDir, name)),
    );
    if (!opened) connection.remember(UNUSED, "yes");
    // A box prepared before is ready to connect to, unless this server would now prepare it differently.
    if (!(await connection.timed("connect", connection.connect()))) {
      const mark = `printf %s ${connection.version} > ${quote(`${connection.control}/version`)}`;
      await connection.timed("prepare", runInBox(`${connection.prepare}\n${mark}`));
      if (!(await connection.timed("connect", connection.connect()))) {
        throw new Error("The box did not keep its setup.");
      }
    }
    connection.homeReady = connection.timed("home", connection.bringHome());
    // Whoever saves next hears of a failure; without the connection a later try starts afresh.
    connection.homeReady.catch(() => connection.close());
    try {
      // Of what an earlier server left running, only commands are of use to anybody.
      if (!input.saved) await connection.timed("reap", connection.takeOver());
    } catch (cause) {
      connection.close();
      throw cause;
    }
    return connection;
  }

  private async takeOver(): Promise<void> {
    for (const kept of await this.sync.takeOver()) {
      this.kept.set(kept.unit, kept);
      this.units.set(kept.unit, { unit: kept.unit, name: "kept", command: "", cwd: "", env: {} });
    }
  }

  claim(owner: BoxOwner): void {
    this.owner = owner;
  }

  private prepareScript(): string {
    const { home, gateway, address, keyFile, keyFiles } = this.input;
    const proxy = this.gatewayUrl;
    const github = gateway.placeholder(address.machineId, "github");
    const dir = this.control;
    const files: Record<string, string> = {
      [`${dir}/authorized_keys`]: NodeFS.readFileSync(`${keyFile}.pub`, "utf8"),
      [`${dir}/sshd_config`]: [
        `HostKey ${dir}/host_key`,
        `AuthorizedKeysFile ${dir}/authorized_keys`,
        "UsePAM no",
        "PasswordAuthentication no",
        "StrictModes no",
        "PidFile none",
        "MaxSessions 200",
        "AllowTcpForwarding yes",
        "AcceptEnv *",
        "ClientAliveInterval 30",
        "Subsystem sftp internal-sftp",
        "",
      ].join("\n"),
      [`${dir}/helper.mjs`]: BOX_HELPER,
      [`${dir}/keeper.py`]: BOX_KEEPER,
      [`${home}/.profile`]: BOX_PROFILE,
      [`${dir}/bin/plain`]: PLAIN_VIEW,
      [`${dir}/gateway`]: proxy,
      [`${dir}/ca.pem`]: gateway.certificate,
      [`${dir}/gitconfig`]: [
        // Default for new branches in boxes without an upstream; user and repo configs override it.
        "[push]",
        "\tautoSetupRemote = true",
        "[include]",
        `\tpath = ${home}/.gitconfig`,
        ...["github.com", "gist.github.com"].flatMap((host) => [
          `[http "https://${host}/"]`,
          `\tproxy = ${proxy}`,
          "\tproxyAuthMethod = basic",
          `\tsslCAInfo = ${dir}/bundle.pem`,
          `[credential "https://${host}"]`,
          "\thelper =",
          `\thelper = "!f() { echo username=x-access-token; echo password=${github}; }; f"`,
        ]),
        "",
      ].join("\n"),
      [`${dir}/bin/gh`]: ghProgram("/usr/bin/gh", {
        HTTPS_PROXY: proxy,
        SSL_CERT_FILE: `${dir}/bundle.pem`,
        GH_TOKEN: github,
      }),
      ...Object.fromEntries(
        keyFiles.map((file) => [
          `${home}/${file}`,
          gateway.placeholder(address.machineId, { file }),
        ]),
      ),
    };
    return [
      "set -e; umask 077",
      `test -w ${quote(home)} || { echo "this box's image has no ${home}; run scripts/box-snapshot.mjs" >&2; exit 1; }`,
      // InstaBox takes no command over 64 KiB.
      ...Object.entries(files).map(
        ([file, content]) =>
          `mkdir -p ${quote(NodePath.dirname(file))}; printf %s ${NodeZlib.gzipSync(content).toString("base64")} | base64 -d | gzip -d > ${quote(file)}`,
      ),
      `chmod 700 ${quote(`${dir}/bin/gh`)} ${quote(`${dir}/bin/plain`)}`,
      `cat /etc/ssl/certs/ca-certificates.crt ${quote(`${dir}/ca.pem`)} > ${quote(`${dir}/bundle.pem`)}`,
      `test -f ${quote(`${dir}/host_key`)} || ssh-keygen -q -t ed25519 -N '' -f ${quote(`${dir}/host_key`)}`,
      // Skips Claude's first-run questions; it holds no account.
      `test -f ${quote(`${home}/.claude.json`)} || echo '{"hasCompletedOnboarding":true}' > ${quote(`${home}/.claude.json`)}`,
      // Debian 13 symlinks x86_64-linux-gnu/asm/* into /usr/lib/linux/uapi, which Blood's header check rejects.
      "if [ -L /usr/include/x86_64-linux-gnu/asm/bitsperlong.h ] && [ ! -f /usr/local/include/asm/bitsperlong.h ]; then if [ -w /usr/local/include ]; then mkdir -p /usr/local/include/asm && cp -rL /usr/include/x86_64-linux-gnu/asm/. /usr/local/include/asm/ || true; elif sudo -n true 2>/dev/null; then sudo -n mkdir -p /usr/local/include/asm && sudo -n cp -rL /usr/include/x86_64-linux-gnu/asm/. /usr/local/include/asm/ || true; fi; fi",
    ].join("\n");
  }

  /** False when the box has to be prepared first. */
  private async connect(): Promise<boolean> {
    const { address, gateway, keyFile, loopbackPorts } = this.input;
    NodeFS.rmSync(this.socket, { force: true });
    const route = [
      "ssh",
      ...SSH_TELLING,
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-p",
      String(address.port),
      `${address.token}@${address.host}`,
      [
        `cd ${this.control} 2>/dev/null && [ "$(cat version 2>/dev/null)" = ${this.version} ] || { echo ${NOT_PREPARED} >&2; exit 1; }`,
        // A full disk takes no files, so nothing could be saved from it. Caches rebuild themselves.
        `[ "$(df --output=avail -m ${quote(this.input.home)} | tail -1)" -gt ${FULL_MIB} ] || rm -rf ${quote(this.input.home)}/.cache/*`,
        // A dropped connection would otherwise hold the forwarded ports until it times out.
        `old=$(cat sshd.pid 2>/dev/null) && kill "$old" 2>/dev/null && { i=0; while [ $i -lt 15 ] && kill -0 "$old" 2>/dev/null; do sleep 0.02; i=$((i+1)); done; }`,
        "echo $$ > sshd.pid",
        `exec /usr/sbin/sshd -i -f ${this.control}/sshd_config`,
      ].join("; "),
    ];
    const master = NodeChildProcess.spawn(
      "ssh",
      [
        ...SSH_TELLING,
        "-M",
        "-N",
        "-S",
        this.socket,
        "-i",
        keyFile,
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "Compression=no",
        // The shared connection drops any variable it was not told of; each command still names its own.
        "-o",
        "SendEnv=*",
        "-o",
        `ProxyCommand=${route.map(quote).join(" ").replaceAll("%", "%%")}`,
        ...loopbackPorts.flatMap((port) => [
          "-R",
          `127.0.0.1:${port}:127.0.0.1:${gateway.target(port)}`,
        ]),
        "t3@box",
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    this.master = master;
    this.failure = "";
    master.stderr.on("data", (chunk: Buffer) => {
      this.failure = (this.failure + chunk.toString("utf8")).slice(-1000);
    });
    master.on("error", (cause) => {
      this.failure += String(cause);
    });
    for (let attempt = 0; attempt < CONNECT_ATTEMPTS; attempt += 1) {
      if (master.exitCode !== null || master.signalCode !== null) break;
      if (NodeFS.existsSync(this.socket)) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    this.close();
    if (this.failure.includes(NOT_PREPARED)) return false;
    throw new Error(`Could not connect to the box: ${this.sshSaid || "it did not answer"}`);
  }

  get alive(): boolean {
    return this.master !== null && this.master.exitCode === null && this.master.signalCode === null;
  }

  /** What ssh said since it began to connect, such as why it ended. */
  get sshSaid(): string {
    const lines = this.failure.split("\n").filter((line) => !line.includes("Permanently added"));
    return lines.join("\n").trim();
  }

  /**
   * Asked once an agent in the box ended: times the box has killed something for want of memory, or
   * null when the box can no longer be reached. ssh exits the same way for a lost connection and for
   * an agent killed in the box, and may not have noticed yet that its connection is gone.
   */
  async probe(options?: { readonly closeOnFailure?: boolean }): Promise<number | null> {
    if (!this.alive) return null;
    const { host, port, token } = this.input.address;
    // A connection of its own through the gateway: one sent over the shared connection waits
    // behind any folder copy in progress, and its silence then says nothing about the box.
    const answer = await tryProcess(
      "ssh",
      [
        ...SSH_QUIET,
        "-o",
        `ConnectTimeout=${PROBE_CONNECT_TIMEOUT_SECONDS}`,
        "-p",
        String(port),
        `${token}@${host}`,
        OUT_OF_MEMORY,
      ],
      "",
      PROBE_MS,
    );
    const kills = answer.code === 0 ? Number(answer.out.trim()) : NaN;
    if (!Number.isFinite(kills)) {
      // Never tear down an active copy's shared connection on a slow handshake when asked not to.
      if (options?.closeOnFailure !== false) this.close();
      return null;
    }
    return kills;
  }

  /** False when everything in the box is saved. A box that cannot say so counts as changed. */
  get changed(): boolean {
    return !this.watching || this.news;
  }

  /** Keeps something in the box that tells of every change to what a save brings back. */
  private watch(): void {
    // In a folder of projects, looking would open them.
    if (this.owner === null || this.shown.size > 0) {
      this.stopWatching();
      return;
    }
    const { home } = this.input;
    const what = JSON.stringify({
      everyMs: WATCH_SAYS_MS,
      reserve: `${this.control}/reserve`,
      lowBytes: LOW_BYTES,
      cleanBytes: CLEAN_BYTES,
      reserveBytes: RESERVE_BYTES,
      folders: [...new Set([...this.projectFolders, ...this.folders])],
      chats: [
        ...[...this.folders].map((cwd) => NodePath.join(home, claudeChats(cwd))),
        NodePath.join(home, ".codex/sessions"),
      ],
      database: this.seen.has(OPENCODE) ? `${home}/.local/share/opencode` : null,
    });
    if (this.watched === what) return;
    this.stopWatching();
    this.watched = what;
    const [command, args] = this.sync.boxCommand("watch", what);
    // Its input stays open: the box's side ends when that closes.
    const watcher = NodeChildProcess.spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    this.watcher = watcher;
    const gone = () => {
      if (this.watcher === watcher) this.watching = false;
    };
    watcher.stdin.on("error", gone);
    watcher.on("error", gone);
    watcher.on("exit", gone);
    NodeReadline.createInterface({ input: watcher.stdout }).on("line", (line) => {
      if (this.watcher !== watcher) return;
      if (line === "clean") {
        void this.cleanCaches().catch(() => {});
        return;
      }
      if (/^recovered \d+$/.test(line)) {
        if (this.low?.unsaved === false) this.low = null;
        return;
      }
      const free = /^low (\d+)$/.exec(line)?.[1];
      if (free !== undefined) {
        this.low ??= { freeBytes: Number(free), unsaved: false };
        return;
      }
      this.watching = true;
      this.news = true;
    });
  }

  /** Once for each time the disk became nearly full, while an agent runs, or too full to save. */
  takeLowSpace(): BoxLowSpace | null {
    const { low } = this;
    if (low?.unsaved === false && this.units.size === 0) return null;
    this.low = null;
    return low;
  }

  /** A queued warning may have recovered while the server was busy; failed saves still need notice. */
  async confirmLowSpace(low: BoxLowSpace): Promise<BoxLowSpace | null> {
    if (low.unsaved) return low;
    try {
      const output = await this.link.run(
        `df --output=avail -B1 ${quote(this.input.home)} | tail -1`,
      );
      const text = output.toString().trim();
      if (!/^\d+$/.test(text)) return low;
      const freeBytes = Number(text);
      return freeBytes >= LOW_BYTES ? null : { freeBytes, unsaved: false };
    } catch {
      return low;
    }
  }

  /** The worker mode only prunes idle build artifacts and caches; it never edits checkouts or kills processes. */
  private async cleanCaches(): Promise<void> {
    const { home } = this.input;
    const compute = quote(`${home}/.local/bin/compute`);
    const computePool = quote(`${home}/.local/bin/compute-pool/tools/compute.mjs`);
    const clean = [
      `if [ -x ${compute} ]; then flock -n ${quote(`${this.control}/clean.lock`)} timeout 60 ${compute} clean --server --auto --apply >/dev/null 2>&1 || true`,
      `elif [ -x ${computePool} ]; then flock -n ${quote(`${this.control}/clean.lock`)} timeout 60 ${computePool} clean --server --auto --apply >/dev/null 2>&1 || true; fi`,
    ].join("; ");
    await this.link.run(clean);
  }

  /** Release the reserve and prune idle caches before retrying a failed save. */
  private async makeRoom(): Promise<void> {
    await this.link.run(`rm -f -- ${quote(`${this.control}/reserve`)}`);
    // A failed cleanup must not prevent the save retry from reporting unsaved work.
    await this.cleanCaches().catch(() => {});
  }

  private stopWatching(): void {
    this.watcher?.kill("SIGTERM");
    this.watcher = null;
    this.watched = "";
    this.watching = false;
  }

  close(): void {
    this.stopWatching();
    this.master?.kill("SIGTERM");
    this.master = null;
  }

  /**
   * All settings the first time, then what changed here since; programs only since the image. Each save
   * looks at the settings and the launchers, not at the gigabytes, and advances its own stamp so changed
   * launchers or settings are synced once instead of re-uploaded on every save. A stamp from an older
   * program list is treated as missing, so boxes from before `PROGRAM_FILES` grew sync the new paths.
   */
  /**
   * Seeds missing official pinned Blood toolchains straight from GitHub in the box before rsync
   * verifies the full tree by checksum. Non-Linux/x86_64 boxes, private or invalid metadata, offline
   * failures, and existing installs all fall back to the normal rsync path unchanged.
   */
  private async seedBloodToolchains(files: ReadonlyArray<string>): Promise<void> {
    const { home } = this.input;
    const toolchains = officialBloodToolchains(home, files);
    if (toolchains.length === 0) return;
    const root = NodePath.join(home, ".blood/toolchains");
    const script = [
      `[ "$(uname -s 2>/dev/null)" = "Linux" ] && [ "$(uname -m 2>/dev/null)" = "x86_64" ] || exit 0`,
      `root=${quote(root)}`,
      `mkdir -p "$root" 2>/dev/null || exit 0`,
      `stage=""`,
      `cleanup() { if [ -n "$stage" ]; then rm -rf "$stage"; fi; }`,
      `trap cleanup EXIT HUP INT TERM`,
      `seed_one() {`,
      `  dest=$1; url=$2; expected=$3`,
      `  [ -e "$dest" ] && return 0`,
      `  stage=$(mktemp -d "$root/.seed.XXXXXX" 2>/dev/null) || { stage=""; return 0; }`,
      `  if timeout -k 2 30 curl -q -fsSL --proto '=https' --connect-timeout 5 --max-time 25 --retry 0 -o "$stage/archive.tar.gz" "$url" 2>/dev/null; then`,
      `    actual=$(sha256sum "$stage/archive.tar.gz" 2>/dev/null | awk '{print $1}')`,
      `    if [ "$actual" = "$expected" ]; then`,
      `      mkdir -p "$stage/out" 2>/dev/null || true`,
      `      if [ -d "$stage/out" ] && tar --no-same-owner -xzf "$stage/archive.tar.gz" -C "$stage/out" 2>/dev/null; then`,
      `        src="$stage/out"`,
      `        if [ ! -f "$src/blood" ]; then`,
      `          set -- "$src"/*`,
      `          if [ "$#" -eq 1 ] && [ -d "$1" ] && [ -f "$1/blood" ]; then src="$1"; fi`,
      `        fi`,
      `        if [ -f "$src/blood" ] && [ ! -e "$dest" ]; then mv -T "$src" "$dest" 2>/dev/null || true; fi`,
      `      fi`,
      `    fi`,
      `  fi`,
      `  rm -rf "$stage"; stage=""`,
      `}`,
      ...toolchains.map(({ name, version, sha256 }) => {
        const url = `https://github.com/anomalyco/blood/releases/download/${name}/blood-${version}-linux-x86_64.tar.gz`;
        return `seed_one ${quote(NodePath.join(root, name))} ${quote(url)} ${quote(sha256)}`;
      }),
      `cleanup; stage=""`,
      `trap - EXIT HUP INT TERM`,
      `exit 0`,
    ].join("\n");
    await this.link.run(script).catch(() => {});
  }

  private async bringHome(scope: "all" | "settings" = "all"): Promise<void> {
    const from = Date.now();
    if (scope === "settings" && from - this.lastSettingsCheckAt < SETTINGS_CHECK_MS) return;
    const { home, stateDir, imageTime } = this.input;
    const stamp = NodePath.join(stateDir, "home");
    const settingsStamp = NodePath.join(stateDir, "home-settings");
    const homeStamp = readStamp(stamp);
    const settingsStampState = readStamp(settingsStamp);
    const before = homeStamp?.version === HOME_SYNC_VERSION ? homeStamp.at : null;
    const settingsBefore =
      settingsStampState?.version === HOME_SYNC_VERSION ? settingsStampState.at : null;
    const since =
      scope === "all" ? (before ?? imageTime) : Math.max(settingsBefore ?? 0, before ?? imageTime);
    const present = (files: ReadonlyArray<string>) =>
      files.filter((rel) => NodeFS.existsSync(NodePath.join(home, rel)));
    const absent = [...new Set([...SETTINGS, ...ALWAYS_VERIFY_ON_FIRST_CONNECT])].filter(
      (rel) => !SERVER_ONLY.includes(rel) && !NodeFS.existsSync(NodePath.join(home, rel)),
    );
    const absentKey = absent.join("\0");
    const freshBox = homeStamp === null;
    const stalePrograms = scope === "all" && homeStamp !== null && before === null;
    const initialFull = scope === "all" && freshBox;
    const [settings, programs] = await Promise.all([
      initialFull ? present(SETTINGS) : changedSince(home, present(SETTINGS), since),
      changedSince(home, present(scope === "all" ? PROGRAM_FILES : LAUNCHERS), since),
    ]);
    const files = [...settings, ...programs].filter((rel) => !SERVER_ONLY.includes(rel));
    await this.seedBloodToolchains(files);
    const verified = initialFull || stalePrograms ? present(ALWAYS_VERIFY_ON_FIRST_CONNECT) : [];
    await this.sync.rsync("toBox", home, files, [
      "-r",
      ...PROGRAM_RSYNC_FLAGS,
      // A receiver symlink such as ~/.blood/default must stay a symlink; without this, sending a
      // file beneath it makes rsync replace it with a directory holding only that file.
      "--keep-dirlinks",
      // The image may still have a setting that is gone here. Nothing of the box's own is there yet.
      ...(initialFull ? ["--delete"] : []),
      ...SERVER_ONLY.map((rel) => `--exclude=/${rel}`),
    ]);
    // Propagate host deletions of managed config/launcher paths that `present` skipped.
    if (absent.length > 0 && (initialFull || absentKey !== this.lastAbsent)) {
      await this.link.run(
        `rm -rf -- ${absent.map((rel) => quote(NodePath.join(home, rel))).join(" ")}`,
      );
    }
    this.lastAbsent = absentKey;
    // Run sequentially after the initial --delete pass to avoid concurrent writes to overlapping paths.
    if (verified.length > 0) {
      await this.sync.rsync("toBox", home, verified, [
        "-r",
        "--checksum",
        "--keep-dirlinks",
        ...PROGRAM_RSYNC_FLAGS,
      ]);
    }
    // Advance settings stamp so changed launchers/settings sync once; full stamp tracks PROGRAM_FILES too.
    if (scope === "all") writeStamp(stamp, from);
    writeStamp(settingsStamp, from);
    this.lastSettingsCheckAt = from;
  }

  /** A thread's own chat files, both ways; the newer copy of each wins, and both only ever grow. */
  private async syncSessions(
    cwd: string,
    boxUntouched: boolean,
    restoreOpenCode = false,
  ): Promise<void> {
    const { home } = this.input;
    const claude = claudeChats(cwd);
    const names = () => {
      const folder = NodePath.join(home, claude);
      if (!NodeFS.existsSync(folder)) return [];
      return NodeFS.readdirSync(folder).filter((name) => {
        const chat = CLAUDE_CHAT.exec(name)?.[0];
        return chat === undefined || this.chats.has(chat);
      });
    };
    const here = () => [
      ...names().map((name) => `${claude}/${name}`),
      ...codexSessionsFor(NodePath.join(home, ".codex/sessions"), cwd).map(
        (rel) => `.codex/sessions/${rel}`,
      ),
    ];
    const files = here();
    const state = fileState(home, files);
    await Promise.all([
      this.seen.get(cwd) === state
        ? null
        : this.sync.rsync("toBox", home, files, ["-r", "--update"]),
      boxUntouched
        ? null
        : this.sync.rsync(
            "toServer",
            home,
            [claude, ".codex/sessions"],
            ["-r", "--update", "--ignore-missing-args"],
          ),
      this.syncOpenCode(boxUntouched, restoreOpenCode),
    ]);
    this.remember(cwd, boxUntouched ? state : fileState(home, here()));
  }

  /**
   * OpenCode keeps every chat in one database, so a thread's own copy stays beside its box.
   * Restores only when explicitly requested (OpenCode is about to start) and never overwrites a
   * box that already has OpenCode state; backs up whenever OpenCode has been restored or run here.
   */
  private async syncOpenCode(boxUntouched: boolean, restoreOpenCode: boolean): Promise<void> {
    if (this.owner === null) return;
    if (this.seen.has(OPENCODE)) {
      if (boxUntouched) return;
      await this.backupOpenCode(this.owner.threadDir);
      return;
    }
    if (!restoreOpenCode) return;
    await this.restoreOpenCode(this.owner.threadDir);
  }

  private async backupOpenCode(threadDir: string): Promise<void> {
    const live = `${this.input.home}/.local/share/opencode/opencode.db`;
    const saved = NodePath.join(threadDir, "opencode.db");
    const copied = `${this.control}/opencode.db`;
    const backup = `[ ! -f ${quote(live)} ] || { sqlite3 ${quote(live)} ${quote(`.backup ${copied}`)} && echo yes; }`;
    if ((await this.link.run(backup)).length === 0) return;
    NodeFS.mkdirSync(threadDir, { recursive: true, mode: 0o700 });
    await runProcess("rsync", ["-a", "-e", this.link.remoteShell, `box:${copied}`, saved]);
  }

  /** Restores an owner's saved OpenCode DB into this box if it has not already used OpenCode. */
  async restoreOpenCode(threadDir?: string): Promise<void> {
    if (this.owner === null || this.seen.has(OPENCODE)) return;
    const saved = NodePath.join(threadDir ?? this.owner.threadDir, "opencode.db");
    if (!NodeFS.existsSync(saved)) return;
    if (this.openCodeRestore === null) {
      const live = `${this.input.home}/.local/share/opencode/opencode.db`;
      this.openCodeRestore = (async () => {
        await this.link.run(`mkdir -p ${quote(NodePath.dirname(live))}`);
        await runProcess("rsync", ["-a", "-e", this.link.remoteShell, saved, `box:${live}`]);
        this.remember(OPENCODE, "restored");
      })().finally(() => {
        this.openCodeRestore = null;
      });
    }
    await this.openCodeRestore;
  }

  private remember(what: string, state: string): void {
    if (this.seen.get(what) === state) return;
    this.seen.set(what, state);
    const file = NodePath.join(this.input.stateDir, "seen.json");
    NodeFS.writeFileSync(`${file}.new`, JSON.stringify(Object.fromEntries(this.seen)), {
      mode: 0o600,
    });
    NodeFS.renameSync(`${file}.new`, file);
  }

  /** Copies specific server files under `home` into the box at the exact same absolute paths. */
  async bringFiles(files: ReadonlyArray<string>): Promise<void> {
    const { home } = this.input;
    const prefix = `${home}${NodePath.sep}`;
    const rels = [
      ...new Set(
        files
          .map((file) => NodePath.resolve(file))
          .filter((file) => file.startsWith(prefix))
          .filter((file) => NodeFS.lstatSync(file, { throwIfNoEntry: false })?.isFile() === true)
          .map((file) => NodePath.relative(home, file)),
      ),
    ];
    if (rels.length === 0) return;
    await this.sync.rsync("toBox", home, rels);
  }

  /** Fast-path checkout sync for per-command shell runs: skips sessions and attachments, throttles settings. */
  async syncCheckout(cwd: string, rested = false): Promise<ReadonlyArray<string>> {
    const wasUntouched = this.untouched;
    const boxUntouched = wasUntouched || rested;
    this.untouched = false;
    const waiting = this.owner === null ? "waiting" : "taken";
    const unused = this.seen.get(UNUSED) === "yes" ? waiting : undefined;
    await this.showProjects(cwd);
    const [notes] = await Promise.all([
      this.timed("checkout", this.sync.syncFolder(cwd, boxUntouched, this.projectFolders, unused)),
      this.homeReady.then(() => this.timed("settings", this.bringHome("settings"))),
    ]);
    Object.assign(this.timings, this.sync.timings);
    this.folders.add(cwd);
    // Only a full saveAll with watch running proves the whole box is untouched.
    this.untouched = wasUntouched && this.units.size === 0;
    return notes;
  }

  /**
   * Makes a folder's work and chat files the same on both sides. With `rested`, the caller knows the
   * box has nothing new, so the box is only asked when this server's side changed. A full box is given
   * room and saved once more.
   */
  async save(
    cwd: string,
    rested = false,
    options?: { readonly restoreOpenCode?: boolean },
  ): Promise<ReadonlyArray<string>> {
    const restoreOpenCode = options?.restoreOpenCode === true;
    try {
      return await this.saveOnce(cwd, rested, restoreOpenCode);
    } catch (cause) {
      const tried = Date.now() - this.toldFull < TELL_AGAIN_MS;
      if (tried || !FULL_DISK.test(String(cause))) throw cause;
    }
    await this.makeRoom();
    try {
      return await this.saveOnce(cwd, false, restoreOpenCode);
    } catch (cause) {
      if (FULL_DISK.test(String(cause))) {
        this.toldFull = Date.now();
        this.low = { freeBytes: 0, unsaved: true };
      }
      throw cause;
    }
  }

  private async saveOnce(
    cwd: string,
    rested: boolean,
    restoreOpenCode = false,
  ): Promise<ReadonlyArray<string>> {
    const wasUntouched = this.untouched;
    const boxUntouched = wasUntouched || rested;
    // Until this save is whole, the next one must look at both sides.
    this.untouched = false;
    const waiting = this.owner === null ? "waiting" : "taken";
    const unused = this.seen.get(UNUSED) === "yes" ? waiting : undefined;
    await this.showProjects(cwd);
    const parts = [
      this.timed("checkout", this.sync.syncFolder(cwd, boxUntouched, this.projectFolders, unused)),
      this.timed("sessions", this.syncSessions(cwd, boxUntouched, restoreOpenCode)),
      this.homeReady.then(() => this.timed("settings", this.bringHome("settings"))),
      this.bringAttachments(),
      this.allowRepositories([cwd, ...projectsIn(cwd).filter((root) => this.sync.has(root))]),
    ] as const;
    // One that failed must not leave the others copying into the next try.
    await Promise.allSettled(parts);
    const [notes] = await Promise.all(parts);
    Object.assign(this.timings, this.sync.timings);
    this.folders.add(cwd);
    this.untouched = wasUntouched && this.units.size === 0;
    return notes;
  }

  /** Where an agent makes checkouts of its own. */
  private get projectFolders(): ReadonlyArray<string> {
    return ["Projects", ".t3/worktrees"].map((rel) => NodePath.join(this.input.home, rel));
  }

  /** Lets the box use GitHub for these checkouts, besides those it could already. */
  private async allowRepositories(roots: ReadonlyArray<string>): Promise<void> {
    const fresh = this.owner === null ? [] : roots.filter((root) => !this.repositories.has(root));
    if (fresh.length === 0) return;
    await Promise.all(
      fresh.map(async (root) => this.repositories.set(root, await repositoriesOf(root))),
    );
    const all = [...this.repositories.values()];
    this.input.gateway.allow(this.input.address.machineId, {
      own: new Set(all.flatMap(({ own }) => [...own])),
      read: new Set(all.flatMap(({ read }) => [...read])),
    });
  }

  /** Every project of a folder opens on first use. One the agent made in the box is there already. */
  private async showProjects(cwd: string): Promise<void> {
    const projects = projectsIn(cwd).filter((root) => !this.sync.made.has(root));
    const state = projects.join("\n");
    if (projects.length === 0 || this.owner === null || this.shown.get(cwd) === state) return;
    if ((await BoxCheckoutSync.rootOf(cwd)) !== null) return;
    await this.timed("projects", this.link.run(showProjects(this.control, cwd, projects)));
    this.shown.set(cwd, state);
  }

  /** Brings over a project of a folder that something in the box is waiting to open. */
  async openProject(root: string): Promise<void> {
    if (!this.sync.has(root)) {
      const [needs, free] = await Promise.all([
        projectBytes(root),
        this.link
          .run(`df --output=avail -B1 ${quote(this.input.home)} | tail -1`)
          .then((out) => Number(out.toString())),
      ]);
      if (free - needs < KEPT_FREE_BYTES) {
        const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;
        throw new Error(
          `it needs ${gb(needs)}, and this thread's box has ${gb(free)} free. Start a thread in that project instead.`,
        );
      }
    }
    await this.sync.sync(root);
    await this.allowRepositories([root]);
  }

  private async bringAttachments(): Promise<void> {
    const { attachmentsDir, home } = this.input;
    const mine = this.owner === null ? null : toSafeThreadAttachmentSegment(this.owner.threadId);
    if (mine === null || !NodeFS.existsSync(attachmentsDir)) return;
    const folder = NodePath.relative(home, attachmentsDir);
    const files = NodeFS.readdirSync(attachmentsDir)
      .filter((name) => name.startsWith(mine))
      .map((name) => `${folder}/${name}`);
    const state = fileState(home, files);
    if (this.seen.get(folder) === state) return;
    await this.sync.rsync("toBox", home, files);
    this.remember(folder, state);
  }

  async saveAll(): Promise<ReadonlyArray<string>> {
    const still = this.units.size === 0;
    const notes: Array<string> = [];
    this.watch();
    // Before the first look, so what changes meanwhile is saved by the next one.
    this.news = false;
    try {
      for (const cwd of Array.from(this.folders)) notes.push(...(await this.save(cwd)));
    } catch (cause) {
      this.news = true;
      throw cause;
    }
    // Only a save of everything, with nothing running from start to end, proves the box is still.
    if (still && this.units.size === 0) this.untouched = true;
    return notes;
  }

  /** Makes a port something in the box listens on answer at the same port here. */
  async forward(port: number): Promise<void> {
    const address = `127.0.0.1:${port}:127.0.0.1:${port}`;
    await runProcess("ssh", [...this.muxArgs, "-O", "forward", "-L", address, "box"]);
  }

  /** The local command that runs an agent in the box; arguments added after it reach the agent. */
  launch(launch: BoxLaunch): { readonly command: string; readonly args: ReadonlyArray<string> } {
    const { home } = this.input;
    this.untouched = false;
    this.remember(UNUSED, "no");
    if (launch.name.startsWith("opencode")) this.remember(OPENCODE, "ran");
    this.units.set(launch.unit, launch);
    const set: Record<string, string> = {
      HOME: home,
      ...boxPath(this.control, launch.env.PATH),
      GIT_CONFIG_GLOBAL: `${this.control}/gitconfig`,
      T3CODE_BOX_UNIT: launch.unit,
      // Its model keys belong to sites, so only the gateway can use them.
      ...(launch.name.startsWith("opencode")
        ? {
            HTTPS_PROXY: this.gatewayUrl,
            NO_PROXY: "127.0.0.1,localhost",
            NODE_EXTRA_CA_CERTS: `${this.control}/ca.pem`,
          }
        : {}),
    };
    const prelude = [
      `cd ${quote(launch.cwd)}`,
      "ulimit -c 0 2>/dev/null || true",
      `export ${Object.entries(set)
        .map(([name, value]) => `${name}=${quote(value)}`)
        .join(" ")}`,
      "exec",
    ].join(" && ");
    const ssh = [
      "ssh",
      ...this.muxArgs,
      ...sentEnvironment(launch.name).flatMap((name) => ["-o", `SendEnv=${name}`]),
      "box",
    ];
    const keeper = ["python3", "-IS", `${this.control}/keeper.py`];
    const kept = launch.name.startsWith("opencode")
      ? [...keeper, "--listening"]
      : launch.name === "claude" || launch.name === "codex"
        ? keeper
        : [];
    return {
      command: "/bin/sh",
      args: [
        "-c",
        BOX_LAUNCH_SCRIPT,
        "t3-box",
        prelude,
        String(ssh.length),
        ...ssh,
        ...kept,
        launch.command,
      ],
    };
  }
}

/** Claude's chats of a folder, from the home folder. */
const claudeChats = (cwd: string) => `.claude/projects/${cwd.replaceAll(/[^a-zA-Z0-9]/g, "-")}`;

function readSeen(stateDir: string): ReadonlyArray<readonly [string, string]> {
  const file = NodePath.join(stateDir, "seen.json");
  if (!NodeFS.existsSync(file)) return [];
  return Object.entries(JSON.parse(NodeFS.readFileSync(file, "utf8")) as Record<string, string>);
}

/** Names, sizes and times of files and of everything under folders; equal text means no change. */
function fileState(home: string, files: ReadonlyArray<string>): string {
  const out: Array<string> = [];
  const visit = (rel: string) => {
    const info = NodeFS.lstatSync(NodePath.join(home, rel), { throwIfNoEntry: false });
    if (info === undefined) return;
    if (info.isDirectory()) {
      for (const name of NodeFS.readdirSync(NodePath.join(home, rel))) visit(`${rel}/${name}`);
    } else out.push(`${rel} ${info.size} ${info.mtimeMs}`);
  };
  files.forEach(visit);
  return out.join("\n");
}

/** Bumped when what a box syncs from the server's home changes; older stamps resync once. */
const HOME_SYNC_VERSION = 2;

interface HomeStamp {
  readonly version: number;
  readonly at: number;
}

/** Reads either the current `version:epochMs` stamp or a legacy epochMs-only stamp. */
function readStamp(file: string): HomeStamp | null {
  if (!NodeFS.existsSync(file)) return null;
  const text = NodeFS.readFileSync(file, "utf8").trim();
  const [version, at] = text.split(":");
  if (version !== undefined && at !== undefined) {
    const parsed = Number(at);
    if (Number.isFinite(parsed)) return { version: Number(version), at: parsed };
  }
  const legacy = Number(version);
  return Number.isFinite(legacy) ? { version: 0, at: legacy } : null;
}

function writeStamp(file: string, at: number): void {
  NodeFS.writeFileSync(file, `${HOME_SYNC_VERSION}:${at}`);
}

/**
 * Change time, not modification time: installers keep the latter from their archives. `find` walks
 * the thousands of files, because every save of every box asks.
 */
export async function changedSince(
  home: string,
  folders: ReadonlyArray<string>,
  since: number,
): Promise<ReadonlyArray<string>> {
  if (folders.length === 0) return [];
  // `-newerct` leaves out a file of exactly that time.
  const after = `@${((since - 1) / 1000).toFixed(3)}`;
  const from = folders.map((rel) => NodePath.join(home, rel));
  // What a compiler keeps beside a program is as large as all programs together, and no box needs it.
  const skip = ["-type", "d", "-name", ".blood", "-prune", "-o"];
  const changed = ["!", "-type", "d", "-newerct", after, "-print0"];
  const args = [...from, "-ignore_readdir_race", ...skip, ...changed];
  const found = await runProcess("find", args);
  return found
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((file) => NodePath.relative(home, file));
}

/** Services on this server's own loopback that the provider settings point at. */
export function loopbackPortsIn(files: ReadonlyArray<string>): ReadonlyArray<number> {
  const text = files
    .filter((file) => NodeFS.existsSync(file))
    .map((file) => NodeFS.readFileSync(file, "utf8"))
    .join("\n");
  const found = text.matchAll(/(?:127\.0\.0\.1|localhost):(\d{2,5})\b/g);
  return [...new Set([...found].map((match) => Number(match[1])))];
}

/** What a project takes in a box: its history, once more while that is unpacked, and its files. */
async function projectBytes(root: string): Promise<number> {
  const git = async (...args: ReadonlyArray<string>) =>
    (await runProcess("git", ["-C", root, ...args])).toString("utf8");
  const [objects, tree] = await Promise.all([
    git("count-objects", "-v"),
    git("ls-tree", "-r", "--format=%(objectsize)", "HEAD").catch(() => ""),
  ]);
  const kib = [...objects.matchAll(/^size(?:-pack)?: (\d+)$/gm)];
  const sum = (sizes: ReadonlyArray<string>) =>
    sizes.reduce((total, size) => total + (Number(size) || 0), 0);
  return sum(kib.map((match) => match[1]!)) * 1024 * 2 + sum(tree.split("\n"));
}

interface Listing {
  readonly changedAt: number;
  readonly readAt: number;
  readonly folders: ReadonlyArray<string>;
  readonly chats: ReadonlyArray<string>;
}
const listings = new Map<string, Listing>();
/** A change so soon after another may leave the folder's time as it was. */
const SAME_TIME_MS = 1_000;

/** A folder's names, read again only when its time says that one came or went. */
function listingOf(folder: string): Listing | null {
  const info = NodeFS.statSync(folder, { throwIfNoEntry: false });
  if (info === undefined) {
    listings.delete(folder);
    return null;
  }
  const known = listings.get(folder);
  if (known?.changedAt === info.mtimeMs && known.readAt - known.changedAt > SAME_TIME_MS) {
    return known;
  }
  const readAt = Date.now();
  const entries = NodeFS.readdirSync(folder, { withFileTypes: true });
  const listing = {
    changedAt: info.mtimeMs,
    readAt,
    folders: entries.filter((entry) => entry.isDirectory()).map(({ name }) => name),
    chats: entries
      .filter((entry) => !entry.isDirectory() && entry.name.endsWith(".jsonl"))
      .map(({ name }) => name),
  };
  listings.set(folder, listing);
  return listing;
}

const codexFolders = new Map<string, string>();

/** The folder a Codex chat belongs to: its first line says so, and never changes. */
function codexFolderOf(path: string): string | undefined {
  const known = codexFolders.get(path);
  if (known !== undefined) return known;
  const buffer = Buffer.alloc(4096);
  const file = NodeFS.openSync(path, "r");
  try {
    const length = NodeFS.readSync(file, buffer, 0, buffer.length, 0);
    const quoted = /"cwd":("(?:[^"\\]|\\.)*")/.exec(buffer.toString("utf8", 0, length))?.[1];
    // Still being written: look again next time.
    if (quoted === undefined) return undefined;
    const folder = JSON.parse(quoted) as string;
    codexFolders.set(path, folder);
    return folder;
  } finally {
    NodeFS.closeSync(file);
  }
}

/** Codex keeps the chats of all folders together, by date. Every save of every box asks for its own. */
export function codexSessionsFor(root: string, cwd: string): ReadonlyArray<string> {
  const found: Array<string> = [];
  const visit = (rel: string) => {
    const listing = listingOf(`${root}/${rel}`);
    if (listing === null) return;
    for (const name of listing.folders) visit(`${rel}${name}/`);
    for (const name of listing.chats) {
      if (codexFolderOf(`${root}/${rel}${name}`) === cwd) found.push(rel + name);
    }
  };
  visit("");
  return found;
}
