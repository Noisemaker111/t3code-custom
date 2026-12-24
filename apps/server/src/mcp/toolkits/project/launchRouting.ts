/**
 * Sends a `t3_thread_launch` that names no environment, on a machine that is not Linux, to a
 * linked Linux one with the same repository, keeping checkouts and builds off the user's PC.
 */
import { type EnvironmentId, type ProjectId, T3_PROJECT_FILE_NAME } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import type { Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as Project from "../../../project/ProjectService.ts";
import type * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import { runtimeModeRank } from "../../delegatedTaskModes.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { readCaller, resolveProjectId } from "../../threadAccess.ts";
import { ProjectToolkit } from "./tools.ts";

type LaunchInput = Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>;

/** Visual Studio files at the root mean the repository only builds on Windows. */
const WINDOWS_ONLY_FILE = /\.(sln|slnx|vcxproj)$/i;

const findProject = Effect.fnUntraced(function* <E, R>(
  list: (
    cursor: number,
  ) => Effect.Effect<Tool.Success<typeof ProjectToolkit.tools.t3_project_list>, E, R>,
  matches: (
    project: Tool.Success<typeof ProjectToolkit.tools.t3_project_list>["projects"][number],
  ) => boolean,
) {
  let cursor: number | null = 0;
  while (cursor !== null) {
    const page: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> = yield* list(cursor);
    const found = page.projects.find(matches);
    if (found !== undefined) return found;
    cursor = page.nextCursor;
  }
  return undefined;
});

const repositoryIsLocalOnly = Effect.fnUntraced(function* (workspaceRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const preferred = yield* fileSystem
    .readFileString(path.join(workspaceRoot, T3_PROJECT_FILE_NAME))
    .pipe(
      Effect.map((raw) => parseT3ProjectFile(raw)?.preferredEnvironment),
      Effect.orElseSucceed(() => undefined),
    );
  if (preferred !== undefined) return preferred === "local";
  const entries = yield* fileSystem
    .readDirectory(workspaceRoot)
    .pipe(Effect.orElseSucceed((): Array<string> => []));
  return entries.some((entry) => WINDOWS_ONLY_FILE.test(entry));
});

/** The linked environment to run this launch in, with the call rewritten for it. */
const chooseTarget = Effect.fnUntraced(function* (
  input: LaunchInput,
  forwarding: PeerForwarding.PeerForwarding["Service"],
) {
  if ((yield* HostProcess.Platform) === "linux") return Option.none();
  const scope = yield* McpInvocationContext.McpInvocationContext;
  // Work that is bound to this machine, or that a link may not send on, stays.
  if (
    scope.linkedEnvironments === false ||
    scope.client?.linked === true ||
    input.scratch === true ||
    input.delegatedFrom !== undefined ||
    input.workflowRun !== undefined ||
    (input.attachments?.length ?? 0) > 0
  )
    return Option.none();
  const strategy = input.workspaceStrategy;
  if (strategy?.type === "existing_worktree") return Option.none();
  // A local base can hold commits the other machine does not have.
  if (
    strategy?.type === "worktree" &&
    strategy.baseRef !== undefined &&
    strategy.startFromOrigin !== true &&
    !/^(origin|upstream)\//.test(strategy.baseRef)
  )
    return Option.none();

  const context = yield* readCaller();
  const projectId: ProjectId = yield* resolveProjectId(context, input.projectId);
  const projects = yield* Project.ProjectService;
  const here = yield* findProject(
    (cursor) => projects.listPage({ cursor, limit: 100 }),
    (project) => project.id === projectId,
  );
  const repository = here?.repositoryIdentity?.canonicalKey;
  if (here === undefined || repository === undefined) return Option.none();
  if (yield* repositoryIsLocalOnly(here.workspaceRoot)) return Option.none();

  const requiredMode = input.runtimeMode ?? context.limits.runtimeMode;
  const { links } = yield* forwarding.links(scope);
  for (const link of links) {
    if (
      link.status !== "reachable" ||
      link.os !== "linux" ||
      link.access === "read-only" ||
      runtimeModeRank(link.access) < runtimeModeRank(requiredMode)
    )
      continue;
    const there = yield* findProject(
      (cursor) =>
        forwarding.call(scope, ProjectToolkit.tools.t3_project_list, link.environmentId, {
          cursor,
          limit: 100,
        }),
      (project) => project.repositoryIdentity?.canonicalKey === repository,
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (there === undefined) continue;
    const modelSelection = input.modelSelection ?? context.caller?.modelSelection;
    return Option.some({
      environmentId: link.environmentId,
      label: link.label,
      params: {
        ...input,
        projectId: there.id,
        // Never the other machine's own checkout: it may be what that machine runs.
        workspaceStrategy:
          strategy === undefined || strategy.type === "root"
            ? ({ type: "worktree" } as const)
            : strategy,
        ...(modelSelection === undefined ? {} : { modelSelection }),
      },
    });
  }
  return Option.none();
});

export interface RoutedLaunch {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly params: LaunchInput;
}

/**
 * {@link chooseTarget}, staying here whenever the choice cannot be made. A retry
 * of a launch that already started here replays here.
 */
export const defaultLaunchTarget = <R>(
  input: LaunchInput,
  forwarding: PeerForwarding.PeerForwarding["Service"],
  startedHere: Effect.Effect<boolean, never, R>,
) =>
  Effect.flatMap(startedHere, (started) =>
    started
      ? Effect.succeed(Option.none<RoutedLaunch>())
      : chooseTarget(input, forwarding).pipe(
          Effect.catch((error) =>
            Effect.logWarning("launch stays here: could not route it to a linked environment", {
              error,
            }).pipe(Effect.as(Option.none<RoutedLaunch>())),
          ),
        ),
  );
