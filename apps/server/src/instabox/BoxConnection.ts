// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- one long-lived ssh process that rsync, git and agents share.
/**
 * InstaBox's ssh gateway refuses port forwarding, so the box's own sshd runs as a command through it.
 * Agents, git, rsync and the way back to this server's loopback services share that one connection.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { toSafeThreadAttachmentSegment } from "../attachmentStore.ts";
import type { BoxGateway } from "./BoxGateway.ts";
import { BOX_HELPER } from "./BoxHelper.ts";
import { BoxCheckoutSync, type BoxLink, runProcess } from "./BoxSync.ts";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
const SSH_QUIET = [
  "-T",
  ...["BatchMode=yes", "StrictHostKeyChecking=no", "UserKnownHostsFile=/dev/null"].flatMap(
    (option) => ["-o", option],
  ),
  "-o",
  "LogLevel=ERROR",
];
const CONNECT_ATTEMPTS = 150;

/** Settings and programs a box takes from this server, relative to home. Logins are not in it. */
const HOME_FILES = [
  ".claude/settings.json",
  ".claude/CLAUDE.md",
  ".claude/skills",
  ".claude/output-styles",
  ".claude/plugins",
  ".codex/config.toml",
  ".codex/hooks.json",
  ".codex/AGENTS.md",
  ".codex/model-catalog.json",
  ".codex/skills",
  ".config/opencode",
  ".cache/opencode/models.json",
  ".gemini/GEMINI.md",
  ".gemini/config",
  ".agents",
  ".optmem/memory/RULES.txt",
  ".gitconfig",
  "cliproxyapi/access-key.txt",
];
/** Gigabytes the image already has, so only what changed here since then is worth looking at. */
const PROGRAM_FILES = [
  ".local/bin",
  ".local/lib/node_modules",
  ".blood/bin",
  ".blood/default",
  ".agents/skills",
  ".4thwall-githooks",
];

/** Sent by name at launch, so a value never appears in a process list. */
const SENT_ENVIRONMENT = [
  "ANTHROPIC_*",
  "CLAUDE_*",
  "CLAUDECODE*",
  "CODEX_*",
  "OPENAI_*",
  "OPENCODE_*",
  "GEMINI_*",
  "AGY_*",
  "MCP_*",
  "T3CODE_THREAD_ID",
  "TOOL_OUTPUT_MASK_OFF",
];
const NEVER_SENT =
  /^(PATH|HOME|PWD|OLDPWD|SHELL|USER|LOGNAME|TMPDIR|TMP|TEMP|HOSTNAME|SHLVL|_|XDG_.*|DBUS_.*|SYSTEMD_.*|INVOCATION_ID|JOURNAL_STREAM|MANAGERPID|NODE_.*|INSTABOX_.*|GH_TOKEN|GITHUB_TOKEN|T3CODE_HOME|T3CODE_INSTABOX.*|ELECTRON_.*)$/;

export interface BoxAddress {
  readonly machineId: string;
  readonly host: string;
  readonly port: number;
  readonly token: string;
}

export interface BoxLaunch {
  readonly unit: string;
  readonly name: string;
  readonly command: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

// Quotes every argument, including those an SDK appends later, and leaves stdin, stdout and signals to ssh.
export const BOX_LAUNCH_SCRIPT = String.raw`unset CLAUDE_CODE_OAUTH_TOKEN GH_TOKEN GITHUB_TOKEN INSTABOX_API_KEY
prelude="$1"; count="$2"; shift 2
i=0; remote=""
for arg in "$@"; do
  shift; i=$((i + 1))
  if [ "$i" -le "$count" ]; then set -- "$@" "$arg"; continue; fi
  escaped=$(printf "%s." "$arg" | sed "s/'/'\\\\''/g"); remote="$remote '${"${escaped%.}"}'"
done
exec "$@" "$prelude$remote"`;

interface BoxConnectionInput {
  readonly threadId: string;
  readonly address: BoxAddress;
  readonly home: string;
  /** When the box's image began to be filled; the image has this server's programs from then. */
  readonly imageTime: number;
  /** This box's folder on the server. */
  readonly stateDir: string;
  /** This thread's folder on the server, kept when its box is replaced. */
  readonly threadDir: string;
  readonly attachmentsDir: string;
  readonly keyFile: string;
  readonly loopbackPorts: ReadonlyArray<number>;
  readonly gateway: BoxGateway;
  readonly keyFiles: ReadonlyArray<string>;
  readonly hostEnv: NodeJS.ProcessEnv;
}

export class BoxConnection {
  private readonly input: BoxConnectionInput;
  readonly units = new Map<string, BoxLaunch>();
  readonly folders = new Set<string>();
  /** Milliseconds each step of opening and of the last save took, for the log. */
  readonly timings: Record<string, number> = {};
  readonly sync: BoxCheckoutSync;
  private readonly control: string;
  private readonly socket: string;
  private master: NodeChildProcess.ChildProcess | null = null;
  private failure = "";

  private constructor(input: BoxConnectionInput) {
    this.input = input;
    this.control = `${input.home}/.t3box`;
    this.socket = NodePath.join(input.threadDir, "s");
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
    await connection.timed("prepare", runInBox(connection.prepareScript()));
    await connection.timed("connect", connection.connect());
    try {
      // Anything an earlier server left running has nobody listening to it.
      await Promise.all([
        connection.timed("reap", connection.sync.reap("*")),
        connection.timed("home", connection.bringHome()),
      ]);
    } catch (cause) {
      connection.close();
      throw cause;
    }
    return connection;
  }

  /** Written on every connection, so a box made from any image, or by an older server, is current. */
  private prepareScript(): string {
    const { home, gateway, threadId, keyFile, keyFiles } = this.input;
    const secret = gateway.secretFor(threadId);
    const proxy = `http://box:${secret}@127.0.0.1:${gateway.port}`;
    const github = gateway.placeholder(threadId, "github");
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
      [`${dir}/ca.pem`]: gateway.certificate,
      [`${dir}/gitconfig`]: [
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
      [`${dir}/bin/gh`]: [
        "#!/bin/sh",
        `export HTTPS_PROXY=${proxy} SSL_CERT_FILE=${dir}/bundle.pem GH_TOKEN=${github}`,
        'exec /usr/bin/gh "$@"',
        "",
      ].join("\n"),
      ...Object.fromEntries(
        keyFiles.map((file) => [`${home}/${file}`, gateway.placeholder(threadId, { file })]),
      ),
    };
    return [
      "set -e; umask 077",
      `test -w ${quote(home)} || { echo "this box's image has no ${home}; run scripts/box-snapshot.mjs" >&2; exit 1; }`,
      ...Object.entries(files).map(
        ([file, content]) =>
          `mkdir -p ${quote(NodePath.dirname(file))}; printf %s ${Buffer.from(content).toString("base64")} | base64 -d > ${quote(file)}`,
      ),
      `chmod 700 ${quote(`${dir}/bin/gh`)}`,
      // A dropped connection would otherwise hold the forwarded ports until it times out.
      `if [ -f ${quote(`${dir}/sshd.pid`)} ]; then kill "$(cat ${quote(`${dir}/sshd.pid`)})" 2>/dev/null || true; rm -f ${quote(`${dir}/sshd.pid`)}; sleep 0.3; fi`,
      `cat /etc/ssl/certs/ca-certificates.crt ${quote(`${dir}/ca.pem`)} > ${quote(`${dir}/bundle.pem`)}`,
      `test -f ${quote(`${dir}/host_key`)} || ssh-keygen -q -t ed25519 -N '' -f ${quote(`${dir}/host_key`)}`,
      // Skips Claude's first-run questions; it holds no account.
      `test -f ${quote(`${home}/.claude.json`)} || echo '{"hasCompletedOnboarding":true}' > ${quote(`${home}/.claude.json`)}`,
    ].join("\n");
  }

  private async connect(): Promise<void> {
    const { address, keyFile, loopbackPorts } = this.input;
    NodeFS.rmSync(this.socket, { force: true });
    const gateway = [
      "ssh",
      ...SSH_QUIET,
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ServerAliveCountMax=4",
      "-p",
      String(address.port),
      `${address.token}@${address.host}`,
      `echo $$ > ${this.control}/sshd.pid; exec /usr/sbin/sshd -i -f ${this.control}/sshd_config`,
    ];
    const master = NodeChildProcess.spawn(
      "ssh",
      [
        ...SSH_QUIET,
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
        "-o",
        `ProxyCommand=${gateway.map(quote).join(" ").replaceAll("%", "%%")}`,
        ...loopbackPorts.flatMap((port) => ["-R", `127.0.0.1:${port}:127.0.0.1:${port}`]),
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
      if (NodeFS.existsSync(this.socket)) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    this.close();
    throw new Error(`Could not connect to the box: ${this.failure.trim() || "it did not answer"}`);
  }

  get alive(): boolean {
    return this.master !== null && this.master.exitCode === null && this.master.signalCode === null;
  }

  close(): void {
    this.master?.kill("SIGTERM");
    this.master = null;
  }

  private async bringHome(): Promise<void> {
    const { home, stateDir, imageTime } = this.input;
    const stamp = NodePath.join(stateDir, "programs");
    const from = Date.now();
    const since = NodeFS.existsSync(stamp) ? Number(NodeFS.readFileSync(stamp, "utf8")) : imageTime;
    const there = (files: ReadonlyArray<string>) =>
      files.filter((rel) => NodeFS.existsSync(NodePath.join(home, rel)));
    await Promise.all([
      this.sync.rsync("toBox", home, there(HOME_FILES), ["-r"]),
      this.sync.rsync("toBox", home, changedSince(home, there(PROGRAM_FILES), since)),
    ]);
    NodeFS.writeFileSync(stamp, String(from));
  }

  /** A thread's own chat files, both ways; the newer copy of each wins, and both only ever grow. */
  private async syncSessions(cwd: string): Promise<void> {
    const { home, threadDir } = this.input;
    const claude = `.claude/projects/${cwd.replaceAll(/[^a-zA-Z0-9]/g, "-")}`;
    const here = [
      ...(NodeFS.existsSync(NodePath.join(home, claude)) ? [claude] : []),
      ...codexSessionsFor(NodePath.join(home, ".codex/sessions"), cwd).map(
        (rel) => `.codex/sessions/${rel}`,
      ),
    ];
    const list = `cd ${quote(home)}; for p in ${quote(claude)} .codex/sessions; do [ ! -e "$p" ] || echo "$p"; done
db=.local/share/opencode/opencode.db
if [ -f "$db" ]; then sqlite3 "$db" ".backup .t3box/opencode.db"; echo .t3box/opencode.db; fi`;
    const there = (await this.link.run(list)).toString("utf8").trim().split("\n").filter(Boolean);
    const database = there.includes(".t3box/opencode.db");
    await this.sync.rsync("toBox", home, here, ["-r", "--update"]);
    await this.sync.rsync(
      "toServer",
      home,
      there.filter((rel) => rel !== ".t3box/opencode.db"),
      ["-r", "--update"],
    );
    // OpenCode keeps every chat in one database, so a thread's own copy stays beside its box.
    const saved = NodePath.join(threadDir, "opencode.db");
    if (database) {
      await runProcess("rsync", [
        "-a",
        "-e",
        this.link.remoteShell,
        `box:${home}/.t3box/opencode.db`,
        saved,
      ]);
    } else if (NodeFS.existsSync(saved)) {
      await this.link.run(`mkdir -p ${quote(`${home}/.local/share/opencode`)}`);
      await runProcess("rsync", [
        "-a",
        "-e",
        this.link.remoteShell,
        saved,
        `box:${home}/.local/share/opencode/opencode.db`,
      ]);
    }
  }

  /** Makes a folder's checkout and chat files the same on both sides. */
  async save(cwd: string): Promise<ReadonlyArray<string>> {
    const root = await BoxCheckoutSync.rootOf(cwd);
    if (root === null) {
      throw new Error(
        `${cwd} is not a git checkout, so its work could not be brought back from a box. Run this thread on the server itself (execution host "local").`,
      );
    }
    this.folders.add(cwd);
    const { attachmentsDir, home, threadId } = this.input;
    const mine = toSafeThreadAttachmentSegment(threadId);
    if (mine !== null && NodeFS.existsSync(attachmentsDir)) {
      const files = NodeFS.readdirSync(attachmentsDir).filter((name) => name.startsWith(mine));
      const folder = NodePath.relative(home, attachmentsDir);
      await this.sync.rsync(
        "toBox",
        home,
        files.map((name) => `${folder}/${name}`),
      );
    }
    const [{ notes }] = await Promise.all([
      this.timed("checkout", this.sync.sync(root)),
      this.timed("sessions", this.syncSessions(cwd)),
    ]);
    return notes;
  }

  async saveAll(): Promise<ReadonlyArray<string>> {
    const notes: Array<string> = [];
    for (const cwd of this.folders) notes.push(...(await this.save(cwd)));
    return notes;
  }

  /** Makes a port something in the box listens on answer at the same port here. */
  async forward(port: number): Promise<void> {
    const address = `127.0.0.1:${port}:127.0.0.1:${port}`;
    await runProcess("ssh", [...this.muxArgs, "-O", "forward", "-L", address, "box"]);
  }

  /** The local command that runs an agent in the box; arguments added after it reach the agent. */
  launch(launch: BoxLaunch): { readonly command: string; readonly args: ReadonlyArray<string> } {
    const { home, hostEnv, gateway, threadId } = this.input;
    this.units.set(launch.unit, launch);
    const own = Object.keys(launch.env).filter(
      (name) =>
        /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) &&
        !NEVER_SENT.test(name) &&
        launch.env[name] !== hostEnv[name],
    );
    const paths = [
      `${this.control}/bin`,
      ...(launch.env.PATH ?? "").split(":"),
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
    ];
    const set: Record<string, string> = {
      HOME: home,
      PATH: [...new Set(paths.filter(Boolean))].join(":"),
      GIT_CONFIG_GLOBAL: `${this.control}/gitconfig`,
      T3CODE_BOX_UNIT: launch.unit,
      // Its model keys belong to sites, so only the gateway can use them.
      ...(launch.name.startsWith("opencode")
        ? {
            HTTPS_PROXY: `http://box:${gateway.secretFor(threadId)}@127.0.0.1:${gateway.port}`,
            NO_PROXY: "127.0.0.1,localhost",
            NODE_EXTRA_CA_CERTS: `${this.control}/ca.pem`,
          }
        : {}),
    };
    const prelude = [
      `cd ${quote(launch.cwd)}`,
      `export ${Object.entries(set)
        .map(([name, value]) => `${name}=${quote(value)}`)
        .join(" ")}`,
      "exec",
    ].join(" && ");
    const ssh = [
      "ssh",
      ...this.muxArgs,
      ...[...SENT_ENVIRONMENT, ...own].flatMap((name) => ["-o", `SendEnv=${name}`]),
      "box",
    ];
    return {
      command: "/bin/sh",
      args: [
        "-c",
        BOX_LAUNCH_SCRIPT,
        "t3-box",
        prelude,
        String(ssh.length),
        ...ssh,
        launch.command,
      ],
    };
  }
}

/** Change time, not modification time: installers keep the latter from their archives. */
export function changedSince(
  home: string,
  folders: ReadonlyArray<string>,
  since: number,
): ReadonlyArray<string> {
  const found: Array<string> = [];
  const visit = (rel: string) => {
    const info = NodeFS.lstatSync(NodePath.join(home, rel), { throwIfNoEntry: false });
    if (info === undefined) return;
    if (info.isDirectory()) {
      for (const name of NodeFS.readdirSync(NodePath.join(home, rel))) visit(`${rel}/${name}`);
    } else if (info.ctimeMs >= since) {
      found.push(rel);
    }
  };
  folders.forEach(visit);
  return found;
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

/** Codex names a chat file by date, so its first line has to say which folder it belongs to. */
export function codexSessionsFor(root: string, cwd: string): ReadonlyArray<string> {
  if (!NodeFS.existsSync(root)) return [];
  const needle = `"cwd":${JSON.stringify(cwd)}`;
  const buffer = Buffer.alloc(4096);
  return NodeFS.readdirSync(root, { recursive: true, encoding: "utf8" }).filter((rel) => {
    if (!rel.endsWith(".jsonl")) return false;
    const file = NodeFS.openSync(NodePath.join(root, rel), "r");
    try {
      const length = NodeFS.readSync(file, buffer, 0, buffer.length, 0);
      return buffer.toString("utf8", 0, length).includes(needle);
    } finally {
      NodeFS.closeSync(file);
    }
  });
}
