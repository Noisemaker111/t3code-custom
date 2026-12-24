import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ModelSelection,
  type PapercutCard,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as PapercutFixes from "./PapercutFixes.ts";
import * as PapercutStore from "./PapercutStore.ts";

const projectId = ProjectId.make("project-blood");
const project = {
  id: projectId,
  title: "blood",
  workspaceRoot: "/work/blood",
  defaultModelSelection: null,
};
const model: ModelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "fix-model" };

const sighting = {
  id: "blood-port-help",
  category: "papercut" as const,
  target: "blood-port --help",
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
