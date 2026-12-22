import * as NodeOS from "node:os";
import { describe, expect, it } from "@effect/vitest";

import {
  consultEttin,
  isOpusModel,
  leadPlanningHint,
  nonOpusFallback,
  runEttinRouteHttp,
  scopeCorrection,
  autoRouteModeFor,
  logAutoRouteDecision,
  postAutoRouteLog,
  pickAutoRoute,
  promptWithBriefContext,
  recordAutoRouteSettlement,
  reportProviderAvailability,
  runEffort,
  resolveAutoModelRoute,
  shouldAutoRoute,
  type AutoRouteAvailableProvider,
  type AutoRouteDecision,
} from "./autoModelRouter.ts";

const provider = (
  input: Partial<AutoRouteAvailableProvider> &
    Pick<AutoRouteAvailableProvider, "instanceId" | "driver">,
): AutoRouteAvailableProvider => ({
  models: [],
  ...input,
});

const decision = (overrides: Partial<AutoRouteDecision> = {}): AutoRouteDecision => ({
  provider: "codex",
  model: "gpt-6.3-astra",
  effort: "high",
  ...overrides,
});

const codex = provider({
  instanceId: "codex",
  driver: "codex",
  models: [
    {
      slug: "gpt-6.3-astra",
      capabilities: {
        optionDescriptors: [
          {
            id: "reasoningEffort",
            type: "select",
            options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
          },
        ],
      },
    },
  ],
});

const claude = provider({
  instanceId: "claude",
  driver: "claudeAgent",
  models: [{ slug: "claude-opus-5-5" }],
});

const antigravity = provider({
  instanceId: "antigravity",
  driver: "antigravity",
  models: [
    {
      slug: "gemini-4-neon",
      capabilities: {
        optionDescriptors: [
          {
            id: "thought_level",
            type: "select",
            options: [{ id: "medium" }, { id: "high" }],
          },
        ],
      },
    },
  ],
});

const opencode = provider({
  instanceId: "opencode",
  driver: "opencode",
  models: [{ slug: "muse-ember-1.1-free" }],
});

const noon = new Date("2026-12-15T12:00:00");

describe("shouldAutoRoute", () => {
  it("routes task-only calls and respects explicit choices and opt-outs", () => {
    expect(shouldAutoRoute({ target: undefined, env: {} })).toBe(true);
    expect(shouldAutoRoute({ target: { model: "pinned" }, env: {} })).toBe(false);
    expect(shouldAutoRoute({ target: undefined, env: { T3_AUTO_ROUTE: "0" } })).toBe(false);
    expect(scopeCorrection(decision({ executionMode: "inline", allowSubagent: false }))).toContain(
      "inline",
    );
    expect(scopeCorrection(decision({ executionMode: "split", allowSubagent: false }))).toContain(
      "Stop:",
    );
    expect(scopeCorrection(decision())).toBeUndefined();
  });
  it("uses only known planning hints and fails open", async () => {
    const hint = (flow: string) =>
      leadPlanningHint("continue parity", "OpenARK", async () =>
        Response.json({ flow, intent: "implementation" }),
      );
    expect(await hint("api")).toContain("stock API");
    expect(await hint("replay")).toContain("replay");
    expect(await hint("inline")).toBe("");
    expect(await hint("unexpected")).toBe("");
    expect(
      await leadPlanningHint("x", "x", async () => {
        throw new Error("offline");
      }),
    ).toBe("");
  });
  it("accepts legacy auto and empty target objects", () => {
    expect(shouldAutoRoute({ target: { model: "auto" }, env: {} })).toBe(true);
    expect(shouldAutoRoute({ target: {}, env: { T3_AUTO_ROUTE: "1" } })).toBe(true);
    expect(shouldAutoRoute({ target: undefined, env: { T3_AUTO_ROUTE: "1" } })).toBe(true);
    expect(shouldAutoRoute({ target: { model: "gpt-5.4" }, env: { T3_AUTO_ROUTE: "1" } })).toBe(
      false,
    );
    expect(
      shouldAutoRoute({
        target: { providerInstanceId: "codex" },
        env: { T3_AUTO_ROUTE: "1" },
      }),
    ).toBe(false);
    expect(shouldAutoRoute({ target: {}, env: {} })).toBe(true);
  });

  it("lets T3_AUTO_ROUTE_OFF win over every trigger", () => {
    expect(shouldAutoRoute({ target: { model: "auto" }, env: { T3_AUTO_ROUTE_OFF: "1" } })).toBe(
      false,
    );
    expect(
      shouldAutoRoute({ target: {}, env: { T3_AUTO_ROUTE: "1", T3_AUTO_ROUTE_OFF: "1" } }),
    ).toBe(false);
  });
});

it("reports provider outages and authentication failures without forwarding error text", async () => {
  const inputs: unknown[] = [];
  const fakeFetch: typeof fetch = async (url, init) => {
    expect(String(url)).toBe("http://127.0.0.1:47842/report-failure");
    inputs.push(JSON.parse(String(init?.body)));
    return Response.json({ ok: true });
  };
  const report = (code: string, message: string, retryAttempt?: number) =>
    reportProviderAvailability(
      {
        providerInstanceId: "claudeAgent",
        model: "claude-opus-5-5",
        failure: { code, message },
        retryAttempt,
      },
      { fetchFn: fakeFetch, env: {} },
    );
  await report("api_error_503", "API Error: 503 auth_unavailable: no auth available");
  await report("api_error_503", "API Error: 503 service overloaded");
  await report("api_error_503", "Service unavailable.", 1);
  await report("api_error_503", "Service unavailable.", 2);
  await report("api_error_503", "Service unavailable.", 3);
  await report("validation_error", "The request was about auth_unavailable");
  expect(inputs).toEqual(
    ["auth_unavailable", "provider_retry_503", "provider_retry_503"].map((failureCode) => ({
      failureCode,
      providerInstanceId: "claudeAgent",
      model: "claude-opus-5-5",
    })),
  );
});

describe("autoRouteModeFor", () => {
  it("routes overnight between midnight and 08:00 local", () => {
    expect(autoRouteModeFor(new Date("2026-12-15T00:30:00"))).toBe("overnight");
    expect(autoRouteModeFor(new Date("2026-12-15T07:59:00"))).toBe("overnight");
    expect(autoRouteModeFor(new Date("2026-12-15T08:00:00"))).toBe("normal");
    expect(autoRouteModeFor(new Date("2026-12-15T23:30:00"))).toBe("normal");
  });
});

describe("resolveAutoModelRoute effort mapping", () => {
  it("rejects legacy routes and plans without a learned intent", async () => {
    const old = { router: "ettin", ...decision(), profileSource: "ettin" };
    const run = (body: object) =>
      runEttinRouteHttp(
        { prompt: "a delegated task", mode: "normal", timeoutMs: 300 },
        { env: {}, fetchFn: async () => Response.json(body) },
      );
    await expect(run(old)).rejects.toThrow("invalid ettin");
    const learned = { ...old, telemetry: { intent: "implementation" } };
    await expect(run({ ...learned, abstained: true })).rejects.toThrow("invalid ettin");
    await expect(run(learned)).resolves.toEqual(learned);
    expect(await leadPlanningHint("a", "b", async () => Response.json({ flow: "api" }))).toBe("");
  });

  it("sends the advertised settings for each model to Ettin", async () => {
    await runEttinRouteHttp(
      {
        prompt: "a delegated task",
        mode: "normal",
        timeoutMs: 300,
        availableProviders: [codex, claude],
      },
      {
        env: {},
        fetchFn: async (_url, init) => {
          expect(JSON.parse(String(init?.body)).availableProviders).toEqual([
            {
              instanceId: "codex",
              driver: "codex",
              enabled: true,
              models: [{ slug: "gpt-6.3-astra", efforts: ["low", "medium", "high"] }],
            },
            {
              instanceId: "claude",
              driver: "claudeAgent",
              enabled: true,
              models: ["claude-opus-5-5"],
            },
          ]);
          return Response.json({
            router: "ettin",
            ...decision(),
            telemetry: { intent: "implementation" },
          });
        },
      },
    );
  });

  it("inherits when Ettin is disabled without consulting a legacy prompt router", async () => {
    let attemptedCli = false;
    const result = await resolveAutoModelRoute({
      task: "Review the plan",
      availableProviders: [codex],
      env: {
        T3_ETTIN_ROUTE_OFF: "1",
        get T3_MODEL_ROUTER_RUNTIME(): string {
          attemptedCli = true;
          throw new Error("Unexpected CLI fallback");
        },
      },
      now: noon,
    });
    expect(result).toBeNull();
    expect(attemptedCli).toBe(false);
  });

  it("preserves xhigh through fallback and skips models that cannot deliver it", async () => {
    const sol = {
      slug: "gpt-6.2-sol",
      capabilities: {
        optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "xhigh" }] }],
      },
    } as const;
    const route = await resolveAutoModelRoute({
      task: "implement the feature",
      availableProviders: [{ ...codex, models: [...codex.models, sol] }],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({
          effort: "xhigh",
          fallbackChain: [{ provider: "codex", model: sol.slug, effort: "xhigh" }],
        }),
    });
    expect(route).toMatchObject({
      model: sol.slug,
      effort: "xhigh",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
  });

  it("maps codex effort to reasoningEffort", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement the feature",
      availableProviders: [codex],
      env: {},
      now: noon,
      runRouter: async () => decision(),
    });
    expect(route).toMatchObject({
      instanceId: "codex",
      provider: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      options: [{ id: "reasoningEffort", value: "high" }],
    });
  });

  it("maps claudeAgent effort to effort", async () => {
    const route = await resolveAutoModelRoute({
      task: "audit the change",
      availableProviders: [claude],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({ provider: "claudeAgent", model: "claude-opus-5-5", effort: "medium" }),
    });
    expect(route?.options).toEqual([{ id: "effort", value: "medium" }]);
  });

  it("maps antigravity effort to thought_level", async () => {
    const route = await resolveAutoModelRoute({
      task: "design the layout",
      availableProviders: [antigravity],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({ provider: "antigravity", model: "gemini-4-neon", effort: "high" }),
    });
    expect(route?.options).toEqual([{ id: "thought_level", value: "high" }]);
  });

  it("preserves a measured variant and falls back when that exact effort is missing", async () => {
    const pick = (level: string) =>
      resolveAutoModelRoute({
        task: "Check the proposal",
        availableProviders: [
          provider({
            instanceId: "opencode",
            driver: "opencode",
            models: [
              {
                slug: "muse/muse-ember-1.1",
                capabilities: {
                  optionDescriptors: [{ id: "variant", type: "select", options: [{ id: level }] }],
                },
              },
            ],
          }),
          codex,
        ],
        env: {},
        now: noon,
        runRouter: async () =>
          decision({
            provider: "muse",
            model: "muse-ember-1.1",
            effort: "max",
            fallbackChain: [{ provider: "codex", model: "gpt-6.3-astra", effort: "high" }],
          }),
      });
    expect(await pick("max")).toMatchObject({
      model: "muse/muse-ember-1.1",
      options: [{ id: "variant", value: "max" }],
    });
    expect(await pick("low")).toMatchObject({ model: "gpt-6.3-astra", effort: "high" });
  });

  it("omits effort for opencode without a variant descriptor", async () => {
    const route = await resolveAutoModelRoute({
      task: "rename the helper",
      availableProviders: [opencode],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({ provider: "opencode", model: "muse-ember-1.1-free", effort: "low" }),
    });
    expect(route?.options).toEqual([]);
  });

  it("omits effort the model's descriptors do not offer", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [antigravity],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({ provider: "antigravity", model: "gemini-4-neon", effort: "low" }),
    });
    expect(route?.options).toEqual([]);
  });

  it("resolves ember-router models onto the live opencode instance, never disabled muse", async () => {
    // Live shape: `muse` is disabled; `opencode` (enabled) advertises the
    // prefixed slugs `ember-router/muse-ember-1.1` and
    // `hydrogen-command/hydrogen-command`; antigravity advertises neon.
    const museDisabled = provider({
      instanceId: "muse",
      driver: "muse",
      enabled: false,
      models: [{ slug: "muse-ember-1.1" }],
    });
    const opencodeLive = provider({
      instanceId: "opencode",
      driver: "opencode",
      models: [
        { slug: "ember-router/muse-ember-1.1" },
        { slug: "hydrogen-command/hydrogen-command" },
        { slug: "muse-ember-1.1-free" },
      ],
    });
    const liveProviders = [museDisabled, opencodeLive, antigravity];

    const ember = await resolveAutoModelRoute({
      task: "fix the typo",
      availableProviders: liveProviders,
      env: {},
      now: noon,
      runRouter: async () => decision({ provider: "ember-router", model: "muse-ember-1.1" }),
    });
    expect(ember).toMatchObject({
      instanceId: "opencode",
      provider: "opencode",
      model: "ember-router/muse-ember-1.1",
      effort: "high",
      options: [],
    });

    const hydrogen = await resolveAutoModelRoute({
      task: "plan the migration",
      availableProviders: liveProviders,
      env: {},
      now: noon,
      runRouter: async () => decision({ provider: "hydrogen-command", model: "hydrogen-command" }),
    });
    expect(hydrogen).toMatchObject({
      instanceId: "opencode",
      provider: "opencode",
      model: "hydrogen-command/hydrogen-command",
      options: [],
    });

    const free = await resolveAutoModelRoute({
      task: "rename the helper",
      availableProviders: liveProviders,
      env: {},
      now: noon,
      runRouter: async () =>
        decision({ provider: "ember-router", model: "muse-ember-1.1-free", effort: "low" }),
    });
    expect(free).toMatchObject({
      instanceId: "opencode",
      provider: "opencode",
      model: "muse-ember-1.1-free",
      options: [],
    });
  });
});

describe("resolveAutoModelRoute fallback walking", () => {
  it("uses the account and advertised model selected by Ettin, including on fallback", () => {
    const slug = "gpt-6.2-sol";
    const model = {
      slug,
      capabilities: {
        optionDescriptors: [{ id: "reasoningEffort", type: "select", options: [{ id: "xhigh" }] }],
      },
    };
    const account = (instanceId: string) =>
      provider({ instanceId, driver: "codex", models: [model] });
    const target = (providerInstanceId: string) => ({ providerInstanceId, model: slug });
    const pick = decision({
      provider: "codex",
      model: slug,
      effort: "xhigh",
      t3_target: target("healthy"),
      fallbackChain: [
        { provider: "codex", model: slug, effort: "xhigh", t3_target: target("backup") },
      ],
    });
    expect(pickAutoRoute(pick, [account("outage"), account("healthy")])).toMatchObject({
      instanceId: "healthy",
      model: slug,
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    });
    expect(pickAutoRoute(pick, [account("outage"), account("backup")])?.instanceId).toBe("backup");
    expect(pickAutoRoute(pick, [account("outage")])).toBeNull();
  });

  it("requires the Vertex model slug and the requested variant", () => {
    const slug = "google-vertex/gemini-helium";
    const pick = decision({ provider: "opencode", model: slug, effort: "high" });
    const alias = {
      slug: "gemini-helium",
      aliases: [slug],
      capabilities: {
        optionDescriptors: [{ id: "variant", type: "select" as const, options: [{ id: "high" }] }],
      },
    };
    const opencode = (models: AutoRouteAvailableProvider["models"]) =>
      provider({ instanceId: "opencode", driver: "opencode", models });
    expect(pickAutoRoute(pick, [opencode([])])).toBeNull();
    expect(pickAutoRoute(pick, [opencode([alias])])).toBeNull();
    expect(pickAutoRoute(pick, [opencode([{ slug }])])).toBeNull();
    expect(pickAutoRoute(pick, [opencode([alias, { ...alias, slug }])])).toMatchObject({
      model: slug,
      options: [{ id: "variant", value: "high" }],
    });
  });

  it("walks the fallback chain past a provider that is not live", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [codex, claude],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({
          provider: "antigravity",
          model: "gemini-4-neon",
          fallbackChain: [
            { provider: "claudeAgent", model: "claude-opus-5-5", effort: "medium" },
            { provider: "codex", model: "gpt-6.3-astra", effort: "medium" },
          ],
        }),
    });
    expect(route).toMatchObject({
      instanceId: "claude",
      model: "claude-opus-5-5",
      options: [{ id: "effort", value: "medium" }],
    });
  });

  it("skips disabled instances and unadvertised models", async () => {
    const disabledCodex = provider({
      instanceId: "codex",
      driver: "codex",
      enabled: false,
      models: [{ slug: "gpt-6.3-astra" }],
    });
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [disabledCodex, codex],
      env: {},
      now: noon,
      runRouter: async () =>
        decision({
          model: "gpt-removed",
          fallbackChain: [{ provider: "codex", model: "gpt-6.3-astra", effort: "low" }],
        }),
    });
    // The primary model is not advertised anywhere, so routing lands on the
    // fallback — on the enabled instance, not the disabled one before it.
    expect(route?.instanceId).toBe("codex");
    expect(route?.effort).toBe("low");
  });

  it("returns null when no candidate is live", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [opencode],
      env: {},
      now: noon,
      runRouter: async () => decision(),
    });
    expect(route).toBeNull();
  });
});

describe("resolveAutoModelRoute fail-open", () => {
  it("returns null when the router throws", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [codex],
      env: {},
      now: noon,
      runRouter: async () => {
        throw new Error("router down");
      },
    });
    expect(route).toBeNull();
  });

  it("returns null on malformed router output", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [codex],
      env: {},
      now: noon,
      runRouter: async () => ({ nope: true }),
    });
    expect(route).toBeNull();
  });

  it("returns null when the router exceeds the timeout", async () => {
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [codex],
      env: {},
      now: noon,
      timeoutMs: 20,
      runRouter: () => new Promise(() => {}),
    });
    expect(route).toBeNull();
  });

  it("bypasses routing entirely when T3_AUTO_ROUTE_OFF=1", async () => {
    let called = false;
    const route = await resolveAutoModelRoute({
      task: "implement",
      availableProviders: [codex],
      env: { T3_AUTO_ROUTE_OFF: "1" },
      now: noon,
      runRouter: async () => {
        called = true;
        return decision();
      },
    });
    expect(route).toBeNull();
    expect(called).toBe(false);
  });
});

describe("brief extraction", () => {
  it("expands only a personal handoff and keeps the task ending in direct and batch routing", async () => {
    const file = NodeOS.homedir().replaceAll("\\", "/") + "/.handoffs/project/issue-1/brief.md";
    for (const isBatch of [false, true]) {
      let seenPrompt = "";
      const reads: string[] = [];
      const route = await resolveAutoModelRoute({
        task: 'Read README.md then "~/.handoffs/project/issue-1/brief.md" and report only.',
        isBatch,
        availableProviders: [codex],
        env: {},
        now: noon,
        readBriefText: async (filePath) => {
          reads.push(filePath);
          return "x".repeat(5_000);
        },
        runRouter: async ({ prompt }) => {
          seenPrompt = prompt;
          return decision();
        },
      });
      expect(route?.model).toBe("gpt-6.3-astra");
      expect(reads.map((name) => name.replaceAll("\\", "/"))).toEqual([file]);
      expect(seenPrompt).toBe(
        "Read README.md then \n\n" + "x".repeat(4096) + "\n\n and report only.",
      );
    }
  });

  it("never opens other documents, traversal paths, suffixes or alternate streams", async () => {
    const reads: string[] = [];
    for (const task of [
      "Read README.md",
      "Read ../.handoffs/project/job/brief.md",
      "Read ~/.handoffs/project/job/brief.md.old",
      "Read ~/.handoffs/project/job/brief.md:stream",
      "Read ~/.handoffs/project/job/brief.md/ignored",
      "Read ~/.handoffs/project/job/context.md",
      "Read ~/.handoffs/project/sub/job/brief.md",
      "Read ~/.handoffs/project/job/../job/brief.md",
      "Read ~/.handoffs/project/job/brief.md?query",
    ]) {
      expect(
        await promptWithBriefContext(task, NodeOS.homedir(), async (file) => {
          reads.push(file);
          return "private";
        }),
      ).toBe(task);
    }
    expect(reads).toEqual([]);
  });

  it("leaves the original task intact on a missing handoff", async () => {
    const task = "Read ~/.handoffs/project/job/brief.md";
    const prompt = await promptWithBriefContext(task, undefined, async () => {
      throw new Error("gone");
    });
    expect(prompt).toBe(task);
  });
});

describe("/log-route decision & outcome logging (mock fetch only)", () => {
  const capturingFetch = () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    return { calls, fetchFn };
  };

  it("dispatch records and posts the /log-route decision schema", async () => {
    const { calls, fetchFn } = capturingFetch();
    const decisionId = await logAutoRouteDecision(
      {
        taskId: "task-log-dispatch",
        modelVersion: "ettin-v2-fp16",
        taskComplexity: "bounded_impl",
        taskVec: { complexity: 0.7, coding: 0.9 },
        chosenProvider: "codex",
        chosenModel: "gpt-6.3-astra",
        chosenEffort: "high",
        project: "tokens-and-context",
        promptPreview: "implement the thing",
        threadId: "thread-parent",
        childThreadId: "thread-child",
        now: 1_000,
      },
      { fetchFn, env: {} },
    );
    expect(decisionId).toBe("rt-task:task-log-dispatch");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("http://127.0.0.1:47842/log-route");
    expect(calls[0]?.body).toMatchObject({
      decisionId: "rt-task:task-log-dispatch",
      taskId: "task-log-dispatch",
      childThreadId: "thread-child",
      stream: "delegate_task",
      modelVersion: "ettin-v2-fp16",
      task_complexity: "bounded_impl",
      task_vec: { complexity: 0.7, coding: 0.9 },
      chosenProvider: "codex",
      chosenModel: "gpt-6.3-astra",
      chosenEffort: "high",
      project: "tokens-and-context",
      promptPreview: "implement the thing",
      threadId: "thread-parent",
    });
    expect(calls[0]?.body.outcome).toBeUndefined();
    expect(calls[0]?.body.executedModel).toBeUndefined();
  });

  it("dispatch posts Ettin's reasons so the Ettin page can say why", async () => {
    const { calls, fetchFn } = capturingFetch();
    await logAutoRouteDecision(
      {
        taskId: "task-log-why",
        chosenProvider: "codex",
        chosenModel: "gpt-6.3-astra",
        chosenEffort: "high",
        why: ["learned routing intent: Implementation", 7, "effort high"],
        now: 1_000,
      },
      { fetchFn, env: {} },
    );
    expect(calls[0]?.body.why).toEqual(["learned routing intent: Implementation", "effort high"]);
  });

  it("settlement pops the task, computes wall_ms, and re-posts the full row with the outcome", async () => {
    const { calls, fetchFn } = capturingFetch();
    await logAutoRouteDecision(
      {
        taskId: "task-log-settle",
        taskVec: { complexity: 0.4 },
        chosenProvider: "claudeAgent",
        chosenModel: "claude-opus-5-5",
        chosenEffort: "medium",
        promptPreview: "audit it",
        stream: "delegate_batch",
        now: 2_000,
      },
      { fetchFn, env: {} },
    );
    const posted = await recordAutoRouteSettlement(
      {
        taskId: "task-log-settle",
        childThreadId: "thread-admitted-later",
        executedProvider: "fallback-instance",
        executedModel: "fallback-model",
        executedEffort: runEffort([{ id: "thought_level", value: "high" }]),
        outcome: "completed",
        grossUncached: 12_345,
        outputTok: 678,
        now: 5_500,
      },
      { fetchFn, env: {} },
    );
    expect(posted).toBe(true);
    expect(calls).toHaveLength(2);
    // INSERT OR REPLACE on the daemon: the settlement post must resend the
    // original decision fields alongside the outcome.
    expect(calls[1]?.body).toMatchObject({
      decisionId: "rt-task:task-log-settle",
      stream: "delegate_batch",
      taskId: "task-log-settle",
      childThreadId: "thread-admitted-later",
      executedProvider: "fallback-instance",
      executedModel: "fallback-model",
      executedEffort: "high",
      task_vec: { complexity: 0.4 },
      chosenProvider: "claudeAgent",
      chosenModel: "claude-opus-5-5",
      chosenEffort: "medium",
      outcome: "completed",
      grossUncached: 12_345,
      outputTok: 678,
      wallMs: 3_500,
    });

    // Popped: a second settlement for the same task is a zero-op.
    const again = await recordAutoRouteSettlement(
      { taskId: "task-log-settle", outcome: "failed", now: 9_999 },
      { fetchFn, env: {} },
    );
    expect(again).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("abstains on missing or conflicting run effort", () => {
    expect(runEffort(undefined)).toBeUndefined();
    expect(runEffort([{ id: "variant", value: "custom" }])).toBeUndefined();
    expect(
      runEffort([
        { id: "effort", value: "medium" },
        { id: "reasoningEffort", value: "high" },
      ]),
    ).toBeUndefined();
  });

  it("treats an unrecognized taskId as a zero-op (no HTTP call)", async () => {
    const { calls, fetchFn } = capturingFetch();
    const posted = await recordAutoRouteSettlement(
      { taskId: "task-never-auto-routed", outcome: "completed", now: 10_000 },
      { fetchFn, env: {} },
    );
    expect(posted).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("fails completely open on network error and timeout", async () => {
    let attempts = 0;
    const throwingFetch = (async () => {
      attempts++;
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const decisionId = await logAutoRouteDecision(
      {
        taskId: "task-log-down",
        chosenProvider: "codex",
        chosenModel: "gpt-6.3-astra",
        chosenEffort: "high",
        now: 1_000,
      },
      { fetchFn: throwingFetch, env: {} },
    );
    expect(decisionId).toBe("rt-task:task-log-down");
    await expect(
      recordAutoRouteSettlement(
        { taskId: "task-log-down", outcome: "failed", now: 2_000 },
        { fetchFn: throwingFetch, env: {} },
      ),
    ).resolves.toBe(false);
    expect(attempts).toBe(3); // Dispatch, settlement and one bounded settlement retry.
    const { calls, fetchFn } = capturingFetch();
    await expect(
      recordAutoRouteSettlement(
        { taskId: "task-log-down", outcome: "failed", now: 8_000 },
        { fetchFn, env: {} },
      ),
    ).resolves.toBe(true);
    expect(calls[0]?.body).toMatchObject({
      decisionId: "rt-task:task-log-down",
      taskId: "task-log-down",
      outcome: "failed",
      wallMs: 1_000,
    });

    const hangingFetch = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("AbortError")));
      })) as unknown as typeof fetch;
    await expect(
      postAutoRouteLog(
        {
          decisionId: "rt-test-timeout",
          stream: "delegate_task",
          task_vec: {},
          modelVersion: "v1",
          chosenProvider: "codex",
          chosenModel: "gpt-6.3-astra",
          chosenEffort: "high",
          promptPreview: "",
        },
        { fetchFn: hangingFetch, env: {}, timeoutMs: 20 },
      ),
    ).resolves.toBe(false);
  });

  it("honors T3_AUTO_ROUTE_LOG_OFF=1 without any HTTP call", async () => {
    const { calls, fetchFn } = capturingFetch();
    const env = { T3_AUTO_ROUTE_LOG_OFF: "1" };
    const decisionId = await logAutoRouteDecision(
      {
        taskId: "task-log-off",
        chosenProvider: "codex",
        chosenModel: "gpt-6.3-astra",
        chosenEffort: "high",
        now: 1_000,
      },
      { fetchFn, env },
    );
    expect(decisionId).toBeNull();
    const posted = await recordAutoRouteSettlement(
      { taskId: "task-log-off", outcome: "interrupted", now: 2_000 },
      { fetchFn, env },
    );
    expect(posted).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("never leaks a live HTTP call from a test environment without injection", async () => {
    // No fetchFn and no explicit URL under a vitest-style env: fail-open no-op
    // instead of dialing the real daemon at 127.0.0.1:47842.
    const posted = await postAutoRouteLog(
      {
        decisionId: "rt-test-no-leak",
        stream: "delegate_task",
        task_vec: {},
        modelVersion: "v1",
        chosenProvider: "codex",
        chosenModel: "gpt-6.3-astra",
        chosenEffort: "high",
        promptPreview: "",
      },
      { env: { VITEST: "true", NODE_ENV: "test" } },
    );
    expect(posted).toBe(false);
  });
});

describe("nonOpusFallback (Ettin down, slow, and up)", () => {
  const catalog: AutoRouteAvailableProvider[] = [
    provider({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      models: [
        { slug: "claude-opus-5-6" },
        { slug: "claude-fable-1" },
        { slug: "claude-sonnet-5-6" },
      ],
    }),
    provider({
      instanceId: "antigravity",
      driver: "antigravity",
      models: [{ slug: "gemini-helium" }],
    }),
  ];

  it("never picks Opus or Fable when Ettin is down", async () => {
    const consulted = await consultEttin({
      task: "research what breaks at $0 OpenRouter",
      availableProviders: catalog,
      env: {},
      runRouter: async () => {
        throw new Error("ECONNREFUSED 127.0.0.1:47842");
      },
    });
    expect(consulted.kind).toBe("failed");
    const fb = nonOpusFallback(catalog);
    expect(fb).toEqual({
      instanceId: "antigravity",
      provider: "antigravity",
      model: "gemini-helium",
    });
    expect(isOpusModel(fb!.model)).toBe(false);
  });

  it("falls back off Opus when Ettin is slow (times out)", async () => {
    const consulted = await consultEttin({
      task: "research what breaks at $0 OpenRouter",
      availableProviders: catalog,
      timeoutMs: 25,
      env: {},
      runRouter: async () =>
        new Promise<AutoRouteDecision>(() => {
          // Never resolves (simulates hung/slow daemon during swap).
        }),
    });
    expect(consulted.kind).toBe("failed");
    const fb = nonOpusFallback([catalog[0]!]);
    expect(fb).toEqual({
      instanceId: "claudeAgent",
      provider: "claudeAgent",
      model: "claude-sonnet-5-6",
    });
  });

  it("uses Ettin's exact pick when Ettin is up", async () => {
    const consulted = await consultEttin({
      task: "research what breaks at $0 OpenRouter",
      availableProviders: catalog,
      env: {},
      runRouter: async () =>
        decision({
          provider: "antigravity",
          model: "gemini-helium",
          effort: "medium",
          telemetry: { intent: "Support" },
        }),
    });
    expect(consulted.kind).toBe("routed");
    if (consulted.kind === "routed") {
      expect(consulted.route.model).toBe("gemini-helium");
    }
  });

  it("returns null when only Opus or Fable exist so caller refuses instead of inheriting Opus", () => {
    const onlyBlocked: AutoRouteAvailableProvider[] = [
      provider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: "claude-opus-5-6" }, { slug: "claude-fable-1" }],
      }),
    ];
    expect(nonOpusFallback(onlyBlocked)).toBeNull();
  });
});
