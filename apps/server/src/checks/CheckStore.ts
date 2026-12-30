// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch -- `node scripts/checks.ts` runs this file with no packages installed.
// Every check run GitHub knows of, kept for good: GitHub drops a run's log after 90 days. Written by
// T3's server and by `checks collect`, which may run at the same time.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";

import {
  findPart,
  flatParts,
  readRun,
  type CheckDetail,
  type CheckPart,
  type CheckRun,
  type CheckSummary,
  type JobInput,
  type RunState,
} from "../../../../packages/shared/src/checkRuns.ts";
import type { GitHubWatcher } from "../github/GitHubWatcher.ts";

const DAY = 86_400_000;
const LOG_DAYS = 90;
/** The App's requests serve every waiting chat first; this stops while half are left. */
const LEAVE_SHARE = 0.5;
const AT_ONCE = 8;
/** GitHub touches old runs long after they end, so a longer time than this is not a real one. */
const BELIEVABLE_MS = 6 * 3_600_000;

export interface RunQuery {
  readonly repo?: string | undefined;
  readonly check?: string | undefined;
  readonly text?: string | undefined;
  readonly state?: string | undefined;
  readonly sinceMs?: number | undefined;
  readonly longest?: boolean | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

type Row = Record<string, NodeSqlite.SQLOutputValue>;

const toRun = (r: Row): CheckRun => ({
  id: String(r["id"]),
  repo: String(r["repo"]),
  check: String(r["name"]),
  title: String(r["title"]),
  event: String(r["event"]),
  branch: String(r["branch"]),
  commit: String(r["commit_sha"]),
  url: String(r["url"]),
  state: String(r["state"]) as RunState,
  startedAt: Number(r["started_at"]),
  ms: Number(r["ms"]),
  detail: String(r["detail"]) as CheckRun["detail"],
});

export interface Score {
  readonly repo: string;
  /** What was scored, such as `ARK server`. */
  readonly name: string;
  readonly matched: number;
  readonly total: number;
  /** False when the run scored only some of the recordings. */
  readonly whole: boolean;
  readonly run: string;
  readonly branch: string;
  readonly at: number;
}

const scoresIn = (run: CheckDetail): Score[] =>
  flatParts(run.parts).flatMap((p) => {
    // Nothing matching means the product did not start there, which is no score.
    if (p.kind !== "score" || !p.passed) return [];
    return [
      {
        repo: run.repo,
        name: p.name.replace(
          /^(?:passed|did not pass) in [\d.]+ s: | *\[filtered.*?\]| score$/g,
          "",
        ),
        matched: p.passed,
        total: p.passed + (p.failed ?? 0),
        whole: !/\[filtered|not the score/.test(`${p.name} ${p.note ?? ""}`),
        run: run.id,
        branch: run.branch,
        at: run.startedAt,
      },
    ];
  });

export class CheckStore {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(file: string) {
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    this.db = new NodeSqlite.DatabaseSync(file);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA auto_vacuum = INCREMENTAL;
      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY, repo TEXT NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL,
        event TEXT NOT NULL, branch TEXT NOT NULL, commit_sha TEXT NOT NULL, url TEXT NOT NULL,
        state TEXT NOT NULL, started_at INTEGER NOT NULL, ms INTEGER NOT NULL,
        detail TEXT NOT NULL, parts BLOB);
      CREATE INDEX IF NOT EXISTS runs_newest ON runs (started_at DESC);
      CREATE INDEX IF NOT EXISTS runs_longest ON runs (ms DESC);
      CREATE INDEX IF NOT EXISTS runs_check ON runs (repo, name, started_at DESC);
      CREATE TABLE IF NOT EXISTS logs (
        run TEXT NOT NULL, job INTEGER NOT NULL, text BLOB NOT NULL, PRIMARY KEY (run, job));
      CREATE TABLE IF NOT EXISTS scores (
        run TEXT NOT NULL, repo TEXT NOT NULL, name TEXT NOT NULL, whole INTEGER NOT NULL,
        at INTEGER NOT NULL, score TEXT NOT NULL, PRIMARY KEY (run, name, whole));
      CREATE TABLE IF NOT EXISTS marks (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
  }

  close(): void {
    this.db.close();
  }

  mark(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM marks WHERE key = ?").get(key);
    return row ? String(row["value"]) : null;
  }

  setMark(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO marks (key, value) VALUES (?, ?)").run(key, value);
  }

  /** Adds new runs and settles the ones that were still going. True when any was new or changed. */
  putRuns(runs: ReadonlyArray<CheckRun>): boolean {
    const put = this.db.prepare(`
      INSERT INTO runs (id, repo, name, title, event, branch, commit_sha, url, state, started_at, ms, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET state = excluded.state, started_at = excluded.started_at,
        ms = excluded.ms, title = excluded.title, detail = excluded.detail
      WHERE runs.state <> excluded.state OR runs.started_at < excluded.started_at`);
    let changed = false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of runs) {
        const done = put.run(
          r.id,
          r.repo,
          r.check,
          r.title,
          r.event,
          r.branch,
          r.commit,
          r.url,
          r.state,
          r.startedAt,
          r.ms,
          r.detail,
        );
        changed ||= Number(done.changes) > 0;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return changed;
  }

  putDetail(
    id: string,
    detail: CheckRun["detail"],
    parts: ReadonlyArray<CheckPart>,
    logs: ReadonlyArray<string | null>,
    /** When its first job began and how long until its last one ended. */
    clock: { startedAt: number; ms: number } | null,
  ): void {
    const put = this.db.prepare("INSERT OR REPLACE INTO logs (run, job, text) VALUES (?, ?, ?)");
    for (const [job, text] of logs.entries()) if (text) put.run(id, job, NodeZlib.gzipSync(text));
    this.db
      .prepare(
        "UPDATE runs SET detail = ?, parts = ?, started_at = coalesce(?, started_at), ms = ? WHERE id = ?",
      )
      .run(
        detail,
        parts.length ? NodeZlib.gzipSync(JSON.stringify(parts)) : null,
        clock?.startedAt ?? null,
        clock?.ms ?? 0,
        id,
      );
    this.putScores(id);
  }

  private putScores(id: string): void {
    const run = this.find(id);
    if (!run) return;
    const put = this.db.prepare(
      "INSERT OR REPLACE INTO scores (run, repo, name, whole, at, score) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const s of scoresIn(run))
      put.run(s.run, s.repo, s.name, s.whole ? 1 : 0, s.at, JSON.stringify(s));
  }

  /** The newest score of each thing scored, of all its recordings when any run did that. */
  scores(): Score[] {
    // Runs read before scores were kept.
    if (this.mark("scores-kept") === null) {
      const old = this.db
        .prepare("SELECT id FROM runs WHERE parts IS NOT NULL AND started_at > ?")
        .all(Date.now() - 14 * DAY);
      for (const r of old) this.putScores(String(r["id"]));
      this.setMark("scores-kept", String(Date.now()));
    }
    return (
      this.db
        .prepare(
          `SELECT score FROM (SELECT score, repo, name,
            row_number() OVER (PARTITION BY repo, name ORDER BY whole DESC, at DESC) AS place
          FROM scores) WHERE place = 1 ORDER BY repo, name`,
        )
        .all()
        .map((r) => JSON.parse(String(r["score"])) as Score)
        // A trial prints the same scorer's line behind words of its own.
        .filter(
          (s, _, all) =>
            !all.some((o) => o.repo === s.repo && o.name !== s.name && s.name.endsWith(o.name)),
        )
    );
  }

  waiting(limit: number): CheckRun[] {
    return this.db
      .prepare(
        "SELECT * FROM runs WHERE detail = 'waiting' AND state <> 'running' ORDER BY started_at DESC LIMIT ?",
      )
      .all(limit)
      .map(toRun);
  }

  list(q: RunQuery): { total: number; runs: CheckRun[] } {
    const where: string[] = [];
    const args: Array<string | number> = [];
    const add = (sql: string, value: string | number | undefined) => {
      if (value === undefined || value === "") return;
      where.push(sql);
      args.push(value);
    };
    add("repo = ?", q.repo);
    add("name = ?", q.check);
    add("state = ?", q.state);
    add("started_at >= ?", q.sinceMs);
    add(
      "instr(lower(id || ' ' || name || ' ' || title || ' ' || branch || ' ' || commit_sha), ?) > 0",
      q.text?.toLowerCase(),
    );
    const filter = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = this.db.prepare(`SELECT count(*) AS n FROM runs ${filter}`).get(...args);
    const runs = this.db
      .prepare(
        `SELECT * FROM runs ${filter} ORDER BY ${q.longest ? "ms DESC" : "started_at DESC"} LIMIT ? OFFSET ?`,
      )
      .all(...args, q.limit ?? 200, q.offset ?? 0)
      .map(toRun);
    return { total: Number(total?.["n"] ?? 0), runs };
  }

  /** Each check with its usual and longest time, the most time first. */
  checks(sinceMs: number): CheckSummary[] {
    return this.db
      .prepare(
        `SELECT repo, name, count(*) AS runs, sum(state = 'fail') AS failed, max(ms) AS longest,
          sum(ms) AS total, max(started_at) AS last,
          max(CASE WHEN place = (n + 1) / 2 THEN ms END) AS median
        FROM (SELECT repo, name, state, ms, started_at,
                row_number() OVER (PARTITION BY repo, name ORDER BY ms) AS place,
                count(*) OVER (PARTITION BY repo, name) AS n
              FROM runs WHERE started_at >= ? AND state IN ('pass', 'fail') AND ms > 0)
        GROUP BY repo, name ORDER BY total DESC`,
      )
      .all(sinceMs)
      .map((r) => ({
        repo: String(r["repo"]),
        check: String(r["name"]),
        runs: Number(r["runs"]),
        failed: Number(r["failed"]),
        medianMs: Number(r["median"]),
        longestMs: Number(r["longest"]),
        totalMs: Number(r["total"]),
        lastAt: Number(r["last"]),
      }));
  }

  find(id: string): CheckDetail | null {
    // The number alone is enough: GitHub never gives two runs the same one.
    const row = id.includes("/")
      ? this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id)
      : this.db.prepare("SELECT * FROM runs WHERE id LIKE '%/' || ?").get(id);
    if (!row) return null;
    const parts = row["parts"];
    return {
      ...toRun(row),
      parts:
        parts instanceof Uint8Array
          ? (JSON.parse(NodeZlib.gunzipSync(parts).toString("utf8")) as CheckPart[])
          : [],
    };
  }

  /** The log lines of one part, or of the whole run, without the time on every line. */
  log(run: CheckDetail, partId?: string): string | null {
    const read = (job: number): string[] | null => {
      const row = this.db
        .prepare("SELECT text FROM logs WHERE run = ? AND job = ?")
        .get(run.id, job);
      const text = row?.["text"];
      return text instanceof Uint8Array
        ? NodeZlib.gunzipSync(text).toString("utf8").split("\n")
        : null;
    };
    const clean = (lines: string[]) =>
      lines
        .map((l) =>
          l
            .replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "")
            .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
            .trimEnd(),
        )
        .join("\n");
    if (partId) {
      const p = findPart(run.parts, partId);
      // A job has no lines of its own; its first step says which log is its.
      const at = p?.log ?? p?.children.find((c) => c.log)?.log;
      if (!p || !at) return null;
      const lines = read(at[0]);
      return lines && clean(p.log ? lines.slice(at[1], at[2] + 1) : lines);
    }
    const rows = this.db.prepare("SELECT job FROM logs WHERE run = ? ORDER BY job").all(run.id);
    return rows.length ? rows.map((r) => clean(read(Number(r["job"])) ?? [])).join("\n") : null;
  }

  size(): { runs: number; waiting: number } {
    const row = this.db
      .prepare(
        "SELECT count(*) AS runs, sum(detail = 'waiting' AND state <> 'running') AS waiting FROM runs",
      )
      .get();
    return { runs: Number(row?.["runs"] ?? 0), waiting: Number(row?.["waiting"] ?? 0) };
  }

  /** Drops raw log blobs older than `maxAgeDays` (and orphan logs) while keeping runs, parts and scores. */
  pruneLogs(now = Date.now(), maxAgeDays = LOG_DAYS): { deleted: number } {
    const cutoff = now - maxAgeDays * DAY;
    this.db.exec("BEGIN IMMEDIATE");
    let deleted = 0;
    try {
      const removed = this.db
        .prepare(
          `DELETE FROM logs WHERE run IN (SELECT id FROM runs WHERE started_at < ?)
            OR run NOT IN (SELECT id FROM runs)`,
        )
        .run(cutoff);
      deleted = Number(removed.changes);
      this.db
        .prepare(
          `UPDATE runs SET detail = CASE WHEN parts IS NOT NULL THEN 'steps' ELSE 'none' END
            WHERE started_at < ? AND detail = 'log'`,
        )
        .run(cutoff);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.db.exec("PRAGMA incremental_vacuum(256)");
    this.setMark("logs-pruned-at", String(now));
    return { deleted };
  }
}

const stateOf = (status: string, conclusion: string | null): RunState => {
  if (status !== "completed") return "running";
  if (conclusion === "success" || conclusion === "neutral") return "pass";
  if (conclusion === "skipped") return "skipped";
  return conclusion === "cancelled" ? "cancelled" : "fail";
};

interface ApiRun {
  id: number;
  name: string | null;
  display_title: string;
  event: string;
  head_branch: string | null;
  head_sha: string;
  html_url: string;
  status: string;
  conclusion: string | null;
  run_started_at: string | null;
  created_at: string;
  updated_at: string;
}
interface ApiStep {
  name: string;
  status: string;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
}
interface ApiJob extends ApiStep {
  id: number;
  steps?: ApiStep[];
}

const json = async <T>(gh: GitHubWatcher, path: string): Promise<T> => {
  const answer = await gh.read(`/${path}`);
  if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status} for ${path}`);
  return JSON.parse(String(answer.body)) as T;
};

/** A job's log, which GitHub keeps elsewhere and gives the address of. Null once it is gone. */
async function readLog(gh: GitHubWatcher, path: string): Promise<string | null> {
  const answer = await gh.read(`/${path}`);
  if (answer.status === 404 || answer.status === 410) return null;
  const at = answer.headers["location"];
  if (answer.status !== 302 || !at) throw new Error(`GitHub answered ${answer.status} for ${path}`);
  const log = await fetch(at, { signal: AbortSignal.timeout(60_000) });
  if (!log.ok) throw new Error(`GitHub's log store answered ${log.status} for ${path}`);
  return log.text();
}

async function eachOf<T>(items: ReadonlyArray<T>, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(AT_ONCE, items.length) }, async () => {
      while (next < items.length) await work(items[next++]!);
    }),
  );
}

const toCheckRun = (repo: string, r: ApiRun): CheckRun => {
  const startedAt = Date.parse(r.run_started_at ?? r.created_at);
  const state = stateOf(r.status, r.conclusion);
  const tookMs = Date.parse(r.updated_at) - startedAt;
  return {
    id: `${repo}/${r.id}`,
    repo,
    check: r.name ?? "unnamed",
    title: r.display_title,
    event: r.event,
    branch: r.head_branch ?? "",
    commit: r.head_sha,
    url: r.html_url,
    state,
    startedAt,
    ms: state === "running" || tookMs > BELIEVABLE_MS ? 0 : Math.max(0, tookMs),
    detail: state === "skipped" ? "none" : "waiting",
  };
};

async function readDetail(
  gh: GitHubWatcher,
  owner: string,
  store: CheckStore,
  run: CheckRun,
): Promise<void> {
  const base = `repos/${owner}/${run.repo}/actions`;
  const answer = await gh.read(`/${base}/runs/${run.id.split("/")[1]}/jobs?per_page=100`);
  if (answer.status === 404) return store.putDetail(run.id, "none", [], [], null);
  if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status} for ${run.id}`);
  const { jobs } = JSON.parse(String(answer.body)) as { jobs: ApiJob[] };
  const ran = jobs.filter((j) => j.conclusion !== "skipped" && j.started_at && j.completed_at);
  const old = run.startedAt < Date.now() - LOG_DAYS * DAY;
  const inputs = await Promise.all(
    ran.map(async (job): Promise<JobInput> => {
      const log =
        old || !job.steps?.length ? null : await readLog(gh, `${base}/jobs/${job.id}/logs`);
      const at = (text: string | null) => Date.parse(text ?? job.started_at!);
      return {
        name: job.name,
        state: stateOf(job.status, job.conclusion),
        startedAt: at(job.started_at),
        endedAt: at(job.completed_at),
        steps: (job.steps ?? []).map((s) => ({
          name: s.name,
          state: stateOf(s.status, s.conclusion),
          startedAt: at(s.started_at),
          endedAt: at(s.completed_at),
        })),
        log,
      };
    }),
  );
  const logs = inputs.map((j) => j.log);
  const startedAt = Math.min(...inputs.map((j) => j.startedAt));
  store.putDetail(
    run.id,
    logs.some(Boolean) ? "log" : inputs.length ? "steps" : "none",
    readRun(inputs, startedAt),
    logs,
    inputs.length ? { startedAt, ms: Math.max(...inputs.map((j) => j.endedAt)) - startedAt } : null,
  );
}

export interface Collected {
  readonly repos: number;
  readonly read: number;
  readonly left: number;
  readonly waiting: number;
  readonly problems: ReadonlyArray<string>;
}

/** Brings in runs since the last time, then reads up to `max` of the ones not read yet. */
export async function collect(
  store: CheckStore,
  gh: GitHubWatcher,
  { max = 300 }: { max?: number } = {},
): Promise<Collected> {
  const began = Date.now();
  const problems: string[] = [];
  const since = Number(store.mark("collected-at") ?? 0);
  const repos: Array<{ name: string; owner: string; pushedAt: number }> = [];
  for (let page = 1; ; page += 1) {
    const { repositories: batch } = await json<{
      repositories: Array<{ name: string; pushed_at: string; owner: { login: string } }>;
    }>(gh, `installation/repositories?per_page=100&page=${page}`);
    repos.push(
      ...batch.map((r) => ({
        name: r.name,
        owner: r.owner.login,
        pushedAt: Date.parse(r.pushed_at),
      })),
    );
    if (batch.length < 100) break;
  }
  const owner = repos[0]?.owner ?? "";
  store.setMark("owner", owner);
  // A queue or a timer can run long after the last push.
  const due = repos.filter((r) => !store.mark(`listed:${r.name}`) || r.pushedAt > since - 3 * DAY);
  await eachOf(due, async ({ name }) => {
    try {
      const all = store.mark(`listed:${name}`) !== null;
      for (let page = 1; page <= 30; page += 1) {
        const { workflow_runs: found } = await json<{ workflow_runs: ApiRun[] }>(
          gh,
          `repos/${owner}/${name}/actions/runs?per_page=100&page=${page}`,
        );
        const changed = store.putRuns(found.map((r) => toCheckRun(name, r)));
        if (found.length < 100 || (all && !changed)) break;
      }
      store.setMark(`listed:${name}`, String(began));
    } catch (error) {
      problems.push(`${name}: ${(error as Error).message}`);
    }
  });
  const left = () => (gh.limit ? gh.limit.limit - gh.limit.used : Infinity);
  let read = 0;
  await eachOf(store.waiting(max), async (run) => {
    if (left() < LEAVE_SHARE * (gh.limit?.limit ?? 0)) return;
    try {
      await readDetail(gh, owner, store, run);
      read += 1;
    } catch (error) {
      problems.push(`${run.id}: ${(error as Error).message}`);
    }
  });
  const lastPruned = Number(store.mark("logs-pruned-at") ?? 0);
  if (began - lastPruned >= DAY) store.pruneLogs(began);
  if (!problems.length) store.setMark("collected-at", String(began));
  store.setMark("last", JSON.stringify({ at: began, problems: problems.slice(0, 5) }));
  return { repos: due.length, read, left: left(), waiting: store.size().waiting, problems };
}

/** Reads one run now, for whoever opened it before the collector got there. */
export async function readNow(store: CheckStore, gh: GitHubWatcher, run: CheckRun): Promise<void> {
  const owner = store.mark("owner");
  if (owner) await readDetail(gh, owner, store, run);
}

interface Landing {
  at: string;
  repo?: string;
  verdict?: string;
  ms?: number;
  marks?: Array<{ what: string; ms: number }>;
}

const kindOfMark = (what: string): CheckPart["kind"] => {
  if (/fetch|rebase|push|wait|lease/i.test(what)) return "setup";
  if (/build|compile/i.test(what)) return "build";
  if (/score|replay/i.test(what)) return "score";
  return /scan|note|lint|types/i.test(what) ? "lint" : "test";
};

/** Past landings of the old gate: one JSON line each, with its own timed parts. */
export function importLandings(store: CheckStore, text: string): number {
  const seen = new Map<string, number>();
  let added = 0;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    const landing = JSON.parse(raw) as Landing;
    if (!landing.repo || !landing.ms) continue;
    const startedAt = Date.parse(landing.at) - landing.ms;
    const key = `${landing.repo}/door-${startedAt}`;
    const nth = seen.get(key) ?? 0;
    seen.set(key, nth + 1);
    const id = nth ? `${key}-${nth}` : key;
    const verdict = landing.verdict ?? "";
    store.putRuns([
      {
        id,
        repo: landing.repo,
        check: "door (old landing gate)",
        title: verdict.split("\n")[0]!.slice(0, 200) || "landing",
        event: "landing",
        branch: "",
        commit: /\b[0-9a-f]{40}\b/.exec(verdict)?.[0] ?? "",
        url: "",
        state: /^(landed|pass|ok)/i.test(verdict) ? "pass" : "fail",
        startedAt,
        ms: landing.ms,
        detail: "steps",
      },
    ]);
    let at = 0;
    const parts = (landing.marks ?? []).map((m, i): CheckPart => {
      const startMs = at;
      at += m.ms;
      return {
        id: String(i + 1),
        name: m.what,
        kind: kindOfMark(m.what),
        state: "pass",
        startMs,
        ms: m.ms,
        children: [],
      };
    });
    store.putDetail(id, "steps", parts, [], { startedAt, ms: landing.ms });
    added += 1;
  }
  return added;
}
