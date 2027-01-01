/**
 * Tells the box manager what it needs to know about threads: which are archived or deleted, so that their
 * boxes go once their work is saved, when a person last wrote in one, and whose helper it is, for its place in
 * the line for boxes. Also wires host-authorized cross-project git access onto the box gateway.
 */
import { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GitHubGateway from "../github/GitHubGateway.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import {
  CROSS_PROJECT_GIT_FILE,
  readCrossProjectGitPolicy,
  resolveCrossProjectGitRepositories,
} from "./CrossProjectGit.ts";
import { InstaBoxThreadManager } from "./InstaBoxThreadManager.ts";

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const boxes = yield* InstaBoxThreadManager;
    if (!boxes.enabled) return;
    const engine = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const { gateway } = yield* GitHubGateway.GitHubGateway;
    const path = yield* Path.Path;
    const context = yield* Effect.context<never>();
    const policyFile = path.join(stateDir, CROSS_PROJECT_GIT_FILE);
    boxes.onAboutThread((threadId) =>
      engine.getThreadShell(ThreadId.make(threadId)).pipe(
        Effect.map((shell) => ({
          writtenAt: shell?.latestUserAuthoredMessageAt
            ? DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt)
            : null,
          startedBy:
            shell?.lineage.relationshipToParent === "subagent"
              ? shell.lineage.parentThreadId
              : null,
        })),
        Effect.catch((error) =>
          Effect.logError("Could not look up who writes in a thread that needs a box", {
            threadId,
            detail: error.message,
          }).pipe(Effect.as({ writtenAt: null, startedBy: null })),
        ),
      ),
    );
    if (!GitHubGateway.isGatewayError(gateway)) {
      gateway.onCrossProjectGit((machineId) =>
        resolveCrossProjectGitRepositories({
          policy: readCrossProjectGitPolicy(policyFile),
          threadId: boxes.threadForMachine?.(machineId),
          nowMs: DateTime.toEpochMillis(DateTime.nowUnsafe()),
          isThreadActive: (threadId) =>
            Effect.runPromiseWith(context)(
              engine.getThreadShell(ThreadId.make(threadId)).pipe(
                Effect.map((shell) => shell !== null && shell.archivedAt === null),
                Effect.orElseSucceed(() => false),
              ),
            ),
          listProjects: () =>
            Effect.runPromiseWith(context)(
              projects.list().pipe(
                Effect.map((rows) =>
                  rows.map((row) => ({
                    workspaceRoot: row.workspaceRoot,
                    archivedAt: row.archivedAt,
                    deletedAt: row.deletedAt,
                  })),
                ),
                Effect.orElseSucceed(() => []),
              ),
            ),
          resolveRepository: (workspaceRoot) =>
            Effect.runPromiseWith(context)(resolver.resolve(workspaceRoot)),
        }).catch(() => new Set<string>()),
      );
    }
    yield* forkParked(
      Stream.runForEach(
        engine.streamDomainEventsOf(["thread.archived", "thread.deleted"]),
        (event) => {
          const reason = event.type === "thread.archived" ? "archived" : "deleted";
          // Saving and deleting take seconds, and later threads must not wait for it.
          return boxes.retire(event.threadId, reason).pipe(Effect.forkScoped, Effect.asVoid);
        },
      ).pipe(
        Effect.catchCause((cause) => Effect.logError("Box deletion stopped", { cause })),
        Effect.scoped,
      ),
    );
  }),
);
