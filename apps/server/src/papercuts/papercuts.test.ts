import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type OrchestrationV2TurnItem,
  type PapercutCard,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { extractFriction } from "./friction.ts";
import * as PapercutFixes from "./PapercutFixes.ts";
import * as PapercutStore from "./PapercutStore.ts";
import * as PapercutWatcher from "./PapercutWatcher.ts";

const projectId = ProjectId.make("project-blood");
const project = {
  id: projectId,
  title: "blood",
  workspaceRoot: "/work/blood",
  defaultModelSelection: null,
};
const model: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "fix-model" };
const tiny: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "tiny" };

const command = (ordinal: number, input: string, exitCode: number, output = "") =>
  ({
    type: "command_execution",
    ordinal,
    input,
    exitCode,
    output,
    status: exitCode === 0 ? "completed" : "failed",
  }) as unknown as OrchestrationV2TurnItem;

const failing = [
  command(1, "blood-port --help", 2, "error: unknown flag --windows"),
  command(2, "blood-port --target windows", 0),
];

const sighting = {
  id: "blood-port-help",
  projectId,
  repoName: "blood",
  title: "blood-port help misses the Windows flag",
  whatHappened: "blood-port --help exit 2",
  whyItHappened: "the flag is undocumented",
  fixPrompt: "Document --windows.",
};

const stub = <I, S>(tag: Context.Key<I, S>, service: Partial<S>) =>
  Layer.succeed(tag, service as S);

const layerStore = PapercutStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it("ignores clean turns, quiet exit codes and usage limits", () => {
  assert.deepStrictEqual(extractFriction([command(1, "ls", 0)]), []);
  assert.deepStrictEqual(extractFriction([command(1, "rg nothing src", 1)]), []);
  assert.deepStrictEqual(
    extractFriction([
      {
        type: "error",
        ordinal: 1,
        title: null,
        failure: { class: "usage_limit", message: "out of usage" },
      } as unknown as OrchestrationV2TurnItem,
    ]),
    [],
  );
  const [event] = extractFriction(failing);
  assert.strictEqual(event?.action, "blood-port --help");
  assert.strictEqual(event?.followedBy, "blood-port --target windows");
});

it.effect("calls the model only on friction and counts a repeat instead of duplicating", () => {
  const calls: Array<ModelSelection> = [];
  let items: ReadonlyArray<OrchestrationV2TurnItem> = [command(1, "ls", 0)];
  const layer = PapercutWatcher.layer.pipe(
    Layer.provideMerge(layerStore),
    Layer.provide(
      Layer.mergeAll(
        stub(Orchestrator.OrchestratorV2, { streamDomainEvents: Stream.empty }),
        stub(ProjectionStore.ProjectionStoreV2, {
          getThreadRecords: () => Effect.sync(() => ({ turnItems: items }) as never),
          getThreadShell: () => Effect.succeed({ projectId, deletedAt: null } as never),
        }),
        stub(ProjectService.ProjectService, {
          listShells: () => Effect.succeed([project] as never),
        }),
        stub(TextGeneration.TextGeneration, {
          generatePapercuts: (input) =>
            Effect.sync(() => {
              calls.push(input.modelSelection);
              return {
                cards: [{ ...sighting, fingerprint: "Blood port help", project: "blood" }],
              };
            }),
        }),
        ServerSettings.layerTest({ papercutWatcherModel: tiny }),
        NodeServices.layer,
      ),
    ),
  );
  return Effect.gen(function* () {
    const watcher = yield* PapercutWatcher.PapercutWatcher;
    const store = yield* PapercutStore.PapercutStore;
    yield* watcher.observe(ThreadId.make("thread-a"), RunId.make("run-clean"));
    assert.strictEqual(calls.length, 0);

    items = failing;
    yield* watcher.observe(ThreadId.make("thread-a"), RunId.make("run-1"));
    yield* watcher.observe(ThreadId.make("thread-a"), RunId.make("run-1"));
    yield* watcher.observe(ThreadId.make("thread-b"), RunId.make("run-2"));
    assert.deepStrictEqual(calls, [tiny, tiny]);

    const cards = yield* store.list;
    assert.strictEqual(cards.length, 1);
    assert.strictEqual(cards[0]?.id, "blood-port-help");
    assert.strictEqual(cards[0]?.occurrences, 2);
    assert.deepStrictEqual(cards[0]?.sourceThreadIds, [
      ThreadId.make("thread-a"),
      ThreadId.make("thread-b"),
    ]);
  }).pipe(Effect.provide(layer));
});

it.effect("claims one fix at a time, closes it on settle and reopens a recurrence", () =>
  Effect.gen(function* () {
    const store = yield* PapercutStore.PapercutStore;
    const only = store.list.pipe(Effect.map((cards) => cards[0] as PapercutCard));
    yield* store.record(sighting, ThreadId.make("thread-a"));
    yield* store.claimFix(sighting.id, "Edited prompt.");
    assert.isTrue((yield* store.claimFix(sighting.id, undefined).pipe(Effect.flip)).message !== "");
    yield* store.setFixThread(sighting.id, ThreadId.make("fix-thread"), null);
    assert.strictEqual((yield* only).fixPrompt, "Edited prompt.");

    yield* store.markFixedByThread(ThreadId.make("fix-thread"));
    assert.strictEqual((yield* only).status, "fixed");

    yield* store.record(sighting, ThreadId.make("thread-c"));
    assert.strictEqual((yield* only).status, "open");
    assert.isNull((yield* only).fixThreadId);

    yield* store.update({ id: sighting.id, status: "dismissed" });
    yield* store.record(sighting, ThreadId.make("thread-d"));
    assert.strictEqual((yield* only).status, "dismissed");
  }).pipe(Effect.provide(layerStore)),
);

const layerFixes = (input: {
  readonly fixModel: ModelSelection | null;
  readonly launched: Array<unknown>;
  readonly forwarded: Array<unknown>;
}) =>
  PapercutFixes.layer.pipe(
    Layer.provideMerge(layerStore),
    Layer.provide(
      Layer.mergeAll(
        ServerSettings.layerTest({ papercutFixModel: input.fixModel }),
        stub(ProjectService.ProjectService, {
          getById: () => Effect.succeedSome(project as never),
          listPage: () =>
            Effect.succeed({
              projects: [
                { ...project, repositoryIdentity: { canonicalKey: "github.com/a/blood" } },
              ],
              nextCursor: null,
            } as never),
        }),
        stub(ThreadManagement.ThreadManagementService, {}),
        stub(ThreadLaunch.ThreadLaunchService, {
          launch: (request) =>
            Effect.sync(() => {
              input.launched.push(request);
              return { threadId: request.threadId } as never;
            }),
        }),
        stub(GitVcsDriver.GitVcsDriver, {
          resolvePrimaryRemoteName: () => Effect.succeed("origin"),
          resolveDefaultBranchName: () => Effect.succeed("main"),
        }),
        stub(PeerForwarding.PeerForwarding, {
          links: () =>
            Effect.succeed({
              links: [
                {
                  environmentId: "linux-box",
                  label: "Linux",
                  os: "linux",
                  status: "reachable",
                  access: "full-access",
                },
              ],
            } as never),
          call: (_scope, tool, environmentId, params) =>
            Effect.sync(() => {
              if (tool.name === "t3_project_list") {
                return {
                  projects: [
                    {
                      id: "remote-blood",
                      repositoryIdentity: { canonicalKey: "github.com/a/blood" },
                    },
                  ],
                  nextCursor: null,
                } as never;
              }
              input.forwarded.push({ environmentId, params });
              return { threadId: "remote-thread" } as never;
            }),
        }),
        stub(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed("here" as never),
        }),
        NodeServices.layer,
        NodeCrypto.layer,
      ),
    ),
  );

const fixOnce = Effect.gen(function* () {
  const store = yield* PapercutStore.PapercutStore;
  yield* store.record(sighting, ThreadId.make("thread-a"));
  const fixes = yield* PapercutFixes.PapercutFixes;
  const { results } = yield* fixes.fix({ items: [{ id: sighting.id }] });
  const [card] = yield* store.list;
  return { result: results[0], card };
});

it.effect("launches a fix thread with the Papercut Fix Model in a fresh worktree", () => {
  const launched: Array<any> = [];
  return Effect.gen(function* () {
    const { result, card } = yield* fixOnce;
    assert.isNull(result?.error);
    assert.deepStrictEqual(launched[0].modelSelection, model);
    assert.deepStrictEqual(launched[0].workspaceStrategy, {
      type: "worktree",
      baseRef: "origin/main",
      startFromOrigin: true,
    });
    assert.include(launched[0].initialMessage.text, "Document --windows.");
    assert.strictEqual(card?.status, "fixing");
    assert.strictEqual(card?.fixThreadId, result?.threadId);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(layerFixes({ fixModel: model, launched, forwarded: [] })),
  );
});

it.effect("sends the fix to a linked Linux machine from a Windows one", () => {
  const forwarded: Array<any> = [];
  return Effect.gen(function* () {
    const { result, card } = yield* fixOnce;
    assert.isNull(result?.error);
    assert.strictEqual(forwarded[0].environmentId, "linux-box");
    assert.strictEqual(forwarded[0].params.projectId, "remote-blood");
    assert.deepStrictEqual(forwarded[0].params.modelSelection, model);
    assert.strictEqual(card?.fixEnvironmentId, "linux-box");
  }).pipe(
    Effect.provideService(HostProcess.Platform, "win32"),
    Effect.provide(layerFixes({ fixModel: model, launched: [], forwarded })),
  );
});

it.effect("launches nothing and leaves the card open without a Papercut Fix Model", () => {
  const launched: Array<unknown> = [];
  return Effect.gen(function* () {
    const { result, card } = yield* fixOnce;
    assert.include(result?.error, "Papercut Fix Model");
    assert.strictEqual(launched.length, 0);
    assert.strictEqual(card?.status, "open");
  }).pipe(Effect.provide(layerFixes({ fixModel: null, launched, forwarded: [] })));
});
