// oxlint-disable effecttsgo/node-builtin-import -- for tests, which run with node:test.
import * as NodeChildProcess from "node:child_process";
import * as NodeUtil from "node:util";

import * as Effect from "effect/Effect";

import { InstaBoxApiError, type InstaBoxClient } from "./InstaBoxClient.ts";

/** InstaBox takes no longer command than this, and answers 400. */
const LONGEST_COMMAND_BYTES = 65_536;

/** Runs a command as InstaBox does in a box, but on this machine, and refuses what InstaBox refuses. */
export async function fakeCommand(machineId: string, cmd: string) {
  const bytes = Buffer.byteLength(cmd);
  if (bytes > LONGEST_COMMAND_BYTES) {
    throw new InstaBoxApiError({
      status: 400,
      method: "POST",
      path: `/machines/${machineId}/exec`,
      detail: `the command has ${bytes} bytes, and at most ${LONGEST_COMMAND_BYTES} are allowed`,
    });
  }
  const run = NodeUtil.promisify(NodeChildProcess.execFile);
  const { stdout, stderr, exitCode } = await run("sh", ["-c", cmd]).then(
    (done) => ({ ...done, exitCode: 0 }),
    (error: { stdout: string; stderr: string; code: number }) => ({
      ...error,
      exitCode: error.code,
    }),
  );
  return { stdout, stderr, exitCode, timedOut: false, truncated: false, oomKilled: false };
}
export const fakeExec: InstaBoxClient["exec"] = (machineId, { cmd = "" }) =>
  Effect.tryPromise({
    try: () => fakeCommand(machineId, cmd),
    catch: (error) => error as InstaBoxApiError,
  });

/**
 * Plays ssh with this machine as the box, which has to be prepared first like a real one. It never ends
 * what others run here, as a server does in a box of its own.
 */
export const FAKE_SSH = `#!/bin/bash
while [ $# -gt 0 ]; do
  case "$1" in
    -M) master=1; shift ;;
    -S) socket="$2"; shift 2 ;;
    -o|-i|-p|-R|-L) shift 2 ;;
    -*) shift ;;
    *) shift; break ;;
  esac
done
# Full for as long as the file named in "full" is there.
full="$(dirname "$0")/../full"
if [ -z "$master" ] && [ -f "$full" ] && [ -e "$(cat "$full")" ]; then
  case "$*" in *reserve*) ;; *) echo "write failed: No space left on device" >&2; exit 1 ;; esac
fi
case "$*" in *"helper.mjs' takeOver"*|*"reap '*'"*) echo "not on this machine" >&2; exit 1 ;; esac
[ -z "$master" ] || [ -f "$HOME_IN_BOX/.t3box/version" ] || { echo t3box-not-prepared >&2; exit 1; }
[ -z "$master" ] || { : > "$socket"; exec sleep 1000; }
exec sh -c "$*"
`;
