// oxlint-disable effecttsgo/global-date -- `node scripts/checks.ts` runs this file with no packages installed.
/**
 * The one place that asks GitHub about runs, checks and pull requests. Every chat's `gh`, the Checks
 * page and its collector read here, so any number of them waiting on one run ask GitHub once. What was
 * read before is asked for again only as "has this changed?", which GitHub does not count.
 */

/** A kept answer this young is given as it is; older, GitHub is asked whether it changed. */
const FRESH_MS = 8_000;
/** An answer nobody has asked for this long is forgotten. */
const UNUSED_MS = 15 * 60_000;
const KEPT_BYTES = 96 * 1024 * 1024;
/** GitHub's schema, which `gh` reads before each command. */
const SCHEMA_MS = 3_600_000;
/** Some of a pull request's fields have no REST answer that changes with them. */
const PULL_MS = 5 * 60_000;

export interface GitHubAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}
/**
 * Reads one path of api.github.com, starting with a slash. `within` is the oldest answer that will do,
 * such as the time since the asker changed something. Fails with a sentence for the chat.
 */
export type GitHubRead = (path: string, accept?: string, within?: number) => Promise<GitHubAnswer>;

interface Kept {
  /** When GitHub was asked for `answer`, and for the one on its way. */
  at: number;
  askedAt: number;
  usedAt: number;
  answer: GitHubAnswer | null;
  asking: Promise<GitHubAnswer> | null;
}

const NAME = "[A-Za-z0-9_.-]+";
const WATCHED = new RegExp(
  `^/(?:repos/${NAME}/${NAME}|repositories/\\d+)/(?:actions/(?:runs|jobs|workflows)|check-runs|check-suites|pulls|commits/[^/]+/(?:check-runs|check-suites|status|statuses))(?:/|$)`,
);
/** True for what the watcher answers: runs, their jobs and logs, checks and pull requests. */
export const isWatched = (method: string, url: string): boolean =>
  method === "GET" && WATCHED.test(url.split("?")[0]!);

const KEEP_HEADERS = ["content-type", "etag", "link", "location"];

export class GitHubWatcher {
  /** Requests GitHub counted and ones it did not, since the start. */
  readonly spent = { counted: 0, free: 0 };
  /** The App's limit as GitHub last gave it. */
  limit: { used: number; limit: number; resetAt: number } | null = null;
  private readonly kept = new Map<string, Kept>();
  private readonly token: () => Promise<string>;
  private readonly send: typeof fetch;

  constructor(token: () => Promise<string>, send: typeof fetch = fetch) {
    this.token = token;
    this.send = send;
  }

  readonly read: GitHubRead = (path, accept = "application/vnd.github+json", within = FRESH_MS) => {
    const key = `${accept} ${path}`;
    const now = Date.now();
    let one = this.kept.get(key);
    if (one === undefined) {
      this.forget(now);
      one = { at: 0, askedAt: 0, usedAt: now, answer: null, asking: null };
      this.kept.set(key, one);
    }
    const entry = one;
    entry.usedAt = now;
    const old = Math.min(FRESH_MS, within);
    if (entry.answer !== null && now - entry.at < old) return Promise.resolve(entry.answer);
    // One on its way counts from when it was asked: the run may have ended since.
    if (entry.asking !== null && now - entry.askedAt < Math.max(old, 1)) return entry.asking;
    entry.askedAt = now;
    const asking = this.ask(path, accept, entry.answer)
      .then((answer) => {
        if (now >= entry.at) Object.assign(entry, { answer, at: now });
        return answer;
      })
      .finally(() => {
        if (entry.asking === asking) entry.asking = null;
      });
    entry.asking = asking;
    return asking;
  };

  private async ask(
    path: string,
    accept: string,
    before: GitHubAnswer | null,
    again = true,
  ): Promise<GitHubAnswer> {
    const etag = before?.headers["etag"];
    const response = await this.send(`https://api.github.com${path}`, {
      headers: {
        authorization: `Bearer ${await this.token()}`,
        accept,
        "user-agent": "t3-github-watcher",
        ...(etag ? { "if-none-match": etag } : {}),
      },
      // A log's address holds a pass of its own, which the App's token must not go with.
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    }).catch((cause: unknown) => {
      if (again) return null;
      throw new Error("GitHub did not answer", { cause });
    });
    // One lost request must not end every chat's wait.
    if (response === null || (response.status >= 500 && again)) {
      return this.ask(path, accept, before, false);
    }
    const number = (name: string) => Number(response.headers.get(`x-ratelimit-${name}`));
    if (response.headers.has("x-ratelimit-used")) {
      this.limit = {
        used: number("used"),
        limit: number("limit"),
        resetAt: number("reset") * 1000,
      };
    }
    if (response.status === 304 && before !== null) {
      this.spent.free += 1;
      return before;
    }
    this.spent.counted += 1;
    const body = Buffer.from(await response.arrayBuffer());
    if (response.status === 429 || (response.status === 403 && /rate limit/i.test(String(body)))) {
      const until = this.limit ? new Date(this.limit.resetAt).toISOString().slice(11, 16) : "";
      throw new Error(
        `GitHub's limit for T3's own App is used up${until && ` until ${until} UTC`}`,
      );
    }
    if (response.status === 401 || response.status >= 500) {
      throw new Error(`GitHub answered ${response.status}`);
    }
    const headers: Record<string, string> = {};
    for (const name of KEEP_HEADERS) {
      const value = response.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    return { status: response.status, headers, body };
  }

  private forget(now: number): void {
    let bytes = 0;
    const newest = [...this.kept].toSorted(([, a], [, b]) => b.usedAt - a.usedAt);
    for (const [key, one] of newest) {
      bytes += one.answer?.body.length ?? 0;
      if (one.asking === null && (bytes > KEPT_BYTES || now - one.usedAt > UNUSED_MS)) {
        this.kept.delete(key);
      }
    }
  }
}

interface Question {
  readonly query?: string;
  readonly variables?: Readonly<Record<string, unknown>>;
}
/** What an answer is about: one pull request with its checks, or all of a repository's without. */
interface Subject {
  readonly repository: string;
  readonly number?: number;
}

/**
 * Changes whenever what it is about does: a pull request with its head's checks, or any pull request
 * of the repository. Free as long as it stays the same.
 */
export async function versionOf(
  read: GitHubRead,
  { repository, number }: Subject,
  within?: number,
): Promise<string> {
  const ask = (path: string) => read(`/repos/${repository}/${path}`, undefined, within);
  const mark = (one: GitHubAnswer) => {
    if (one.status !== 200) throw new Error(`GitHub answered ${one.status} for ${repository}`);
    return one.headers["etag"] ?? String(one.body);
  };
  if (number === undefined) {
    return mark(await ask("pulls?state=all&sort=updated&direction=desc&per_page=1"));
  }
  const pull = await ask(`pulls/${number}`);
  const { head } = JSON.parse(String(pull.body)) as { head?: { sha: string } };
  const checks = await Promise.all(
    ["check-runs", "status"].map((what) => ask(`commits/${head?.sha}/${what}?per_page=100`)),
  );
  return [pull, ...checks].map(mark).join(" ");
}

/**
 * `gh` asks about pull requests in GraphQL, which has no "has this changed?". The same question gets the
 * same answer until what it is about changes in what `read` gives.
 */
export function pullRequestAnswers(read: GitHubRead) {
  const kept = new Map<string, { version: string; at: number; answer: GitHubAnswer }>();
  /** Pull requests by the id that `gh` uses once it knows it. */
  const known = new Map<string, Subject>();
  const inTurn = new Map<string, { readonly at: number; readonly answer: Promise<GitHubAnswer> }>();

  const repositoryOf = ({ owner, repo, name = repo }: Record<string, unknown>) =>
    typeof owner === "string" && typeof name === "string" ? `${owner}/${name}` : undefined;
  const subjectOf = ({ query = "", variables = {} }: Question): Subject | undefined => {
    const name = /^\s*query PullRequest(\w*)/.exec(query)?.[1];
    if (name === undefined) return undefined;
    if (name === "StatusChecks") return known.get(String(variables["id"]));
    const repository = repositoryOf(variables);
    if (repository === undefined) return undefined;
    const number = variables["pr_number"];
    if (typeof number === "number") return { repository, number };
    return query.includes("statusCheckRollup") ? undefined : { repository };
  };
  const learn = ({ variables = {} }: Question, answer: GitHubAnswer) => {
    const repository = repositoryOf(variables);
    if (repository === undefined || answer.status !== 200) return;
    type Found = { id?: string; number?: number };
    const { data } = JSON.parse(String(answer.body)) as {
      data?: { repository?: { pullRequest?: Found; pullRequests?: { nodes?: Array<Found> } } };
    };
    const found = data?.repository;
    for (const pull of [found?.pullRequest, ...(found?.pullRequests?.nodes ?? [])]) {
      if (pull?.id && pull.number) known.set(pull.id, { repository, number: pull.number });
    }
  };

  /** The answer for one GraphQL request, `ask` being the way to GitHub. Null when it is not one of these. */
  return async (
    body: string,
    within: number,
    ask: () => Promise<GitHubAnswer>,
  ): Promise<GitHubAnswer | null> => {
    const question = JSON.parse(body) as Question;
    const schema = /^\s*query PullRequest_fields\d*\s*\{/.test(question.query ?? "");
    const subject = schema ? undefined : subjectOf(question);
    if (!schema && subject === undefined) {
      if (!/^\s*query PullRequest/.test(question.query ?? "")) return null;
      const answer = await ask();
      learn(question, answer);
      return answer;
    }
    const answered = async () => {
      const version = subject === undefined ? "schema" : await versionOf(read, subject, within);
      const before = kept.get(body);
      const lasts = schema ? SCHEMA_MS : PULL_MS;
      if (before?.version === version && Date.now() - before.at < lasts) return before.answer;
      const at = Date.now();
      const answer = await ask();
      if (answer.status !== 200 || String(answer.body).includes('"errors"')) return answer;
      for (const [key, one] of kept) if (at - one.at > SCHEMA_MS) kept.delete(key);
      kept.set(body, { version, at, answer });
      learn(question, answer);
      return answer;
    };
    // Chats that ask the same at once wait for one answer.
    const running = inTurn.get(body);
    if (running !== undefined && Date.now() - running.at < within) return running.answer;
    const turn = { at: Date.now(), answer: answered() };
    inTurn.set(body, turn);
    const done = () => void (inTurn.get(body) === turn && inTurn.delete(body));
    turn.answer.then(done, done);
    return turn.answer;
  };
}
