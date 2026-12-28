// oxlint-disable effecttsgo/node-builtin-import -- One call for a whole folder; an Effect for each file made measuring worktrees slow every chat.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

export interface FolderEntries {
  readonly names: ReadonlyArray<string>;
  /** Folders in it, without links to folders. */
  readonly folders: ReadonlyArray<string>;
  /** What deleting its own files would free, or 0 when not asked for. */
  readonly bytes: number;
}

export async function readFolderEntries(
  folder: string,
  measureFiles: boolean,
): Promise<FolderEntries> {
  const entries = await NodeFSP.readdir(folder, { withFileTypes: true });
  const files = measureFiles ? entries.filter((entry) => entry.isFile()) : [];
  const sizes = await Promise.all(
    files.map(async ({ name }) => {
      const { nlink, blocks, size } = await NodeFSP.lstat(NodePath.join(folder, name));
      // Removing a shared hardlink leaves its blocks allocated. Windows has no blocks.
      return nlink === 1 ? ((blocks as number | undefined) ?? size / 512) * 512 : 0;
    }),
  );
  return {
    names: entries.map(({ name }) => name),
    folders: entries.filter((entry) => entry.isDirectory()).map(({ name }) => name),
    bytes: sizes.reduce((sum, size) => sum + size, 0),
  };
}
