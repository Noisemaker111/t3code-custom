// node --test apps/server/src/vcs/gitReadCache.test.mjs — real repository, real Git, real watch.
/* oxlint-disable t3code/no-manual-effect-runtime-in-tests, t3code/no-wall-clock-in-tests, t3code/no-real-time-wait-in-tests -- real Git and a real file watch */
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";
import * as Effect from "effect/Effect";

import { classifyGitCommand, throughGitReadCache } from "./gitReadCache.ts";

NodeTest.test("remembers answers until the repository moves", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-read-"));
  const repo = NodePath.join(root, "repo");
  const linked = NodePath.join(root, "linked");
  const git = (cwd, ...args) => NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "user.name", "t");
  git(repo, "commit", "-q", "--allow-empty", "-m", "one");
  git(repo, "worktree", "add", "-q", "-b", "side", linked);
  let spawned = 0;
  const ask = (cwd, ...args) =>
    Effect.runPromise(
      throughGitReadCache(
        // "win32" turns the cache on wherever this runs; the gate's workers are Linux.
        { platform: "win32", cwd, args, variant: [], repeatable: true },
        Effect.sync(() => {
          spawned += 1;
          const result = git(cwd, ...args);
          return { code: result.status, stdout: result.stdout };
        }),
      ),
    ).then((result) => result.stdout.trim());
  const head = (cwd) => ask(cwd, "symbolic-ref", "--quiet", "HEAD");
  const branches = (cwd) => ask(cwd, "for-each-ref", "--format=%(refname)", "refs/heads/");
  // A change made outside the cache reaches it through the watch.
  const soon = async (read, expected) => {
    const deadline = Date.now() + 3_000;
    while ((await read()) !== expected && Date.now() < deadline)
      await NodeTimersPromises.setTimeout(20);
    NodeAssert.equal(await read(), expected);
  };
  NodeAssert.equal(await head(repo), "refs/heads/main");
  NodeAssert.equal(await head(linked), "refs/heads/side");
  await branches(repo);
  await NodeTimersPromises.setTimeout(200);
  await head(repo);
  await head(linked);
  await branches(repo);
  const settled = spawned;
  NodeAssert.equal(await head(linked), "refs/heads/side", "read from the HEAD file");
  for (let round = 0; round < 20; round += 1) {
    await head(repo);
    await head(linked);
    await branches(repo);
    await branches(linked);
  }
  NodeAssert.equal(spawned, settled, "worktrees of one repository share the branch listing");
  git(repo, "status"); // Neither this nor a checkpoint ref changes a remembered answer.
  git(repo, "update-ref", "refs/t3/checkpoint", "HEAD");
  await NodeTimersPromises.setTimeout(200);
  await head(repo);
  await branches(repo);
  NodeAssert.equal(spawned, settled);
  git(repo, "switch", "-q", "-c", "feature");
  await soon(() => head(repo), "refs/heads/feature");
  git(linked, "branch", "other");
  await soon(
    () => branches(repo),
    "refs/heads/feature\nrefs/heads/main\nrefs/heads/other\nrefs/heads/side",
  );
  const url = () => ask(linked, "config", "--get", "remote.origin.url");
  NodeAssert.equal(await url(), "");
  // A change this server makes is seen at once, without waiting for the watch.
  await ask(repo, "remote", "add", "origin", "https://example.com/a.git");
  NodeAssert.equal(await url(), "https://example.com/a.git");
  git(repo, "config", "remote.origin.url", "https://example.com/b.git");
  await soon(url, "https://example.com/b.git");
  // A packed ref deleted outside this process.
  git(repo, "branch", "packed");
  git(repo, "pack-refs", "--all");
  await soon(async () => (await branches(repo)).includes("refs/heads/packed"), true);
  git(repo, "branch", "-q", "-D", "packed");
  await soon(async () => (await branches(repo)).includes("refs/heads/packed"), false);
  // A repository made again at the same path.
  NodeFS.rmSync(linked, { recursive: true, force: true });
  NodeFS.rmSync(repo, { recursive: true, force: true });
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "fresh");
  NodeAssert.equal(await head(repo), "refs/heads/fresh");
  NodeAssert.equal(await ask(repo, "config", "--get", "remote.origin.url"), "");
  git(repo, "config", "remote.origin.url", "https://example.com/c.git");
  await soon(() => ask(repo, "config", "--get", "remote.origin.url"), "https://example.com/c.git");
});
NodeTest.test("readHeadFile returns exitCode: 0 matching ExecuteGitResult", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-head-"));
  const repo = NodePath.join(root, "repo");
  const git = (cwd, ...args) => NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  let spawned = 0;
  const result = await Effect.runPromise(
    throughGitReadCache(
      { platform: "linux", cwd: repo, args: ["symbolic-ref", "--quiet", "HEAD"], variant: [], repeatable: true },
      Effect.sync(() => {
        spawned += 1;
        const ran = git(repo, "symbolic-ref", "--quiet", "HEAD");
        return { code: ran.status, exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr };
      }),
    ),
  );
  NodeAssert.equal(spawned, 0, "answered from HEAD file without spawning git");
  NodeAssert.equal(result.code, 0);
  NodeAssert.equal(result.exitCode, 0);
  NodeAssert.equal(result.stdout, "refs/heads/main\n");
  NodeAssert.equal(result.stderr, "");
  NodeFS.rmSync(root, { recursive: true, force: true });
});
NodeTest.test("only reads are remembered", () => {
  const kind = (line) => classifyGitCommand(line.split(" ")).kind;
  for (const line of [
    "remote -v",
    "config --get a.b",
    "config --type=bool --default=false a.b",
    "-C x rev-parse --show-toplevel",
  ])
    NodeAssert.equal(kind(line), "read", line);
  for (const line of [
    "status",
    "rev-parse --verify 0123abcdef",
    "for-each-ref",
    "config --get core.hooksPath",
  ])
    NodeAssert.equal(kind(line), "passive", line);
  for (const line of [
    "config a.b c",
    "symbolic-ref HEAD refs/heads/x",
    "remote add o u",
    "switch x",
  ])
    NodeAssert.equal(kind(line), "write", line);
});
