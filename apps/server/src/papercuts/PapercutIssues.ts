// Files a card as a GitHub issue in the repository the card's project pushes to.
import { IssueTrackerKind, PapercutError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";

import * as IssueService from "../issue/IssueService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PapercutStore from "./PapercutStore.ts";

const SECRETS =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_.-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)|(?<=(password|passwd|token|secret|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',}]{8,})/gi;
const EMAILS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** Credentials and addresses stay out of filed issues. */
const redact = (text: string) =>
  text.replace(SECRETS, "[secret]").replace(EMAILS, "[email]");

export class PapercutIssues extends Context.Service<
  PapercutIssues,
  {
    /** The card's issue URL, filing it first when it has none. */
    readonly create: (id: string) => Effect.Effect<string, PapercutError>;
  }
>()("t3/papercuts/PapercutIssues") {}

/** `owner/name` of a github.com remote URL, in any of Git's spellings. */
const githubScope = (remoteUrl: string) =>
  /github\.com[:/]([^/]+\/[^/]+?)(\.git)?\/?$/.exec(remoteUrl.trim())?.[1];

// Repositories may be public, so a home folder's account name stays out of the issue.
const scrub = (text: string) =>
  redact(text).replace(/(\/home\/|\/Users\/|\/srv\/|[A-Za-z]:\\Users\\)[^/\\\s"']+/g, "~");

const make = Effect.gen(function* () {
  const store = yield* PapercutStore.PapercutStore;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const issues = yield* IssueService.IssueService;
  // One at a time, so a second click cannot file a second issue.
  const filing = yield* Semaphore.make(1);
  const failed = (detail: string) => new PapercutError({ message: `Issue not created: ${detail}` });

  const file = Effect.fnUntraced(function* (id: string) {
    const card = (yield* store.list).find((candidate) => candidate.id === id);
    if (card === undefined) return yield* failed("the card no longer exists.");
    if (card.issueUrl !== null) return card.issueUrl;
    const project = yield* projects
      .getById(card.projectId)
      .pipe(Effect.mapError((cause) => failed(cause.message)));
    if (Option.isNone(project)) return yield* failed(`project ${card.repoName} no longer exists.`);
    // Named from `origin`, so a fork never files on its upstream.
    const remote = yield* git
      .execute({
        operation: "papercuts.issueRepository",
        cwd: project.value.workspaceRoot,
        args: ["remote", "get-url", "origin"],
      })
      .pipe(Effect.mapError((cause) => failed(cause.message)));
    const scope = githubScope(remote.stdout);
    if (scope === undefined) return yield* failed(`${card.repoName} has no GitHub origin remote.`);
    const created = yield* issues
      .create({
        projectId: card.projectId,
        tracker: IssueTrackerKind.make("github"),
        host: "github.com",
        scope,
        title: scrub(card.title).slice(0, 250),
        body: scrub(
          `**What happened**\n${card.whatHappened}\n\n**Why**\n${card.whyItHappened}\n${card.target ? `\n**Where**\n${card.target}\n` : ""}\n**Suggested fix**\n${card.fixPrompt}\n\nSeen ${card.occurrences} time(s) by T3 Code's thread review.`,
        ),
        labels: [],
        assignees: [],
      })
      .pipe(Effect.mapError((cause) => failed(cause.message)));
    yield* store.setIssueUrl(id, created.url);
    return created.url;
  });

  const create: PapercutIssues["Service"]["create"] = (id) => filing.withPermit(file(id));

  return PapercutIssues.of({ create });
});

export const layer = Layer.effect(PapercutIssues, make);
