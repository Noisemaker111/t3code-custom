// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
/**
 * Replays one frozen install's links into later worktrees instead of starting pnpm. Packages live
 * in one shared virtual store per lockfile (.pnpmfile.cjs); only setup installs write to it.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const FORMAT = 1;
const ROOT_TOKEN = "__T3_WORKTREE_ROOT__";
// Windows shims spell the same folder with forward slashes.
const ROOT_POSIX_TOKEN = "__T3_WORKTREE_ROOT_POSIX__";

interface Snapshot {
  readonly dirs: ReadonlyArray<string>;
  /** `inside` targets are relative to the worktree root; the rest are absolute store paths. */
  readonly links: ReadonlyArray<{ path: string; target: string; inside: boolean; dir: boolean }>;
  readonly files: ReadonlyArray<{ path: string; data: string; mode: number }>;
}

export interface DepsOptions {
  readonly cacheDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly fs?: typeof NodeFS;
}

export const defaultCacheDir = () => NodePath.join(NodeOS.homedir(), ".cache", "t3-worktree-deps");

const toPosix = (path: string) => path.split(NodePath.sep).join("/");

/** JSON strings need the backslashes of a Windows root escaped. */
const jsonEscape = (value: string) => JSON.stringify(value).slice(1, -1);

const isInside = (root: string, path: string) => {
  const relative = NodePath.relative(root, path);
  return !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/** The workspace package folders the lockfile installs, "." for the root. */
export function lockfileImporters(lockfile: string): string[] {
  // pnpm writes its own package manager as a first YAML document with importers of its own.
  const sections = lockfile
    .replaceAll("\r\n", "\n")
    .matchAll(/^importers:\n((?:(?:[ \t].*)?\n)*)/gm);
  const importers = Array.from(sections, (section) =>
    Array.from(section[1]!.matchAll(/^ {2}(\S.*?):[ \t]*(?:\{\})?$/gm), (match) =>
      match[1]!.replace(/^'(.*)'$/, "$1"),
    ),
  ).flat();
  return [...new Set(importers)];
}

/** Everything that decides what an install links: any change means a different snapshot. */
export function depsKey(root: string, options: DepsOptions = {}): string {
  const fs = options.fs ?? NodeFS;
  const hash = NodeCrypto.createHash("sha256");
  const lockfile = fs.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8");
  const inputs = [
    "pnpm-lock.yaml",
    "pnpm-workspace.yaml",
    ".pnpmfile.cjs",
    ...lockfileImporters(lockfile).map((importer) => `${importer}/package.json`),
  ];
  hash.update(
    // oxlint-disable-next-line t3code/no-global-process-runtime -- no Effect runtime before install.
    `${FORMAT} ${options.platform ?? process.platform} ${process.arch} ${process.versions.node.split(".")[0]}`,
  );
  // pnpm's command shims name the store relative to the worktree, so a record only fits
  // worktrees beside the one that made it.
  hash.update(`\0${NodePath.dirname(fs.realpathSync(root))}`);
  for (const input of inputs) {
    const path = NodePath.join(root, input);
    const content = fs.existsSync(path) ? fs.readFileSync(path, "utf8") : "";
    // Line endings differ between checkouts of the same commit on Windows.
    hash.update(`\0${input}\0${content.replaceAll("\r\n", "\n")}`);
  }
  return hash.digest("hex").slice(0, 32);
}

function importerModules(root: string, fs: typeof NodeFS): string[] {
  const lockfile = fs.readFileSync(NodePath.join(root, "pnpm-lock.yaml"), "utf8");
  return lockfileImporters(lockfile).map((importer) =>
    NodePath.join(root, importer, "node_modules"),
  );
}

/** `file:` folder dependencies, by package name, as the lockfile records them. */
function directoryDependencies(lockfile: string): Map<string, string> {
  const pattern =
    /^ {2}'?(@?[^@\s']+)@file:[^\n]*\n {4}resolution: \{directory: ([^,}]+), type: directory\}/gm;
  return new Map(
    Array.from(lockfile.replaceAll("\r\n", "\n").matchAll(pattern), (match) => [
      match[1]!,
      match[2]!,
    ]),
  );
}

/** pnpm's `.modules.yaml` is JSON and records the virtual store relative to `node_modules`. */
function readModulesManifest(root: string, fs: typeof NodeFS): Record<string, unknown> | null {
  try {
    return JSON.parse(
      fs.readFileSync(NodePath.join(root, "node_modules", ".modules.yaml"), "utf8"),
    );
  } catch {
    return null;
  }
}

/** Where the install for these inputs keeps its packages. */
export function sharedStorePath(root: string, options: DepsOptions = {}): string {
  return NodePath.join(options.cacheDir ?? defaultCacheDir(), `store-${depsKey(root, options)}`);
}

/** True when the install links out of a virtual store outside the worktree. */
export function usesSharedStore(root: string, fs: typeof NodeFS = NodeFS): boolean {
  const virtualStoreDir = readModulesManifest(root, fs)?.virtualStoreDir;
  return (
    typeof virtualStoreDir === "string" &&
    !isInside(root, NodePath.resolve(root, "node_modules", virtualStoreDir))
  );
}

/** Records the finished install in `root`. Returns false when it is not one that can be replayed. */
export function captureDeps(root: string, options: DepsOptions = {}): boolean {
  const fs = options.fs ?? NodeFS;
  if (!usesSharedStore(root, fs)) return false;
  const realRoot = fs.realpathSync(root);
  const dirs: string[] = [];
  const links: Snapshot["links"][number][] = [];
  const files: Snapshot["files"][number][] = [];
  const relative = (path: string) => toPosix(NodePath.relative(realRoot, path));
  // Tool caches written after an install (.vite, .cache) are not part of it.
  const skipped = new Set([".cache", ".vite", ".vite-temp", ".vite-plus", ".t3-deps-key"]);

  // pnpm copies a `file:` folder into the store once, from whichever worktree installed it. A
  // replay must read its own folder instead, so those links are recorded as pointing inside.
  const folders = directoryDependencies(
    fs.readFileSync(NodePath.join(realRoot, "pnpm-lock.yaml"), "utf8"),
  );
  const ownFolder = (target: string) => {
    const [store, name] = toPosix(target).split(/\/node_modules\/(?!.*\/node_modules\/)/);
    const folder = store?.includes("@file+") ? folders.get(name ?? "") : undefined;
    return folder === undefined ? target : NodePath.join(realRoot, folder);
  };

  const walk = (directory: string) => {
    dirs.push(relative(directory));
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (skipped.has(entry.name)) continue;
      const path = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = ownFolder(NodePath.resolve(directory, fs.readlinkSync(path)));
        const inside = isInside(realRoot, target);
        links.push({
          path: relative(path),
          target: inside ? relative(target) : target,
          inside,
          dir: fs.statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? true,
        });
      } else if (entry.isDirectory()) {
        walk(path);
      } else {
        let data = fs
          .readFileSync(path, "utf8")
          .replaceAll(jsonEscape(realRoot), ROOT_TOKEN)
          .replaceAll(realRoot, ROOT_TOKEN)
          .replaceAll(toPosix(realRoot), ROOT_POSIX_TOKEN);
        if (entry.name === ".modules.yaml") {
          const manifest = JSON.parse(data);
          manifest.virtualStoreDir = NodePath.resolve(directory, manifest.virtualStoreDir);
          data = JSON.stringify(manifest, null, 2);
        }
        files.push({ path: relative(path), data, mode: fs.statSync(path).mode & 0o777 });
      }
    }
  };
  for (const modules of importerModules(realRoot, fs)) {
    if (fs.existsSync(modules)) walk(modules);
  }

  const cacheDir = options.cacheDir ?? defaultCacheDir();
  const key = depsKey(realRoot, options);
  fs.mkdirSync(cacheDir, { recursive: true });
  const temporary = NodePath.join(cacheDir, `${key}.${process.pid}.tmp`);
  fs.writeFileSync(temporary, JSON.stringify({ dirs, links, files } satisfies Snapshot));
  fs.renameSync(temporary, NodePath.join(cacheDir, `${key}.json`));
  fs.writeFileSync(NodePath.join(realRoot, "node_modules", ".t3-deps-key"), key);
  return true;
}

/** True when `root` already holds the install for its current inputs. */
export function depsReady(root: string, options: DepsOptions = {}): boolean {
  const fs = options.fs ?? NodeFS;
  try {
    return (
      fs.readFileSync(NodePath.join(root, "node_modules", ".t3-deps-key"), "utf8") ===
      depsKey(root, options)
    );
  } catch {
    return false;
  }
}

function removeRestored(root: string, snapshot: Snapshot, fs: typeof NodeFS) {
  const attempt = (remove: () => void) => {
    try {
      remove();
    } catch {
      // Never made, or already gone.
    }
  };
  for (const link of snapshot.links) {
    const path = NodePath.join(root, link.path);
    attempt(() => fs.unlinkSync(path));
  }
  for (const file of snapshot.files) attempt(() => fs.unlinkSync(NodePath.join(root, file.path)));
  for (const dir of snapshot.dirs.toReversed()) {
    attempt(() => fs.rmdirSync(NodePath.join(root, dir)));
  }
}

/**
 * Replays the recorded install into a worktree that has no `node_modules` yet. Returns false, with
 * nothing left behind, when there is no usable record and pnpm has to run.
 */
export function restoreDeps(root: string, options: DepsOptions = {}): boolean {
  const fs = options.fs ?? NodeFS;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- no Effect runtime before install.
  const platform = options.platform ?? process.platform;
  const realRoot = fs.realpathSync(root);
  const key = depsKey(realRoot, options);
  let snapshot: Snapshot;
  try {
    snapshot = JSON.parse(
      fs.readFileSync(NodePath.join(options.cacheDir ?? defaultCacheDir(), `${key}.json`), "utf8"),
    );
  } catch {
    return false;
  }
  // A folder that already exists may be someone's install: leave it to pnpm.
  const modules = importerModules(realRoot, fs);
  if (modules.some((path) => fs.existsSync(path))) return false;
  // `pnpm store prune` can drop entries the record still names.
  if (snapshot.links.some((link) => !link.inside && !fs.existsSync(link.target))) return false;

  const absolute = (path: string) => NodePath.join(realRoot, path);
  try {
    for (const dir of snapshot.dirs) fs.mkdirSync(absolute(dir), { recursive: true });
    for (const link of snapshot.links) {
      const path = absolute(link.path);
      const target = link.inside ? absolute(link.target) : link.target;
      if (platform !== "win32") {
        fs.symlinkSync(
          link.inside ? NodePath.relative(NodePath.dirname(path), target) : target,
          path,
        );
      } else if (link.dir) {
        // Junctions need no privilege; their target must be absolute.
        fs.symlinkSync(target, path, "junction");
      } else {
        fs.copyFileSync(target, path);
      }
    }
    for (const file of snapshot.files) {
      const path = absolute(file.path);
      const isJson = file.path.endsWith(".json") || file.path.endsWith(".modules.yaml");
      let data = file.data
        .replaceAll(ROOT_TOKEN, () => (isJson ? jsonEscape(realRoot) : realRoot))
        .replaceAll(ROOT_POSIX_TOKEN, () => toPosix(realRoot));
      if (file.path.endsWith("node_modules/.modules.yaml")) {
        const manifest = JSON.parse(data);
        manifest.virtualStoreDir = NodePath.relative(
          NodePath.dirname(path),
          manifest.virtualStoreDir,
        );
        data = JSON.stringify(manifest, null, 2);
      } else if (file.path.endsWith(".pnpm-workspace-state-v1.json")) {
        // The checkout is newer than the record; pnpm would otherwise re-check before each script.
        const state = JSON.parse(data);
        state.lastValidatedTimestamp = Math.round(performance.timeOrigin + performance.now());
        data = JSON.stringify(state, null, 2);
      }
      fs.writeFileSync(path, data, { mode: file.mode });
    }
    fs.writeFileSync(absolute("node_modules/.t3-deps-key"), key);
    return true;
  } catch (error) {
    // Undo exactly what was made, one entry at a time. A recursive delete can follow a Windows
    // junction and empty the shared store behind it.
    removeRestored(realRoot, snapshot, fs);
    process.stderr.write(`Could not reuse cached dependencies: ${String(error)}\n`);
    return false;
  }
}
