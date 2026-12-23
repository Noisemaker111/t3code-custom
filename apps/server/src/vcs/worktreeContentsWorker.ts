// oxlint-disable effecttsgo/node-builtin-import -- isolated CLI worker; no server runtime is loaded here.
import type * as NodeFS from "node:fs";
import * as NodePath from "node:path";

interface LinkEntry {
  readonly name: string;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
}

interface LinkStats {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
}

interface LinkCleanupFs {
  readdirSync(path: string, options: { withFileTypes: true }): ReadonlyArray<LinkEntry>;
  lstatSync(path: string): LinkStats;
  rmdirSync(path: string): void;
  unlinkSync(path: string): void;
}

const errnoCode = (error: unknown): string | undefined =>
  error instanceof Error && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;

/**
 * Unlinks every symlink and NTFS junction inside `root` without descending into targets.
 * Electron's Node v24.23.0 `fs.rmSync` follows NTFS junctions on Windows and empties their
 * targets, so links must be removed first and any link removal failure must abort deletion.
 */
export function unlinkLinksSync(
  fs: LinkCleanupFs,
  root: string,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Isolated CLI worker; no Effect runtime is loaded here.
  platform: NodeJS.Platform = process.platform,
): void {
  const removeLink = (linkPath: string) => {
    if (platform === "win32") {
      try {
        fs.rmdirSync(linkPath);
        return;
      } catch (error) {
        const code = errnoCode(error);
        // On Windows, `rmdirSync` reports `ENOENT` on files (including file symlinks).
        if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "EINVAL") throw error;
      }
    }
    try {
      fs.unlinkSync(linkPath);
    } catch (error) {
      if (errnoCode(error) !== "ENOENT") throw error;
    }
  };

  const readEntries = (directory: string) => {
    try {
      return fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    }
  };

  const readLstat = (target: string) => {
    try {
      return fs.lstatSync(target);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return undefined;
      throw error;
    }
  };

  const walk = (directory: string) => {
    const entries = readEntries(directory);
    if (entries === undefined) return;
    for (const entry of entries) {
      const entryPath = NodePath.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        removeLink(entryPath);
      } else if (entry.isDirectory()) {
        walk(entryPath);
      } else if (!entry.isFile()) {
        // Fallback when readdir reports an unknown dirent type (e.g. certain reparse points).
        const stats = readLstat(entryPath);
        if (stats === undefined) continue;
        if (stats.isSymbolicLink()) removeLink(entryPath);
        else if (stats.isDirectory()) walk(entryPath);
      }
    }
  };

  const rootStats = readLstat(root);
  if (rootStats === undefined) return;
  if (rootStats.isSymbolicLink()) {
    removeLink(root);
    return;
  }
  if (rootStats.isDirectory()) walk(root);
}

/**
 * Removes a worktree's folder, or leaves it as it was. Deleting in place cannot be undone when
 * it stops partway, so every file is first moved into a folder beside the worktree and each
 * emptied directory removed. A file that cannot move, or a directory a running process keeps
 * writing into, stops that, and everything moves back. Only a folder that is gone is deleted.
 */
export function removeWorktreeContents(worktreePath: string) {
  // Electron's `node:fs` never unlinks `.asar` files; `original-fs` is its unpatched fs.
  const fs =
    (process.getBuiltinModule("original-fs") as typeof NodeFS | undefined) ??
    process.getBuiltinModule("node:fs");
  // Links move as links, so nothing outside the tree is followed. `from` goes only once empty.
  const moveTree = (from: string, to: string) => {
    const { mode } = fs.statSync(from);
    // Moving back, a directory that was never removed is already there and keeps its mode.
    const created = fs.mkdirSync(to, { recursive: true }) !== undefined;
    const entries = fs.readdirSync(from, { withFileTypes: true });
    // `.git` moves last, so a worktree whose move was killed is still one.
    entries.sort((a, b) => Number(a.name === ".git") - Number(b.name === ".git"));
    for (const entry of entries) {
      const source = NodePath.join(from, entry.name);
      const target = NodePath.join(to, entry.name);
      if (entry.isDirectory()) moveTree(source, target);
      else fs.renameSync(source, target);
    }
    if (created) fs.chmodSync(to, mode);
    fs.rmdirSync(from);
  };
  // Beside the worktree, so the moves stay on its filesystem.
  const aside = fs.mkdtempSync(`${worktreePath}.removing-`);
  try {
    moveTree(worktreePath, aside);
  } catch (cause) {
    try {
      moveTree(aside, worktreePath);
    } catch (restoreCause) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- the AggregateError below carries both this error and the original
      throw new Error(`could not put back the files moved to '${aside}'`, {
        cause: new AggregateError([cause, restoreCause]),
      });
    }
    throw cause;
  }
  unlinkLinksSync(fs, aside);
  fs.rmSync(aside, { recursive: true, force: true, maxRetries: 3 });
}
