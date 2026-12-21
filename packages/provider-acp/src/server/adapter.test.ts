import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { noCompatibilityPolicy } from "@t3tools/provider-core/server/compatibility";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
  type FakeAcpRuntimeOptions,
} from "../testing.ts";
import {
  AcpProviderCapabilities,
  acpInstructionStateFromMetadata,
  acpMcpContext,
  acpRuntimeInstructionsDigest,
  acpUnnamedTextEndsInsideCode,
  makeAcpAdapter,
  withAcpDeliveredInstructionsMetadata,
  withoutAcpDeliveredInstructionsMetadata,
} from "./adapter.ts";

const TEST_DRIVER = ProviderDriverKind.make("acp-test");
const makeModelSelection = (
  instanceId: ProviderInstanceId,
  model = "test-model-a",
): ModelSelection => ({ instanceId, model });

function promptFullText(prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>): string {
  return prompt
    .map((block) => (block.type === "text" ? block.text : ""))
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function makeTestLayer() {
  const hostLayer = Layer.effect(
    ProviderHost.ProviderHost,
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-adapter-test-" });
      const stateDir = `${baseDir}/state`;
      const attachmentsDir = `${baseDir}/attachments`;
      yield* fs.makeDirectory(stateDir, { recursive: true });
      yield* fs.makeDirectory(attachmentsDir, { recursive: true });
      return ProviderHost.ProviderHost.of({
        paths: {
          cwd: baseDir,
          baseDir,
          stateDir,
          providerStatusCacheDir: `${stateDir}/cache`,
          attachmentsDir,
        },
        settings: {
          get: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          withSnapshot: (use) => use(DEFAULT_SERVER_SETTINGS),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: () => Effect.succeed(false),
        resolveAttachmentPath: () => null,
        credentials: (_namespace, bindingId) =>
          Effect.succeed({
            binding: { owner: "t3", key: bindingId },
            get: Effect.succeed(Option.none()),
            set: () => Effect.void,
            remove: Effect.void,
          }),
        compatibility: noCompatibilityPolicy,
      });
    }),
  );

  const baseLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  return Layer.mergeAll(
    IdAllocator.layer,
    McpProviderSessions.layer,
    ProviderContinuationRequests.layer,
    hostLayer,
  ).pipe(Layer.provideMerge(baseLayer));
}

const openTestAdapterSession = Effect.fn("adapterTest.openSession")(function* (input: {
  readonly sessionId: string;
  readonly instanceId?: ProviderInstanceId;
  readonly threadId?: ThreadId;
  readonly initialNativeThreadId?: string;
  readonly followAgentWorkState?: boolean;
  readonly runtimeOptions?: FakeAcpRuntimeOptions;
}) {
  const host = yield* ProviderHost.ProviderHost;
  const instanceId = input.instanceId ?? ProviderInstanceId.make("acp-inst-persist");
  const threadId = input.threadId ?? ThreadId.make("thread-acp-persist");
  const prompts: Array<string> = [];
  let controller: FakeAcpRuntimeController | undefined;

  const continuationRequests = yield* ProviderContinuationRequests.ProviderContinuationRequests;
  const adapter = yield* makeAcpAdapter({
    instanceId,
    selfInvocation: { command: process.execPath, entrypoint: undefined },
    continuationRequests,
    flavor: {
      driver: TEST_DRIVER,
      capabilities: AcpProviderCapabilities,
      ...(input.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      makeRuntime: (runtimeInput) =>
        Effect.gen(function* () {
          const fake = yield* makeFakeAcpRuntime({
            sessionId: input.sessionId,
            initializeResult: defaultAcpInitializeResult({
              protocolVersion: 2,
              agentCapabilities: {
                loadSession: true,
                sessionCapabilities: { resume: {} },
              },
            }),
            ...input.runtimeOptions,
            onPrompt: (payload, promptOptions, ctrl) =>
              Effect.gen(function* () {
                prompts.push(promptFullText(payload.prompt));
                if (input.runtimeOptions?.onPrompt !== undefined) {
                  return yield* input.runtimeOptions.onPrompt(payload, promptOptions, ctrl);
                }
                return { stopReason: "end_turn" as const };
              }),
          });
          controller = fake.controller;
          return fake.attach(runtimeInput);
        }),
    },
  });

  const session = yield* adapter.openSession({
    providerSessionId: ProviderSessionId.make(`ps-${crypto.randomUUID()}`),
    threadId,
    modelSelection: makeModelSelection(instanceId),
    runtimePolicy: {
      cwd: host.paths.cwd,
      runtimeMode: "full-access",
      interactionMode: "default",
    },
    ...(input.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: input.initialNativeThreadId }),
  });

  const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
  const events: Array<ProviderAdapter.ProviderAdapterEvent> = [];
  const collectorFiber = yield* session.events.pipe(
    Stream.runForEach((event) =>
      Effect.sync(() => {
        events.push(event);
      }).pipe(Effect.andThen(Queue.offer(eventQueue, event)), Effect.asVoid),
    ),
    Effect.forkScoped,
  );
  yield* Effect.yieldNow;

  const awaitEvent = <T extends ProviderAdapter.ProviderAdapterEvent["type"]>(
    type: T,
    predicate?: (event: Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>) => boolean,
  ): Effect.Effect<Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>> =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(eventQueue);
        if (event.type === type) {
          const typed = event as Extract<ProviderAdapter.ProviderAdapterEvent, { type: T }>;
          if (predicate === undefined || predicate(typed)) {
            return typed;
          }
        }
      }
    });

  const runTurn = Effect.fn("adapterTest.runTurn")(function* (params: {
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly text: string;
    readonly runOrdinal: number;
    readonly interactionMode?: "default" | "plan";
    readonly modelSelection?: ModelSelection;
  }) {
    const rootNodeId = NodeId.make(`node-${threadId}`);
    yield* session.startTurn({
      threadId,
      runId: RunId.make(`run-${params.runOrdinal}`),
      attemptId: RunAttemptId.make(`attempt-${params.runOrdinal}`),
      runOrdinal: params.runOrdinal,
      providerTurnOrdinal: params.runOrdinal,
      rootNodeId,
      appThread: {
        id: threadId,
        activeProviderThreadId: params.providerThread.id,
      } as unknown as ProviderAdapter.ProviderAdapterTurnInput["appThread"],
      providerThread: params.providerThread,
      modelSelection: params.modelSelection ?? makeModelSelection(instanceId),
      runtimePolicy: {
        cwd: host.paths.cwd,
        runtimeMode: "full-access",
        interactionMode: params.interactionMode ?? "default",
      },
      message: {
        messageId: MessageId.make(`msg-${params.runOrdinal}`),
        text: params.text,
        attachments: [],
        createdBy: "user",
        creationSource: "web",
      },
    });
    const terminal = yield* awaitEvent("turn.terminal", (e) => e.runOrdinal === params.runOrdinal);
    yield* Effect.yieldNow;
    const latestThread = [...events]
      .reverse()
      .find(
        (
          e,
        ): e is Extract<
          ProviderAdapter.ProviderAdapterEvent,
          { type: "provider_thread.updated" }
        > => e.type === "provider_thread.updated",
      )?.providerThread;
    return {
      terminal,
      providerThread: latestThread ?? params.providerThread,
      prompt: prompts.at(-1) ?? "",
    };
  });

  return {
    session,
    threadId,
    prompts,
    events,
    controller: () => controller!,
    runTurn,
    awaitEvent,
    collectorFiber,
  };
});

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});

describe("acpDeliveredInstructions metadata helpers", () => {
  it("persists, updates partially, and strips delivered instruction state without losing sibling metadata", () => {
    const digestA = acpRuntimeInstructionsDigest("runtime-a");
    const digestB = acpRuntimeInstructionsDigest("runtime-b");
    expect(digestA).not.toBe(digestB);

    const saved = withAcpDeliveredInstructionsMetadata(
      { itemIdentityVersion: 2 },
      {
        instructionState: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: true,
          toolExposure: "deferred-proxy",
        },
        runtimeInstructionsDigest: digestA,
      },
    );
    expect(saved?.itemIdentityVersion).toBe(2);
    expect(acpInstructionStateFromMetadata(saved)).toEqual({
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: true,
      toolExposure: "deferred-proxy",
    });
    expect(saved?.acpDeliveredInstructions?.runtimeInstructionsDigest).toBe(digestA);

    const runtimeOnlyUpdate = withAcpDeliveredInstructionsMetadata(saved, {
      runtimeInstructionsDigest: digestB,
    });
    expect(acpInstructionStateFromMetadata(runtimeOnlyUpdate)?.interactionMode).toBe("default");
    expect(runtimeOnlyUpdate?.acpDeliveredInstructions?.runtimeInstructionsDigest).toBe(digestB);

    const modeOnlyUpdate = withAcpDeliveredInstructionsMetadata(runtimeOnlyUpdate, {
      instructionState: {
        interactionMode: "plan",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: true,
        toolExposure: "deferred-proxy",
      },
    });
    expect(acpInstructionStateFromMetadata(modeOnlyUpdate)?.interactionMode).toBe("plan");
    expect(modeOnlyUpdate?.acpDeliveredInstructions?.runtimeInstructionsDigest).toBe(digestB);

    const strippedWithSibling = withoutAcpDeliveredInstructionsMetadata(modeOnlyUpdate);
    expect(strippedWithSibling).toEqual({ itemIdentityVersion: 2 });

    const onlyInstructions = withAcpDeliveredInstructionsMetadata(null, {
      instructionState: {
        interactionMode: "default",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
      runtimeInstructionsDigest: digestA,
    });
    expect(withoutAcpDeliveredInstructionsMetadata(onlyInstructions)).toBeNull();
  });
});

describe("ACP prompt instruction persistence across restarts and compaction", () => {
  it.effect(
    "skips duplicate <t3_code_instructions> and <runtime_info> after restart/resume when state is unchanged, and re-injects on mode or model change",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const sessionId = "acp-persisted-session-1";
        const threadId = ThreadId.make("thread-acp-persist-resume");
        const instanceId = ProviderInstanceId.make("acp-inst-persist-resume");

        // Process 1: brand-new session delivers instructions on turn 1 and persists them in nativeMetadata.
        const scope1 = yield* Scope.make();
        const first = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
        }).pipe(Scope.provide(scope1));
        const initialThread = yield* first.session.ensureThread({
          threadId,
          modelSelection: makeModelSelection(instanceId),
          runtimePolicy: {
            cwd: host.paths.cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const turn1 = yield* first.runTurn({
          providerThread: initialThread,
          text: "first turn",
          runOrdinal: 1,
        });
        expect(turn1.terminal.status).toBe("completed");
        expect(turn1.prompt).toContain("<t3_code_instructions>");
        expect(turn1.prompt).toContain("T3 Code interaction mode: Default");
        expect(turn1.prompt).toContain("<runtime_info>");
        expect(turn1.providerThread.nativeMetadata?.acpDeliveredInstructions).toMatchObject({
          interactionMode: "default",
          hasT3Mcp: false,
          hasDeviceTools: false,
          hasBrowserTools: false,
        });
        expect(
          turn1.providerThread.nativeMetadata?.acpDeliveredInstructions?.runtimeInstructionsDigest,
        ).toBeTruthy();
        yield* Scope.close(scope1, Exit.void).pipe(Effect.ignore);

        // Process 2: fresh adapter instance (empty in-memory Refs) resumes the persisted providerThread.
        const scope2 = yield* Scope.make();
        const resumed = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
          initialNativeThreadId: sessionId,
        }).pipe(Scope.provide(scope2));

        // Turn 2: identical mode & model -> zero duplicate instructions!
        const turn2 = yield* resumed.runTurn({
          providerThread: turn1.providerThread,
          text: "second turn after restart",
          runOrdinal: 2,
        });
        expect(turn2.terminal.status).toBe("completed");
        expect(turn2.prompt).toBe("second turn after restart");
        expect(turn2.prompt).not.toContain("<t3_code_instructions>");
        expect(turn2.prompt).not.toContain("<runtime_info>");

        // Turn 3: interactionMode changes default -> plan -> re-injects plan mode instructions only!
        const turn3 = yield* resumed.runTurn({
          providerThread: turn2.providerThread,
          text: "switch to plan mode",
          runOrdinal: 3,
          interactionMode: "plan",
        });
        expect(turn3.terminal.status).toBe("completed");
        expect(turn3.prompt).toContain("<t3_code_instructions>");
        expect(turn3.prompt).toContain("T3 Code interaction mode: Plan");
        expect(turn3.prompt).not.toContain("<runtime_info>");
        expect(turn3.providerThread.nativeMetadata?.acpDeliveredInstructions?.interactionMode).toBe(
          "plan",
        );

        // Turn 4: model changes while staying in plan mode -> re-injects <runtime_info> only!
        const turn4 = yield* resumed.runTurn({
          providerThread: turn3.providerThread,
          text: "switch model",
          runOrdinal: 4,
          interactionMode: "plan",
          modelSelection: makeModelSelection(instanceId, "test-model-b"),
        });
        expect(turn4.terminal.status).toBe("completed");
        expect(turn4.prompt).not.toContain("<t3_code_instructions>");
        expect(turn4.prompt).toContain("<runtime_info>");
        expect(turn4.prompt).toContain("test-model-b");
        expect(
          turn4.providerThread.nativeMetadata?.acpDeliveredInstructions?.runtimeInstructionsDigest,
        ).not.toBe(
          turn1.providerThread.nativeMetadata?.acpDeliveredInstructions?.runtimeInstructionsDigest,
        );

        yield* Fiber.interrupt(resumed.collectorFiber);
        yield* Scope.close(scope2, Exit.void).pipe(Effect.ignore);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "clears persisted instruction state on compaction so post-compaction turns re-inject once even after restart",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const sessionId = "acp-persisted-session-compact";
        const threadId = ThreadId.make("thread-acp-persist-compact");
        const instanceId = ProviderInstanceId.make("acp-inst-persist-compact");

        const scope1 = yield* Scope.make();
        const first = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
        }).pipe(Scope.provide(scope1));
        const initialThread = yield* first.session.ensureThread({
          threadId,
          modelSelection: makeModelSelection(instanceId),
          runtimePolicy: {
            cwd: host.paths.cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });
        const turn1 = yield* first.runTurn({
          providerThread: initialThread,
          text: "turn before compaction",
          runOrdinal: 1,
        });
        expect(turn1.providerThread.nativeMetadata?.acpDeliveredInstructions).toBeDefined();

        // Idle compaction clears persisted acpDeliveredInstructions and publishes updated providerThread.
        yield* first.controller().emitSessionUpdate(
          {
            sessionUpdate: "compaction_update",
            compactionId: "compact-persist-1",
            status: "completed",
          } as unknown as EffectAcpSchema.SessionUpdate,
          sessionId,
        );
        const postCompactEvent = yield* first.awaitEvent(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.acpDeliveredInstructions === undefined,
        );
        expect(
          postCompactEvent.providerThread.nativeMetadata?.acpDeliveredInstructions,
        ).toBeUndefined();
        yield* Fiber.interrupt(first.collectorFiber);
        yield* Scope.close(scope1, Exit.void).pipe(Effect.ignore);

        // Restart into a fresh adapter instance with the post-compaction providerThread.
        const scope2 = yield* Scope.make();
        const resumed = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
          initialNativeThreadId: sessionId,
        }).pipe(Scope.provide(scope2));

        // Turn 2 (first turn after compaction + restart) MUST re-inject once.
        const turn2 = yield* resumed.runTurn({
          providerThread: postCompactEvent.providerThread,
          text: "turn after compaction and restart",
          runOrdinal: 2,
        });
        expect(turn2.terminal.status).toBe("completed");
        expect(turn2.prompt).toContain("<t3_code_instructions>");
        expect(turn2.prompt).toContain("<runtime_info>");
        expect(turn2.providerThread.nativeMetadata?.acpDeliveredInstructions).toBeDefined();

        // Turn 3 MUST NOT re-inject again.
        const turn3 = yield* resumed.runTurn({
          providerThread: turn2.providerThread,
          text: "follow-up after re-injection",
          runOrdinal: 3,
        });
        expect(turn3.terminal.status).toBe("completed");
        expect(turn3.prompt).toBe("follow-up after re-injection");

        yield* Fiber.interrupt(resumed.collectorFiber);
        yield* Scope.close(scope2, Exit.void).pipe(Effect.ignore);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "persists delivered instructions when followAgentWorkState finalizes the turn before the prompt RPC resolves",
    () =>
      Effect.gen(function* () {
        const host = yield* ProviderHost.ProviderHost;
        const sessionId = "acp-persisted-session-ag";
        const threadId = ThreadId.make("thread-acp-persist-ag");
        const instanceId = ProviderInstanceId.make("acp-inst-persist-ag");
        const releasePrompt = yield* Deferred.make<void>();

        const scope1 = yield* Scope.make();
        const first = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
          followAgentWorkState: true,
          runtimeOptions: {
            onPrompt: (_payload, _promptOptions, ctrl) =>
              Effect.gen(function* () {
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "user_message",
                    content: { type: "text", text: "antigravity turn 1" },
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "done" },
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                yield* Deferred.await(releasePrompt);
                return { stopReason: "end_turn" as const };
              }),
          },
        }).pipe(Scope.provide(scope1));
        const initialThread = yield* first.session.ensureThread({
          threadId,
          modelSelection: makeModelSelection(instanceId),
          runtimePolicy: {
            cwd: host.paths.cwd,
            runtimeMode: "full-access",
            interactionMode: "default",
          },
        });

        const turn1 = yield* first.runTurn({
          providerThread: initialThread,
          text: "antigravity turn 1",
          runOrdinal: 1,
        });
        expect(turn1.terminal.status).toBe("completed");
        expect(turn1.prompt).toContain("<t3_code_instructions>");
        // Release the wire prompt after finalizeTurn has already run.
        yield* Deferred.succeed(releasePrompt, undefined);
        const persistedEvent = yield* first.awaitEvent(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.acpDeliveredInstructions !== undefined,
        );
        expect(
          persistedEvent.providerThread.nativeMetadata?.acpDeliveredInstructions,
        ).toMatchObject({ interactionMode: "default" });
        yield* Fiber.interrupt(first.collectorFiber);
        yield* Scope.close(scope1, Exit.void).pipe(Effect.ignore);

        // Restart into a fresh adapter instance and verify Turn 2 does NOT re-inject.
        const scope2 = yield* Scope.make();
        const resumed = yield* openTestAdapterSession({
          sessionId,
          threadId,
          instanceId,
          initialNativeThreadId: sessionId,
          followAgentWorkState: true,
          runtimeOptions: {
            onPrompt: (_payload, _promptOptions, ctrl) =>
              Effect.gen(function* () {
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "user_message",
                    content: { type: "text", text: "antigravity turn 2 after restart" },
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "done" },
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                yield* ctrl.emitSessionUpdate(
                  {
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  } as unknown as EffectAcpSchema.SessionUpdate,
                  sessionId,
                );
                return { stopReason: "end_turn" as const };
              }),
          },
        }).pipe(Scope.provide(scope2));

        const turn2 = yield* resumed.runTurn({
          providerThread: persistedEvent.providerThread,
          text: "antigravity turn 2 after restart",
          runOrdinal: 2,
        });
        expect(turn2.terminal.status).toBe("completed");
        expect(turn2.prompt).toBe("antigravity turn 2 after restart");
        expect(turn2.prompt).not.toContain("<t3_code_instructions>");
        expect(turn2.prompt).not.toContain("<runtime_info>");

        yield* Fiber.interrupt(resumed.collectorFiber);
        yield* Scope.close(scope2, Exit.void).pipe(Effect.ignore);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
