import { afterEach, describe, expect, it, vi } from "@effect/vitest";

import {
  captureJonRulingFireAndForget,
  clearThreadRulingsDedup,
  fetchTurnMemoryRulings,
} from "./EttinMemoryRulings.ts";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.restoreAllMocks();
});

describe("captureJonRulingFireAndForget", () => {
  it("ignores non-person, scheduled, inter-thread, and too-short messages", () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), ...(init === undefined ? {} : { init }) });
      return Response.json({ ok: true });
    }) as typeof fetch;

    captureJonRulingFireAndForget({
      text: "Always keep rulings appended at the end of the turn.",
      sentByPerson: false,
      project: "t3code-custom",
      sourceId: "msg-1",
      fetchFn,
    });
    captureJonRulingFireAndForget({
      text: "short note",
      sentByPerson: true,
      project: "t3code-custom",
      sourceId: "msg-2",
      fetchFn,
    });

    expect(calls).toHaveLength(0);
  });

  it("posts person-sent rulings to /rulings/capture and respects ETTIN_MEMORY_RULINGS_OFF", () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
      });
      return Response.json({ ok: true });
    }) as typeof fetch;

    captureJonRulingFireAndForget({
      text: "Never restart T3 before landing the commit.",
      sentByPerson: true,
      project: "t3code-custom",
      sourceId: "msg-3",
      ettinUrl: "http://127.0.0.1:49999/",
      fetchFn,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: "http://127.0.0.1:49999/rulings/capture",
      body: {
        text: "Never restart T3 before landing the commit.",
        sentByPerson: true,
        project: "t3code-custom",
        sourceId: "msg-3",
      },
    });

    process.env.ETTIN_MEMORY_RULINGS_OFF = "1";
    captureJonRulingFireAndForget({
      text: "This capture must be suppressed while off.",
      sentByPerson: true,
      fetchFn,
    });
    expect(calls).toHaveLength(1);
  });

  it("never calls global fetch in test environments when fetchFn is omitted", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ ok: true }));
    captureJonRulingFireAndForget({
      text: "Never leak a live request in vitest.",
      sentByPerson: true,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("never throws when fetchFn throws synchronously or rejects", async () => {
    expect(() =>
      captureJonRulingFireAndForget({
        text: "Synchronous throw should be swallowed cleanly.",
        sentByPerson: true,
        fetchFn: (() => {
          throw new Error("boom");
        }) as typeof fetch,
      }),
    ).not.toThrow();

    expect(() =>
      captureJonRulingFireAndForget({
        text: "Async rejection should be swallowed cleanly.",
        sentByPerson: true,
        fetchFn: (async () => {
          throw new Error("offline");
        }) as typeof fetch,
      }),
    ).not.toThrow();

    await Promise.resolve();
  });
});

describe("fetchTurnMemoryRulings", () => {
  it("sends the turn_start rulings_only payload, deduplicates per thread, and re-allows after compaction", async () => {
    const threadId = "thread-dedup-test";
    clearThreadRulingsDedup(threadId);
    const seenBodies: Array<Record<string, unknown>> = [];
    const seenUrls: Array<string> = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrls.push(String(url));
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      seenBodies.push(body);
      const already = new Set(body.alreadyInjected as ReadonlyArray<string>);
      if (already.has("r-1")) {
        return Response.json({ rulingsBlock: "", rulings: [] });
      }
      return Response.json({
        rulingsBlock: "  <memory-rulings>\n- Append rulings at the tail.\n</memory-rulings>  ",
        rulings: [{ id: "r-1" }, { id: "r-2" }],
      });
    }) as typeof fetch;

    const first = await fetchTurnMemoryRulings({
      prompt: `  ${"Investigate the turn start prompt prefix behavior ".repeat(40)}`,
      project: "t3code-custom",
      threadId,
      harness: "claudeAgent",
      isCompaction: false,
      fetchFn,
    });
    expect(first).toBe("<memory-rulings>\n- Append rulings at the tail.\n</memory-rulings>");
    expect(seenUrls[0]).toBe("http://127.0.0.1:47842/inject");
    expect(seenBodies[0]).toMatchObject({
      mode: "rulings_only",
      timing: "turn_start",
      harness: "claudeAgent",
      project: "t3code-custom",
      threadId,
      alreadyInjected: [],
    });
    expect(seenBodies[0]?.prompt).toHaveLength(1200);

    const second = await fetchTurnMemoryRulings({
      prompt: "Follow up on the same thread without compacting yet.",
      project: "t3code-custom",
      threadId,
      harness: "codex",
      isCompaction: false,
      fetchFn,
    });
    expect(second).toBe("");
    expect(seenBodies[1]?.alreadyInjected).toEqual(["r-1", "r-2"]);

    const otherThread = await fetchTurnMemoryRulings({
      prompt: "Same ruling should still apply on a different thread.",
      project: "t3code-custom",
      threadId: "thread-other-test",
      harness: "opencode",
      isCompaction: false,
      fetchFn,
    });
    expect(otherThread).toBe("<memory-rulings>\n- Append rulings at the tail.\n</memory-rulings>");
    clearThreadRulingsDedup("thread-other-test");

    const onCompaction = await fetchTurnMemoryRulings({
      prompt: "Compaction turn clears dedup and returns empty.",
      project: "t3code-custom",
      threadId,
      harness: "claudeAgent",
      isCompaction: true,
      fetchFn,
    });
    expect(onCompaction).toBe("");
    expect(seenBodies).toHaveLength(3);

    const afterCompaction = await fetchTurnMemoryRulings({
      prompt: "After compaction the rulings should resurface cleanly.",
      project: "t3code-custom",
      threadId,
      harness: "antigravity",
      isCompaction: false,
      fetchFn,
    });
    expect(afterCompaction).toBe(
      "<memory-rulings>\n- Append rulings at the tail.\n</memory-rulings>",
    );
    expect(seenBodies[3]?.alreadyInjected).toEqual([]);
    clearThreadRulingsDedup(threadId);
  });

  it("caps the per-thread dedup map at 500 threads and evicts the oldest entry", async () => {
    const seenByThread = new Map<string, ReadonlyArray<string>>();
    const fetchFn = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        threadId: string;
        alreadyInjected: ReadonlyArray<string>;
      };
      seenByThread.set(body.threadId, body.alreadyInjected);
      return Response.json({
        rulingsBlock: "rule block",
        rulings: [{ id: `rule-${body.threadId}` }],
      });
    }) as typeof fetch;

    for (let i = 0; i < 501; i += 1) {
      await fetchTurnMemoryRulings({
        prompt: `Prompt number ${i} long enough to pass the minimum length.`,
        threadId: `cap-thread-${i}`,
        harness: "ember",
        isCompaction: false,
        fetchFn,
      });
    }

    await fetchTurnMemoryRulings({
      prompt: "Check whether oldest thread was evicted from dedup map.",
      threadId: "cap-thread-0",
      harness: "ember",
      isCompaction: false,
      fetchFn,
    });
    expect(seenByThread.get("cap-thread-0")).toEqual([]);

    await fetchTurnMemoryRulings({
      prompt: "Check whether newest thread stayed inside dedup map.",
      threadId: "cap-thread-500",
      harness: "ember",
      isCompaction: false,
      fetchFn,
    });
    expect(seenByThread.get("cap-thread-500")).toEqual(["rule-cap-thread-500"]);

    for (let i = 0; i < 501; i += 1) {
      clearThreadRulingsDedup(`cap-thread-${i}`);
    }
  });

  it("respects short prompts, ETTIN_MEMORY_RULINGS_OFF, test network guard, errors, invalid JSON, and timeouts", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ rulingsBlock: "should not run", rulings: [] }));

    expect(
      await fetchTurnMemoryRulings({
        prompt: "Long enough prompt without fetchFn in tests.",
        threadId: "guard-thread",
        harness: "codex",
        isCompaction: false,
      }),
    ).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();

    let called = 0;
    const countingFetch = (async () => {
      called += 1;
      return Response.json({ rulingsBlock: "rule", rulings: [{ id: "r" }] });
    }) as typeof fetch;

    expect(
      await fetchTurnMemoryRulings({
        prompt: "too short",
        threadId: "short-thread",
        harness: "codex",
        isCompaction: false,
        fetchFn: countingFetch,
      }),
    ).toBe("");
    expect(called).toBe(0);

    process.env.ETTIN_MEMORY_RULINGS_OFF = "1";
    expect(
      await fetchTurnMemoryRulings({
        prompt: "Disabled via env var should return empty string.",
        threadId: "off-thread",
        harness: "codex",
        isCompaction: false,
        fetchFn: countingFetch,
      }),
    ).toBe("");
    expect(called).toBe(0);
    delete process.env.ETTIN_MEMORY_RULINGS_OFF;

    expect(
      await fetchTurnMemoryRulings({
        prompt: "HTTP 500 should fail open and return empty string.",
        threadId: "err-thread",
        harness: "codex",
        isCompaction: false,
        fetchFn: (async () => new Response("oops", { status: 500 })) as typeof fetch,
      }),
    ).toBe("");

    expect(
      await fetchTurnMemoryRulings({
        prompt: "Invalid JSON should fail open and return empty string.",
        threadId: "json-thread",
        harness: "codex",
        isCompaction: false,
        fetchFn: (async () => new Response("{not-json", { status: 200 })) as typeof fetch,
      }),
    ).toBe("");

    expect(
      await fetchTurnMemoryRulings({
        prompt: "Hanging fetch should time out cleanly and return empty.",
        threadId: "timeout-thread",
        harness: "codex",
        isCompaction: false,
        timeoutMs: 20,
        fetchFn: (() => new Promise<Response>(() => {})) as typeof fetch,
      }),
    ).toBe("");

    expect(
      await fetchTurnMemoryRulings({
        prompt: "Rejected fetch should fail open and return empty string.",
        threadId: "reject-thread",
        harness: "codex",
        isCompaction: false,
        fetchFn: (async () => {
          throw new Error("ECONNREFUSED");
        }) as typeof fetch,
      }),
    ).toBe("");
  });
});
