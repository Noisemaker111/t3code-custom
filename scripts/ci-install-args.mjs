// Prints the `vp install` filters checks.yml needs. The phone, docs and relay apps hold most of the
// workspace's packages, so each is installed only when check-changed will look inside it.
//   node scripts/ci-install-args.mjs <base ref>
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";

// Lint and types run on changed files and the files that import them.
const LINTED = {
  "apps/mobile/": "@t3tools/mobile",
  "apps/mobile-nitro/": "@t3tools/mobile-nitro",
  "infra/relay/": "t3code-relay",
};
// The Astro check runs whenever a package the site is built from changes.
const BUILT = { "apps/marketing/": "@t3tools/marketing", "apps/docs/": "@t3tools/docs" };
const CODE = /\.[cm]?[jt]sx?$/;

/** `importing(names)` lists the files in those apps that import a module with one of those names. */
export function installArgs(changed, packages, importing) {
  const { affected } = decide(changed, packages, false);
  if (affected.length === packages.length) return [];
  const names = changed
    .filter((file) => CODE.test(file))
    .map((file) =>
      file
        .replace(CODE, "")
        .replace(/\/index$/, "")
        .split("/")
        .at(-1),
    );
  const read = [...changed, ...(names.length > 0 ? importing([...new Set(names)]) : [])];
  const site = affected.includes(BUILT["apps/marketing/"]);
  return [
    ...Object.entries(LINTED).filter(([dir]) => !read.some((file) => file.startsWith(dir))),
    ...Object.entries(BUILT).filter(([dir]) => !site && !read.some((file) => file.startsWith(dir))),
  ].map(([, name]) => `--filter=!${name}`);
}

if (import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const lines = (text) => text.split("\n").filter(Boolean);
  const changed = lines(git("diff", "--name-only", "--no-renames", process.argv[2], "HEAD"));
  const importing = (names) => {
    const any = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const pattern = `["'/](${any})(/index)?(\\.[cm]?[jt]sx?)?["']`;
    try {
      return lines(
        git("grep", "-lE", pattern, "--", ...Object.keys(LINTED), ...Object.keys(BUILT)),
      );
    } catch (error) {
      if (error.status === 1) return []; // git grep found nothing
      throw error;
    }
  };
  console.log(installArgs(changed, readWorkspace(), importing).join(" "));
}
