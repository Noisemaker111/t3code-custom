import { describe, expect, it } from "@effect/vitest";

import {
  autoRouteModeFor,
  promptWithBriefContext,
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
  it("enables model auto, the env opt-in, and nothing else", () => {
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
    expect(shouldAutoRoute({ target: {}, env: {} })).toBe(false);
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

describe("autoRouteModeFor", () => {
  it("routes overnight between midnight and 08:00 local", () => {
    expect(autoRouteModeFor(new Date("2026-12-15T00:30:00"))).toBe("overnight");
    expect(autoRouteModeFor(new Date("2026-12-15T07:59:00"))).toBe("overnight");
    expect(autoRouteModeFor(new Date("2026-12-15T08:00:00"))).toBe("normal");
    expect(autoRouteModeFor(new Date("2026-12-15T23:30:00"))).toBe("normal");
  });
});

describe("resolveAutoModelRoute effort mapping", () => {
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

  it("omits effort for opencode", async () => {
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
  it("passes the brief's first 4 KB to the router", async () => {
    let seenPrompt = "";
    const brief = `Real task: ${"x".repeat(5_000)}`;
    const route = await resolveAutoModelRoute({
      task: "Do this C:\\tmp\\brief.md",
      cwd: "C:\\work",
      availableProviders: [codex],
      env: {},
      now: noon,
      readBriefText: async (filePath) => {
        expect(filePath).toBe("C:\\tmp\\brief.md");
        return brief;
      },
      runRouter: async ({ prompt }) => {
        seenPrompt = prompt;
        return decision();
      },
    });
    expect(route?.model).toBe("gpt-6.3-astra");
    expect(seenPrompt).toContain("Real task:");
    expect(seenPrompt.length).toBeLessThanOrEqual("Do this C:\\tmp\\brief.md\n\n".length + 4_096);
  });

  it("falls back to the raw task when the brief cannot be read", async () => {
    const prompt = await promptWithBriefContext(
      "Do this C:\\tmp\\missing.md",
      undefined,
      async () => {
        throw new Error("gone");
      },
    );
    expect(prompt).toBe("Do this C:\\tmp\\missing.md");
  });

  it("leaves brief-free tasks untouched", async () => {
    const prompt = await promptWithBriefContext("just fix the typo", undefined, async () => {
      throw new Error("must not be called");
    });
    expect(prompt).toBe("just fix the typo");
  });
});
