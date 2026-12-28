/**
 * What an idle thread is told about the pull requests it opened: checks that ended red, a merge
 * conflict, a close, and a merge while its goal is still open. Only what happened since its latest
 * run was requested is news, so the run that tells it also makes it old.
 */
import type { OrchestrationV2ThreadShell, ThreadPullRequestLink } from "@t3tools/contracts";
import { backgroundWorkHoldsCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import type { GitHubRead } from "../github/GitHubWatcher.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";
import { isSnoozed } from "./ProjectionStore.ts";

/** Older events stay untold, so a release does not bring up last week's pull requests. */
const NEWS_LASTS_MS = 6 * 60 * 60 * 1_000;
const MAX_NAMED_CHECKS = 5;
/** A command that reports the checks itself when it ends. */
const WATCHES_CHECKS = /\bgh\s+(?:pr\s+checks|run\s+watch)\b/u;
const RED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure", "cancelled"]);

type NewsThread = Pick<
  OrchestrationV2ThreadShell,
  | "archivedAt"
  | "settledOverride"
  | "handoff"
  | "lineage"
  | "status"
  | "snoozedUntil"
  | "snoozedAt"
  | "latestRunRequestedAt"
  | "latestRunCompletedAt"
  | "latestRunStopRequested"
  | "pendingRuntimeRequest"
  | "pendingGuestMessageCount"
  | "pendingBackgroundTasks"
  | "goal"
>;

/** Ended by itself, waits on nobody, and nothing it started will wake it with the same news. */
function hearsNews(thread: NewsThread, nowMs: number): boolean {
  const tasks = thread.pendingBackgroundTasks ?? [];
  return (
    thread.archivedAt === null &&
    thread.settledOverride !== "settled" &&
    thread.handoff === undefined &&
    // A subagent's parent reads its result; its own thread has nobody to go on for.
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.status === "completed" &&
    thread.latestRunStopRequested !== true &&
    thread.pendingRuntimeRequest === null &&
    !isSnoozed(thread, nowMs) &&
    !backgroundWorkHoldsCompletion(tasks) &&
    !tasks.some((task) => WATCHES_CHECKS.test(task.command ?? task.description ?? ""))
  );
}

export function hasOpenGoal(thread: Pick<NewsThread, "goal">): boolean {
  return thread.goal?.status === "active" || thread.goal?.status === "blocked";
}

function isNews(
  at: string | null | undefined,
  since: DateTime.Utc | null | undefined,
  nowMs: number,
): boolean {
  const atMs = Date.parse(at ?? "");
  return since != null && atMs > DateTime.toEpochMillis(since) && nowMs - atMs < NEWS_LASTS_MS;
}

/** A close the thread has not heard of. During its run it was there, and mostly closed it itself. */
export function closeIsNews(
  thread: NewsThread,
  link: Pick<ThreadPullRequestLink, "source" | "snapshot">,
  nowMs: number,
): boolean {
  return (
    (link.source === "created" || link.source === "agent") &&
    link.snapshot?.state === "closed" &&
    isNews(link.snapshot.closedAt, thread.latestRunCompletedAt, nowMs) &&
    hearsNews(thread, nowMs)
  );
}

/** A cheap first look at the stored link: its last change is recent and not a good one. */
export function mayBeNews(link: ThreadPullRequestLink, nowMs: number): boolean {
  const { snapshot } = link;
  return (
    snapshot !== null &&
    nowMs - Date.parse(snapshot.syncedAt) < NEWS_LASTS_MS &&
    (snapshot.state !== "open" ||
      snapshot.checksState === "failing" ||
      snapshot.mergeability === "conflicting")
  );
}

/** The failed checks of a pull request's head, once every check there ended. */
async function redChecks(
  read: GitHubRead,
  { repository, number }: Pick<ThreadPullRequestLink, "repository" | "number">,
): Promise<{ readonly at: string; readonly names: ReadonlyArray<string> } | null> {
  const ask = async (path: string) => {
    const answer = await read(`/repos/${repository}/${path}`);
    if (answer.status !== 200) {
      throw new Error(`GitHub answered ${answer.status} for ${repository}#${number}`);
    }
    return JSON.parse(String(answer.body)) as unknown;
  };
  const { head } = (await ask(`pulls/${number}`)) as { head: { sha: string } };
  const [{ check_runs: runs }, { statuses }] = (await Promise.all(
    ["check-runs", "status"].map((what) => ask(`commits/${head.sha}/${what}?per_page=100`)),
  )) as [
    {
      check_runs: ReadonlyArray<{
        name: string;
        status: string;
        conclusion: string | null;
        completed_at: string | null;
      }>;
    },
    { statuses: ReadonlyArray<{ context: string; state: string; updated_at: string }> },
  ];
  if (runs.some((run) => run.status !== "completed")) return null;
  const red = [
    ...runs
      .filter((run) => RED_CONCLUSIONS.has(run.conclusion ?? ""))
      .map((run) => ({ name: run.name, at: run.completed_at ?? "" })),
    ...statuses
      .filter(({ state }) => state === "failure" || state === "error")
      .map((status) => ({ name: status.context, at: status.updated_at })),
  ];
  if (red.length === 0) return null;
  return {
    // GitHub's times are ISO in UTC, so the last one sorts last.
    at: red.map(({ at }) => at).toSorted()[red.length - 1]!,
    names: [...new Set(red.map(({ name }) => name))],
  };
}

/** One line per pull request with news for this thread; empty when there is nothing to say. */
export async function pullRequestNews(
  read: GitHubRead,
  thread: NewsThread,
  links: ReadonlyArray<ThreadPullRequestLink>,
  nowMs: number,
  /** Repositories whose merge queue tells red checks and conflicts itself (`queueComments.ts`). */
  queued: ReadonlySet<string> = new Set(),
): Promise<ReadonlyArray<string>> {
  if (!hearsNews(thread, nowMs)) return [];
  const since = thread.latestRunRequestedAt;
  const lines = await Promise.all(
    visibleThreadPullRequests(links).map(async (link) => {
      const { snapshot, url } = link;
      if (snapshot === null || (link.source !== "created" && link.source !== "agent")) return [];
      if (snapshot.state === "merged") {
        return hasOpenGoal(thread) && isNews(snapshot.mergedAt, since, nowMs)
          ? [`${url} was merged. Your goal is still open: go on with it.`]
          : [];
      }
      if (snapshot.state === "closed") {
        return closeIsNews(thread, link, nowMs)
          ? [`${url} was closed without being merged. Its comments may say why.`]
          : [];
      }
      if (queued.has(link.repository.toLowerCase())) return [];
      const said: Array<string> = [];
      if (snapshot.checksState === "failing" && link.host === "github.com") {
        const red = await redChecks(read, link);
        if (red !== null && isNews(red.at, since, nowMs)) {
          const more = red.names.length - MAX_NAMED_CHECKS;
          said.push(
            `The checks of ${url} ended red: ${red.names.slice(0, MAX_NAMED_CHECKS).join(", ")}${more > 0 ? ` and ${more} more` : ""}.`,
          );
        }
      }
      if (
        snapshot.mergeability === "conflicting" &&
        isNews(snapshot.conflictingSince, since, nowMs)
      ) {
        said.push(`${url} conflicts with ${snapshot.baseBranch}, so it cannot be merged.`);
      }
      return said;
    }),
  );
  return lines.flat();
}
