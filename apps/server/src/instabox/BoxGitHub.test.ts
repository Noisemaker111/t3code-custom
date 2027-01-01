// oxlint-disable effecttsgo/node-builtin-import -- a table of requests, and one real git checkout.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { gitHubAccess, repositoriesOf } from "./BoxGitHub.ts";

const allowed = { own: new Set(["me/mine"]), read: new Set(["me/library"]) };
const ask = (method: string, address: string, may?: typeof allowed) => {
  const [host = "", ...path] = address.split("/");
  return gitHubAccess({ host, method, url: `/${path.join("/")}` }, may).as;
};

NodeTest.it("changes only the thread's own repository, and reads what its project names", () => {
  const git = (name: string, service: string) => `github.com/${name}/info/refs?service=${service}`;
  const expected: ReadonlyArray<readonly [string, string, string]> = [
    ["GET", git("Me/Mine.git", "git-receive-pack"), "signedIn"],
    ["POST", "github.com/me/mine/git-receive-pack", "signedIn"],
    ["POST", "github.com/me/mine.git/info/lfs/objects/batch", "signedIn"],
    ["GET", git("me/library", "git-upload-pack"), "signedIn"],
    ["POST", "github.com/me/library.git/git-upload-pack", "signedIn"],
    ["GET", git("me/library", "git-receive-pack"), "refused"],
    ["POST", "github.com/me/library.git/git-receive-pack", "refused"],
    ["POST", "github.com/me/library.git/info/lfs/objects/batch", "anonymous"],
    ["GET", git("me/secret", "git-upload-pack"), "refused"],
    ["POST", "github.com/me/secret/git-receive-pack", "refused"],
    ["GET", "github.com/me/secret/archive/main.zip", "anonymous"],
    ["POST", "github.com/session", "refused"],
    ["GET", "api.github.com/repos/me/mine/pulls?state=open", "signedIn"],
    ["PATCH", "api.github.com/repos/me/mine/issues/1", "signedIn"],
    ["PUT", "uploads.github.com/repos/me/other/releases/1/assets", "refused"],
    ["GET", "api.github.com/repos/me/library", "signedIn"],
    ["DELETE", "api.github.com/repos/me/library", "refused"],
    ["GET", "api.github.com/repos/me/secret/contents/key", "ifPublic"],
    ["POST", "api.github.com/repos/me/secret/issues", "refused"],
    ["GET", "api.github.com/repositories/12/issues?page=2", "byNumber"],
    ["GET", "api.github.com/user", "signedIn"],
    ["GET", "api.github.com/user/repos", "anonymous"],
    ["POST", "api.github.com/user/repos", "refused"],
    ["GET", "api.github.com/search/code?q=key", "anonymous"],
    ["GET", "api.github.com/repos/me/mine/../secret/contents/key", "ifPublic"],
    ["GET", "api.github.com/repos/me/mine/%2e%2e/secret/contents/key", "ifPublic"],
    ["GET", "api.github.com/repos/me/mine/..%2fsecret/contents/key", "refused"],
    ["GET", "api.github.com/repos/me/mine/git/ref/heads%2Ffix", "signedIn"],
    ["POST", "gist.github.com/me/1.git/git-receive-pack", "refused"],
    // Open to every repository until Jon chooses how to limit it.
    ["POST", "api.github.com/graphql", "signedIn"],
  ];
  for (const [method, address, answer] of expected) {
    NodeAssert.equal(ask(method, address, allowed), answer, `${method} ${address}`);
  }
  NodeAssert.equal(ask("GET", git("me/mine", "git-receive-pack")), "refused");
});

NodeTest.it("limits cross-project git grants strictly to git fetch and push transport", () => {
  const withGit = {
    own: new Set(["me/hq"]),
    read: new Set<string>(),
    git: new Set(["me/openark"]),
  };
  const git = (name: string, service: string) => `github.com/${name}/info/refs?service=${service}`;
  const expected: ReadonlyArray<readonly [string, string, string]> = [
    ["GET", git("Me/OpenARK.git", "git-upload-pack"), "signedIn"],
    ["POST", "github.com/me/openark.git/git-upload-pack", "signedIn"],
    ["GET", git("Me/OpenARK.git", "git-receive-pack"), "signedIn"],
    ["POST", "github.com/me/openark/git-receive-pack", "signedIn"],
    ["POST", "github.com/me/openark.git/info/lfs/objects/batch", "anonymous"],
    ["GET", git("me/unregistered", "git-upload-pack"), "refused"],
    ["POST", "github.com/me/unregistered/git-receive-pack", "refused"],
    ["GET", git("other/repo", "git-receive-pack"), "refused"],
    ["POST", "api.github.com/repos/me/openark/issues", "refused"],
    ["PATCH", "api.github.com/repos/me/openark/pulls/1", "refused"],
    ["DELETE", "api.github.com/repos/me/openark", "refused"],
    ["GET", "api.github.com/repos/me/openark/contents/README.md", "ifPublic"],
    ["PUT", "uploads.github.com/repos/me/openark/releases/1/assets", "refused"],
    ["POST", "github.com/me/hq/..%2fopenark/git-receive-pack", "refused"],
    ["POST", "github.com/me/openark/..%2fsecret/git-receive-pack", "refused"],
  ];
  for (const [method, address, answer] of expected) {
    NodeAssert.equal(ask(method, address, withGit), answer, `${method} ${address}`);
  }
});

NodeTest.it(
  "takes a project's repositories from its remotes and its merged build files",
  async () => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-box-github-"));
    const git = (...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
    const write = (name: string, repository: string) =>
      NodeFS.writeFileSync(
        NodePath.join(root, name),
        `x = { git = "https://github.com/${repository}.git" }\n`,
      );
    git("init", "-q");
    git("remote", "add", "origin", "https://token@github.com/Me/Mine.git");
    git("remote", "add", "fork", "git@github.com:You/Mine");
    NodeFS.mkdirSync(NodePath.join(root, "part"));
    write("part/Cargo.toml", "Me/Library");
    write("README.md", "Me/Mentioned");
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "one");
    git("update-ref", "refs/remotes/origin/HEAD", "HEAD");
    write("part/Cargo.toml", "Me/Secret");
    git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", "two");
    const { own, read } = await repositoriesOf(root);
    NodeAssert.deepEqual([...own].toSorted(), ["me/mine", "you/mine"]);
    NodeAssert.deepEqual([...read], ["me/library"]);
    NodeFS.rmSync(root, { recursive: true, force: true });
  },
);
