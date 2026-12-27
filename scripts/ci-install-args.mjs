// Prints the `vp install` filters checks.yml needs. The phone, docs and relay apps hold most of the
// workspace's packages, so each is installed only when the change, or a file that imports a changed one, is in it.
//   node scripts/ci-install-args.mjs <base ref>
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

const OPTIONAL = {
  "apps/mobile/": "@t3tools/mobile",
  "apps/mobile-nitro/": "@t3tools/mobile-nitro",
  "apps/marketing/": "@t3tools/marketing",
  "apps/docs/": "@t3tools/docs",
  "infra/relay/": "t3code-relay",
};
const CODE = /\.[cm]?[jt]sx?$/;
// These change what every package resolves to.
const EVERYTHING =
  /^(pnpm-lock\.yaml|pnpm-workspace\.yaml|package\.json|\.pnpmfile\.cjs|patches\/)/;

/** `importing(names)` lists the files in the optional apps that import a module with one of those names. */
export function installArgs(changed, importing) {
  if (changed.some((file) => EVERYTHING.test(file))) return [];
  const names = changed
    .filter((file) => CODE.test(file))
    .map((file) =>
      file
        .replace(CODE, "")
        .replace(/\/index$/, "")
        .split("/")
        .at(-1),
    );
  const touched = [...changed, ...(names.length ? importing([...new Set(names)]) : [])];
  const skipped = Object.entries(OPTIONAL).filter(
    ([dir]) => !touched.some((file) => file.startsWith(dir)),
  );
  return skipped.map(([, name]) => `--filter=!${name}`);
}

if (import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const git = (...args) =>
    NodeChildProcess.execFileSync("git", args, { encoding: "utf8", maxBuffer: 1 << 28 });
  const lines = (text) => text.split("\n").filter(Boolean);
  const changed = lines(git("diff", "--name-only", "--no-renames", process.argv[2], "HEAD"));
  const importing = (names) => {
    const any = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    try {
      return lines(
        git(
          "grep",
          "-lE",
          `["'/](${any})(/index)?(\\.[cm]?[jt]sx?)?["']`,
          "--",
          ...Object.keys(OPTIONAL),
        ),
      );
    } catch (error) {
      if (error.status === 1) return []; // git grep found nothing
      throw error;
    }
  };
  console.log(installArgs(changed, importing).join(" "));
}
