// oxlint-disable effecttsgo/node-builtin-import -- plain local JSONL append outside the Effect runtime, like autoModelRouter.
/**
 * Append one `t3code-custom` event to Jon's local fleet store
 * (`~/.local/share/fleet-telemetry/events.jsonl`, override `FLEET_TELEMETRY_STORE`).
 * Best-effort only: never throws into the caller, sends nothing anywhere.
 *
 * @module FleetEmit
 */
import * as DateTime from "effect/DateTime";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

const PROJECT = "t3code-custom";
let dirReady = false;

export function fleetEmit(event: string, note = ""): void {
  try {
    const store =
      process.env.FLEET_TELEMETRY_STORE ||
      NodePath.join(NodeOS.homedir(), ".local", "share", "fleet-telemetry", "events.jsonl");
    if (!dirReady) {
      NodeFS.mkdirSync(NodePath.dirname(store), { recursive: true });
      dirReady = true;
    }
    const line = JSON.stringify({
      v: 1,
      ts: DateTime.formatIso(DateTime.nowUnsafe()),
      project: PROJECT,
      event,
      note: note.slice(0, 200),
    });
    NodeFS.appendFileSync(store, `${line}\n`);
  } catch {
    // Telemetry must never break the server.
  }
}
