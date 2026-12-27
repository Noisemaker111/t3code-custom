// hooks-check: this PC only (it starts the installed `hq`, as HQ's hooks do). `hq hooks-check`, exit 1 on any failure.
// HQ's hooks run before every tool call and every turn of the threads typed into, so they are held here: Claude starts
// native `hq` directly (exec form, no shell wrapper), one process per call, a CPU budget per call, and the same answer
// on every rerun of the same input from the same starting state.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hqBin, hqRoot } from "./settings.ts";

const MATCHER = "Bash|Read|Grep|Glob|Edit|Write|MultiEdit|NotebookEdit|Agent|Task|mcp__t3-code__(t3_thread_launch|t3_thread_send|delegate_task|delegate_batch|create_threads|schedule_task)";
const root = hqRoot().replaceAll("\\", "/");
const bin = hqBin().replaceAll("\\", "/");

/** The hooks block the HQ folder's (`hq`) and its Ops sibling's (`ops`) .claude/settings.json must hold. */
export const wanted = (role: "hq" | "ops") => ({
  hooks: {
    PreToolUse: [{ matcher: MATCHER, hooks: [{ type: "command", command: bin, args: ["guard", "--root", root], timeout: 15 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: bin, args: ["workers", "--hint", "--root", root, ...(role === "ops" ? ["--ops"] : [])], timeout: 15 }] }],
  },
});

const CPU_BUDGET_MS = 40;
const REPEATS = 25;

function spawn(h: { command: string; args: string[] }, stdin: object, env: Record<string, string> = {}) {
  // Hermetic: the caller's own T3CODE_THREAD_ID would make the guard treat it as a helper.
  const { T3CODE_THREAD_ID: _caller, ...base } = process.env;
  const r = Bun.spawnSync([h.command, ...h.args], { stdin: Buffer.from(JSON.stringify(stdin)), env: { ...base, HQ_HOOK_LOG: "off", ...env }, stdout: "pipe", stderr: "pipe", windowsHide: true });
  return { exit: r.exitCode, out: r.stdout.toString(), cpu: (Number(r.resourceUsage!.cpuTime.user) + Number(r.resourceUsage!.cpuTime.system)) / 1000 };
}
const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;

const GUARD_CASES: [string, object, boolean][] = [
  ["a read-only git command in another repo", { tool_name: "Bash", tool_input: { command: "git -C ../OpenARK log" }, cwd: root }, false],
  ["a mutating git command in another repo", { tool_name: "Bash", tool_input: { command: "git -C ../OpenARK push" }, cwd: root }, true],
  ["HQ's own tool", { tool_name: "Bash", tool_input: { command: "hq owners --list" }, cwd: root }, false],
  ["a read in another repo", { tool_name: "Read", tool_input: { file_path: `${root}/../OpenARK/README.md` }, cwd: root }, false],
  ["a read of a secret file", { tool_name: "Read", tool_input: { file_path: `${root}/../OpenARK/.env` }, cwd: root }, true],
  ["Ops reading a worker's proof", { tool_name: "Read", tool_input: { file_path: `${root}/../OpenARK/README.md` }, cwd: `${root}-ops` }, false],
  ["a native subagent", { tool_name: "Agent", tool_input: { prompt: "look" }, cwd: root }, true],
];

if (import.meta.main) {
  if (!existsSync(bin) || !existsSync(root)) throw new Error(`hooks-check runs on the PC that has ${bin} and ${root}`);
  for (const [label, input, refused] of GUARD_CASES) {
    const h = wanted("hq").hooks.PreToolUse[0]!.hooks[0]!;
    const answers = new Set<string>();
    const cpu: number[] = [];
    for (let i = 0; i < REPEATS; i++) {
      const r = spawn(h, input);
      assert.equal(r.exit, 0, label);
      answers.add(r.out);
      cpu.push(r.cpu);
    }
    assert.equal(answers.size, 1, `${label}: answers differ between reruns`);
    assert.equal([...answers][0]!.includes('"permissionDecision":"deny"'), refused, label);
    console.log(`guard, ${label}: ${cpu.length} calls, CPU mean ${mean(cpu).toFixed(1)} ms`);
    assert.ok(mean(cpu) < CPU_BUDGET_MS, `${label}: over the ${CPU_BUDGET_MS} ms CPU budget`);
  }

  // workers --hint as registered for HQ and Ops: the board block, identical on every rerun from the same snapshot.
  const tmp = mkdtempSync(path.join(os.tmpdir(), "hq-hooks-"));
  try {
    const snapshot = {
      at: new Date().toISOString(),
      workers: [{ id: "t1", title: "Fix hooks", project: "tools", state: "ended", status: "completed", since: "2026-12-21T10:00:00.000Z", lastLine: "landed", waitingOn: null, news: "3:completed" }],
      layer: { hq: "hq-thread", ops: "ops-thread" },
    };
    const cpu: number[] = [];
    for (const role of ["hq", "ops"] as const) {
      const h = wanted(role).hooks.UserPromptSubmit[0]!.hooks[0]!;
      const answers = new Set<string>();
      for (let i = 0; i < 10; i++) {
        // Same starting state each run: Ops's hint marks news told, so every run gets its own fresh copy.
        const dir = path.join(tmp, `${role}-${i}`);
        mkdirSync(dir);
        writeFileSync(path.join(dir, "board.json"), JSON.stringify(snapshot));
        writeFileSync(path.join(dir, "told.json"), JSON.stringify({ told: {}, woken: {} }));
        const r = spawn(h, { prompt: "status?" }, { HQ_TOLD_FILE: path.join(dir, "told.json") });
        assert.equal(r.exit, 0);
        answers.add(r.out.replace(/\d+m\b/g, "Nm"));
        cpu.push(r.cpu);
      }
      assert.equal(answers.size, 1, `workers --hint (${role}): answers differ between reruns`);
      const ctx = JSON.parse([...answers][0]!).hookSpecificOutput.additionalContext as string;
      assert.ok(ctx.includes("<hq-workers at="));
      // Ops hears the news (NEW); HQ's copy counts it as parked.
      assert.ok(ctx.includes(role === "ops" ? "NEW tools | Fix hooks" : "0 active, 1 parked"), ctx);
    }
    console.log(`workers --hint: ${cpu.length} calls, CPU mean ${mean(cpu).toFixed(1)} ms`);
    assert.ok(mean(cpu) < CPU_BUDGET_MS, "workers --hint: over the CPU budget");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
