/**
 * What the merge queue writes on a pull request, for the chat that opened it. The queue tells a loss
 * only there, mostly after the merge, so this reaches the chat in every state: at work, settled or
 * with its goal done. Its comments carry `<!-- queue ... -->`.
 */
import type { ThreadId, ThreadPullRequestLink } from "@t3tools/contracts";
import * as Hash from "effect/Hash";

import type { GitHubRead } from "../github/GitHubWatcher.ts";
import { visibleThreadPullRequests } from "../sourceControl/threadPullRequests.ts";

/** The account of the queue's workflow. Anyone may comment, and a chat acts on what it is told. */
const QUEUE_LOGIN = "github-actions[bot]";
const MARK = /<!--\s*queue\s([^>]*?)\s*-->/u;
/** Trunk is scored after every merge, so a loss can be found long after the pull request's own. */
const LISTENS_AFTER_MERGE_MS = 24 * 60 * 60 * 1_000;

interface LinkedThread {
  readonly id: ThreadId;
  readonly pullRequests?: ReadonlyArray<ThreadPullRequestLink> | undefined;
}

export interface QueueComment {
  readonly threadId: ThreadId;
  /** The same for the same loss, however often the queue writes it. */
  readonly key: string;
  readonly text: string;
  readonly summary: string;
}

const keyOf = (repository: string, number: number) => `${repository.toLowerCase()}#${number}`;

/** The chats that opened each pull request; without one, those whose agent linked it. */
function listeners(threads: ReadonlyArray<LinkedThread>, nowMs: number) {
  const links = threads.flatMap((thread) =>
    visibleThreadPullRequests(thread.pullRequests ?? [])
      .filter(
        ({ host, source, snapshot }) =>
          host === "github.com" &&
          (source === "created" || source === "agent") &&
          (snapshot === null ||
            snapshot.state === "open" ||
            nowMs - Date.parse(snapshot.syncedAt) < LISTENS_AFTER_MERGE_MS),
      )
      .map((link) => ({ threadId: thread.id, link })),
  );
  const byPullRequest = Map.groupBy(links, ({ link }) => keyOf(link.repository, link.number));
  for (const [key, all] of byPullRequest) {
    const created = all.filter(({ link }) => link.source === "created");
    if (created.length > 0) byPullRequest.set(key, created);
  }
  return byPullRequest;
}

/**
 * The queue's comments written since `sinceMs`, oldest first, one entry per chat to tell, and the
 * repositories that have such a queue. One read per repository.
 */
export async function queueComments(
  read: GitHubRead,
  threads: ReadonlyArray<LinkedThread>,
  sinceMs: number,
  nowMs: number,
): Promise<{
  readonly comments: ReadonlyArray<QueueComment>;
  readonly repositories: ReadonlySet<string>;
  readonly failures: ReadonlyArray<string>;
}> {
  const chats = listeners(threads, nowMs);
  const repositories = new Set<string>();
  const failures: Array<string> = [];
  const asked = new Set([...chats.keys()].map((key) => key.slice(0, key.lastIndexOf("#"))));
  const said = async (repository: string): Promise<ReadonlyArray<QueueComment>> => {
    const answer = await read(
      `/repos/${repository}/issues/comments?sort=created&direction=desc&per_page=100`,
    );
    if (answer.status !== 200) throw new Error(`GitHub answered ${answer.status}`);
    const all = JSON.parse(String(answer.body)) as ReadonlyArray<{
      readonly body: string | null;
      readonly created_at: string;
      readonly issue_url: string;
      readonly user: { readonly login: string } | null;
    }>;
    return all.toReversed().flatMap(({ body, created_at: at, issue_url: issue, user }) => {
      const mark = MARK.exec(body ?? "")?.[1];
      if (body === null || mark === undefined || user?.login !== QUEUE_LOGIN) return [];
      repositories.add(repository);
      if (Date.parse(at) < sinceMs) return [];
      const text = body.replace(MARK, "").trim();
      const number = Number(issue.slice(issue.lastIndexOf("/") + 1));
      const onTrunk = mark.startsWith("trunk");
      return (chats.get(keyOf(repository, number)) ?? []).flatMap(({ threadId, link }) => {
        const mergedAt = Date.parse(link.snapshot?.mergedAt ?? "");
        // Why it was not merged yet is over once it is.
        if (!onTrunk && mergedAt >= Date.parse(at)) return [];
        // Each trunk commit that still has the loss says it again, under its own mark.
        const loss = Hash.string(onTrunk ? text : `${mark} ${text}`);
        return {
          threadId,
          key: `${threadId}:${keyOf(repository, number)}:${loss}`,
          text: `${text}\n\n${link.url}`,
          summary: text.split("\n", 1)[0]!.replaceAll("**", ""),
        };
      });
    });
  };
  const comments = await Promise.all(
    [...asked].map(async (repository) => {
      try {
        return await said(repository);
      } catch (cause) {
        failures.push(`${repository}: ${cause instanceof Error ? cause.message : String(cause)}`);
        return [];
      }
    }),
  );
  return { comments: comments.flat(), repositories, failures };
}
