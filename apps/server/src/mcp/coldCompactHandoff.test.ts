// oxlint-disable effecttsgo/node-builtin-import -- temp dir, git fixture, and sqlite fixture tests use plain node modules
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  buildColdCompactHandoff,
  buildEttinLearnings,
  extractHumanMessages,
  extractThreadHandoffArtifacts,
  findRelatedMemoryPasses,
  formatPriorThreadFindings,
  loadCompactionRulings,
  postMemoryPassToEttin,
  probeGitDelta,
  resolvePromptCacheTtlMinutes,
  verifyColdCompactMustKeep,
  writeMemoryPass,
  type ColdCompactHandoffInput,
  type MemoryPassRecord,
} from "./coldCompactHandoff.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("coldCompactHandoff", () => {
  it("resolves empirical prompt-cache TTL windows across providers", () => {
    expect(resolvePromptCacheTtlMinutes("claudeAgent claude-opus-4-6")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("anthropic claude-sonnet-4")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("codex gpt-5.4")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("openai gpt-5-codex")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("muse muse-ember-1.1")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("vertex ember-fast")).toBe(55);
    expect(resolvePromptCacheTtlMinutes("antigravity gemini-2.5-pro")).toBe(15);
    expect(resolvePromptCacheTtlMinutes("google gemini-3-flash")).toBe(15);
    expect(resolvePromptCacheTtlMinutes("opencode deepseek-r1")).toBe(15);
  });

  it("includes all 6 must-keep sections deterministically and passes verifyColdCompactMustKeep", async () => {
    const tmp = makeTempDir("t3-handoff-verify-");
    const input: ColdCompactHandoffInput = {
      threadId: "thread-must-keep-1",
      threadTitle: "Upgrade cold wake compaction",
      projectTitle: "t3code-custom",
      usedTokens: 82_000,
      idleMinutes: 64,
      reason: "cold-cache",
      archiveDir: tmp,
      messages: [
        { role: "user", text: "Never drop dead ends or Jon's exact words during compaction." },
        {
          role: "user",
          text: '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]\nDo step 1',
        },
        {
          role: "user",
          text: "Delegated task node:delegated-task:abc [completed]:\nFinished audit.",
        },
        {
          role: "user",
          text: "The thread you launched, [Demo](t3-thread://v2/e/t), ended: completed.",
        },
        {
          role: "user",
          text: 'Background command "door" completed (exit code 0)',
        },
        {
          role: "user",
          text: "<CONTEXT_HANDOFF>\nOld compacted blob that must not count as human speech\n</CONTEXT_HANDOFF>",
        },
        { role: "user", text: "<PRIOR_THREAD_FINDINGS>\nOld prior blob\n</PRIOR_THREAD_FINDINGS>" },
        { role: "assistant", text: "Inspecting coldCompactHandoff.ts." },
        { role: "user", text: "Keep Claude and Codex TTL at 55 minutes." },
        { role: "assistant", text: "Updated TTL table and added tests." },
      ],
      rulings: [
        {
          id: "#42",
          date: "2026-12-20",
          scope: "global",
          text: "Do not touch live userdata during tests.",
        },
      ],
      failedCommands: [
        {
          cmd: "vp test run apps/server/src/mcp/coldCompactHandoff.test.ts",
          errorLine: "AssertionError: expected 10 to be 55",
        },
      ],
      modifiedFiles: [
        "apps/server/src/mcp/coldCompactHandoff.ts",
        "apps/server/src/mcp/OrchestratorMcpService.ts",
      ],
      verifiedReceipts: [
        {
          cmd: "vp test run apps/server/src/mcp/projectAsk.test.ts",
          summary: "4 passed",
        },
      ],
      runningJobs: ["subagent (running): Audit knip exports"],
      gitDelta: {
        branch: "feat/workspace-tabs",
        head: "1feabe2912",
        dirty: 3,
        commitsSinceLastRun: ["1feabe2912 fix(web): stop VCS status resubscribe storm"],
      },
      fetchImpl: (async () => {
        throw new Error("ember offline");
      }) as typeof fetch,
    };

    expect(extractHumanMessages(input.messages)).toEqual([
      "Never drop dead ends or Jon's exact words during compaction.",
      "Keep Claude and Codex TTL at 55 minutes.",
    ]);

    const naiveSummary =
      "<CONTEXT_HANDOFF>\nWorked on compaction stuff and updated some files.\n</CONTEXT_HANDOFF>";
    const naiveCheck = verifyColdCompactMustKeep(input, naiveSummary);
    expect(naiveCheck.ok).toBe(false);
    expect(naiveCheck.missing.some((item) => item.startsWith("human-ask:"))).toBe(true);
    expect(naiveCheck.missing).toContain("ruling: #42");
    expect(naiveCheck.missing).toContain(
      "failed-command: vp test run apps/server/src/mcp/coldCompactHandoff.test.ts",
    );
    expect(naiveCheck.missing).toContain(
      "modified-file: apps/server/src/mcp/coldCompactHandoff.ts",
    );
    expect(naiveCheck.missing).toContain(
      "verified-receipt: vp test run apps/server/src/mcp/projectAsk.test.ts",
    );
    expect(naiveCheck.missing).toContain("running-job: subagent (running): Audit knip exports");
    expect(naiveCheck.missing).toContain(
      "git-commit: 1feabe2912 fix(web): stop VCS status resubscribe storm",
    );

    const handoff = await buildColdCompactHandoff(input);
    expect(handoff.mode).toBe("deterministic");
    expect(handoff.archivePath).toContain(tmp);
    expect(handoff.packet).toContain("## 1. Jon's Exact Words & Standing Rulings");
    expect(handoff.packet).toContain("## 2. What Was Tried & Failed (Dead-End Ledger)");
    expect(handoff.packet).toContain("## 3. Verified Outcomes, Modified Files & Refs");
    expect(handoff.packet).toContain("## 4. Open Work & Running Jobs");
    expect(handoff.packet).toContain("## 5. What Changed Since Last Run");
    expect(handoff.packet).toContain("## 6. Anchored Summary & Most Recent Turns");
    expect(handoff.packet).not.toContain("Old compacted blob that must not count");
    expect(verifyColdCompactMustKeep(input, handoff.packet)).toEqual({
      ok: true,
      missing: [],
    });
  });

  it("reads active survives_compaction=1 rulings for global and matching project scopes fail-open", () => {
    const tmp = makeTempDir("t3-rulings-");
    const dbPath = NodePath.join(tmp, "rulings.sqlite");
    const db = new NodeSqlite.DatabaseSync(dbPath);
    try {
      db.exec(`
        CREATE TABLE rulings (
          id TEXT PRIMARY KEY,
          date TEXT NOT NULL,
          scope TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL,
          survives_compaction INTEGER NOT NULL
        );
      `);
      const insert = db.prepare(
        "INSERT INTO rulings (id, date, scope, text, status, survives_compaction) VALUES (?, ?, ?, ?, ?, ?)",
      );
      insert.run("#1", "2026-12-01", "global", "Global durable rule", "active", 1);
      insert.run("#2", "2026-12-02", "t3code-custom", "Project durable rule", "active", 1);
      insert.run("#3", "2026-12-03", "global", "Superseded rule", "superseded", 1);
      insert.run("#4", "2026-12-04", "global", "Non-surviving rule", "active", 0);
      insert.run("#5", "2026-12-05", "other-project", "Other project rule", "active", 1);
    } finally {
      db.close();
    }

    const loaded = loadCompactionRulings("t3code-custom", dbPath);
    expect(loaded.map((r) => r.id)).toEqual(["#2", "#1"]);

    const prevEnv = process.env.ETTIN_RULINGS_DB;
    try {
      process.env.ETTIN_RULINGS_DB = dbPath;
      expect(loadCompactionRulings("T3Code Custom").map((r) => r.id)).toEqual(["#2", "#1"]);
      process.env.ETTIN_RULINGS_DB = NodePath.join(tmp, "does-not-exist.sqlite");
      expect(loadCompactionRulings("t3code-custom")).toEqual([]);
    } finally {
      if (prevEnv === undefined) delete process.env.ETTIN_RULINGS_DB;
      else process.env.ETTIN_RULINGS_DB = prevEnv;
    }

    expect(loadCompactionRulings("t3code-custom", NodePath.join(tmp, "missing.sqlite"))).toEqual(
      [],
    );
  });

  it("extracts failed commands, modified files, verified receipts, and active jobs from records", () => {
    const artifacts = extractThreadHandoffArtifacts({
      turnItems: [
        {
          type: "file_change",
          status: "completed",
          fileName: "apps/server/src/mcp/coldCompactHandoff.ts",
          changes: [{ path: "apps/server/src/mcp/OrchestratorMcpService.ts" }],
        },
        {
          type: "command_execution",
          status: "completed",
          input: "vp test run apps/server/src/mcp/projectAsk.test.ts",
          output: "Test Files 1 passed\nTests 4 passed",
          exitCode: 0,
        },
        {
          type: "command_execution",
          status: "failed",
          input: "door land",
          output: "stdout line\nError: knip found unused export foo",
          exitCode: 1,
        },
        {
          type: "command_execution",
          status: "running",
          input: "vp run build",
        },
        {
          type: "dynamic_tool",
          status: "failed",
          toolName: "mcp_custom_check",
          output: { error: "connection refused" },
        },
      ],
      subagents: [
        { id: "sub-1", title: "Verify handoff", status: "running" },
        { id: "sub-2", title: "Done worker", status: "completed" },
      ],
      pendingBackgroundTasks: [{ kind: "monitor", taskId: "mon-1", description: "Watch CI build" }],
    });

    expect(artifacts.modifiedFiles).toEqual([
      "apps/server/src/mcp/coldCompactHandoff.ts",
      "apps/server/src/mcp/OrchestratorMcpService.ts",
    ]);
    expect(artifacts.verifiedReceipts).toEqual([
      {
        cmd: "vp test run apps/server/src/mcp/projectAsk.test.ts",
        summary: "Tests 4 passed",
      },
    ]);
    expect(artifacts.failedCommands).toEqual([
      { cmd: "door land", errorLine: "Error: knip found unused export foo" },
      { cmd: "mcp_custom_check", errorLine: "connection refused" },
    ]);
    expect(artifacts.runningJobs).toEqual([
      "command (running): vp run build",
      "subagent (running): Verify handoff",
      "monitor: Watch CI build",
    ]);
  });

  it("writes and retrieves related memory passes while ignoring unrelated, stale, other-project, and self matches", () => {
    const tmp = makeTempDir("t3-memory-pass-");
    const nowMs = Date.parse("2026-12-21T20:00:00.000Z");

    const matching: MemoryPassRecord = {
      threadId: "thread-cache-old",
      threadTitle: "Fix prompt cache expiration handoff in Claude adapter",
      projectTitle: "t3code-custom",
      writtenAt: "2026-12-20T18:00:00.000Z",
      reason: "cold-cache",
      humanAsks: ["Keep prompt cache TTL aligned with measured retention"],
      failedCommands: [{ cmd: "vp test run cache", errorLine: "expired too early" }],
      modifiedFiles: ["apps/server/src/mcp/coldCompactHandoff.ts"],
      verifiedReceipts: [{ cmd: "vp test run projectAsk.test.ts", summary: "4 passed" }],
      openWork: ["Wire memory pass persistence on settlement"],
      archivePath: "/tmp/archive-1.md",
    };
    const stale: MemoryPassRecord = {
      ...matching,
      threadId: "thread-cache-stale",
      writtenAt: "2026-12-01T18:00:00.000Z",
    };
    const otherProject: MemoryPassRecord = {
      ...matching,
      threadId: "thread-cache-other-proj",
      projectTitle: "compute",
    };

    expect(writeMemoryPass(matching, { memoryPassDir: tmp })).not.toBeNull();
    expect(writeMemoryPass(stale, { memoryPassDir: tmp })).not.toBeNull();
    expect(writeMemoryPass(otherProject, { memoryPassDir: tmp })).not.toBeNull();

    const matches = findRelatedMemoryPasses(
      "t3code-custom",
      "Claude adapter prompt cache expiration handoff follow-up",
      { memoryPassDir: tmp, nowMs },
    );
    expect(matches.map((m) => m.threadId)).toEqual(["thread-cache-old"]);

    const formatted = formatPriorThreadFindings(matches);
    expect(formatted).toContain("<PRIOR_THREAD_FINDINGS>");
    expect(formatted).toContain("thread-cache-old");
    expect(formatted).toContain("expired too early");
    expect(formatted).toContain("Wire memory pass persistence on settlement");

    // Unrelated prompt returns empty
    expect(
      findRelatedMemoryPasses(
        "t3code-custom",
        "Redesign mobile sidebar theme icons and typography spacing",
        { memoryPassDir: tmp, nowMs },
      ),
    ).toEqual([]);

    // Mentioned threadId or excluded self returns empty
    expect(
      findRelatedMemoryPasses(
        "t3code-custom",
        "Continue Claude adapter prompt cache expiration from thread-cache-old",
        { memoryPassDir: tmp, nowMs },
      ),
    ).toEqual([]);
    expect(
      findRelatedMemoryPasses(
        "t3code-custom",
        "Claude adapter prompt cache expiration handoff follow-up",
        { memoryPassDir: tmp, nowMs, excludeThreadId: "thread-cache-old" },
      ),
    ).toEqual([]);
  });

  it("probes git delta on a temp repository and fails open outside git", () => {
    const repoDir = makeTempDir("t3-git-delta-");
    const nonRepoDir = makeTempDir("t3-not-git-");

    NodeChildProcess.execFileSync("git", ["init", "-b", "main"], {
      cwd: repoDir,
      windowsHide: true,
    });
    NodeChildProcess.execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: repoDir,
      windowsHide: true,
    });
    NodeChildProcess.execFileSync("git", ["config", "user.name", "Test"], {
      cwd: repoDir,
      windowsHide: true,
    });
    NodeFS.writeFileSync(NodePath.join(repoDir, "notes.txt"), "hello\n", "utf8");
    NodeChildProcess.execFileSync("git", ["add", "notes.txt"], { cwd: repoDir, windowsHide: true });
    NodeChildProcess.execFileSync("git", ["commit", "-m", "initial handoff commit"], {
      cwd: repoDir,
      windowsHide: true,
    });
    NodeFS.writeFileSync(NodePath.join(repoDir, "dirty.txt"), "untracked\n", "utf8");

    const delta = probeGitDelta(repoDir, "2020-01-01T00:00:00.000Z");
    expect(delta).not.toBeNull();
    expect(delta?.branch).toBe("main");
    expect(delta?.head).toMatch(/^[0-9a-f]{10}$/);
    expect(delta?.dirty).toBe(1);
    expect(delta?.commitsSinceLastRun.some((c) => c.includes("initial handoff commit"))).toBe(true);

    expect(probeGitDelta(nonRepoDir, null)).toBeNull();
    expect(probeGitDelta(NodePath.join(nonRepoDir, "missing"), null)).toBeNull();
  });

  it("posts unified Ettin learning items on memory pass and fails open on network errors", async () => {
    const tmp = makeTempDir("t3-ettin-learn-");
    const record: MemoryPassRecord = {
      threadId: "thread-ettin-42",
      threadTitle: "Unify memory pass into Ettin rulings store",
      projectTitle: "t3code-custom",
      writtenAt: "2026-12-21T20:00:00.000Z",
      reason: "settled",
      humanAsks: ["Write memory pass learnings directly into Ettin."],
      failedCommands: [
        { cmd: "vp test run stale.test.ts", errorLine: "TypeError: missing handler" },
      ],
      modifiedFiles: [
        "apps/server/src/mcp/coldCompactHandoff.ts",
        "apps\\server\\src\\orchestration-v2\\ThreadSettlementService.ts",
      ],
      verifiedReceipts: [{ cmd: "vp test run coldCompactHandoff.test.ts", summary: "6 passed" }],
      openWork: ["Verify Ask 84 /inject surfacing"],
      summary: "Unified store writes go to Ettin while JSON stays read-through cache.",
    };

    const built = buildEttinLearnings(record);
    expect(built.length).toBeGreaterThanOrEqual(3);
    for (const item of built) {
      expect(Object.keys(item).toSorted()).toEqual([
        "kind",
        "project",
        "survivesCompaction",
        "text",
        "threadId",
        "triggers",
      ]);
      expect(item.kind).toBe("learning");
      expect(item.project).toBe("t3code-custom");
      expect(item.threadId).toBe("thread-ettin-42");
      expect(item.survivesCompaction).toBe(true);
      expect(item.triggers).toEqual([
        "Unify memory pass into Ettin rulings store",
        "coldCompactHandoff.ts",
        "ThreadSettlementService.ts",
      ]);
    }
    expect(built.some((item) => item.text.includes("TypeError: missing handler"))).toBe(true);
    expect(built.some((item) => item.text.includes("6 passed"))).toBe(true);

    // Blank projectTitle falls back to "global"
    expect(buildEttinLearnings({ ...record, projectTitle: "   " })[0]?.project).toBe("global");

    // Exact POST /rulings/learn payload contract
    const posted: Array<{ url: string; method?: string; body: unknown }> = [];
    const okFetch = (async (url: string | URL | Request, init?: RequestInit) => {
      posted.push({
        url: String(url),
        ...(init?.method === undefined ? {} : { method: init.method }),
        body: JSON.parse(String(init?.body ?? "{}")),
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const ok = await postMemoryPassToEttin(record, { fetchImpl: okFetch });
    expect(ok).toBe(true);
    expect(posted).toEqual([
      {
        url: "http://127.0.0.1:47842/rulings/learn",
        method: "POST",
        body: { items: built },
      },
    ]);

    // writeMemoryPass forwards to Ettin non-blocking alongside local JSON cache
    expect(
      writeMemoryPass(record, { memoryPassDir: tmp, ettin: { fetchImpl: okFetch } }),
    ).not.toBeNull();
    await Promise.resolve();
    expect(posted).toHaveLength(2);

    // Skips in test env when neither ETTIN_LEARN_URL nor fetchImpl is passed
    const prevUrl = process.env.ETTIN_LEARN_URL;
    const globalFetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}", { status: 200 }));
    try {
      delete process.env.ETTIN_LEARN_URL;
      expect(await postMemoryPassToEttin(record)).toBe(false);
      expect(globalFetchSpy).not.toHaveBeenCalled();

      // Skips when ETTIN_LEARN_URL === "off", even with fetchImpl
      process.env.ETTIN_LEARN_URL = "off";
      expect(await postMemoryPassToEttin(record, { fetchImpl: okFetch })).toBe(false);
      expect(posted).toHaveLength(2);

      // Uses explicit ETTIN_LEARN_URL even in test env
      process.env.ETTIN_LEARN_URL = "http://127.0.0.1:49991/rulings/learn";
      expect(await postMemoryPassToEttin(record)).toBe(true);
      expect(globalFetchSpy).toHaveBeenCalledWith(
        "http://127.0.0.1:49991/rulings/learn",
        expect.objectContaining({ method: "POST" }),
      );
    } finally {
      globalFetchSpy.mockRestore();
      if (prevUrl === undefined) delete process.env.ETTIN_LEARN_URL;
      else process.env.ETTIN_LEARN_URL = prevUrl;
    }

    // Fails open on network error and HTTP 500
    const rejectingFetch = (async () => {
      throw new Error("ECONNREFUSED");
    }) as typeof fetch;
    expect(await postMemoryPassToEttin(record, { fetchImpl: rejectingFetch })).toBe(false);

    const errorStatusFetch = (async () => new Response("boom", { status: 503 })) as typeof fetch;
    expect(await postMemoryPassToEttin(record, { fetchImpl: errorStatusFetch })).toBe(false);
  });
});
