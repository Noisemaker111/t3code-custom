// oxlint-disable effecttsgo/node-builtin-import -- Reads /proc beside a profile, outside any Effect.
/**
 * What this server's main thread spends its time on, how much each other thread uses, and how long
 * saving an event takes. The profile is read in a thread of its own: the source maps are megabytes, and looking must not slow what it
 * looks at.
 */
import * as NodeFS from "node:fs";
import * as NodeInspectorPromises from "node:inspector/promises";
import * as NodeWorkerThreads from "node:worker_threads";

// Text because the bundled server has no file of its own to start it from.
const READER = String.raw`
const fs = require("node:fs");
const { SourceMap } = require("node:module");
const { fileURLToPath } = require("node:url");
const { parentPort, workerData } = require("node:worker_threads");
const { profile, seconds, cpuMs, threads, traceFiles, since } = workerData;

const maps = new Map();
const mapOf = (url) => {
  if (!maps.has(url)) {
    let map = null;
    try { map = new SourceMap(JSON.parse(fs.readFileSync(fileURLToPath(url) + ".map", "utf8"))); } catch {}
    maps.set(url, map);
  }
  return maps.get(url);
};
const places = new Map();
/** Function, file and line as written, or null for what Node itself does. */
const place = ({ functionName, url, lineNumber, columnNumber }) => {
  if (!url || url.startsWith("node:")) return { own: false, text: (functionName || "(anonymous)") + (url ? " " + url : "") };
  const key = url + ":" + lineNumber + ":" + columnNumber;
  let found = places.get(key);
  if (found === undefined) {
    const entry = mapOf(url)?.findEntry(lineNumber, columnNumber);
    const file = (entry?.originalSource ?? url).replace(/^.*\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?/, "npm:").replace(/^.*?((?:apps|packages)\/|src\/)/, "$1");
    const line = (entry?.originalSource === undefined ? lineNumber : entry.originalLine) + 1;
    found = { own: !file.startsWith("npm:"), text: (functionName || "(anonymous)") + " " + file + ":" + line };
    places.set(key, found);
  }
  return found;
};

const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
const parents = new Map();
for (const node of profile.nodes) for (const child of node.children ?? []) parents.set(child, node.id);
const self = new Map();
profile.samples.forEach((id, at) => self.set(id, (self.get(id) ?? 0) + profile.timeDeltas[at] / 1000));
const add = (map, key, ms) => map.set(key, (map.get(key) ?? 0) + ms);
const within = new Map(), alone = new Map(), callers = new Map();
let busy = 0;
for (const [id, ms] of self) {
  const frame = nodes.get(id).callFrame;
  if (/^\((idle|program|root)\)$/.test(frame.functionName)) continue;
  busy += ms;
  const leaf = place(frame);
  add(alone, leaf.text, ms);
  const seen = new Set();
  const own = [];
  for (let at = id; at !== undefined; at = parents.get(at)) {
    const one = place(nodes.get(at).callFrame);
    if (!one.own || seen.has(one.text)) continue;
    seen.add(one.text);
    if (own.length < 3) own.push(one.text);
  }
  for (const text of seen) add(within, text, ms);
  if (!leaf.own) add(callers, leaf.text + "  <-  " + (own.join("  <-  ") || "(no code of ours on the stack)"), ms);
}
const top = (title, map, count) => [title, ...[...map].sort((a, b) => b[1] - a[1]).slice(0, count).map(([text, ms]) => String(Math.round(ms)).padStart(6) + " ms  " + text), ""];

const spans = new Map();
for (const file of traceFiles) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch { continue; }
  for (const line of text.split("\n")) {
    if (line === "") continue;
    let span;
    try { span = JSON.parse(line); } catch { continue; }
    if (typeof span.name !== "string" || !(Number(span.endTimeUnixNano) / 1e6 >= since)) continue;
    const one = spans.get(span.name) ?? [];
    spans.set(span.name, one);
    one.push(span.durationMs);
  }
}
const minutes = (Date.now() - since) / 60000;
const share = (sorted, part) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * part))].toFixed(1);
const SAVES = /^orchestrationV2\.EventSink\.(write|writeIfRunCurrent|commitCommand|providerBatch)$/;
const saves = [...spans].filter(([name]) => SAVES.test(name)).map(([name, ms]) => {
  ms.sort((a, b) => a - b);
  return name + ": " + ms.length + " saves, half under " + share(ms, 0.5) + " ms, 9 of 10 under " + share(ms, 0.9) + ", 99 of 100 under " + share(ms, 0.99) + ", over 15 ms: " + ((ms.filter((one) => one > 15).length / ms.length) * 100).toFixed(1) + "%";
});
const often = [...spans].map(([name, ms]) => [name, ms.length, ms.reduce((a, b) => a + b, 0)]).sort((a, b) => b[1] - a[1]).slice(0, 40)
  .map(([name, count, ms]) => (count / minutes).toFixed(0).padStart(6) + " a minute, " + (ms / count).toFixed(1) + " ms each  " + name);

parentPort.postMessage([
  "Process: " + (cpuMs / seconds / 10).toFixed(1) + "% of one core over " + seconds + " s, its other threads included. Its main thread was busy " + (busy / seconds / 10).toFixed(1) + "%.",
  "",
  ...(threads.length > 0 ? ["Threads, percent of one core:", ...threads.map(({ name, ms }) => (ms / seconds / 10).toFixed(1).padStart(6) + "  " + name), ""] : []),
  "Saving an event, last " + minutes.toFixed(0) + " minutes at most (the trace keeps less when busy):",
  ...(saves.length > 0 ? saves : ["no save in the trace"]),
  "",
  ...top("Our functions, with everything they call:", within, 40),
  ...top("Any function, by itself:", alone, 30),
  ...top("Node and packages, by who of ours called them:", callers, 40),
  "Traced operations, most often first. Fast routine ones are sampled, so these counts are too low:",
  ...often,
].join("\n"));
`;

export interface ServerProfileOptions {
  readonly seconds: number;
  readonly traceFiles: ReadonlyArray<string>;
  /** Trace records that ended before this, in epoch milliseconds, do not count. */
  readonly since: number;
  readonly wait: (ms: number) => Promise<void>;
}

/** Linux counts a thread's processor time in hundredths of a second. */
const TICK_MS = 10;
const readOrNull = (file: string) => {
  try {
    return NodeFS.readFileSync(file, "utf8");
  } catch {
    // The thread ended meanwhile.
    return null;
  }
};
/** Processor time of each of this process's threads so far, or nothing where the system does not say. */
function threadTimes(): ReadonlyMap<string, { readonly name: string; readonly ms: number }> {
  const all = "/proc/self/task";
  const ids = NodeFS.existsSync(all) ? NodeFS.readdirSync(all) : [];
  return new Map(
    ids.flatMap((id) => {
      const stat = readOrNull(`${all}/${id}/stat`);
      if (stat === null) return [];
      // The name stands in brackets and may hold any character itself.
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      const ms = (Number(fields[11]) + Number(fields[12])) * TICK_MS;
      // Node names its main thread differently from one version to the next.
      const name =
        id === String(process.pid)
          ? "main"
          : stat.slice(stat.indexOf("(") + 1, stat.lastIndexOf(")"));
      return [[id, { name, ms }]];
    }),
  );
}

let running = false;

export async function profileServer(options: ServerProfileOptions): Promise<string> {
  if (running) throw new Error("A profile of this server is being taken. Ask again in a minute.");
  running = true;
  const session = new NodeInspectorPromises.Session();
  try {
    session.connect();
    await session.post("Profiler.enable");
    await session.post("Profiler.setSamplingInterval", { interval: 1000 });
    const before = process.cpuUsage();
    const threadsBefore = threadTimes();
    await session.post("Profiler.start");
    await options.wait(options.seconds * 1000);
    const { profile } = await session.post("Profiler.stop");
    const used = process.cpuUsage(before);
    const byName = new Map<string, number>();
    for (const [id, { name, ms }] of threadTimes()) {
      byName.set(name, (byName.get(name) ?? 0) + ms - (threadsBefore.get(id)?.ms ?? 0));
    }
    const threads = [...byName]
      .map(([name, ms]) => ({ name, ms }))
      .filter(({ ms }) => ms > 0)
      .toSorted((a, b) => b.ms - a.ms);
    const { seconds, traceFiles, since } = options;
    const cpuMs = (used.user + used.system) / 1000;
    return await new Promise<string>((resolve, reject) => {
      const reader = new NodeWorkerThreads.Worker(READER, {
        eval: true,
        workerData: { profile, seconds, cpuMs, threads, traceFiles, since },
      });
      reader.once("message", resolve);
      reader.once("error", reject);
      reader.once("exit", (code) => reject(new Error(`Reading the profile ended (${code}).`)));
    });
  } finally {
    session.disconnect();
    running = false;
  }
}
