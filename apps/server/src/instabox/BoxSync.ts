// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- pipes git packs and rsync between two processes.
/**
 * Both sides remember the last sync, so a change is known by who made it. The box wins when both changed
 * one file, after the server's version is set aside; the server only deletes what the box had and deleted.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BOX_HELPER } from "./BoxHelper.ts";
import { projectsIn } from "./BoxProjects.ts";
import { pipeline, runProcess } from "./boxCommands.ts";

export const BOX_STATE = ".t3box";

/** Commands that went on in a box after the connection to their agent ended. */
export interface KeptJobs {
  readonly unit: string;
  readonly running: boolean;
  readonly jobs: ReadonlyArray<{
    readonly command: string;
    readonly over: boolean;
    /** Null when nobody saw how it ended. */
    readonly code: number | null;
    /** The file its output goes to. */
    readonly output: string | null;
    readonly last: string;
  }>;
}

export interface BoxLink {
  /** Runs a shell script in the box. */
  readonly run: (script: string, input?: string) => Promise<Buffer>;
  /** `ssh` and its options for a program that takes a remote shell, such as rsync. */
  readonly remoteShell: string;
  /** The host name `remoteShell` connects to. */
  readonly host: string;
  /** The ssh command and arguments that run a script in the box. */
  readonly command: (script: string) => readonly [string, ReadonlyArray<string>];
  /** The box's own folder for this link's state, absolute. */
  readonly stateDir: string;
}

interface Places {
  readonly top: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

interface Scan {
  readonly missing: false;
  readonly hadBase: boolean;
  readonly shallow?: boolean;
  readonly shallowCommits?: ReadonlyArray<string>;
  readonly where: Places;
  readonly changed: Record<string, string>;
  readonly deleted: ReadonlyArray<string>;
  readonly left: ReadonlyArray<string>;
  readonly count: number;
  /** Before the first sync only: tracked files as HEAD has them, and tracked files deleted here. */
  readonly clean: ReadonlyArray<string>;
  readonly gone: ReadonlyArray<string>;
  readonly head: string | null;
  /** Branches other worktrees of the same repository have checked out. */
  readonly elsewhere: ReadonlyArray<string>;
  readonly refs: Record<string, string>;
  readonly admin: Record<string, string>;
  readonly index: string;
  readonly base: {
    readonly refs: Record<string, string>;
    readonly admin: Record<string, string>;
    readonly index: string;
  } | null;
}
type ScanResult =
  | Scan
  | {
      readonly missing: true;
      readonly hadBase: boolean;
      /** What the history already there has, when the folder has only just been laid out. */
      readonly refs: Record<string, string>;
      readonly shallowCommits?: ReadonlyArray<string>;
    };

export interface RefUpdate {
  readonly name: string;
  readonly value: string | null;
  readonly old?: string | null;
}

export interface SyncPlan {
  readonly filesToBox: ReadonlyArray<string>;
  readonly filesToServer: ReadonlyArray<string>;
  readonly removeInBox: ReadonlyArray<string>;
  readonly removeOnServer: ReadonlyArray<string>;
  /** Server files the box's version replaces although the server changed them too. */
  readonly keepAside: ReadonlyArray<string>;
  readonly refsToBox: ReadonlyArray<RefUpdate>;
  readonly refsToServer: ReadonlyArray<RefUpdate>;
  /** Branches both sides moved, or that another worktree on the server has checked out. */
  readonly contested: ReadonlyArray<string>;
  readonly adminToBox: Record<string, string | null>;
  readonly adminToServer: Record<string, string | null>;
  readonly indexTo: "box" | "server" | null;
}

const headBranchOf = (scan: Scan): string | null => {
  const raw = scan.admin.HEAD;
  if (raw === undefined) return null;
  const text = Buffer.from(raw, "base64").toString("utf8").trim();
  return /^ref: (refs\/heads\/.+)$/.exec(text)?.[1] ?? null;
};

/** What each side has to receive. Pure, so the rules can be checked without a box. */
export function planSync(server: Scan, box: Scan, unused = false): SyncPlan {
  // A box that never synced or was never used has nothing of its own: any difference is only old.
  const fresh = unused || !box.hadBase;
  const boxChanged = fresh ? {} : box.changed;
  const boxDeleted = fresh ? [] : box.deleted;
  const boxDeletedSet = new Set(boxDeleted);

  const filesToBox: Array<string> = [];
  const filesToServer: Array<string> = [];
  const keepAside: Array<string> = [];
  for (const [rel, sign] of Object.entries(boxChanged)) {
    if (server.changed[rel] === sign) continue;
    filesToServer.push(rel);
    if (rel in server.changed || server.deleted.includes(rel)) keepAside.push(rel);
  }
  for (const [rel, sign] of Object.entries(server.changed)) {
    if (rel in boxChanged) continue;
    if (fresh && box.changed[rel] === sign) continue;
    filesToBox.push(rel);
  }
  if (fresh && box.hadBase) {
    // Copied while it was being edited here, so what the box got is not what was looked at.
    const again = (rel: string) => !(rel in server.changed) && !server.deleted.includes(rel);
    filesToBox.push(...Object.keys(box.changed).filter(again));
  }
  // A file one side deleted and the other edited is kept.
  const removeOnServer = boxDeleted.filter((rel) => !(rel in server.changed));
  const removeInBox = server.deleted.filter(
    (rel) => !(rel in boxChanged) && !boxDeletedSet.has(rel),
  );

  const refsToBox: Array<RefUpdate> = [];
  const refsToServer: Array<RefUpdate> = [];
  const contested: Array<string> = [];
  const serverHeadBranch = headBranchOf(server);
  const boxHeadBranch = headBranchOf(box);
  const serverProtected = new Set([
    ...server.elsewhere,
    ...(serverHeadBranch !== null ? [serverHeadBranch] : []),
  ]);
  const boxProtected = new Set([
    ...box.elsewhere,
    ...(boxHeadBranch !== null ? [boxHeadBranch] : []),
  ]);
  for (const name of new Set([...Object.keys(server.refs), ...Object.keys(box.refs)])) {
    const s = server.refs[name];
    const b = box.refs[name];
    if (s === b) continue;
    const boxMoved = !fresh && b !== box.base?.refs[name];
    const serverMoved = server.base === null || s !== server.base.refs[name];
    if (!boxMoved) {
      if (serverMoved || fresh) {
        // Never delete a local branch ref that is still checked out by a worktree in the box.
        if (s === undefined && boxProtected.has(name)) continue;
        refsToBox.push({ name, value: s ?? null, old: b ?? null });
      }
    } else if (
      (serverMoved && !fresh && name.startsWith("refs/heads/")) ||
      server.elsewhere.includes(name)
    ) {
      if (b !== undefined) contested.push(name);
    } else if (serverMoved) {
      // Remote-tracking branches and tags: the server's own fetch is at least as good.
      if (s === undefined && boxProtected.has(name)) continue;
      refsToBox.push({ name, value: s ?? null, old: b ?? null });
    } else {
      // Never delete a local branch ref that is still checked out by a worktree on the server.
      if (b === undefined && serverProtected.has(name)) continue;
      refsToServer.push({ name, value: b ?? null, old: s ?? null });
    }
  }

  const adminToBox: Record<string, string | null> = {};
  const adminToServer: Record<string, string | null> = {};
  for (const name of new Set([...Object.keys(server.admin), ...Object.keys(box.admin)])) {
    const s = server.admin[name];
    const b = box.admin[name];
    if (s === b) continue;
    if (!fresh && b !== box.base?.admin[name]) adminToServer[name] = b ?? null;
    else adminToBox[name] = s ?? null;
  }
  const indexTo =
    server.index === box.index ? null : !fresh && box.index !== box.base?.index ? "server" : "box";

  return {
    filesToBox,
    filesToServer,
    removeInBox,
    removeOnServer,
    keepAside,
    refsToBox,
    refsToServer,
    contested,
    adminToBox,
    adminToServer,
    indexTo,
  };
}

/** Nothing on this side differs from the last sync. */
function unchanged(scan: ScanResult): boolean {
  if (scan.missing || scan.base === null) return false;
  const same = (now: Record<string, string>, before: Record<string, string>) =>
    Object.keys(now).length === Object.keys(before).length &&
    Object.entries(now).every(([name, value]) => before[name] === value);
  return (
    Object.keys(scan.changed).length === 0 &&
    scan.deleted.length === 0 &&
    scan.index === scan.base.index &&
    same(scan.refs, scan.base.refs) &&
    same(scan.admin, scan.base.admin)
  );
}

function nothing(plan: SyncPlan): boolean {
  return (
    plan.indexTo === null &&
    [
      plan.filesToBox,
      plan.filesToServer,
      plan.removeInBox,
      plan.removeOnServer,
      plan.refsToBox,
      plan.refsToServer,
      plan.contested,
      Object.keys(plan.adminToBox),
      Object.keys(plan.adminToServer),
    ].every((items) => items.length === 0)
  );
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export interface BoxSyncResult {
  /** Things the thread's owner should know, in plain words. */
  readonly notes: ReadonlyArray<string>;
  readonly changed: boolean;
}

interface Found extends Places {
  readonly root: string;
  /** Git has written there since the box was set up, so it is not just what the image carried. */
  readonly used: boolean;
}

interface Layout {
  readonly gitDir: string;
  readonly commonDir: string;
}

/** Loose files of a folder without git; a checkout the agent made; a project of a folder it opened. */
type CheckoutKind = "plain" | "madeInBox" | "opened";
/** A box nothing has ever run in: still waiting for a thread, or just taken by one. */
export type UnusedBox = "waiting" | "taken";

/** Longer than this and the project comes from this server instead of GitHub. */
const SEED_SECONDS = 60;
/** A copy of files in which nothing at all moves for this long has lost its other side. */
const SILENT_SECONDS = 120;
const PARALLEL_CHECKOUTS = 6;
const isCoreDump = (rel: string): boolean => {
  const name = NodePath.basename(rel);
  return name === "core" || /^core\.\d+$/.test(name);
};

/** Extracts `owner/repo` from a GitHub HTTPS or SSH remote URL, or null for non-GitHub remotes. */
export function githubOriginPath(origin: string): string | null {
  const match =
    /^(?:https:\/\/(?:[^/@]*@)?|ssh:\/\/git@|git@)github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(
      origin.trim(),
    );
  return match?.[1] ?? null;
}

interface FetchProbe {
  readonly present: boolean;
  readonly fetched: boolean;
  readonly shallow: ReadonlyArray<string>;
  readonly partial: boolean;
}

/** The branch HEAD names on a scan, if it is attached. */
function adminBranchOf(scan: Scan): string | null {
  const raw = scan.admin.HEAD;
  if (raw === undefined) return null;
  const head = Buffer.from(raw, "base64").toString("utf8").trim();
  return /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? null;
}

function onlyRefs(
  refs: Record<string, string>,
  names: ReadonlySet<string>,
): Record<string, string> {
  return Object.fromEntries(Object.entries(refs).filter(([name]) => names.has(name)));
}

const checkoutTurns = new Map<string, Promise<void>>();
const cachedRoots = new Map<string, string>();

export class BoxCheckoutSync {
  private readonly helper: string;
  readonly link: BoxLink;
  readonly stateDir: string;
  readonly machine: string;
  /** Checkouts the agent made in the box that this server now has too. */
  readonly made = new Set<string>();
  /** Milliseconds each sync phase took in the most recent sync, for telemetry. */
  readonly timings: Record<string, number> = {};
  /** Files transferred via rsync since the last reset. */
  readonly rsyncFiles = { toBox: 0, toServer: 0 };
  /** Cumulative bridge milliseconds since the last flush, split by local vs ssh hop. */
  readonly bridgeMs = { local: 0, ssh: 0 };
  /** What `keepAside` last saved of each project. */
  private readonly aside = new Map<string, string>();

  constructor(input: {
    readonly link: BoxLink;
    /** This box's folder on the server. */
    readonly stateDir: string;
    readonly machine: string;
  }) {
    this.link = input.link;
    this.stateDir = input.stateDir;
    this.machine = input.machine;
    NodeFS.mkdirSync(input.stateDir, { recursive: true, mode: 0o700 });
    this.helper = NodePath.join(input.stateDir, "helper.mjs");
    NodeFS.writeFileSync(this.helper, BOX_HELPER);
  }

  private serverCommand(command: string, argument = ""): readonly [string, ReadonlyArray<string>] {
    return [process.execPath, [this.helper, command, argument]];
  }

  /** Before a command in the box: what this server does there never opens a project of a folder. */
  private get plainView(): string {
    return quote(`${this.link.stateDir}/bin/plain`);
  }

  boxCommand(command: string, argument = ""): readonly [string, ReadonlyArray<string>] {
    return this.link.command(
      `${this.plainView} node ${quote(`${this.link.stateDir}/helper.mjs`)} ${command} ${quote(argument)}`,
    );
  }

  private async server<A>(command: string, request: unknown): Promise<A> {
    const from = performance.now();
    const [bin, args] = this.serverCommand(command);
    const result = JSON.parse(
      (await runProcess(bin, args, JSON.stringify(request))).toString("utf8"),
    ) as A;
    const elapsed = Math.round(performance.now() - from);
    this.bridgeMs.local += elapsed;
    this.timings["localMs"] = (this.timings["localMs"] ?? 0) + elapsed;
    return result;
  }

  private async box<A>(command: string, request: unknown, argument = ""): Promise<A> {
    const from = performance.now();
    const [bin, args] = this.boxCommand(command, argument);
    const result = JSON.parse(
      (await runProcess(bin, args, JSON.stringify(request))).toString("utf8"),
    ) as A;
    const elapsed = Math.round(performance.now() - from);
    this.bridgeMs.ssh += elapsed;
    this.timings["sshMs"] = (this.timings["sshMs"] ?? 0) + elapsed;
    return result;
  }

  private async pack(
    direction: "toBox" | "toServer",
    request: {
      readonly root: string;
      readonly want: ReadonlyArray<string>;
      readonly have: ReadonlyArray<string>;
      readonly index: boolean;
      readonly shallow: ReadonlyArray<string>;
    },
  ): Promise<void> {
    const from = performance.now();
    const toBox = direction === "toBox";
    await pipeline(
      toBox ? this.serverCommand("pack") : this.boxCommand("pack"),
      JSON.stringify(request),
      toBox ? this.boxCommand("unpack", request.root) : this.serverCommand("unpack", request.root),
    );
    this.timings[toBox ? "packToBoxMs" : "packToServerMs"] = Math.round(performance.now() - from);
  }

  reap(unit: string): Promise<{ readonly left: number }> {
    return this.box("reap", {}, unit);
  }

  /** Ends what an earlier connection left in the box, except the agents whose commands go on. */
  takeOver(): Promise<ReadonlyArray<KeptJobs>> {
    return this.box("takeOver", {});
  }

  /** Answers once every command of an earlier agent has ended; null when they were stopped. */
  jobs(unit: string): Promise<{ readonly kept: KeptJobs | null }> {
    return this.box("jobs", {}, unit);
  }

  /** How many processes a launch still has in the box. */
  left(unit: string): Promise<{ readonly left: number }> {
    return this.box("left", {}, unit);
  }

  async rsync(
    direction: "toBox" | "toServer",
    root: string,
    files: ReadonlyArray<string>,
    extra: ReadonlyArray<string> = [],
  ): Promise<void> {
    if (files.length === 0) return;
    const from = performance.now();
    const there = `${this.link.host}:${root}/`;
    const here = `${root}/`;
    const args = [
      "-a",
      "--no-owner",
      "--no-group",
      // Allow a symlink or file in --files-from to replace a non-empty directory instead of exit 23.
      "--force",
      // A file that went away since the scan, such as a setup marker, is the next sync's deletion.
      "--ignore-missing-args",
      // Compare content checksums rather than bare size+mtime so same-size/same-second edits are
      // never silently skipped while unchanged files are still not re-copied over the wire.
      "--checksum",
      // A box takes about 1 MB a second, far less than either end can pack.
      "--compress",
      `--timeout=${SILENT_SECONDS}`,
      `--rsync-path=${this.plainView} rsync`,
      "--from0",
      "--files-from=-",
      ...extra,
      "-e",
      this.link.remoteShell,
      ...(direction === "toBox" ? [here, there] : [there, here]),
    ];
    await runProcess("rsync", args, `${files.join("\0")}\0`).catch((cause: { code?: number }) => {
      // 24: a file was deleted while rsync was at it, which the next sync sees.
      if (cause.code !== 24) throw cause;
    });
    const elapsed = Math.round(performance.now() - from);
    const key = direction === "toBox" ? "rsyncToBoxMs" : "rsyncToServerMs";
    this.timings[key] = (this.timings[key] ?? 0) + elapsed;
    this.bridgeMs.ssh += elapsed;
    this.timings["sshMs"] = (this.timings["sshMs"] ?? 0) + elapsed;
    this.rsyncFiles[direction] += files.length;
  }

  /** The checkout a folder belongs to, or null when it is not under git. */
  static async rootOf(cwd: string): Promise<string | null> {
    const cached = cachedRoots.get(cwd);
    if (cached !== undefined && NodeFS.existsSync(NodePath.join(cached, ".git"))) return cached;
    const found = await runProcess("git", ["-C", cwd, "rev-parse", "--show-toplevel"]).then(
      (out) => out.toString("utf8").trim(),
      () => null,
    );
    if (found !== null) cachedRoots.set(cwd, found);
    else cachedRoots.delete(cwd);
    return found;
  }

  /** The folder of the repository a folder belongs to, the same for all its worktrees; else itself. */
  static async projectOf(folder: string): Promise<string> {
    const args = ["-C", folder, "rev-parse", "--path-format=absolute", "--git-common-dir"];
    const common = await runProcess("git", args).then(
      (out) => out.toString("utf8").trim(),
      () => null,
    );
    if (common === null) return folder;
    return NodePath.basename(common) === ".git" ? NodePath.dirname(common) : folder;
  }

  /**
   * Two boxes on one checkout take turns, so neither compares against a half-applied change.
   * `boxUntouched`: nothing has run in the box since its last sync, so only this side can differ.
   */
  sync(
    root: string,
    boxUntouched = false,
    kind?: CheckoutKind,
    unused?: UnusedBox,
  ): Promise<BoxSyncResult> {
    // Only reads this side, and what changes here meanwhile is seen when a thread takes the box.
    if (unused === "waiting") return this.syncNow(root, true, kind, true);
    const turn = (checkoutTurns.get(root) ?? Promise.resolve()).then(() =>
      this.syncNow(root, boxUntouched, kind, unused !== undefined),
    );
    checkoutTurns.set(
      root,
      turn.then(
        () => {},
        () => {},
      ),
    );
    return turn;
  }

  /** Where the box's version of a branch goes when the server's copy stays. */
  private sideName(name: string): string {
    return `refs/t3-box/${this.machine}/${name.replace(/^refs\//, "")}`;
  }

  private places(root: string): readonly [string, string] {
    const key = root.replaceAll(/[^A-Za-z0-9]+/g, "-");
    return [
      NodePath.join(this.stateDir, "checkouts", key),
      `${this.link.stateDir}/checkouts/${key}`,
    ];
  }

  /** The box and this server have had the same copy of this checkout before. */
  has(root: string): boolean {
    return NodeFS.existsSync(NodePath.join(this.places(root)[0], "base.json"));
  }

  /**
   * Starts a public project with a `--depth 1` shallow fetch directly from GitHub (which a box reaches
   * orders of magnitude faster than OVH upload), so only local unpushed commits and dirty/untracked
   * files have to come from this server. Private repos fail fast and fall back cleanly to OVH sync.
   */
  private async seed(
    root: string,
    server: Scan,
  ): Promise<{ readonly commit: string; readonly branch: string | null } | null> {
    if (server.head === null) return null;
    const origin = await runProcess("git", ["-C", root, "remote", "get-url", "origin"]).then(
      (out) => out.toString("utf8").trim(),
      () => "",
    );
    const repoPath = githubOriginPath(origin);
    if (repoPath === null) return null;
    const headText =
      server.admin.HEAD === undefined
        ? ""
        : Buffer.from(server.admin.HEAD, "base64").toString("utf8").trim();
    const branch = /^ref: refs\/heads\/(.+)$/.exec(headText)?.[1] ?? null;
    const upstreamSha =
      branch !== null ? (server.refs[`refs/remotes/origin/${branch}`] ?? null) : null;
    const from = quote(`https://github.com/${repoPath}.git`);
    const git = `GIT_TERMINAL_PROMPT=0 GIT_CONFIG_GLOBAL=/dev/null git -c credential.helper= -c gc.auto=0 -c maintenance.auto=false -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=20`;
    const fetchOne = (ref: string) =>
      `${this.plainView} timeout -k 5 ${SEED_SECONDS} env ${git} -C ${quote(root)} fetch -q --depth 1 --no-tags ${from} ${quote(ref)}`;
    const fallbackRef =
      upstreamSha !== null && upstreamSha !== server.head
        ? upstreamSha
        : branch !== null
          ? `refs/heads/${branch}`
          : "HEAD";
    const script = [
      `if ${fetchOne(server.head)} 2>/dev/null; then`,
      `  ${this.plainView} git -C ${quote(root)} rev-parse FETCH_HEAD`,
      `elif ${fetchOne(fallbackRef)} 2>/dev/null; then`,
      `  ${this.plainView} git -C ${quote(root)} rev-parse FETCH_HEAD`,
      `else`,
      `  exit 1`,
      `fi`,
    ].join("\n");
    const fetched = await this.link.run(script).then(
      (out) => out.toString("utf8").trim(),
      () => "",
    );
    if (!/^[0-9a-f]{40,64}$/.test(fetched)) return null;
    return { commit: fetched, branch };
  }

  /** The public GitHub URL of a server checkout's origin, or null when it is private/elsewhere. */
  private async publicOriginUrl(root: string): Promise<string | null> {
    // Read the configured URL itself, not a transport-rewritten one.
    const origin = await runProcess("git", [
      "-C",
      root,
      "config",
      "--get",
      "remote.origin.url",
    ]).then(
      (out) => out.toString("utf8").trim(),
      () => "",
    );
    const path = githubOriginPath(origin);
    return path === null ? null : `https://github.com/${path}.git`;
  }

  /** Commits on the server's HEAD history that can be fetched from GitHub, closest base first. */
  private async publicBaseCommits(
    root: string,
    server: Scan,
    branch: string | null,
    originHead: string,
  ): Promise<ReadonlyArray<string>> {
    if (server.head === null) return [];
    const candidateRefs = new Set<string>();
    const add = (value: string | null) => {
      if (value === null || value.trim() === "") return;
      const name = value.trim();
      candidateRefs.add(name);
      if (!name.startsWith("refs/")) {
        candidateRefs.add(`refs/remotes/origin/${name}`);
        candidateRefs.add(`refs/heads/${name}`);
      }
    };
    if (branch !== null) {
      for (const suffix of ["t3-merge-base-ref", "gh-merge-base-ref", "t3-merge-base"]) {
        const value = await runProcess("git", [
          "-C",
          root,
          "config",
          "--get",
          `branch.${branch}.${suffix}`,
        ]).then(
          (out) => out.toString("utf8").trim(),
          () => "",
        );
        add(value);
      }
      add(`refs/remotes/origin/${branch}`);
    }
    add("refs/remotes/origin/main");
    add("refs/remotes/origin/master");
    add(originHead);
    const bases: Array<string> = [];
    for (const ref of candidateRefs) {
      const sha =
        server.refs[ref] ??
        (await runProcess("git", [
          "-C",
          root,
          "rev-parse",
          "-q",
          "--verify",
          `${ref}^{commit}`,
        ]).then(
          (out) => out.toString("utf8").trim(),
          () => "",
        ));
      if (!/^[0-9a-f]{40,64}$/.test(sha) || sha === server.head) continue;
      const base: string = await runProcess("git", [
        "-C",
        root,
        "merge-base",
        server.head,
        sha,
      ]).then(
        (out) => out.toString("utf8").trim(),
        () => "",
      );
      if (/^[0-9a-f]{40,64}$/.test(base) && base !== server.head && !bases.includes(base)) {
        bases.push(base);
      }
    }
    return bases;
  }

  /** Makes a checkout the agent created in the box exist here, as far as git history goes. */
  private async layOnServer(
    root: string,
    serverState: string,
    boxState: string,
  ): Promise<[Scan, Scan]> {
    const [made, box] = await Promise.all([
      this.box<Layout>("layout", { root }).then((layout) =>
        this.server<ScanResult>("scan", {
          root,
          state: serverState,
          layout: { ...layout, untrusted: true },
          afresh: true,
        }),
      ),
      this.box<ScanResult>("scan", { root, state: boxState, afresh: true }),
    ]);
    if (box.missing)
      throw new Error(`${root} was removed inside the box while it was being saved.`);
    const server = await this.lay("toServer", root, serverState, box, made.refs, {
      refs: [
        ...Object.entries(box.refs).flatMap(([name, value]) =>
          made.refs[name] === value ? [] : [{ name, value }],
        ),
        ...Object.keys(made.refs)
          .filter((name) => !(name in box.refs))
          .map((name) => ({
            name,
            value: null,
          })),
      ].filter(({ name }) => !(name in made.refs)),
      want: [...Object.values(box.refs), ...(box.head === null ? [] : [box.head])],
      have: [...new Set(Object.values(made.refs))],
      shallow: box.shallowCommits ?? [],
    });
    // On another commit, no file here can be taken for the box's.
    const clean = new Set(server.head === box.head ? box.clean : []);
    const { refs, admin, index } = server;
    return [
      server,
      {
        ...box,
        hadBase: true,
        base: { refs, admin, index },
        deleted: box.gone,
        changed: Object.fromEntries(Object.entries(box.changed).filter(([rel]) => !clean.has(rel))),
      },
    ];
  }

  /** Fills a checkout that was only laid out, from the other side's history, and scans it. */
  private async lay(
    direction: "toBox" | "toServer",
    root: string,
    state: string,
    from: Scan,
    there: Record<string, string>,
    prepared?: {
      readonly refs: ReadonlyArray<RefUpdate>;
      readonly want: ReadonlyArray<string>;
      readonly have: ReadonlyArray<string>;
      readonly shallow: ReadonlyArray<string>;
    },
  ): Promise<Scan> {
    const toBox = direction === "toBox";
    const refs =
      prepared?.refs ??
      [
        ...Object.entries(from.refs).flatMap(([name, value]) =>
          there[name] === value ? [] : [{ name, value }],
        ),
        // The server's other branches are its own; a box's copy of them is only old.
        ...Object.keys(there).flatMap((name) =>
          name in from.refs || !toBox ? [] : [{ name, value: null }],
        ),
      ].filter(({ name }) => toBox || !(name in there));
    const request = Buffer.from(JSON.stringify({ root, state, refs, admin: from.admin }));
    const size = Buffer.alloc(4);
    size.writeUInt32BE(request.length);
    const laid = await pipeline(
      toBox ? this.serverCommand("pack") : this.boxCommand("pack"),
      JSON.stringify({
        root,
        want: prepared?.want ?? [
          ...Object.values(from.refs),
          ...(from.head === null ? [] : [from.head]),
        ],
        have: prepared?.have ?? [...new Set(Object.values(there))],
        index: false,
        shallow: prepared?.shallow ?? [],
      }),
      toBox ? this.boxCommand("lay") : this.serverCommand("lay"),
      Buffer.concat([size, request]),
    );
    const scan = JSON.parse(laid.toString("utf8")) as ScanResult;
    if (scan.missing) throw new Error(`Could not lay out ${root}.`);
    return scan;
  }

  /**
   * Makes a folder the same on both sides: its checkout, or its loose files when it is not under git.
   * Checkouts the agent made anywhere in the usual places come back too.
   */
  async syncFolder(
    cwd: string,
    boxUntouched: boolean,
    projectFolders: ReadonlyArray<string>,
    unused?: UnusedBox,
  ): Promise<ReadonlyArray<string>> {
    const own = await BoxCheckoutSync.rootOf(cwd);
    // Of a folder of projects, those the box has opened.
    const opened = (own === null ? projectsIn(cwd) : []).filter(
      (root) => !this.made.has(root) && this.has(root),
    );
    // Both ask the box, and a round trip to it takes half a second.
    const mainly =
      own === null
        ? this.sync(cwd, boxUntouched, "plain", unused)
        : this.sync(own, boxUntouched, undefined, unused);
    const [there] = await Promise.all([
      boxUntouched
        ? []
        : this.box<ReadonlyArray<Found>>("checkouts", { folders: [...projectFolders, cwd] }),
      mainly.catch(() => {}),
    ]);
    // Worktrees of one repository share its branches, so they take turns.
    const groups = new Map<string, Array<() => Promise<ReadonlyArray<string>>>>();
    const add = (group: string, work: () => Promise<ReadonlyArray<string>>) =>
      groups.set(group, [...(groups.get(group) ?? []), work]);
    const known = new Set([own ?? cwd]);
    add(own ?? cwd, async () => (await mainly).notes);
    for (const root of opened) {
      known.add(root);
      add("opened", async () => (await this.sync(root, boxUntouched, "opened")).notes);
    }
    const allowed = [...projectFolders, cwd].map((folder) => `${folder}/`);
    const made = there.toSorted((a, b) => a.gitDir.length - b.gitDir.length);
    for (const { root, commonDir, used } of made) {
      if (!used || known.has(root)) continue;
      if (!allowed.some((folder) => NodePath.normalize(root).startsWith(folder))) continue;
      known.add(root);
      const mine = this.has(root);
      const group = groups.has(commonDir) || own === null ? commonDir : own;
      add(group, async () => {
        if (!mine && NodeFS.existsSync(NodePath.join(root, ".git"))) return this.keepAside(root);
        const { notes } = await this.sync(root, false, "madeInBox");
        this.made.add(root);
        return notes;
      });
    }
    const notes: Array<string> = [];
    const failures: Array<string> = [];
    const queue = [...groups.values()];
    await Promise.all(
      Array.from({ length: PARALLEL_CHECKOUTS }, async () => {
        for (let group = queue.shift(); group !== undefined; group = queue.shift()) {
          for (const work of group) {
            await work().then(
              (more) => notes.push(...more),
              (cause: unknown) =>
                failures.push(cause instanceof Error ? cause.message : String(cause)),
            );
          }
        }
      }),
    );
    if (failures.length > 0) throw new Error(failures.join("\n"));
    return notes;
  }

  /** The agent worked in a project this box was never given, so its version becomes a side branch. */
  private async keepAside(root: string): Promise<ReadonlyArray<string>> {
    const [, boxState] = this.places(root);
    const [{ commit, content }, refs] = await Promise.all([
      this.box<{ commit: string; content: string }>("capture", { root, state: boxState }),
      this.server<Record<string, string>>("refs", { root }),
    ]);
    if (this.aside.get(root) === content || Object.values(refs).includes(commit)) return [];
    const have = [...new Set(Object.values(refs))];
    await this.pack("toServer", { root, want: [commit], have, index: false, shallow: [] });
    const name = `refs/t3-box/${this.machine}/${NodePath.basename(root)}`;
    await runProcess("git", ["-C", root, "update-ref", name, commit]);
    this.aside.set(root, content);
    return [
      `The agent changed ${root}, which is not this thread's folder. That is saved as ${name}; the folder on the server is as it was.`,
    ];
  }

  private async syncNow(
    root: string,
    boxUntouched: boolean,
    kind: CheckoutKind | undefined,
    unused: boolean,
  ): Promise<BoxSyncResult> {
    const plain = kind === "plain";
    const madeInBox = kind === "madeInBox" || kind === "opened";
    const [serverState, boxState] = this.places(root);
    const scanning = this.server<ScanResult>("scan", { root, state: serverState, plain });
    if (boxUntouched && unchanged(await scanning)) return { notes: [], changed: false };
    const [scanned, firstBox] = await Promise.all([
      scanning,
      (madeInBox || plain
        ? Promise.resolve(plain ? {} : undefined)
        : this.server<Layout>("layout", { root })
      ).then((layout) => this.box<ScanResult>("scan", { root, state: boxState, layout, plain })),
    ]);
    let server: Scan;
    let box = firstBox;
    if (!scanned.missing) server = scanned;
    else if (madeInBox && !box.missing) {
      // Removed here since: it comes back only if the agent went on working in it.
      if (scanned.hadBase && unchanged(box)) return { notes: [], changed: false };
      [server, box] = await this.layOnServer(root, serverState, boxState);
    } else throw new Error(`${root} is no longer there on the server; the box still has it.`);
    let restrictPlanRefs: ReadonlySet<string> | undefined;
    let laidOut = false;
    if (box.missing) {
      if (box.hadBase && madeInBox) return { notes: [], changed: false };
      if (box.hadBase) {
        throw new Error(
          `${root} was removed inside the box. Nothing was changed on the server, and the box was kept.`,
        );
      }
      const seedFrom = performance.now();
      const branch = adminBranchOf(server);
      const required = new Map<string, string>();
      if (branch !== null) {
        const value = server.refs[`refs/heads/${branch}`] ?? server.head;
        if (value !== null) required.set(`refs/heads/${branch}`, value);
      }
      const originHead =
        server.head === null
          ? ""
          : await runProcess("git", [
              "-C",
              root,
              "symbolic-ref",
              "-q",
              "refs/remotes/origin/HEAD",
            ]).then(
              (out) => out.toString("utf8").trim(),
              () => "",
            );
      // A fetch by object ID leaves the image's tracking refs untouched. Carry the
      // server's default base only when it names the commit we are already laying.
      const base =
        originHead ||
        (server.refs["refs/remotes/origin/main"]
          ? "refs/remotes/origin/main"
          : "refs/remotes/origin/master");
      if (
        server.head !== null &&
        base.startsWith("refs/remotes/origin/") &&
        server.refs[base] === server.head
      ) {
        required.set(base, server.head);
      }
      restrictPlanRefs = new Set(required.keys());
      const refsToMove: Array<RefUpdate> = [];
      for (const [name, value] of required) {
        if (box.refs[name] !== value) refsToMove.push({ name, value });
      }
      let want: ReadonlyArray<string> =
        server.head === null
          ? [...new Set(required.values())]
          : [server.head, ...required.values()];
      const have = new Set(Object.values(box.refs));
      let receiverShallow = box.shallowCommits ?? [];
      if (server.head !== null && Object.keys(box.refs).length === 0) {
        const seeded = await this.seed(root, server);
        this.timings["seedMs"] = Math.round(performance.now() - seedFrom);
        if (seeded !== null) {
          const usable =
            seeded.commit === server.head ||
            (
              await this.server<ReadonlyArray<boolean>>("ancestors", {
                root,
                pairs: [[seeded.commit, server.head]],
              })
            )[0] === true;
          if (usable) {
            want = seeded.commit === server.head ? [] : [server.head];
            have.clear();
            have.add(seeded.commit);
            receiverShallow = [seeded.commit];
          } else {
            // Shallow tip is not an ancestor of HEAD (e.g. server is behind origin); clear shallow marker and fall back to OVH pack.
            await this.link
              .run(`${this.plainView} rm -f ${quote(`${server.where.commonDir}/shallow`)}`)
              .catch(() => {});
          }
        }
      } else if (server.head !== null) {
        // A prepared image already has project objects. Use them as negotiation tips for a direct
        // incremental public fetch; only fall back to a server pack for what GitHub does not have.
        const publicUrl = await this.publicOriginUrl(root);
        const tips = [...new Set(Object.values(box.refs))];
        const missingProbe: FetchProbe = {
          present: false,
          fetched: false,
          shallow: receiverShallow,
          partial: false,
        };
        const deadline = seedFrom + SEED_SECONDS * 1000;
        const remaining = () => Math.max(1000, Math.floor(deadline - performance.now()));
        const probe = await this.box<FetchProbe>("fetchObject", {
          root,
          url: publicUrl ?? "",
          sha: server.head,
          tips,
          timeoutMs: remaining(),
        }).catch(() => missingProbe);
        this.timings["seedMs"] = Math.round(performance.now() - seedFrom);
        receiverShallow = probe.shallow;
        if (probe.present && !probe.partial) {
          want = [];
          have.add(server.head);
        } else if (publicUrl !== null && !probe.partial && performance.now() < deadline) {
          for (const base of await this.publicBaseCommits(root, server, branch, originHead)) {
            if (performance.now() >= deadline) break;
            const fetched = await this.box<FetchProbe>("fetchObject", {
              root,
              url: publicUrl,
              sha: base,
              tips,
              timeoutMs: remaining(),
            }).catch(() => missingProbe);
            receiverShallow = fetched.shallow;
            if (fetched.present && !fetched.partial) {
              have.add(base);
              break;
            }
          }
        }
      }
      const layFrom = performance.now();
      box = await this.lay("toBox", root, boxState, server, box.refs, {
        refs: refsToMove,
        want,
        have: [...have],
        shallow: receiverShallow,
      });
      laidOut = true;
      this.timings["layMs"] = Math.round(performance.now() - layFrom);
      const clean = new Set(server.clean);
      server = {
        ...server,
        deleted: server.gone,
        changed: Object.fromEntries(
          Object.entries(server.changed).filter(([rel]) => !clean.has(rel)),
        ),
      };
    } else if (box.shallow && unused) {
      server = {
        ...server,
        refs: Object.fromEntries(
          Object.entries(server.refs).filter(
            ([name, value]) =>
              name in box.refs || (server.base !== null && value !== server.base.refs[name]),
          ),
        ),
      };
    }

    const plan = planSync(
      restrictPlanRefs === undefined
        ? server
        : { ...server, refs: onlyRefs(server.refs, restrictPlanRefs) },
      restrictPlanRefs === undefined ? box : { ...box, refs: onlyRefs(box.refs, restrictPlanRefs) },
      unused,
    );
    const notes: Array<string> = [];
    const commitsOf = (updates: ReadonlyArray<RefUpdate>) =>
      updates.flatMap((update) => (update.value === null ? [] : [update.value]));
    const commits = (admin: Record<string, string | null>) =>
      Object.values(admin).flatMap((content) => {
        const text = content === null ? "" : Buffer.from(content, "base64").toString("utf8").trim();
        return /^[0-9a-f]{40,64}$/.test(text) ? [text] : [];
      });
    const has = (scan: Scan) => [
      ...new Set([...Object.values(scan.refs), ...(scan.head === null ? [] : [scan.head])]),
    ];

    const packToBox = {
      root,
      want: [...commitsOf(plan.refsToBox), ...commits(plan.adminToBox)],
      have: has(box),
      index: plan.indexTo === "box",
      shallow: box.shallowCommits ?? [],
    };
    const packToServer = {
      root,
      want: [
        ...commitsOf(plan.refsToServer),
        ...commits(plan.adminToServer),
        ...plan.contested.map((name) => box.refs[name]!),
      ],
      have: has(server),
      index: plan.indexTo === "server",
      shallow: server.shallowCommits ?? [],
    };
    await Promise.all([
      packToBox.want.length > 0 || packToBox.index ? this.pack("toBox", packToBox) : null,
      packToServer.want.length > 0 || packToServer.index
        ? this.pack("toServer", packToServer)
        : null,
    ]);

    const refsToServer = [...plan.refsToServer];
    if (plan.contested.length > 0) {
      const pairs = plan.contested.map((name) => [server.refs[name], box.refs[name]]);
      const ahead = await this.server<ReadonlyArray<boolean>>("ancestors", {
        root,
        pairs: pairs.map(([s, b]) => [s ?? "none", b]),
      });
      plan.contested.forEach((name, i) => {
        const [s, b] = pairs[i]!;
        if (ahead[i] && !server.elsewhere.includes(name)) {
          refsToServer.push({ name, value: b!, old: s ?? null });
          return;
        }
        refsToServer.push({ name: this.sideName(name), value: b! });
        notes.push(
          `The box moved ${name.replace("refs/heads/", "")}, but the server's copy ${
            server.elsewhere.includes(name) ? "is checked out in another folder" : "moved too"
          }. The box's commits are saved as ${this.sideName(name)}.`,
        );
      });
    }

    const keepAside = plan.keepAside.filter((rel) => !isCoreDump(rel));
    if (keepAside.length > 0) {
      const aside = NodePath.join(this.stateDir, "kept", String(Date.now()));
      for (const rel of keepAside) {
        const file = NodePath.join(root, rel);
        if (!NodeFS.existsSync(file)) continue;
        NodeFS.mkdirSync(NodePath.dirname(NodePath.join(aside, rel)), { recursive: true });
        NodeFS.copyFileSync(file, NodePath.join(aside, rel));
      }
      notes.push(
        `${keepAside.length} file(s) changed both on the server and in the box. The box's version is in the checkout; the server's is in ${aside}.`,
      );
    }

    await Promise.all([
      this.rsync("toServer", root, plan.filesToServer),
      this.rsync("toBox", root, plan.filesToBox),
    ]);
    let indexOnServer: { file: string; hash: string } | null = null;
    let indexInBox: { file: string; hash: string } | null = null;
    if (plan.indexTo === "server") {
      const file = NodePath.join(serverState, "index");
      await runProcess("rsync", [
        `--rsync-path=${this.plainView} rsync`,
        "-e",
        this.link.remoteShell,
        `${this.link.host}:${box.where.gitDir}/index`,
        file,
      ]);
      indexOnServer = { file, hash: box.index };
    } else if (plan.indexTo === "box" && NodeFS.existsSync(`${server.where.gitDir}/index`)) {
      const file = `${boxState}/index`;
      await runProcess("rsync", [
        `--rsync-path=${this.plainView} rsync`,
        "-e",
        this.link.remoteShell,
        `${server.where.gitDir}/index`,
        `${this.link.host}:${file}`,
      ]);
      indexInBox = { file, hash: server.index };
    }
    const signs = (files: ReadonlyArray<string>, from: Scan) =>
      Object.fromEntries(files.map((rel) => [rel, from.changed[rel]]));

    const moved = await this.server<Record<string, string | null>>("apply", {
      root,
      plain,
      state: serverState,
      refs: refsToServer,
      admin: plan.adminToServer,
      index: indexOnServer,
      remove: plan.removeOnServer,
      received: signs(plan.filesToServer, box),
    });
    for (const { name, value } of refsToServer) {
      if (!name.startsWith("refs/heads/") || !(name in moved) || value === null) continue;
      await runProcess("git", ["-C", root, "update-ref", this.sideName(name), value]);
      notes.push(
        `The box moved ${name.replace("refs/heads/", "")} while the server's copy moved too. The box's commits are saved as ${this.sideName(name)}.`,
      );
    }
    // Its record of the last sync is already right when nothing moved either way.
    if (!laidOut && nothing(plan) && unchanged(box)) return { notes, changed: false };
    await this.box("apply", {
      root,
      plain,
      state: boxState,
      refs: plan.refsToBox,
      admin: plan.adminToBox,
      index: indexInBox,
      remove: plan.removeInBox,
      received: signs(plan.filesToBox, server),
    });
    return {
      notes,
      changed:
        plan.filesToServer.length + plan.removeOnServer.length + refsToServer.length > 0 ||
        plan.indexTo === "server",
    };
  }
}
