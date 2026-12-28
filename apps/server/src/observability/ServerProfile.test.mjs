// oxlint-disable t3code/no-real-time-wait-in-tests, t3code/no-wall-clock-in-tests -- a profile is a stretch of real time.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTimersPromises from "node:timers/promises";

import { profileServer } from "./ServerProfile.ts";

function burnForTheProfile(ms) {
  const until = performance.now() + ms;
  let sum = 0;
  while (performance.now() < until) sum += Math.sqrt(sum + 1);
  return sum;
}

NodeTest.test("a profile names what is busy and how long saves took", async (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-server-profile-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const trace = NodePath.join(dir, "server.trace.ndjson");
  const now = Date.now();
  const save = (durationMs, endedAt) =>
    JSON.stringify({
      name: "orchestrationV2.EventSink.write",
      durationMs,
      endTimeUnixNano: `${endedAt}000000`,
    });
  const saves = [1, 2, 3, 40].map((ms) => save(ms, now));
  NodeFS.writeFileSync(trace, [...saves, save(900, now - 60_000), "{cut"].join("\n"));
  const options = {
    seconds: 1,
    traceFiles: [trace, NodePath.join(dir, "missing")],
    since: now - 1000,
    wait: async (ms) => {
      burnForTheProfile(ms / 2);
      await NodeTimersPromises.setTimeout(ms / 2);
    },
  };
  const first = profileServer(options);
  await NodeAssert.rejects(profileServer(options), /being taken/);
  const text = await first;
  NodeAssert.match(text, /\d+ ms {2}burnForTheProfile .*ServerProfile\.test\.mjs:\d+/);
  if (NodeFS.existsSync("/proc/self/task"))
    NodeAssert.match(text, /\n +[1-9]\d*\.\d {2}MainThread\n/);
  NodeAssert.match(text, /EventSink\.write: 4 saves.*over 15 ms: 25\.0%/);
  NodeAssert.match(await profileServer(options), /^Process: /);
});
