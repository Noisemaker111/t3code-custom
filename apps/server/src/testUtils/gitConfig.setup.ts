// oxlint-disable effecttsgo/node-builtin-import -- vitest runs this setup file before any Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// A machine-wide setting such as core.hooksPath would bypass the hooks fixtures install,
// so git children read an empty global config unless a test names its own.
if (process.env.GIT_CONFIG_GLOBAL === undefined) {
  const emptyGlobal = NodePath.join(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-git-global-")),
    "gitconfig",
  );
  NodeFS.writeFileSync(emptyGlobal, "");
  process.env.GIT_CONFIG_GLOBAL = emptyGlobal;
}

// Override inherited autocrlf, signing and init-branch settings through env so every git child gets stable fixtures.
const entries: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.autocrlf", "false"],
  ["core.filemode", "false"],
  ["core.longpaths", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["init.defaultBranch", "main"],
];

const existing = Number(process.env.GIT_CONFIG_COUNT ?? "0");
process.env.GIT_CONFIG_COUNT = String(existing + entries.length);
entries.forEach(([key, value], index) => {
  process.env[`GIT_CONFIG_KEY_${existing + index}`] = key;
  process.env[`GIT_CONFIG_VALUE_${existing + index}`] = value;
});
