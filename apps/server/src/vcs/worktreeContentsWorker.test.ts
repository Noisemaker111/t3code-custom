// oxlint-disable effecttsgo/node-builtin-import -- Exercises synchronous filesystem junction cleanup directly.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

import { removeWorktreeContents, unlinkLinksSync } from "./worktreeContentsWorker.ts";

const withTempRoot = (run: (root: string) => void) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-worktree-links-"));
  try {
    run(root);
  } finally {
    unlinkLinksSync(NodeFS, root);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
};

const errno = (code: string) => Object.assign(new Error(code), { code });

describe("worktreeContentsWorker", () => {
  it("removes a worktree with top-level, nested, and dangling junctions without touching targets", () => {
    withTempRoot((root) => {
      const topTarget = NodePath.join(root, "cache-deps");
      const topFile = NodePath.join(topTarget, "pkg", "index.js");
      NodeFS.mkdirSync(NodePath.dirname(topFile), { recursive: true });
      NodeFS.writeFileSync(topFile, "export const top = true;\n");

      const nestedTarget = NodePath.join(root, "nested-deps");
      const nestedFile = NodePath.join(nestedTarget, "dep", "index.js");
      NodeFS.mkdirSync(NodePath.dirname(nestedFile), { recursive: true });
      NodeFS.writeFileSync(nestedFile, "export const nested = true;\n");

      const container = NodePath.join(root, "worktrees");
      const worktree = NodePath.join(container, "wt");
      NodeFS.mkdirSync(NodePath.join(worktree, "apps", "web"), { recursive: true });
      NodeFS.mkdirSync(NodePath.join(worktree, "src"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(worktree, "README.md"), "hello\n");
      NodeFS.writeFileSync(NodePath.join(worktree, "src", "index.ts"), "export {};\n");
      NodeFS.symlinkSync(topTarget, NodePath.join(worktree, "node_modules"), "junction");
      NodeFS.symlinkSync(
        nestedTarget,
        NodePath.join(worktree, "apps", "web", "node_modules"),
        "junction",
      );
      NodeFS.symlinkSync(
        NodePath.join(root, "missing-target"),
        NodePath.join(worktree, "dangling"),
        "junction",
      );

      removeWorktreeContents(worktree);

      assert.deepEqual(NodeFS.readdirSync(container), []);
      assert.equal(NodeFS.readFileSync(topFile, "utf8"), "export const top = true;\n");
      assert.equal(NodeFS.readFileSync(nestedFile, "utf8"), "export const nested = true;\n");
    });
  });

  it("unlinks a junction passed as root without touching its target or sibling files", () => {
    withTempRoot((root) => {
      const target = NodePath.join(root, "target");
      const keepFile = NodePath.join(target, "pkg", "keep.txt");
      NodeFS.mkdirSync(NodePath.dirname(keepFile), { recursive: true });
      NodeFS.writeFileSync(keepFile, "keep\n");

      const link = NodePath.join(root, "root-link");
      NodeFS.symlinkSync(target, link, "junction");

      unlinkLinksSync(NodeFS, link);

      assert.isFalse(NodeFS.existsSync(link));
      assert.equal(NodeFS.readFileSync(keepFile, "utf8"), "keep\n");
    });
  });

  it.skipIf(!symlinksSupported)("unlinks file symlinks without touching their targets", () => {
    withTempRoot((root) => {
      const targetFile = NodePath.join(root, "real.txt");
      NodeFS.writeFileSync(targetFile, "untouched\n");

      const tree = NodePath.join(root, "tree");
      NodeFS.mkdirSync(tree);
      const fileLink = NodePath.join(tree, "alias.txt");
      NodeFS.symlinkSync(targetFile, fileLink, "file");

      unlinkLinksSync(NodeFS, tree);

      assert.deepEqual(NodeFS.readdirSync(tree), []);
      assert.equal(NodeFS.readFileSync(targetFile, "utf8"), "untouched\n");
    });
  });

  it("falls back to unlinkSync on Windows ENOENT from rmdirSync and rethrows permission errors", () => {
    const linkPath = NodePath.join("C:\\wt", "alias.txt");
    const makeFakeFs = (rmdirError: NodeJS.ErrnoException) => {
      const unlinkSync = vi.fn();
      const rmdirSync = vi.fn(() => {
        throw rmdirError;
      });
      const fakeFs: Parameters<typeof unlinkLinksSync>[0] = {
        lstatSync: () => ({ isSymbolicLink: () => true, isDirectory: () => false }),
        readdirSync: () => [],
        rmdirSync,
        unlinkSync,
      };
      return { fakeFs, rmdirSync, unlinkSync };
    };

    const fallback = makeFakeFs(errno("ENOENT"));
    unlinkLinksSync(fallback.fakeFs, linkPath, "win32");
    assert.equal(fallback.rmdirSync.mock.calls.length, 1);
    assert.equal(fallback.unlinkSync.mock.calls.length, 1);

    const blocked = makeFakeFs(errno("EPERM"));
    assert.throws(() => unlinkLinksSync(blocked.fakeFs, linkPath, "win32"), "EPERM");
    assert.equal(blocked.unlinkSync.mock.calls.length, 0);
  });
});
