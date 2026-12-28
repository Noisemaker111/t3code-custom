import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { readFolderEntries } from "./folderEntries.ts";

NodeTest.test("a folder counts its own files, not shared or linked ones", async (t) => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-folder-"));
  t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));
  const at = (name) => NodePath.join(root, name);
  NodeFS.writeFileSync(at("own"), "x".repeat(10_000));
  NodeFS.writeFileSync(at("shared"), "x".repeat(10_000));
  NodeFS.mkdirSync(at("inner"));
  NodeFS.linkSync(at("shared"), at("inner/same"));
  NodeFS.symlinkSync(at("inner"), at("linked-folder"));
  NodeFS.symlinkSync(at("own"), at("linked-file"));
  const own = NodeFS.lstatSync(at("own"));
  const read = await readFolderEntries(root, true);
  NodeAssert.deepEqual(read.folders, ["inner"]);
  NodeAssert.deepEqual(read.names.toSorted(), [
    "inner",
    "linked-file",
    "linked-folder",
    "own",
    "shared",
  ]);
  NodeAssert.equal(read.bytes, own.blocks === undefined ? own.size : own.blocks * 512);
  NodeAssert.equal((await readFolderEntries(root, false)).bytes, 0);
});
