// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- small files, and one command handed to systemd.
// T3 upgrading itself: the same release agents run (scripts/t3_release.py, from trunk), started as a
// systemd unit of its own, because the release restarts T3 and must outlive it. The release tests
// the new build beside the running one, waits for a running game, and goes back by itself when the
// new one does not come up or a chat does not resume.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import type { UpgradeStatus } from "@t3tools/shared/selfUpgrade";

const run = NodeUtil.promisify(NodeChildProcess.execFile);
const UNIT = "t3-upgrade";

/** $1 is the folder it reports into, $2 the running commit, the rest go to the release. */
const RELEASE = `set -eu
out=$1; running=$2; shift 2
work=$(mktemp -d)
repo=$HOME/Projects/t3code-custom
finish() {
  code=$?
  git -C "$repo" worktree remove --force "$work/source" 2>/dev/null || true
  rm -rf "$work"
  echo "$code" > "$out/exit"
}
trap finish EXIT
git -C "$repo" fetch -q origin feat/workspace-tabs
if [ "$(git -C "$repo" rev-parse FETCH_HEAD)" = "$running" ]; then
  echo "This is already the newest build."
  exit 0
fi
git -C "$repo" -c core.hooksPath=/dev/null worktree add -q --no-checkout --detach "$work/source" FETCH_HEAD
git -C "$work/source" sparse-checkout set --no-cone /scripts/
git -C "$work/source" -c core.hooksPath=/dev/null checkout -q
python3 -u "$work/source/scripts/t3_release.py" "$@"
`;

const read = (file: string) =>
  NodeFS.existsSync(file) ? NodeFS.readFileSync(file, "utf8").trim() : null;

/** Only the installed service can be replaced this way: not a dev server or a staged copy. */
function installedRevision(): string | null {
  const release = read(NodePath.join(NodePath.dirname(process.argv[1] ?? ""), "release.json"));
  const service = read("/proc/self/cgroup")?.endsWith("/t3.service") === true;
  return release && service
    ? (JSON.parse(release) as { readonly revision: string }).revision
    : null;
}

export class SelfUpgrade {
  readonly #folder: string;
  readonly #revision: string | null;

  constructor(baseDir: string, revision: string | null = installedRevision()) {
    this.#folder = NodePath.join(baseDir, "upgrade");
    this.#revision = revision;
  }

  async #active(): Promise<boolean> {
    // `is-active` exits with an error for a unit that is not there.
    const { stdout } = await run("systemctl", ["--user", "is-active", UNIT]).catch(() => ({
      stdout: "",
    }));
    return /^(active|activating|deactivating)$/m.test(stdout);
  }

  async status(): Promise<UpgradeStatus> {
    const startedAt = read(NodePath.join(this.#folder, "started"));
    if (this.#revision === null || startedAt === null)
      return { revision: this.#revision, job: null };
    const code = read(NodePath.join(this.#folder, "exit"));
    const running = code === null && (await this.#active());
    const last = read(NodePath.join(this.#folder, "log"))?.split("\n").at(-1) ?? "";
    return {
      revision: this.#revision,
      job: {
        startedAt,
        state: running ? "running" : code === "0" ? "ok" : "failed",
        message: last || (running ? "Starting…" : "It stopped before it said anything."),
      },
    };
  }

  /** False when one is already running. */
  async start(...options: ReadonlyArray<string>): Promise<boolean> {
    if (this.#revision === null) throw new Error("This T3 is not an installed release.");
    if (await this.#active()) return false;
    NodeFS.rmSync(this.#folder, { recursive: true, force: true });
    NodeFS.mkdirSync(this.#folder, { recursive: true });
    const log = NodePath.join(this.#folder, "log");
    await run("systemd-run", [
      "--user",
      "--collect",
      "--quiet",
      `--unit=${UNIT}`,
      `--property=StandardOutput=append:${log}`,
      `--property=StandardError=append:${log}`,
      `--setenv=PATH=${process.env["PATH"] ?? ""}`,
      "bash",
      "-c",
      RELEASE,
      UNIT,
      this.#folder,
      this.#revision,
      ...options,
    ]);
    NodeFS.writeFileSync(NodePath.join(this.#folder, "started"), new Date().toISOString());
    return true;
  }
}
