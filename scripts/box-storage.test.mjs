import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { BOX_HELPER } from "../apps/server/src/instabox/BoxHelper.ts";

NodeTest.it("the image builder removes only empty project seeds", (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-seeds-"));
  t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  for (const dir of ["seed/.git/objects", "checkout/.git", "work/.git", "indexed/.git"]) {
    NodeFS.mkdirSync(NodePath.join(home, dir), { recursive: true });
  }
  NodeFS.writeFileSync(NodePath.join(home, "checkout/.git/config"), "config");
  NodeFS.writeFileSync(NodePath.join(home, "work/file"), "work");
  NodeFS.writeFileSync(NodePath.join(home, "indexed/.git/index"), "index");
  const source = NodeFS.readFileSync(new URL("./box-snapshot.mjs", import.meta.url), "utf8");
  const begin = source.indexOf("# Only a disposable image builder");
  const end = source.indexOf("if [ -L /usr/include", begin);
  NodeAssert.ok(begin >= 0 && end > begin);
  const script = source.slice(begin, end).replaceAll("${HOME}", '"$TEST_IMAGE_HOME"');
  const result = NodeChildProcess.spawnSync("bash", ["-ec", script], {
    env: { ...process.env, TEST_IMAGE_HOME: home },
    encoding: "utf8",
  });
  NodeAssert.equal(result.status, 0, result.stderr);
  NodeAssert.equal(NodeFS.existsSync(NodePath.join(home, "seed/.git")), false);
  for (const file of ["checkout/.git/config", "work/file", "indexed/.git/index"]) {
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(home, file)), true, file);
  }
});

NodeTest.it("the watcher requests cleanup before warning, once per interval", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-space-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const helper = NodePath.join(dir, "helper.mjs");
  NodeFS.writeFileSync(
    helper,
    BOX_HELPER.replace("setInterval(space, 5000);", "space(); process.exit(0);"),
  );
  const disk = NodeFS.statfsSync(dir);
  const free = disk.bavail * disk.bsize;
  const input = {
    folders: [],
    chats: [],
    database: null,
    everyMs: 100,
    reserve: NodePath.join(dir, "reserve"),
    lowBytes: 1,
    cleanBytes: free + 1024 ** 3,
    reserveBytes: 4096,
  };
  const result = NodeChildProcess.spawnSync(
    process.execPath,
    [helper, "watch", JSON.stringify(input)],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  NodeAssert.equal(result.status, 0, result.stderr);
  NodeAssert.equal(result.stdout.split("\n").filter((line) => line === "clean").length, 1);
  NodeAssert.doesNotMatch(result.stdout, /low \d+/);
});
