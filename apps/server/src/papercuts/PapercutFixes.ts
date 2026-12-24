// Launches the threads that fix papercut cards, with the Papercut Fix Model, in the card's
// project: in a linked Linux environment when this machine is not Linux, as agent launches are.
import {
  CommandId,
  type EnvironmentId,
  MessageId,
  type PapercutCard,
  PapercutError,
  type PapercutFixInput,
  type PapercutFixResult,
  ThreadId,
  type ModelSelection,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { defaultLaunchTarget } from "../mcp/toolkits/project/launchRouting.ts";
import { ProjectToolkit } from "../mcp/toolkits/project/tools.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PapercutStore from "./PapercutStore.ts";

export class PapercutFixes extends Context.Service<
  PapercutFixes,
  {
    readonly fix: (input: PapercutFixInput) => Effect.Effect<PapercutFixResult, PapercutError>;
  }
>()("t3/papercuts/PapercutFixes") {}

function fixMessage(card: PapercutCard): string {
  return `${card.fixPrompt}

Source: a papercut hit ${card.occurrences} time(s) in thread(s) ${card.sourceThreadIds.join(", ")}.
What happened: ${card.whatHappened}
Why: ${card.whyItHappened}`;
}

const make = Effect.gen(function* () {
  const store = yield* PapercutStore.PapercutStore;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;

  /** A worktree from the remote's default branch, else the current one; the root outside Git. */
  const worktreeStrategy = Effect.fnUntraced(function* (cwd: string) {
    const remote = yield* git.resolvePrimaryRemoteName(cwd).pipe(Effect.option);
    if (Option.isSome(remote)) {
      const branch = yield* git.resolveDefaultBranchName(cwd, remote.value).pipe(Effect.option);
      if (Option.isSome(branch) && branch.value !== null) {
        return {
          type: "worktree" as const,
          baseRef: `${remote.value}/${branch.value}`,
          startFromOrigin: true,
        };
      }
    }
    const current = yield* git
      .execute({
        operation: "papercuts.baseRef",
        cwd,
        args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
        allowNonZeroExit: true,
      })
      .pipe(Effect.option);
    const branch = Option.isSome(current) ? current.value.stdout.trim() : "";
    return branch === ""
      ? { type: "root" as const }
      : { type: "worktree" as const, baseRef: branch, startFromOrigin: false };
  });

  const launch = Effect.fnUntraced(function* (card: PapercutCard, model: ModelSelection) {
    const settings = yield* settingsService.getSettings;
    const found = yield* projects.getById(card.projectId);
    if (Option.isNone(found)) {
      return yield* new PapercutError({ message: `Project ${card.repoName} no longer exists.` });
    }
    const project = found.value;
    const runtimeMode = resolveProjectSettings(settings, card.projectId, project).settings
      .defaultRuntimeMode;
    const title = `Fix papercut: ${card.title}`;
    const message = fixMessage(card);
    const scope: McpInvocationContext.McpInvocationScope = {
      environmentId: yield* environment.getEnvironmentId,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: DateTime.toEpochMillis(yield* DateTime.now),
      requestNamespace: "papercuts",
      thread: undefined,
      client: { sessionId: "papercuts", label: "Papercuts", access: runtimeMode },
    };

    const routed = yield* defaultLaunchTarget(
      {
        projectId: card.projectId,
        title,
        message,
        modelSelection: model,
        runtimeMode,
        workspaceStrategy: { type: "worktree", startFromOrigin: true },
      },
      forwarding,
      Effect.succeed(false),
    ).pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(ProjectService.ProjectService, projects),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
    if (Option.isSome(routed)) {
      const { environmentId, params } = routed.value;
      const launched = yield* forwarding.call(
        scope,
        ProjectToolkit.tools.t3_thread_launch,
        environmentId,
        params,
      );
      return { threadId: launched.threadId, environmentId: environmentId as EnvironmentId | null };
    }

    const commandId = CommandId.make(`server:papercut-fix:${yield* random.uuidV4()}`);
    const launched = yield* launches.launch({
      commandId,
      threadId: ThreadId.make(commandId),
      projectId: card.projectId,
      title,
      titleRenamed: true,
      modelSelection: model,
      runtimeMode,
      interactionMode: "default",
      workspaceStrategy: yield* worktreeStrategy(project.workspaceRoot),
      initialMessage: { messageId: MessageId.make(commandId), text: message, attachments: [] },
      createdBy: "user",
      creationSource: "web",
    });
    return { threadId: launched.threadId, environmentId: null };
  });

  const fixOne = Effect.fnUntraced(function* (item: PapercutFixInput["items"][number]) {
    const card = yield* store.claimFix(item.id, item.fixPrompt);
    return yield* Effect.gen(function* () {
      const { papercutFixModel } = yield* settingsService.getSettings;
      if (papercutFixModel === null) {
        return yield* new PapercutError({ message: "Choose a Papercut Fix Model first." });
      }
      const { threadId, environmentId } = yield* launch(card, papercutFixModel);
      yield* store.setFixThread(card.id, threadId, environmentId);
      return threadId;
    }).pipe(Effect.onError(() => store.releaseFix(card.id).pipe(Effect.ignore)));
  });

  const fix = Effect.fn("PapercutFixes.fix")(function* ({ items }: PapercutFixInput) {
    const results = yield* Effect.forEach(
      items,
      (item) =>
        fixOne(item).pipe(
          Effect.map((threadId) => ({ id: item.id, threadId, error: null })),
          Effect.catch((error) =>
            Effect.succeed({ id: item.id, threadId: null, error: error.message }),
          ),
        ),
      { concurrency: "unbounded" },
    );
    return { results };
  });

  return PapercutFixes.of({ fix });
});

export const layer = Layer.effect(PapercutFixes, make);
