/**
 * What a check run did and where its time went. One reading of it for the Checks page, the server
 * that keeps the runs and the `checks` command, so all three name and copy the same parts.
 *
 * Plain functions on plain data: `node scripts/checks.ts` loads this file without a build.
 */

export type PartKind =
  | "setup"
  | "build"
  | "test"
  | "score"
  | "lint"
  | "quiet"
  | "cleanup"
  | "other";
export type RunState = "pass" | "fail" | "cancelled" | "skipped" | "running";

export interface CheckPart {
  /** Its place in the run, such as `1.6.12`. Stable for a finished run. */
  readonly id: string;
  readonly name: string;
  readonly kind: PartKind;
  readonly state: RunState;
  /** From the start of the run; null when the log does not say. */
  readonly startMs: number | null;
  readonly ms: number;
  readonly passed?: number;
  readonly failed?: number;
  readonly skipped?: number;
  /** What it reported, in its own words. */
  readonly note?: string;
  readonly command?: string;
  /** Job number and the first and last line of its log. */
  readonly log?: readonly [job: number, from: number, to: number];
  readonly children: ReadonlyArray<CheckPart>;
}

export interface CheckRun {
  /** `OpenARK/52146784211`. */
  readonly id: string;
  readonly repo: string;
  readonly check: string;
  readonly title: string;
  readonly event: string;
  readonly branch: string;
  readonly commit: string;
  readonly url: string;
  readonly state: RunState;
  readonly startedAt: number;
  readonly ms: number;
  /** `log` once its parts are read, `none` when the log is gone, `waiting` before that. */
  readonly detail: "waiting" | "steps" | "log" | "none";
}

export interface CheckDetail extends CheckRun {
  readonly parts: ReadonlyArray<CheckPart>;
}

export interface CheckSummary {
  readonly repo: string;
  readonly check: string;
  readonly runs: number;
  readonly failed: number;
  readonly medianMs: number;
  readonly longestMs: number;
  readonly totalMs: number;
  readonly lastAt: number;
}

export interface JobInput {
  readonly name: string;
  readonly state: RunState;
  readonly startedAt: number;
  readonly endedAt: number;
  readonly steps: ReadonlyArray<{
    readonly name: string;
    readonly state: RunState;
    readonly startedAt: number;
    readonly endedAt: number;
  }>;
  /** The job's log, or null when it is gone. */
  readonly log: string | null;
}

interface Line {
  readonly at: number;
  readonly text: string;
  readonly n: number;
}

type Draft = {
  -readonly [K in keyof Omit<CheckPart, "id" | "children">]: CheckPart[K];
} & { children: Draft[] };

/** A silent stretch shorter than this is not worth a row. */
const QUIET_MS = 5_000;
/** One step can print tens of thousands of tests; the slowest are kept and the rest counted. */
const TESTS_KEPT = 60;

const COLOUR = /\u001b\[[0-9;]*[A-Za-z]/g;
const STAMP = /^\uFEFF?(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?)\d*Z ?(.*)$/;

export function readLines(log: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  for (const [n, raw] of log.split("\n").entries()) {
    const m = STAMP.exec(raw.replace(/\r$/, ""));
    if (m) at = Date.parse(`${m[1]}Z`);
    out.push({ at, text: (m ? m[2]! : raw).replace(COLOUR, "").trimEnd(), n });
  }
  return out;
}

const seconds = (text: string) => Math.round(Number.parseFloat(text) * 1000);
const duration = (value: string, unit: string) =>
  Math.round(Number.parseFloat(value) * (unit === "ms" ? 1 : unit === "m" ? 60_000 : 1000));
const plural = (n: number, one: string) =>
  `${n.toLocaleString("en-US")} ${one}${n === 1 ? "" : "s"}`;

export function kindOfStep(name: string): PartKind {
  const n = name.toLowerCase();
  if (/^(post |complete job|stop containers|clean ?up)/.test(n)) return "cleanup";
  if (
    /^(set up job|initialize)|checkout|setup-|cache|install|restore|download|toolchain|queue-machine|date each file|^get |fetch|prepare/.test(
      n,
    )
  )
    return "setup";
  if (/score|parity|features/.test(n)) return "score";
  if (/\btests?\b/.test(n)) return "test";
  if (/lint|clippy|typecheck|types|format/.test(n)) return "lint";
  if (/build|compile|bundle/.test(n)) return "build";
  if (/test|check|prove|judge|verify|spec|\bbun\b|\bnode\b|blood/.test(n)) return "test";
  return "other";
}

const WHOLE = ", all of it";

/** `. (cargo test --no-run)` is Cargo's way to say it only compiles. */
const rowName = (name: string) => {
  const compiled = /^(.*) \(cargo test --no-run\)$/.exec(name)?.[1];
  if (compiled === undefined) return name;
  return `Compile ${compiled === "." ? "the main workspace" : compiled}`;
};

const KIND_OF_ROW: Record<string, PartKind> = {
  lint: "lint",
  build: "build",
  rust: "test",
  ts: "test",
  blood: "test",
};

const part = (
  name: string,
  kind: PartKind,
  ms: number,
  end: Line,
  origin: number,
  more: Partial<Draft> = {},
): Draft => ({
  name,
  kind,
  state: "pass",
  startMs: Math.max(0, end.at - origin - ms),
  ms,
  children: [],
  ...more,
});

const counts = (text: string) => {
  const passed = /(\d+) pass/.exec(text);
  const failed = /(\d+) fail/.exec(text);
  const skipped = /(\d+) (?:skipped|ignored)/.exec(text);
  return {
    ...(passed ? { passed: Number(passed[1]) } : {}),
    ...(failed ? { failed: Number(failed[1]) } : {}),
    ...(skipped ? { skipped: Number(skipped[1]) } : {}),
  };
};

/** The tests a runner names one by one, gathered until it prints its own total. */
class Tests {
  private rows: Draft[] = [];
  private from: Line | null = null;
  passed = 0;
  failed = 0;
  skipped = 0;

  add(line: Line, state: RunState, name: string, ms: number, origin: number): void {
    this.from ??= line;
    if (state === "pass") this.passed += 1;
    else if (state === "fail") this.failed += 1;
    else this.skipped += 1;
    this.rows.push(part(name, "test", ms, line, origin, { state, log: [0, line.n, line.n] }));
  }

  get open(): boolean {
    return this.rows.length > 0;
  }

  close(name: string, end: Line, origin: number, ms: number | null): Draft {
    const wall = ms ?? Math.max(0, end.at - this.from!.at);
    const slowest = [...this.rows].sort(
      (a, b) => Number(b.state === "fail") - Number(a.state === "fail") || b.ms - a.ms,
    );
    const kept = slowest.slice(0, TESTS_KEPT);
    const out = part(name, "test", wall, end, origin, {
      state: this.failed ? "fail" : "pass",
      passed: this.passed,
      failed: this.failed,
      ...(this.skipped ? { skipped: this.skipped } : {}),
      ...(slowest.length > kept.length
        ? { note: `The ${kept.length} slowest of ${plural(slowest.length, "test")} are listed.` }
        : {}),
      log: [0, this.from!.n, end.n],
      children: kept,
    });
    this.rows = [];
    this.from = null;
    this.passed = this.failed = this.skipped = 0;
    return out;
  }
}

/** Everything a step's own output says it did, with times. */
export function readParts(lines: ReadonlyArray<Line>, origin: number): Draft[] {
  const out: Draft[] = [];
  const tests = new Tests();
  const slow: Array<{ ms: number; name: string; suite: string; line: Line }> = [];
  let compiling: Line | null = null;
  let suite = "";
  let last: Line | null = null;
  for (const line of lines) {
    // Runs side by side put a `[tools]` label before each line.
    const text = line.text.replace(/^\[[\w.-]+\] (?=\S)/, "");
    const at: readonly [number, number, number] = [0, line.n, line.n];
    let m: RegExpExecArray | null;

    if (
      (m =
        /^(ok|FAIL|fail|skip)\s+([\d.]+) s\s+(lint|build|rust|ts|blood)\s+(.*?)(?:\s+\(([^()]*)\))?$/.exec(
          text,
        ))
    ) {
      out.push(
        part(rowName(m[4]!.trim()), KIND_OF_ROW[m[3]!]!, seconds(m[2]!), line, origin, {
          state: m[1] === "ok" ? "pass" : m[1] === "skip" ? "skipped" : "fail",
          ...counts(m[5] ?? ""),
          log: at,
        }),
      );
    } else if ((m = /^(ok|FAIL)\s+(.+?) \(([\d.]+) s\)(?:: (.*))?$/.exec(text))) {
      out.push(
        part(m[2]!, "test", seconds(m[3]!), line, origin, {
          state: m[1] === "ok" ? "pass" : "fail",
          ...(m[4] ? { note: m[4] } : {}),
          log: at,
        }),
      );
    } else if ((m = /^([\w -]{1,40}): exit (\d+), ([\d.]+) s$/.exec(text))) {
      out.push(
        part(m[1]!, m[1] === "types" ? "lint" : "test", seconds(m[3]!), line, origin, {
          state: m[2] === "0" ? "pass" : "fail",
          log: at,
        }),
      );
    } else if ((m = /^\s{2,}([\d.]+) s\s+(\S.*?)\s+\[(.+)\]$/.exec(text))) {
      slow.push({ ms: seconds(m[1]!), name: m[2]!, suite: m[3]!, line });
    } else if (
      (m =
        /^(ok|FAILED|fail\w*)\b.*\bpicked=(\d+) executed=(\d+) passed=(\d+) failed=(\d+)(?: skipped=(\d+))?.*?(?:cached=(\d+))?$/.exec(
          text,
        ))
    ) {
      const since = last ? line.at - last.at : 0;
      out.push(
        part("Blood tests", "test", since, line, origin, {
          state: Number(m[5]) ? "fail" : "pass",
          passed: Number(m[4]),
          failed: Number(m[5]),
          skipped: Number(m[6] ?? 0),
          note: `Compiles and runs ${plural(Number(m[2]), "Blood test")}${m[7] ? `; ${m[7]} were unchanged and reused` : ""}.`,
          log: at,
        }),
      );
    } else if ((m = /^\((pass|fail|skip|todo)\) (.*?)(?: \[([\d.]+)(ms|s)\])?$/.exec(text))) {
      const state = m[1] === "pass" ? "pass" : m[1] === "fail" ? "fail" : "skipped";
      tests.add(line, state, m[2]!, m[3] ? duration(m[3], m[4]!) : 0, origin);
    } else if ((m = /^Ran (\d+) tests? across (\d+) files?\. \[([\d.]+)(ms|s|m)\]$/.exec(text))) {
      if (tests.open)
        out.push(
          tests.close(
            `${plural(Number(m[1]), "Bun test")} in ${plural(Number(m[2]), "file")}`,
            line,
            origin,
            duration(m[3]!, m[4]!),
          ),
        );
    } else if ((m = /^\s*(✔|✖|﹣) (.*?) \(([\d.]+)(ms|s)\)/.exec(text))) {
      tests.add(
        line,
        m[1] === "✔" ? "pass" : m[1] === "✖" ? "fail" : "skipped",
        m[2]!,
        duration(m[3]!, m[4]!),
        origin,
      );
    } else if ((m = /^(?:ℹ|#) duration_ms ([\d.]+)/.exec(text))) {
      if (tests.open) out.push(tests.close("Node tests", line, origin, Math.round(Number(m[1]))));
    } else if (
      (m = /^\s*Running (?:unittests )?(.*?)(?: \(.*\))?$/.exec(text)) &&
      /\(target|\.rs/.test(text)
    ) {
      suite = m[1]!;
    } else if (/^\s*Compiling \S+ v/.test(text)) {
      compiling ??= line;
    } else if ((m = /^\s*Finished .*? in (?:(\d+)m )?([\d.]+)s$/.exec(text))) {
      const ms = Number(m[1] ?? 0) * 60_000 + seconds(m[2]!);
      out.push(
        part("Compile Rust", "build", ms, line, origin, {
          log: [0, (compiling ?? line).n, line.n],
        }),
      );
      compiling = null;
    } else if (
      (m =
        /^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored.*finished in ([\d.]+)s/.exec(
          text,
        ))
    ) {
      out.push(
        part(suite || "Rust tests", "test", seconds(m[5]!), line, origin, {
          state: m[1] === "ok" ? "pass" : "fail",
          passed: Number(m[2]),
          failed: Number(m[3]),
          skipped: Number(m[4]),
          log: at,
        }),
      );
    } else if ((m = /^(.+?): (\d+) of (\d+) recorded features match(.*)$/.exec(text))) {
      const took = /\(([\d.]+)s\b/.exec(m[4]!);
      out.push(
        part(`${m[1]} score`, "score", took ? seconds(took[1]!) : 0, line, origin, {
          note: text,
          passed: Number(m[2]),
          failed: Number(m[3]) - Number(m[2]),
          log: at,
        }),
      );
    } else if ((m = /^✓ built in ([\d.]+)(ms|s)$/.exec(text))) {
      out.push(part("Bundle", "build", duration(m[1]!, m[2]!), line, origin, { log: at }));
    } else if ((m = /^([A-Za-z][\w /-]{0,40}) took ([\d.]+) ?s$/.exec(text))) {
      gather(out, m[1]!, seconds(m[2]!), line, origin, lines[0]!);
    }
    if (text && !text.startsWith("##[")) last = line;
  }
  if (tests.open) out.push(tests.close("Tests", last ?? lines.at(-1)!, origin, null));
  // The slowest single tests, under the suite they belong to.
  for (const s of slow) {
    const home = flat(out).find((p) => p.kind === "test" && s.suite.includes(p.name));
    const row = part(s.name, "test", s.ms, s.line, origin, {
      startMs: null,
      log: [0, s.line.n, s.line.n],
      ...(home ? {} : { note: s.suite }),
    });
    (home ? home.children : out).push(row);
  }
  return out;
}

const flat = (list: ReadonlyArray<Draft>): Draft[] => list.flatMap((p) => [p, ...flat(p.children)]);

/** `rust took 745 s` closes over the rows printed since it began. */
function gather(
  out: Draft[],
  name: string,
  ms: number,
  line: Line,
  origin: number,
  first: Line,
): void {
  const end = line.at - origin;
  // Output held back and printed at the end says how long, not when.
  const heldBack =
    end - ms < first.at - origin - 2_000 || (out.at(-1)?.kind === "score" && out.at(-1)!.ms < ms);
  const from = end - ms;
  const inside: Draft[] = [];
  while (out.length) {
    const row = out.at(-1)!;
    const mine = heldBack
      ? row.kind === "score"
      : row.startMs !== null && row.startMs + row.ms > from + 1_000;
    if (!mine || row.name.endsWith(WHOLE)) break;
    inside.unshift(out.pop()!);
  }
  const kinds = new Set(inside.map((p) => p.kind));
  const only = kinds.size === 1 ? inside[0]!.kind : kindOfStep(name);
  if (inside.length === 1) {
    const row = inside[0]!;
    out.push({ ...row, ms: Math.max(ms, row.ms), startMs: heldBack ? null : Math.max(0, from) });
    return;
  }
  const total = (key: "passed" | "failed" | "skipped") =>
    inside.reduce((sum, p) => sum + (p.kind === "test" ? (p[key] ?? 0) : 0), 0);
  out.push({
    name: `${name}${WHOLE}`,
    kind: only,
    state: inside.some((p) => p.state === "fail") ? "fail" : "pass",
    startMs: heldBack ? null : Math.max(0, from),
    ms,
    ...(total("passed")
      ? { passed: total("passed"), failed: total("failed"), skipped: total("skipped") }
      : {}),
    log: [0, inside[0]?.log?.[1] ?? line.n, line.n],
    children: inside,
  });
}

/** Rows for the stretches nothing above accounts for, so the parts add up to the step. */
function addQuiet(rows: Draft[], lines: ReadonlyArray<Line>, origin: number): void {
  const spans = rows
    .filter((p) => p.startMs !== null)
    .map((p) => [p.startMs!, p.startMs! + p.ms] as const);
  for (let i = 1; i < lines.length; i += 1) {
    const a = lines[i - 1]!;
    const b = lines[i]!;
    const from = a.at - origin;
    const to = b.at - origin;
    if (to - from < QUIET_MS) continue;
    const covered = spans.reduce(
      (sum, [s, e]) => Math.max(sum, Math.min(e, to) - Math.max(s, from)),
      0,
    );
    if (covered > (to - from) / 2) continue;
    const said = a.text.replace(/^##\[\w+\]/, "").trim();
    rows.push({
      name: said ? `Silent after “${said.slice(0, 80)}”` : "Silent",
      kind: "quiet",
      state: "pass",
      startMs: from,
      ms: to - from,
      log: [0, a.n, b.n],
      children: [],
    });
  }
}

const opensStep = (text: string, name: string) =>
  name.startsWith("Post ") ? /^Post job cleanup/.test(text) : /^##\[group\]Run /.test(text);

/** The first log line of each step: at or after its start second, where a step prints its opening. */
function stepStarts(job: JobInput, lines: ReadonlyArray<Line>): number[] {
  const starts: number[] = [];
  let from = 0;
  for (const [i, step] of job.steps.entries()) {
    if (i === 0) {
      starts.push(0);
      continue;
    }
    let hit = -1;
    for (let n = from; n < lines.length; n += 1) {
      const line = lines[n]!;
      if (line.at < step.startedAt) continue;
      if (hit < 0) hit = n;
      if (line.at > step.endedAt + 1_000) break;
      if (opensStep(line.text, step.name)) {
        hit = n;
        break;
      }
    }
    if (hit < 0) hit = lines.length;
    starts.push(hit);
    from = hit + 1;
  }
  return starts;
}

const scriptOf = (lines: ReadonlyArray<Line>): string | undefined => {
  const at = lines.findIndex((l) => l.text.startsWith("##[group]Run "));
  if (at < 0) return undefined;
  const end = lines.findIndex(
    (l, i) =>
      i > at &&
      (l.text.startsWith("shell: ") ||
        l.text.startsWith("with:") ||
        l.text.startsWith("##[endgroup]")),
  );
  const body = lines.slice(at + 1, end < 0 ? at + 1 : end).map((l) => l.text);
  return (
    (body.length ? body.join("\n") : lines[at]!.text.slice("##[group]Run ".length)).trim() ||
    undefined
  );
};

/** A step made of several commands, each opening with its own `Run` line. */
function innerRuns(lines: ReadonlyArray<Line>, origin: number, endAt: number): Draft[] | null {
  const at = lines.flatMap((l, i) => (l.text.startsWith("##[group]Run ") ? [i] : []));
  if (at.length < 3) return null;
  return at.slice(1).map((from, i) => {
    const to = at[i + 2] ?? lines.length;
    const own = lines.slice(from, to);
    const start = own[0]!.at;
    const end = lines[to]?.at ?? endAt;
    const name = own[0]!.text.slice("##[group]Run ".length).trim();
    const script = scriptOf(own);
    const rows = readParts(own, origin);
    addQuiet(rows, [...own, { at: end, text: "", n: own.at(-1)!.n }], origin);
    return {
      name: name.slice(0, 120),
      kind: kindOfStep(name) === "other" ? "setup" : kindOfStep(name),
      state: rows.some((p) => p.state === "fail") ? "fail" : "pass",
      startMs: start - origin,
      ms: Math.max(0, end - start),
      ...(script ? { command: script } : {}),
      log: [0, own[0]!.n, own.at(-1)!.n],
      children: rows.length === 1 && rows[0]!.kind === "quiet" ? [] : rows,
    } satisfies Draft;
  });
}

function readJob(job: JobInput, index: number, origin: number): Draft {
  const lines = job.log === null ? [] : readLines(job.log);
  const starts = lines.length ? stepStarts(job, lines) : [];
  const steps = job.steps.flatMap((step, i): Draft[] => {
    if (step.state === "skipped") return [];
    const own = lines.slice(starts[i] ?? 0, starts[i + 1] ?? lines.length);
    const kind = kindOfStep(step.name);
    const script = kind === "cleanup" ? undefined : scriptOf(own);
    let children: Draft[] = [];
    if (own.length && kind !== "cleanup" && i > 0) {
      const inner = innerRuns(own, origin, step.endedAt);
      if (inner) children = inner;
      else {
        children = readParts(own, origin);
        addQuiet(children, own, origin);
      }
    }
    const has = (k: PartKind) => children.some((p) => p.kind === k);
    return [
      {
        name: step.name.replace(/^Run (?=\S)/, ""),
        // What it printed says more than its name.
        kind:
          kind === "setup" || kind === "cleanup"
            ? kind
            : has("test")
              ? "test"
              : has("score")
                ? "score"
                : kind,
        state: step.state,
        startMs: step.startedAt - origin,
        ms: Math.max(0, step.endedAt - step.startedAt),
        ...(script ? { command: script } : {}),
        ...(own.length ? { log: [0, own[0]!.n, own.at(-1)!.n] as const } : {}),
        children: children.length === 1 && children[0]!.kind === "quiet" ? [] : children,
      },
    ];
  });
  const setJob = (list: Draft[]): Draft[] =>
    list.map((p) => ({
      ...p,
      ...(p.log ? { log: [index, p.log[1], p.log[2]] as const } : {}),
      children: setJob(p.children),
    }));
  return {
    name: job.name,
    kind: "test",
    state: job.state,
    startMs: job.startedAt - origin,
    ms: Math.max(0, job.endedAt - job.startedAt),
    children: setJob(steps),
  };
}

const inOrder = (a: Draft, b: Draft) => (a.startMs ?? Infinity) - (b.startMs ?? Infinity) || 0;

const number = (list: ReadonlyArray<Draft>, prefix: string): CheckPart[] =>
  [...list].sort(inOrder).map((p, i) => {
    const id = prefix ? `${prefix}.${i + 1}` : String(i + 1);
    return { ...p, id, children: number(p.children, id) };
  });

/** Every part of a run: its jobs, their steps, and what each step's log shows. */
export function readRun(jobs: ReadonlyArray<JobInput>, startedAt: number): CheckPart[] {
  return number(
    jobs.map((job, i) => readJob(job, i, startedAt)),
    "",
  );
}

export const flatParts = (parts: ReadonlyArray<CheckPart>): CheckPart[] =>
  parts.flatMap((p) => [p, ...flatParts(p.children)]);

export const findPart = (parts: ReadonlyArray<CheckPart>, id: string): CheckPart | null =>
  flatParts(parts).find((p) => p.id === id) ?? null;

const KIND_NAME: Record<PartKind, string> = {
  setup: "Setting up",
  build: "Compiling",
  test: "Testing",
  score: "Scoring against recordings",
  lint: "Code style and types",
  quiet: "Silent",
  cleanup: "Cleaning up",
  other: "Other",
};
export const kindName = (kind: PartKind): string => KIND_NAME[kind];

/**
 * Where the time went. A parent's own share is what its children leave unexplained, so nothing is
 * counted twice; parts that ran side by side each count, so this can pass the clock time.
 */
export function timeByKind(parts: ReadonlyArray<CheckPart>): Array<{ kind: PartKind; ms: number }> {
  const sums = new Map<PartKind, number>();
  const add = (kind: PartKind, ms: number) => sums.set(kind, (sums.get(kind) ?? 0) + ms);
  const walk = (p: CheckPart, under?: PartKind) => {
    // Single tests sit inside their suite's time, and may overlap each other.
    const inner = p.children.filter((c) => !(p.kind === "test" && isSingleTest(c)));
    const used = inner.reduce((sum, c) => sum + c.ms, 0);
    const kind = p.kind === "quiet" && under === "setup" ? "setup" : p.kind;
    if (p.ms > used) add(kind === "test" && inner.length ? "other" : kind, p.ms - used);
    for (const c of inner) walk(c, p.kind);
  };
  for (const job of parts)
    for (const step of job.children.length ? job.children : [job]) walk(step);
  return [...sums].map(([kind, ms]) => ({ kind, ms })).sort((a, b) => b.ms - a.ms);
}

const isSingleTest = (p: CheckPart) =>
  p.kind === "test" && p.children.length === 0 && p.passed === undefined && p.command === undefined;

export function clockText(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const s = Math.round(ms / 1000);
  if (s >= 3600) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
}

/** What a part is for, in a sentence, for someone who did not write it. */
export function explain(p: CheckPart): string {
  const n = p.name.toLowerCase();
  if (p.kind === "cleanup")
    return "Puts the machine back and saves files for next time. Tests nothing.";
  if (n === "set up job") return "GitHub starts a clean machine. Tests nothing.";
  if (n.includes("checkout")) return "Downloads the project's code. Tests nothing.";
  if (n.includes("cache")) return "Brings back files saved by an earlier run. Tests nothing.";
  if (p.kind === "setup") return "Installs or downloads what the tests need. Tests nothing.";
  if (p.kind === "build")
    return "Turns source code into programs so it can be tested. Tests nothing by itself.";
  if (p.kind === "lint") return "Reads the code for mistakes and style without running it.";
  if (p.kind === "score")
    return "Replays recordings of the real game against ours and counts what matches.";
  if (p.kind === "quiet")
    return "Nothing was printed here, so the log does not say what took the time.";
  if (p.kind === "test") {
    const all = (p.passed ?? 0) + (p.failed ?? 0);
    if (all)
      return `Runs ${plural(all, "test")}${p.failed ? `; ${p.failed} failed` : "; all passed"}.`;
    return p.children.length ? "Runs the tests below." : "One test.";
  }
  return "";
}

const resultText = (p: CheckPart) =>
  [
    p.state === "pass" ? "" : p.state,
    p.passed !== undefined ? `${p.passed} passed` : "",
    p.failed ? `${p.failed} ${p.kind === "score" ? "missing" : "failed"}` : "",
    p.skipped ? `${p.skipped} skipped` : "",
  ]
    .filter(Boolean)
    .join(", ");

const row = (p: CheckPart, depth: number) =>
  `${"  ".repeat(depth)}- [${p.id}] ${clockText(p.ms)} · ${kindName(p.kind)} · ${p.name}${resultText(p) ? ` (${resultText(p)})` : ""}`;

/** The run in lines, biggest first inside each part when asked. `minMs` leaves the small ones out. */
export function outline(
  parts: ReadonlyArray<CheckPart>,
  { minMs = 0, largest = false }: { minMs?: number; largest?: boolean } = {},
): string[] {
  const walk = (list: ReadonlyArray<CheckPart>, depth: number): string[] => {
    const shown = list.filter((p) => p.ms >= minMs || p.state === "fail");
    const ordered = largest ? [...shown].sort((a, b) => b.ms - a.ms) : shown;
    const rest = list.length - shown.length;
    return [
      ...ordered.flatMap((p) => [row(p, depth), ...walk(p.children, depth + 1)]),
      ...(rest ? [`${"  ".repeat(depth)}- ${rest} smaller`] : []),
    ];
  };
  return walk(parts, 0);
}

const detroit = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Detroit",
  dateStyle: "medium",
  timeStyle: "short",
});

/** What the page copies and `checks show` prints: enough for an agent to act on without the page. */
export function handoff(
  run: CheckDetail,
  picked: ReadonlyArray<string> = [],
  logs: Readonly<Record<string, string>> = {},
): string {
  const head = [
    `Check run ${run.id}: ${run.check} in ${run.repo}, ${run.state}, ${clockText(run.ms)}`,
    `${run.title} (${run.event} on ${run.branch || "no branch"}${run.commit ? `, ${run.commit.slice(0, 8)}` : ""}, ${detroit.format(run.startedAt)} Detroit)`,
    run.url,
  ].filter(Boolean);
  if (!picked.length) {
    const kinds = timeByKind(run.parts).map((k) => `${kindName(k.kind)} ${clockText(k.ms)}`);
    return [
      ...head,
      ...(kinds.length ? [`Time by kind: ${kinds.join(", ")}`] : []),
      "",
      ...outline(run.parts, { minMs: Math.min(1000, run.ms / 100) }),
    ].join("\n");
  }
  const body = picked.flatMap((id) => {
    const p = findPart(run.parts, id);
    if (!p) return [`[${id}] is not a part of this run.`];
    return [
      "",
      `## [${p.id}] ${p.name}`,
      `${kindName(p.kind)}, ${clockText(p.ms)}${p.startMs === null ? "" : `, starting ${clockText(p.startMs)} in`}${resultText(p) ? `, ${resultText(p)}` : ""}. ${explain(p)}`,
      ...(p.note ? [p.note] : []),
      ...(p.command ? ["```sh", p.command, "```"] : []),
      ...(p.children.length ? outline(p.children, { largest: true }).slice(0, 40) : []),
      ...(logs[id] ? ["```", logs[id], "```"] : []),
    ];
  });
  return [
    ...head,
    ...body,
    "",
    `Full log of a part: checks show ${run.id} ${picked[0]} --log`,
  ].join("\n");
}
