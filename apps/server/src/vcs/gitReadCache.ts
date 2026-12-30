// Answers repeated questions about a repository's refs, HEAD, remotes and config without starting
// Git again. Every chat folder asked them on every status refresh, each as its own process. An
// answer is kept per repository until a watch on its Git directory, or a Git command this server
// ran, says something moved.
// oxlint-disable-next-line effecttsgo/node-builtin-import -- One recursive watch and a few stats shared by both Git spawners, outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Paths of the files above.
import * as NodePath from "node:path";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

/** Backstop for what no watch reports, such as a config file pulled in by `include.path`. */
const MAX_ANSWER_AGE_MS = 15 * 60_000;
const IDLE_WATCH_CLOSE_MS = 10 * 60_000;
const GLOBAL_CONFIG_RECHECK_MS = 2_000;
const MAX_ANSWERS_PER_REPOSITORY = 2_048;
/** Lets watch events for refs a fetch just wrote arrive before the next read is answered. */
const FETCH_EVENT_DRAIN_MS = 50;

export type GitCommandKind =
  /** Depends only on refs, HEAD and config: safe to remember. */
  | {
      readonly kind: "read";
      readonly perRepository: boolean;
      /** Depends on config and layout, never on where a ref or HEAD points. */
      readonly refsIndependent: boolean;
    }
  /** Changes none of those. */
  | { readonly kind: "passive" }
  | { readonly kind: "fetch" }
  /** May change them, so remembered answers are dropped around it. */
  | { readonly kind: "write"; readonly keepsConfig?: true };

const PASSIVE_COMMANDS = new Set(
  (
    "add apply blame cat-file check-attr check-ignore check-ref-format commit-tree count-objects " +
    "describe diff diff-files diff-index diff-tree for-each-ref grep hash-object log ls-files " +
    "ls-remote ls-tree merge-base merge-tree name-rev read-tree rev-list rev-parse shortlog show " +
    "show-ref status update-index var version write-tree"
  ).split(" "),
);
// `--default` belongs only to a read.
const CONFIG_READ_FLAGS = new Set([
  "--get",
  "--get-all",
  "--get-regexp",
  "--list",
  "-l",
  "--default",
]);
const REV_PARSE_FLAGS =
  /^(?:--show-toplevel|--show-prefix|--git-common-dir|--git-dir|--absolute-git-dir|--is-inside-work-tree|--is-bare-repository|--path-format=absolute|--git-path|--symbolic-full-name|--symbolic|--verify|--quiet|-q|--abbrev-ref|--end-of-options|--)$/;
const OBJECT_ID = /^[0-9a-f]{7,64}(?:$|[\^~:])/;
// T3's own checkpoint refs are rewritten every turn; the watch ignores them, so reads of them run.
const CHECKPOINT_REFS = /(?:^|\.\.)refs(?:$|\/t3(?:\/|$))/;

export function classifyGitCommand(args: ReadonlyArray<string>): GitCommandKind {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    const flag = args[index]!;
    if (flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree")
      index += 2;
    else index += 1;
  }
  const command = args[index];
  if (command === undefined) return { kind: "passive" };
  const rest = args.slice(index + 1);
  const operands = rest.filter((arg) => !arg.startsWith("-"));
  const read = (perRepository: boolean, refsIndependent = false): GitCommandKind => ({
    kind: "read",
    perRepository,
    refsIndependent,
  });
  const passive: GitCommandKind = { kind: "passive" };
  const write: GitCommandKind = { kind: "write" };
  const seesCheckpoints = rest.some((arg) => CHECKPOINT_REFS.test(arg) || arg === "--all");
  const mentionsHead = rest.some((arg) => arg === "HEAD" || arg.startsWith("HEAD"));

  // These move refs or drop worktree entries, never config.
  if (
    (command === "worktree" && rest[0] === "prune") ||
    (command === "remote" && rest[0] === "set-head")
  )
    return { kind: "write", keepsConfig: true };

  switch (command) {
    case "fetch":
      return { kind: "fetch" };
    case "symbolic-ref":
      if (operands.length !== 1) return write;
      return read(operands[0] !== "HEAD");
    case "for-each-ref": {
      // Relative dates change with the clock, and a listing without a pattern includes checkpoints.
      const hasPattern = rest.some((arg) => arg.startsWith("refs/"));
      if (!hasPattern || seesCheckpoints || rest.some((arg) => arg.includes("relative")))
        return passive;
      return read(!mentionsHead && !rest.some((arg) => /%\((?:HEAD|worktreepath)/.test(arg)));
    }
    case "config":
      // The push approval compares hooks as they are now, never as remembered.
      if (rest.some((arg) => /hook/i.test(arg))) return passive;
      return rest.some((arg) => CONFIG_READ_FLAGS.has(arg.split("=")[0]!))
        ? read(true, true)
        : write;
    case "remote":
      return rest.length === 0 || rest[0] === "-v" || rest[0] === "get-url"
        ? read(true, true)
        : write;
    case "rev-parse": {
      const known = rest.every((arg) =>
        arg.startsWith("-") ? REV_PARSE_FLAGS.test(arg) : !OBJECT_ID.test(arg),
      );
      // `HEAD@{1}` reads the reflog, which the watch ignores.
      const readsReflog = rest.some((arg) => /@\{(?!u\}|upstream\}|push\})/.test(arg));
      if (!known || readsReflog || seesCheckpoints) return passive;
      // `--git-path` takes a file name, not a ref.
      const names = rest.filter((arg, at) => !arg.startsWith("-") && rest[at - 1] !== "--git-path");
      // A full ref name reads the same from every worktree.
      const perRepository =
        names.length > 0 &&
        names.every((name) => name.startsWith("refs/")) &&
        rest.every((arg) => !/^--(?:show-|git-|absolute-|is-)/.test(arg));
      return read(perRepository, names.length === 0);
    }
    case "show-ref":
      return operands.length > 0 && !seesCheckpoints ? read(true) : passive;
    case "rev-list":
      return rest.includes("--count") && !seesCheckpoints ? read(false) : passive;
    case "merge-base":
      return seesCheckpoints ? passive : read(false);
    case "worktree":
      return rest[0] === "list" ? read(true) : write;
    case "reflog":
      return rest[0] === "expire" || rest[0] === "delete" ? write : passive;
    case "update-ref": {
      const ref = operands[0];
      return ref?.startsWith("refs/t3/") && !rest.includes("--stdin") ? passive : write;
    }
    default:
      return PASSIVE_COMMANDS.has(command) ? passive : write;
  }
}

/** Whether a change under a Git common directory can alter a remembered answer. */
export function isRepositoryMetadataPath(relativePath: string): boolean {
  const parts = relativePath.split(/[\\/]/);
  const name = parts.at(-1)!;
  const top = parts[0] === "worktrees" ? parts[2] : parts[0];
  // T3 keeps its checkpoint indexes here too, and rewrites them every turn.
  if (top?.startsWith("t3-")) return false;
  if (top === "objects" || top === "logs" || name.endsWith(".lock")) return false;
  if (parts[0] === "refs") return parts[1] !== "t3";
  return !(name === "FETCH_HEAD" || name === "COMMIT_EDITMSG" || name.startsWith("index"));
}

// Another worktree coming or going changes no answer to a config or layout question.
const isConfigPath = (relativePath: string) =>
  /^(?:worktrees[\\/][^\\/]+[\\/])?config(?:\.worktree)?$/.test(relativePath);

interface Answer {
  readonly generation: number;
  readonly storedAtMs: number;
  readonly value: unknown;
}

interface Repository {
  readonly commonDir: string;
  /** A repository deleted and made again at this path leaves the old watch hearing nothing. */
  readonly inode: number;
  generation: number;
  /** Moves only with config or the set of worktrees, which most ref traffic leaves alone. */
  configGeneration: number;
  watcher: NodeFS.FSWatcher | null;
  usedAtMs: number;
  /** An `includeIf` or a worktree config can give worktrees of one repository different answers. */
  sharedConfig: { readonly generation: number; readonly shared: boolean } | null;
  readonly answers: Map<string, Answer>;
  readonly locks: Map<string, Semaphore.Semaphore>;
}

const repositories = new Map<string, Repository>();

const readText = (file: string): string | null => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

const statToken = (file: string): string => {
  try {
    const stat = NodeFS.statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "-";
  }
};

function findGitDirectories(cwd: string): { gitDir: string; commonDir: string } | null {
  let directory = NodePath.resolve(cwd);
  if (!NodeFS.existsSync(directory)) return null;
  for (;;) {
    const dotGit = NodePath.join(directory, ".git");
    let gitDir: string | null = null;
    try {
      if (NodeFS.statSync(dotGit).isDirectory()) gitDir = dotGit;
      else {
        const target = /^gitdir: (.+?)\r?$/m.exec(readText(dotGit) ?? "")?.[1];
        if (target !== undefined) gitDir = NodePath.resolve(directory, target);
      }
    } catch {
      // No `.git` here; look in the parent.
    }
    if (gitDir !== null) return withCommonDirectory(gitDir);
    const parent = NodePath.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function withCommonDirectory(gitDir: string): { gitDir: string; commonDir: string } {
  const common = readText(NodePath.join(gitDir, "commondir"))?.trim();
  return { gitDir, commonDir: common ? NodePath.resolve(gitDir, common) : gitDir };
}

function closeWatch(repository: Repository) {
  repository.watcher?.close();
  repository.watcher = null;
  repository.answers.clear();
  repositories.delete(repository.commonDir);
}

/** Null where it cannot be watched; the command then runs as before. */
function watchRepository(
  commonDir: string,
  platform: NodeJS.Platform,
  now: number,
): Repository | null {
  const inode = NodeFS.statSync(commonDir, { throwIfNoEntry: false })?.ino;
  const existing = repositories.get(commonDir);
  if (existing) {
    if (existing.inode !== inode) closeWatch(existing);
    else {
      existing.usedAtMs = now;
      return existing;
    }
  }
  if (inode === undefined) return null;
  // Node's recursive watch on Linux walks and watches every object file, so only these two cache.
  if (platform !== "win32" && platform !== "darwin") return null;
  for (const other of repositories.values()) {
    if (now - other.usedAtMs > IDLE_WATCH_CLOSE_MS) closeWatch(other);
  }
  const repository: Repository = {
    commonDir,
    inode,
    generation: 0,
    configGeneration: 0,
    watcher: null,
    usedAtMs: now,
    sharedConfig: null,
    answers: new Map(),
    locks: new Map(),
  };
  try {
    repository.watcher = NodeFS.watch(
      commonDir,
      { recursive: true, persistent: false },
      (event, filename) => {
        if (filename !== null) {
          if (!isRepositoryMetadataPath(filename)) return;
          // Windows also reports the parent folder of every change; the file has its own event.
          if (event === "change") {
            try {
              if (NodeFS.statSync(NodePath.join(commonDir, filename)).isDirectory()) return;
            } catch {
              // Gone already, which is a change.
            }
          }
        }
        repository.generation += 1;
        if (filename === null || isConfigPath(filename)) repository.configGeneration += 1;
        // On Windows a watch outlives its deleted directory and reports it without end.
        if (!NodeFS.existsSync(commonDir)) closeWatch(repository);
      },
    );
  } catch {
    return null;
  }
  repository.watcher.on("error", () => closeWatch(repository));
  repositories.set(commonDir, repository);
  return repository;
}

let globalConfig = { token: "", checkedAtMs: 0, includesByCondition: false };

function readGlobalConfig(now: number) {
  if (now - globalConfig.checkedAtMs < GLOBAL_CONFIG_RECHECK_MS) return globalConfig;
  const home = NodeOS.homedir();
  const files = [
    process.env.GIT_CONFIG_GLOBAL ?? NodePath.join(home, ".gitconfig"),
    NodePath.join(process.env.XDG_CONFIG_HOME ?? NodePath.join(home, ".config"), "git", "config"),
  ];
  const token = files.map(statToken).join("|");
  globalConfig = {
    token,
    checkedAtMs: now,
    includesByCondition:
      token === globalConfig.token
        ? globalConfig.includesByCondition
        : files.some((file) => /includeif/i.test(readText(file) ?? "")),
  };
  return globalConfig;
}

function worktreesShareConfig(repository: Repository, gitDir: string, now: number): boolean {
  if (readGlobalConfig(now).includesByCondition) return false;
  if (NodeFS.existsSync(NodePath.join(gitDir, "config.worktree"))) return false;
  if (repository.sharedConfig?.generation !== repository.configGeneration) {
    const config = readText(NodePath.join(repository.commonDir, "config")) ?? "";
    repository.sharedConfig = {
      generation: repository.configGeneration,
      // A worktree's own `config.worktree` was ruled out above.
      shared: !/includeif/i.test(config),
    };
  }
  return repository.sharedConfig.shared;
}

export interface GitCommandRequest {
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  /** Everything else that changes what the caller gets back. */
  readonly variant: ReadonlyArray<unknown>;
  /** False when the caller feeds stdin or watches output as it arrives. */
  readonly repeatable: boolean;
}

const REPOSITORY_OVERRIDES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_OBJECT_DIRECTORY",
  "GIT_CONFIG",
];

function locate(request: GitCommandRequest) {
  let cwd = request.cwd;
  let gitDirArgument: string | undefined;
  for (let index = 0; request.args[index]?.startsWith("-"); index += 1) {
    const flag = request.args[index];
    if (flag === "-C") cwd = NodePath.resolve(cwd, request.args[++index] ?? "");
    else if (flag === "--git-dir") gitDirArgument = request.args[++index];
    else if (flag === "--work-tree" || flag === "-c") index += 1;
  }
  const directories =
    gitDirArgument === undefined
      ? findGitDirectories(cwd)
      : withCommonDirectory(NodePath.resolve(cwd, gitDirArgument));
  return directories === null ? null : { cwd, ...directories };
}

/** The checked-out branch is one line of one file, so asking it needs no process and no memory. */
function readHeadFile(args: ReadonlyArray<string>, gitDir: string, commonDir: string) {
  const asked = args[0] === "-C" || args[0] === "--git-dir" ? args.slice(2) : args;
  if (asked.join(" ") !== "symbolic-ref --quiet HEAD") return null;
  // A reftable repository keeps a placeholder here.
  if (NodeFS.existsSync(NodePath.join(commonDir, "reftable"))) return null;
  const ref = /^ref: (refs\/\S+)\s*$/.exec(readText(NodePath.join(gitDir, "HEAD")) ?? "")?.[1];
  if (ref === undefined) return null;
  return {
    code: 0,
    exitCode: 0,
    timedOut: false,
    stdout: `${ref}\n`,
    stderr: "",
    stdoutTruncated: false,
    stderrTruncated: false,
    stdoutInvalidUtf8: false,
    stderrInvalidUtf8: false,
  };
}

/** Runs a Git command, or returns the answer the same question already had. */
export function throughGitReadCache<A extends { readonly code: number | null }, E, R>(
  request: GitCommandRequest,
  run: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.flatMap(Clock.currentTimeMillis, (now) => {
    const command = classifyGitCommand(request.args);
    if (command.kind === "passive") return run;
    if (command.kind === "fetch") {
      return run.pipe(Effect.tap(() => Effect.sleep(FETCH_EVENT_DRAIN_MS)));
    }
    if (command.kind === "write") {
      // Dropped on this thread rather than left to the watch, so the next read cannot be early.
      const drop = Effect.sync(() => {
        const found = locate(request);
        const repository = found && repositories.get(found.commonDir);
        // `clone` and `init` name a repository this server has no directory for yet.
        for (const each of found === null
          ? repositories.values()
          : repository
            ? [repository]
            : []) {
          each.generation += 1;
          if (!command.keepsConfig) each.configGeneration += 1;
        }
      });
      return drop.pipe(Effect.andThen(run), Effect.ensuring(drop));
    }
    if (!request.repeatable || REPOSITORY_OVERRIDES.some((name) => request.env?.[name])) return run;
    const found = locate(request);
    const head = found && readHeadFile(request.args, found.gitDir, found.commonDir);
    if (head) return Effect.succeed(head as unknown as A);
    const repository = found && watchRepository(found.commonDir, request.platform, now);
    if (!found || !repository) return run;
    const shared = command.perRepository && worktreesShareConfig(repository, found.gitDir, now);
    // NUL cannot appear in an argument, a path or an environment value.
    const key = [
      shared ? "" : found.cwd,
      ...request.args.filter((arg, index) => arg !== "-C" && request.args[index - 1] !== "-C"),
      "",
      ...Object.entries(request.env ?? {}).map(([name, value]) => `${name}=${value}`),
      "",
      ...request.variant.map(String),
    ].join("\0");
    let lock = repository.locks.get(key);
    if (lock === undefined) {
      lock = Semaphore.makeUnsafe(1);
      repository.locks.set(key, lock);
    }
    // Held so callers that ask together share one process.
    return lock.withPermit(
      Effect.suspend(() => {
        const generation = command.refsIndependent
          ? repository.configGeneration
          : repository.generation;
        const configToken = readGlobalConfig(now).token;
        const stored = repository.answers.get(`${configToken}\0${key}`);
        if (stored?.generation === generation && now - stored.storedAtMs < MAX_ANSWER_AGE_MS)
          return Effect.succeed(stored.value as A);
        return run.pipe(
          Effect.tap((value) =>
            Effect.sync(() => {
              // 1 is Git's "no such key or ref"; anything higher is a failure worth retrying.
              if (value.code !== 0 && value.code !== 1) return;
              if (repository.answers.size >= MAX_ANSWERS_PER_REPOSITORY) {
                repository.answers.clear();
                repository.locks.clear();
              }
              repository.answers.set(`${configToken}\0${key}`, {
                generation,
                storedAtMs: now,
                value,
              });
            }),
          ),
        );
      }),
    );
  });
}
