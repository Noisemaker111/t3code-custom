// oxlint-disable t3code/no-wall-clock-in-tests, t3code/no-real-time-wait-in-tests, t3code/no-global-process-runtime, effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- the real `gh` through the real gateway, with a GitHub made here.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { startBoxGateway } from "../instabox/BoxGateway.ts";
import { answerLinked, GITHUB_LINK_ROUTE, type LinkAnswer, linkedReads } from "./GitHubLink.ts";
import { type GitHubRead, GitHubWatcher } from "./GitHubWatcher.ts";
import { writeHostGh } from "./hostGh.ts";

const REPO = "/repos/me/thing";
const SHA = "a".repeat(40);

/** GitHub with one run and one pull request, which end together when `end` is called. */
async function makeGitHub() {
  const asked: Array<{ path: string; status: number; authorization: string; query: string }> = [];
  let state = "in_progress";
  let down = false;
  const conclusion = () => (state === "completed" ? "success" : null);
  const time = "2026-12-28T03:00:00Z";
  const job = () => ({
    id: 7,
    run_id: 5,
    name: "build",
    status: state,
    conclusion: conclusion(),
    started_at: time,
    completed_at: conclusion() && "2026-12-28T03:01:00Z",
    html_url: "https://github.com/me/thing/actions/runs/5/job/7",
    steps: [],
  });
  const answers: Record<string, () => unknown> = {
    [`${REPO}/actions/runs/5`]: () => ({
      id: 5,
      name: "checks",
      display_title: "a change",
      head_branch: "work",
      head_sha: SHA,
      event: "push",
      status: state,
      conclusion: conclusion(),
      workflow_id: 3,
      run_attempt: 1,
      created_at: time,
      run_started_at: time,
      updated_at: time,
      html_url: "https://github.com/me/thing/actions/runs/5",
      jobs_url: `https://api.github.com${REPO}/actions/runs/5/jobs`,
      repository: { name: "thing", owner: { login: "me" } },
    }),
    [`${REPO}/actions/runs/5/jobs`]: () => ({ total_count: 1, jobs: [job()] }),
    [`${REPO}/actions/runs/5/artifacts`]: () => ({ total_count: 0, artifacts: [] }),
    [`${REPO}/actions/workflows/3`]: () => ({ id: 3, name: "checks", state: "active" }),
    [`${REPO}/check-runs/7/annotations`]: () => [],
    [`${REPO}/actions/jobs/7/logs`]: () => "not a redirect here",
    [`${REPO}/pulls`]: () => [{ number: 9 }],
    [`${REPO}/pulls/9`]: () => ({ number: 9, head: { sha: SHA } }),
    [`${REPO}/commits/${SHA}/check-runs`]: () => ({ check_runs: [{ id: 7, status: state }] }),
    [`${REPO}/commits/${SHA}/status`]: () => ({ statuses: [] }),
  };
  const graphql = (query: string) => {
    if (/__type\(/.test(query)) {
      const type = (...names: Array<string>) => ({ fields: names.map((name) => ({ name })) });
      return /WorkflowRun/.test(query)
        ? { WorkflowRun: type("event") }
        : {
            PullRequest: type("number", "statusCheckRollup"),
            StatusCheckRollupContextConnection: type("nodes"),
          };
    }
    const check = {
      __typename: "CheckRun",
      name: "build",
      status: state.toUpperCase(),
      conclusion: conclusion()?.toUpperCase() ?? "",
      startedAt: time,
      completedAt: time,
      detailsUrl: "https://github.com/me/thing/actions/runs/5/job/7",
      isRequired: true,
      checkSuite: { workflowRun: { event: "push", workflow: { name: "checks" } } },
    };
    const contexts = { nodes: [check], pageInfo: { hasNextPage: false, endCursor: "x" } };
    const rollup = { nodes: [{ commit: { oid: SHA, statusCheckRollup: { contexts } } }] };
    const pull = { id: "PR_9", number: 9, headRefName: "work", statusCheckRollup: rollup };
    return /query PullRequestStatusChecks/.test(query)
      ? { node: pull }
      : { repository: { pullRequest: pull } };
  };
  const server = NodeHttp.createServer((request, response) => {
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      const path = request.url!.split("?")[0]!;
      const say = (status: number, value: unknown, headers = {}) => {
        const { authorization = "" } = request.headers;
        const query = /query (\w+)/.exec(body)?.[1] ?? "";
        asked.push({ path, status, authorization, query });
        response.writeHead(status, { "content-type": "application/json", ...headers });
        response.end(status === 304 ? undefined : JSON.stringify(value));
      };
      if (down) return say(503, { message: "down" });
      if (path === "/graphql") return say(200, { data: graphql(JSON.parse(body).query) });
      const answer = answers[path];
      if (answer === undefined) return say(404, { message: "Not Found" });
      const etag = `"${Buffer.from(JSON.stringify(answer())).toString("base64url").slice(0, 900)}"`;
      return say(request.headers["if-none-match"] === etag ? 304 : 200, answer(), { etag });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as NodeNet.AddressInfo;
  return {
    asked,
    end: () => (state = "completed"),
    fail: () => (down = true),
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    /** The two ways requests leave a machine, both led here. */
    fetch: ((url: string, init: RequestInit) =>
      fetch(
        url.replace("https://api.github.com", `http://127.0.0.1:${port}`),
        init,
      )) as typeof fetch,
    send: ((to: NodeHttps.RequestOptions, answered: (answer: NodeHttp.IncomingMessage) => void) =>
      NodeHttp.request(
        { ...to, host: "127.0.0.1", port },
        answered,
      )) as unknown as typeof NodeHttps.request,
  };
}

const temporary = (t: NodeTest.TestContext) => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "gh-gateway-"));
  t.after(() => NodeFS.rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
};

/** A machine whose agents find T3's `gh`. */
async function makeMachine(
  t: NodeTest.TestContext,
  github: Awaited<ReturnType<typeof makeGitHub>>,
  watched: GitHubRead,
) {
  const home = temporary(t);
  const gateway = await startBoxGateway({
    stateDir: NodePath.join(home, "gateway"),
    home,
    hubPort: 1,
    windows: process.platform === "win32",
    path: process.env["PATH"] ?? "",
    watched,
    send: github.send,
  });
  t.after(() => gateway.close());
  const folder = NodePath.join(home, "programs");
  // In a thread's box the first `gh` is already T3's.
  const path = (process.env["PATH"] ?? "")
    .split(NodePath.delimiter)
    .filter((entry) => !entry.includes(".t3box"))
    .join(NodePath.delimiter);
  const wrote = writeHostGh({
    folder,
    path,
    through: gateway,
    windows: process.platform === "win32",
  });
  NodeAssert.ok(wrote, "this test needs the real gh");
  return (words: string, powershell = false) =>
    new Promise<{ code: number | null; text: string; ms: number }>((resolve) => {
      const began = Date.now();
      const env = {
        ...process.env,
        T3CODE_THREAD_ID: "",
        GH_TOKEN: "the-chat's-own",
        GH_CONFIG_DIR: home,
        HOME: home,
      };
      const shell = process.platform === "win32" ? "C:\\Program Files\\Git\\bin\\bash.exe" : "sh";
      const program = NodePath.join(folder, "gh").replaceAll("\\", "/");
      const command = `${words} -R me/thing`;
      const child = powershell
        ? NodeChildProcess.spawn(
            "powershell.exe",
            ["-NoProfile", "-Command", `& '${program}.cmd' ${command}; exit $LASTEXITCODE`],
            { env },
          )
        : NodeChildProcess.spawn(shell, ["-c", `'${program}' ${command}`], { env });
      let text = "";
      for (const out of [child.stdout, child.stderr])
        out.on("data", (part) => (text += String(part)));
      child.on("close", (code) => resolve({ code, text, ms: Date.now() - began }));
    });
}

NodeTest.test("ten chats waiting on one run and its pull request cost what one does", async (t) => {
  const github = await makeGitHub();
  t.after(() => github.close());
  const watcher = new GitHubWatcher(async () => "the-app's", github.fetch);
  const gh = await makeMachine(t, github, watcher.read);
  const waits = Array.from({ length: 5 }, (_, chat) => {
    const powershell = process.platform === "win32" && chat % 2 === 1;
    return [
      gh("run watch 5 --exit-status --interval 60", powershell),
      gh("pr checks 9 --watch", powershell),
    ];
  }).flat();
  await new Promise((resolve) => setTimeout(resolve, 10_000));
  const ended = Date.now();
  github.end();
  for (const done of await Promise.all(waits)) {
    NodeAssert.equal(done.code, 0, done.text);
    NodeAssert.match(done.text, /build/);
  }
  const woken = Date.now() - ended;
  NodeAssert.ok(woken < 20_000, `woken after ${woken} ms`);

  const counted = github.asked.filter(({ status }) => status !== 304);
  const byApp = counted.filter(({ authorization }) => authorization === "Bearer the-app's");
  const byChat = counted.filter(({ authorization }) => authorization !== "Bearer the-app's");
  t.diagnostic(
    `woken after ${woken} ms; counted: ${byApp.length} by the App, ${byChat.length} by the chats; free: ${github.asked.length - counted.length}`,
  );
  // Each thing once while it ran and once when it ended.
  NodeAssert.ok(byApp.length <= 16, JSON.stringify(byApp, null, 1));
  NodeAssert.ok(byChat.every(({ path }) => path === "/graphql"));
  NodeAssert.ok(byChat.length <= 7, JSON.stringify(byChat));

  // A chat's own change shows at once, not when the kept answer is old.
  NodeAssert.match((await gh("run view 5")).text, /✓|completed|build/);
  const before = github.asked.length;
  await gh("api -X POST repos/me/thing/actions/runs/5/rerun --silent; true #");
  await gh("run view 5");
  const again = github.asked.slice(before).map(({ path }) => path);
  NodeAssert.ok(again.includes(`${REPO}/actions/runs/5`), JSON.stringify(again));

  github.fail();
  await new Promise((resolve) => setTimeout(resolve, 8_100));
  const refused = await gh("run view 5");
  NodeAssert.notEqual(refused.code, 0);
  NodeAssert.match(refused.text, /watcher cannot answer: GitHub answered 503/);
});

NodeTest.test("a linked machine's gh is answered by the server's watcher", async (t) => {
  const github = await makeGitHub();
  t.after(() => github.close());
  const watcher = new GitHubWatcher(async () => "the-app's", github.fetch);
  // The machine: T3's two routes, as GitHubLinkHttp.ts serves them.
  const link = linkedReads();
  const machine = NodeHttp.createServer((request, response) => {
    NodeAssert.equal(request.url, GITHUB_LINK_ROUTE);
    NodeAssert.equal(request.headers.authorization, "Bearer link");
    if (request.method === "GET") {
      response.writeHead(200);
      response.flushHeaders();
      request.on(
        "close",
        link.connect((text) => void response.write(text)),
      );
      return;
    }
    let body = "";
    request.on("data", (part) => (body += String(part)));
    request.on("end", () => {
      link.answer(JSON.parse(body) as LinkAnswer);
      response.writeHead(204).end();
    });
  });
  await new Promise<void>((resolve) => machine.listen(0, "127.0.0.1", resolve));
  const stop = new AbortController();
  t.after(() => {
    stop.abort();
    machine.close();
    machine.closeAllConnections();
  });
  const gh = await makeMachine(t, github, link.read);
  // Asked before the server is connected, so it waits for it.
  const viewed = gh("run view 5");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const url = `http://127.0.0.1:${(machine.address() as NodeNet.AddressInfo).port}`;
  answerLinked({ url, token: "link" }, watcher.read, stop.signal).catch(() => {});
  const done = await viewed;
  NodeAssert.equal(done.code, 0, done.text);
  NodeAssert.match(done.text, /work checks · 5/);
  const rest = github.asked.filter(({ path }) => path !== "/graphql");
  NodeAssert.ok(rest.every(({ authorization }) => authorization === "Bearer the-app's"));
});

NodeTest.test(
  "a machine whose gateway did not start says so instead of asking GitHub",
  async (t) => {
    const folder = temporary(t);
    const windows = process.platform === "win32";
    const real = NodePath.join(folder, windows ? "gh.exe" : "gh");
    NodeFS.writeFileSync(real, "#!/bin/sh\necho asked GitHub\n", { mode: 0o700 });
    const programs = NodePath.join(folder, "programs");
    writeHostGh({
      folder: programs,
      path: folder,
      through: "T3's watcher cannot answer: why",
      windows,
    });
    const shell = windows ? "C:\\Program Files\\Git\\bin\\bash.exe" : "sh";
    const run = (words: string) =>
      NodeChildProcess.spawnSync(
        shell,
        ["-c", `'${NodePath.join(programs, "gh").replaceAll("\\", "/")}' ${words}`],
        { encoding: "utf8" },
      );
    const watch = run("run watch 5");
    NodeAssert.equal(watch.status, 1);
    NodeAssert.match(watch.stderr, /T3's watcher cannot answer: why/);
    if (!windows) NodeAssert.match(run("pr create").stdout, /asked GitHub/);
  },
);

NodeTest.test(
  "gh run watch returns immediately via async watch when T3CODE_THREAD_ID is set",
  { skip: process.platform === "win32" },
  async (t) => {
    const github = await makeGitHub();
    t.after(() => github.close());
    const watcher = new GitHubWatcher(async () => "the-app's", github.fetch);
    const home = temporary(t);
    const gateway = await startBoxGateway({
      stateDir: NodePath.join(home, "gateway"),
      home,
      hubPort: 1,
      watched: watcher.read,
      send: github.send,
    });
    t.after(() => gateway.close());
    const received: Array<unknown> = [];
    gateway.onWatch(async (req) => {
      received.push(req);
      if (req.kind === "run" && req.runId === "5") {
        return { status: 202, body: "T3 is watching run 5 asynchronously.\n" };
      }
      if (req.kind === "run" && req.runId === "6") {
        return { status: 201, body: "run 6 ended: failure\n" };
      }
      return { status: 202, body: "T3 is watching workflow.\n" };
    });
    const folder = NodePath.join(home, "programs");
    const fakeGh = NodePath.join(home, "fake-bin");
    NodeFS.mkdirSync(fakeGh, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fakeGh, "gh"), '#!/bin/sh\necho real-gh "$@"\n', {
      mode: 0o700,
    });
    writeHostGh({ folder, path: fakeGh, through: gateway, windows: false });
    const env = { ...process.env, T3CODE_THREAD_ID: "thread-42", HOME: home };
    const run = (words: string) =>
      new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = NodeChildProcess.spawn(
          "sh",
          ["-c", `'${NodePath.join(folder, "gh")}' ${words}`],
          { env },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (part) => (stdout += String(part)));
        child.stderr.on("data", (part) => (stderr += String(part)));
        child.on("close", (status) => resolve({ status, stdout, stderr }));
      });

    const watching = await run("run watch 5 -R me/thing");
    NodeAssert.equal(watching.status, 0, watching.stderr);
    NodeAssert.match(watching.stdout, /watching run 5 asynchronously/);

    const failed = await run("run watch 6 --exit-status -R me/thing");
    NodeAssert.equal(failed.status, 1);
    NodeAssert.match(failed.stdout, /run 6 ended: failure/);

    const wf = await run("workflow run atm10.yml -r main -R me/thing");
    NodeAssert.equal(wf.status, 0, wf.stderr);
    NodeAssert.match(wf.stdout, /real-gh workflow run atm10\.yml/);
    NodeAssert.match(wf.stderr, /T3 is watching workflow atm10\.yml/);

    NodeAssert.deepEqual(received, [
      { kind: "run", threadId: "thread-42", repository: "me/thing", runId: "5" },
      { kind: "run", threadId: "thread-42", repository: "me/thing", runId: "6" },
      {
        kind: "workflow",
        threadId: "thread-42",
        repository: "me/thing",
        workflow: "atm10.yml",
        ref: "main",
      },
    ]);
  },
);
