// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/crypto-random-uuid, t3code/namespace-node-imports, t3code/no-global-process-runtime -- drives a real server and browser, not an Effect program.
// Screenshots a theme on an isolated copy of this checkout's built server and web app, over
// headless Chrome. Never touches `~/.t3/userdata`.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

export type PreviewTheme = {
  version?: number;
  name: string;
  appearance: "light" | "dark";
  canvas?: string;
  accent?: string;
  colors?: Record<string, string>;
  variants?: {
    light?: Record<string, string>;
    dark?: Record<string, string>;
  };
  css?: string;
};

export type PreviewTarget = {
  themeId: string;
  theme: PreviewTheme;
  backgroundPath: string | null;
  mode: "dark" | "light";
  pngPath: string;
};

export type RealPreviewOptions = {
  t3CustomDir?: string;
  width?: number;
  height?: number;
  terminal?: boolean;
  subagents?: boolean;
  asks?: boolean;
  picker?: boolean;
  /** Capture Usage > Limits, then register this HTTP usage source and capture it again. */
  usageSource?: { url: string; label: string };
  targets: PreviewTarget[];
};

export const STOCK_THEME: PreviewTheme = {
  version: 1,
  name: "T3 Code (Stock)",
  appearance: "dark",
  canvas: "#0e1015",
  accent: "#3b82f6",
};

export const DEFAULT_T3_CUSTOM_DIR = resolve(import.meta.dirname, "..");

/** Resolves once the process is gone, including one that never started. */
const exited = (proc: ChildProcess) =>
  new Promise<number | null>((done) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return done(proc.exitCode);
    proc.once("exit", (code) => done(code));
    proc.once("error", () => done(null));
  });

export function resolveT3CustomPaths(
  t3CustomDir = process.env.T3_CUSTOM_DIR || DEFAULT_T3_CUSTOM_DIR,
) {
  const root = resolve(t3CustomDir);
  const serverBin = join(root, "apps", "server", "dist", "bin.mjs");
  const webDist = join(root, "apps", "web", "dist", "index.html");
  const replayAgent = join(root, "apps", "server", "scripts", "dev-replay-agent.ts");
  return { root, serverBin, webDist, replayAgent };
}

export function loadGitThemeSnapshot(
  repoRoot: string,
  gitRef: string,
  themeId: string,
): { theme: PreviewTheme; backgroundPath: string | null } {
  const relJson = `themes/${themeId}.json`;
  const show = spawnSync("git", ["show", `${gitRef}:${relJson}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (show.status !== 0 || !show.stdout.trim()) {
    throw new Error(
      `Could not load ${relJson} from git ref "${gitRef}": ${(show.stderr || "").trim()}`,
    );
  }
  const theme = JSON.parse(show.stdout) as PreviewTheme;
  const css = spawnSync("git", ["show", `${gitRef}:themes/${themeId}.css`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (css.status === 0) theme.css = css.stdout;
  let backgroundPath: string | null = null;
  for (const ext of [".png", ".jpg", ".jpeg", ".webp"]) {
    const candidate = join(repoRoot, "themes", `${themeId}${ext}`);
    if (existsSync(candidate)) {
      backgroundPath = candidate;
      break;
    }
  }
  return { theme, backgroundPath };
}

export function findHeadlessBrowser(): string {
  const candidates =
    process.platform === "win32"
      ? [
          process.env.CHROME_PATH,
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        ]
      : [
          process.env.CHROME_PATH,
          "google-chrome",
          "chromium",
          "chromium-browser",
          "microsoft-edge",
        ];

  for (const c of candidates) {
    if (!c) continue;
    if (c.includes("\\") || c.includes("/")) {
      if (existsSync(c)) return c;
    } else {
      const which = spawnSync(process.platform === "win32" ? "where" : "which", [c], {
        encoding: "utf8",
      });
      if (which.status === 0 && which.stdout.trim()) return which.stdout.trim().split(/\r?\n/)[0]!;
    }
  }
  throw new Error("No Chrome or Edge binary found. Set CHROME_PATH to your browser executable.");
}

function getFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rej(new Error("Could not allocate loopback port")));
        return;
      }
      const port = addr.port;
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

class CdpPage {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private eventWaiters = new Map<string, Array<() => void>>();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data));
        if (typeof msg.id === "number") {
          const p = this.pending.get(msg.id);
          if (p) {
            this.pending.delete(msg.id);
            if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
            else p.resolve(msg.result);
          }
        } else if (typeof msg.method === "string") {
          const waiters = this.eventWaiters.get(msg.method);
          if (waiters?.length) {
            this.eventWaiters.delete(msg.method);
            for (const fn of waiters) fn();
          }
        }
      } catch {}
    };
  }

  waitEvent(method: string, timeoutMs = 15_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const list = this.eventWaiters.get(method) ?? [];
      const timer = setTimeout(
        () => reject(new Error(`Timed out waiting for CDP ${method}`)),
        timeoutMs,
      );
      list.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.eventWaiters.set(method, list);
    });
  }

  static async connect(wsUrl: string): Promise<CdpPage> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((res, rej) => {
      ws.onopen = () => res();
      ws.onerror = () => rej(new Error(`CDP websocket failed: ${wsUrl}`));
    });
    return new CdpPage(ws);
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res?.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || "CDP Runtime.evaluate failed");
    }
    return res?.result?.value as T;
  }

  async waitFor(expression: string, timeoutMs = 15_000, label = "condition"): Promise<void> {
    // Event-driven MutationObserver inside the browser page; re-attaches cleanly across SPA/auth redirects.
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const remaining = Math.max(200, deadline - Date.now());
      try {
        const ok = await this.eval<boolean>(`
          new Promise((resolve) => {
            const check = () => {
              try { return Boolean(${expression}); } catch { return false; }
            };
            if (check()) return resolve(true);
            const obs = new MutationObserver(() => {
              if (check()) { obs.disconnect(); clearTimeout(t); resolve(true); }
            });
            obs.observe(document.documentElement || document, { childList: true, subtree: true, attributes: true, characterData: true });
            const t = setTimeout(() => { obs.disconnect(); resolve(check()); }, ${remaining});
          })
        `);
        if (ok) return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/navigated|context was destroyed|closed/i.test(msg)) {
          await this.waitEvent("Page.loadEventFired", Math.min(remaining, 5_000)).catch(() => {});
          continue;
        }
        throw err;
      }
    }
    throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

export function buildIsolatedSettings(
  nodeExe: string,
  replayAgent: string,
  mode: "dark" | "light" = "dark",
) {
  const now = new Date().toISOString();
  return {
    defaultTheme: "t3-code",
    defaultThemeSetAt: now,
    defaultAppearance: mode,
    defaultAppearanceSetAt: now,
    githubStarPromptDismissed: true,
    providerInstances: {
      devReplay: {
        displayName: "Replay (dev)",
        driver: "acpRegistry",
        enabled: true,
        config: { source: "local", commandPath: nodeExe, commandArgs: [replayAgent] },
      },
    },
  };
}

function stageTargetTheme(
  userDataDir: string,
  target: PreviewTarget,
): { themeArg: string; isStock: boolean } {
  if (target.themeId === "t3-code") {
    return { themeArg: "t3-code", isStock: true };
  }
  const themesDir = join(userDataDir, "themes");
  mkdirSync(themesDir, { recursive: true });
  const dstJson = join(themesDir, `${target.themeId}.json`);
  writeFileSync(dstJson, JSON.stringify(target.theme, null, 2) + "\n", "utf8");
  if (target.backgroundPath && existsSync(target.backgroundPath)) {
    const ext = extname(target.backgroundPath) || ".jpg";
    copyFileSync(target.backgroundPath, join(themesDir, `${target.themeId}${ext}`));
  }
  return { themeArg: target.themeId, isStock: false };
}

function seedShowcaseSubagentWave(userDataDir: string, parentThreadId: string): void {
  const dbPath = join(userDataDir, "statev2.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`Expected isolated SQLite DB at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath);
  try {
    const parentRow = db
      .prepare(
        `SELECT thread_id, project_id, default_provider, runtime_mode, interaction_mode, created_at, updated_at, payload_json
         FROM orchestration_v2_projection_threads WHERE thread_id = ?`,
      )
      .get(parentThreadId) as {
      thread_id: string;
      project_id: string;
      default_provider: string;
      runtime_mode: string;
      interaction_mode: string;
      created_at: string;
      updated_at: string;
      payload_json: string;
    } | null;
    if (!parentRow) {
      throw new Error(`Parent thread ${parentThreadId} not found in statev2.sqlite`);
    }
    const latestRun = db
      .prepare(
        `SELECT run_id FROM orchestration_v2_projection_runs WHERE thread_id = ? ORDER BY ordinal DESC LIMIT 1`,
      )
      .get(parentThreadId) as { run_id: string } | null;
    const latestRunId = latestRun?.run_id ?? `run-${parentThreadId}-1`;
    const parentPayload = JSON.parse(parentRow.payload_json) as Record<string, unknown>;

    const nowMs = Date.now();
    const iso = (offsetMs: number) => new Date(nowMs + offsetMs).toISOString();

    const waveSpecs = [
      {
        id: "node-sub-gemini",
        childThreadId: `${parentThreadId}-sub-gemini`,
        runId: latestRunId,
        title: "Verify Vulkan mesh LODs",
        model: "gemini-4-neon",
        driver: "antigravity",
        providerInstanceId: "antigravity",
        status: "running",
        startedAt: iso(-95_000),
        completedAt: null as string | null,
        progress: "Inspecting LOD3 triangle budget",
        result: null as string | null,
      },
      {
        id: "node-sub-claude",
        childThreadId: `${parentThreadId}-sub-claude`,
        runId: latestRunId,
        title: "Audit auth token refresh",
        model: "claude-opus-5-5",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        status: "running",
        startedAt: iso(-82_000),
        completedAt: null as string | null,
        progress: "Checking session reconnect path",
        result: null as string | null,
      },
      {
        id: "node-sub-openai",
        childThreadId: `${parentThreadId}-sub-openai`,
        runId: latestRunId,
        title: "Benchmark SQLite WAL sync",
        model: "gpt-6.2-sol",
        driver: "codex",
        providerInstanceId: "codex",
        status: "waiting",
        startedAt: iso(-70_000),
        completedAt: null as string | null,
        progress: "Waiting on fixture lock",
        result: null as string | null,
      },
      {
        id: "node-sub-ember",
        childThreadId: `${parentThreadId}-sub-ember`,
        runId: latestRunId,
        title: "W2-Verifier: Honest Rung-3 proof",
        model: "muse/muse-ember-1.1",
        driver: "opencode",
        providerInstanceId: "opencode",
        status: "running",
        startedAt: iso(-58_000),
        completedAt: null as string | null,
        progress: "Comparing frame timings",
        result: null as string | null,
      },
      {
        id: "node-sub-done",
        childThreadId: `${parentThreadId}-sub-done`,
        runId: latestRunId,
        title: "Extract CSS token diff",
        model: "claude-sonnet-5-5",
        driver: "claudeAgent",
        providerInstanceId: "claudeAgent",
        status: "completed",
        startedAt: iso(-110_000),
        completedAt: iso(-25_000),
        progress: null as string | null,
        result: "Updated 4 theme tokens cleanly.",
      },
      // Older wave completed subagent: proves the robot dock never shows previous waves/days.
      {
        id: "node-sub-yesterday",
        childThreadId: `${parentThreadId}-sub-yesterday`,
        runId: "run-yesterday-settled",
        title: "Yesterday legacy cleanup",
        model: "gpt-6-luna",
        driver: "codex",
        providerInstanceId: "codex",
        status: "completed",
        startedAt: iso(-86_400_000),
        completedAt: iso(-86_300_000),
        progress: null as string | null,
        result: "Completed yesterday.",
      },
    ];

    const insertThread = db.prepare(`
      INSERT OR REPLACE INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        active_provider_thread_id, created_at, updated_at, archived_at, deleted_at,
        payload_json, provider_instance_id
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, NULL, ?, ?)
    `);

    const insertSubagent = db.prepare(`
      INSERT OR REPLACE INTO orchestration_v2_projection_subagents (
        subagent_id, thread_id, run_id, parent_node_id, provider, provider_thread_id,
        child_thread_id, origin, status, started_at, completed_at, updated_at,
        payload_json, driver, provider_instance_id
      ) VALUES (?, ?, ?, ?, ?, NULL, ?, 'app_owned', ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const spec of waveSpecs) {
      const childPayload = {
        ...parentPayload,
        id: spec.childThreadId,
        title: spec.title,
        defaultProvider: spec.driver,
        providerInstanceId: spec.providerInstanceId,
        modelSelection: {
          instanceId: spec.providerInstanceId,
          model: spec.model,
        },
        lineage: {
          parentThreadId,
          relationshipToParent: "subagent",
          rootThreadId: parentThreadId,
          sideChat: false,
        },
        createdAt: spec.startedAt,
        updatedAt: spec.completedAt ?? iso(-2_000),
      };
      insertThread.run(
        spec.childThreadId,
        parentRow.project_id,
        spec.title,
        spec.driver,
        parentRow.runtime_mode,
        parentRow.interaction_mode,
        spec.startedAt,
        spec.completedAt ?? iso(-2_000),
        JSON.stringify(childPayload),
        spec.providerInstanceId,
      );

      const subPayload: Record<string, unknown> = {
        id: spec.id,
        threadId: parentThreadId,
        runId: spec.runId,
        parentNodeId: `root-${spec.runId}`,
        origin: "app_owned",
        createdBy: "agent",
        driver: spec.driver,
        providerInstanceId: spec.providerInstanceId,
        providerThreadId: null,
        childThreadId: spec.childThreadId,
        nativeTaskRef: null,
        prompt: spec.title,
        title: spec.title,
        model: spec.model,
        modelSelection: {
          instanceId: spec.providerInstanceId,
          model: spec.model,
        },
        executedModel: spec.model,
        status: spec.status,
        startedAt: spec.startedAt,
        completedAt: spec.completedAt,
        updatedAt: spec.completedAt ?? iso(-2_000),
        result: spec.result,
      };
      if (spec.progress !== null) subPayload.progress = spec.progress;
      insertSubagent.run(
        spec.id,
        parentThreadId,
        spec.runId,
        `root-${spec.runId}`,
        spec.providerInstanceId,
        spec.childThreadId,
        spec.status,
        spec.startedAt,
        spec.completedAt,
        spec.completedAt ?? iso(-2_000),
        JSON.stringify(subPayload),
        spec.driver,
        spec.providerInstanceId,
      );
    }
  } finally {
    db.close();
  }
}

function seedShowcaseOpenAsks(userDataDir: string, parentThreadId: string): void {
  const dbPath = join(userDataDir, "statev2.sqlite");
  if (!existsSync(dbPath)) {
    throw new Error(`Expected isolated SQLite DB at ${dbPath}`);
  }
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS thread_unresolved_asks (
        ask_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        source_message_id TEXT,
        source_quote TEXT NOT NULL,
        full_source_text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_note TEXT
      )
    `);
    const nowMs = Date.now();
    const specs: Array<{ quote: string; full: string; offsetMs: number }> = [
      {
        quote: "Approve the destructive cleanup before Friday's release",
        full: "Approve the destructive cleanup before Friday's release — it drops 3 stale branches and rewrites shared history. Nothing else moves until you say so.",
        offsetMs: -5 * 86_400_000,
      },
      {
        quote: "Renew the expired deploy tokens",
        full: "Renew the expired deploy tokens — two have lapsed and deploys are running on the third, which is also expiring.",
        offsetMs: -(86_400_000 + 4 * 3_600_000),
      },
      {
        quote: "Pick the database migration window",
        full: "Pick the database migration window — it locks writes for about 6 minutes. Three windows are proposed.",
        offsetMs: -9 * 3_600_000,
      },
      {
        quote: "Ship workspace-tabs to prod?",
        full: "Ship workspace-tabs to prod? Branch is 12 commits ahead and checks are green.",
        offsetMs: -2 * 3_600_000,
      },
      {
        quote: "Pick onboarding copy: A or B?",
        full: "Pick onboarding copy: A or B? A leads with speed, B with control. Both tested within 2%.",
        offsetMs: -42 * 60_000,
      },
      {
        quote: "Merge PR #482 into main?",
        full: "Merge PR #482 into main? Two approvals, CI green, no conflicts.",
        offsetMs: -18 * 60_000,
      },
    ];
    const insert = db.prepare(`
      INSERT OR REPLACE INTO thread_unresolved_asks (
        ask_id, thread_id, source_message_id, source_quote, full_source_text,
        status, created_at, resolved_at, resolved_note
      ) VALUES (?, ?, NULL, ?, ?, 'open', ?, NULL, NULL)
    `);
    specs.forEach((spec, i) => {
      insert.run(
        `ask-preview-${i + 1}`,
        parentThreadId,
        spec.quote,
        spec.full,
        new Date(nowMs + spec.offsetMs).toISOString(),
      );
    });
  } finally {
    db.close();
  }
}

/**
 * Boot one isolated real T3 server + real built `t3code-custom` web frontend, run a $0
 * `devReplay` `showcase` thread inside it, pair headless Chrome, and capture real PNGs.
 */
export async function captureRealT3Previews(opts: RealPreviewOptions): Promise<string[]> {
  if (opts.picker && (opts.asks || opts.subagents || opts.terminal || opts.targets.length !== 1)) {
    throw new Error("--picker needs one appearance without other replay scenarios");
  }
  if (
    opts.usageSource &&
    (opts.picker || opts.asks || opts.subagents || opts.terminal || opts.targets.length !== 1)
  ) {
    throw new Error("--usage needs one appearance without other replay scenarios");
  }
  const width = opts.width ?? 1440;
  const height = opts.height ?? 920;
  const { serverBin, webDist, replayAgent } = resolveT3CustomPaths(opts.t3CustomDir);
  if (!existsSync(serverBin)) {
    throw new Error(`Built T3 server not found: ${serverBin}. Build t3code-custom first.`);
  }
  if (!existsSync(webDist)) {
    throw new Error(
      `Built T3 custom frontend not found: ${webDist}. Build t3code-custom web first.`,
    );
  }
  if (!existsSync(replayAgent)) {
    throw new Error(`Replay (dev) agent script not found: ${replayAgent}`);
  }

  const nodeExe = process.execPath;
  const browserExe = findHeadlessBrowser();
  const baseDir = mkdtempSync(join(tmpdir(), "t3-real-preview-"));
  const projDir = join(baseDir, "showcase-workspace");
  const userDataDir = join(baseDir, "userdata");
  const chromeProfile = join(baseDir, "chrome-profile");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(userDataDir, "themes"), { recursive: true });
  mkdirSync(chromeProfile, { recursive: true });
  writeFileSync(
    join(projDir, "README.md"),
    "# T3 Theme Showcase\n\nIsolated real-app preview workspace.\n",
    "utf8",
  );
  writeFileSync(
    join(userDataDir, "settings.json"),
    JSON.stringify(
      buildIsolatedSettings(nodeExe, replayAgent, opts.targets[0]?.mode ?? "dark"),
      null,
      2,
    ),
    "utf8",
  );

  const serverPort = await getFreePort();
  const cdpPort = await getFreePort();
  const dec = new TextDecoder();

  const spawnIsolatedServer = () => {
    const proc = spawn(
      nodeExe,
      [
        serverBin,
        "--auto-bootstrap-project-from-cwd",
        "--base-dir",
        baseDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(serverPort),
        "--no-browser",
        projDir,
      ],
      { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
    let logs = "";
    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    const pump = (chunk: Buffer) => {
      logs += dec.decode(chunk);
      // Printed once commands work; "Listening on" comes before the CLI can find the server.
      if (/pairingUrl:|Pairing URL:/.test(logs)) resolveReady();
    };
    proc.stdout.on("data", pump);
    proc.stderr.on("data", pump);
    void exited(proc).then((code) =>
      rejectReady(new Error(`Isolated T3 server exited early (${code}):\n${logs.slice(-800)}`)),
    );
    return {
      proc,
      waitReady: () =>
        Promise.race([
          ready,
          new Promise<never>((_, rej) =>
            setTimeout(
              () =>
                rej(
                  new Error(
                    `Isolated T3 server did not listen on 127.0.0.1:${serverPort}.\n${logs.slice(-800)}`,
                  ),
                ),
              60_000,
            ),
          ),
        ]),
    };
  };

  let activeServer = spawnIsolatedServer();
  let chrome: ChildProcess | null = null;
  let cdp: CdpPage | null = null;

  try {
    // Wait on the server's own startup log event (zero polling).
    await activeServer.waitReady();

    // Start a real $0 `devReplay` `showcase` thread inside the isolated server.
    const th = spawnSync(
      nodeExe,
      [
        serverBin,
        "thread",
        "start",
        "--base-dir",
        baseDir,
        "--provider",
        "devReplay",
        "--model",
        "default",
        "--title",
        "Holiday Theme Showcase",
        "--wait",
        "--json",
        projDir,
        "Show headings, code blocks, tool calls, and diffs in this theme.",
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    if (th.status !== 0) {
      throw new Error(
        `Failed to start devReplay showcase thread: ${(th.stderr || th.stdout || "").trim()}`,
      );
    }
    let threadId: string | null = null;
    try {
      const parsed = JSON.parse(th.stdout);
      threadId = parsed.threadId ?? parsed.id ?? null;
    } catch {
      const m = th.stdout.match(/"threadId"\s*:\s*"([^"]+)"/);
      if (m) threadId = m[1]!;
    }

    if ((opts.picker || opts.subagents || opts.asks) && threadId) {
      // Stop isolated server before direct SQLite projection seed (no DB races), then restart cleanly.
      try {
        activeServer.proc.kill();
      } catch {}
      await exited(activeServer.proc);
      if (opts.picker) {
        const db = new DatabaseSync(join(userDataDir, "statev2.sqlite"));
        try {
          const row = db.prepare("SELECT * FROM projection_projects LIMIT 1").get() as Record<
            string,
            string | number | null
          >;
          const keys = Object.keys(row);
          const insert = db.prepare(
            "INSERT INTO projection_projects (" +
              keys.join(",") +
              ") VALUES (" +
              keys.map(() => "?").join(",") +
              ")",
          );
          for (let n = 1; n <= 35; n++) {
            const title = "Studio " + String(n).padStart(2, "0");
            const workspace_root = join(baseDir, title);
            mkdirSync(workspace_root, { recursive: true });
            insert.run(
              ...Object.values({ ...row, project_id: crypto.randomUUID(), title, workspace_root }),
            );
          }
        } finally {
          db.close();
        }
      }
      if (opts.subagents) seedShowcaseSubagentWave(userDataDir, threadId);
      if (opts.asks) seedShowcaseOpenAsks(userDataDir, threadId);
      activeServer = spawnIsolatedServer();
      await activeServer.waitReady();
    }

    // Mint a fresh pairing URL for headless Chrome.
    const pair = spawnSync(
      nodeExe,
      [serverBin, "pair", "--base-dir", baseDir, "--label", "real-preview"],
      {
        encoding: "utf8",
        timeout: 10_000,
      },
    );
    const pairMatch = (pair.stdout + "\n" + pair.stderr).match(
      /http:\/\/127\.0\.0\.1:\d+\/pair[?#][^\s]+/,
    );
    const pairUrl = pairMatch ? pairMatch[0] : `http://127.0.0.1:${serverPort}/`;

    // Launch hidden headless Chrome over CDP (never shows a window on Jon's desktop).
    const browser = spawn(
      browserExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-scrollbars",
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${chromeProfile}`,
        `--window-size=${width},${height}`,
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
    );
    chrome = browser;

    // Wait on Chrome's own stderr `DevTools listening on ...` event (zero polling).
    let chromeErr = "";
    const chromeReady = new Promise<void>((res, rej) => {
      browser.stderr.on("data", (chunk: Buffer) => {
        chromeErr += dec.decode(chunk);
        if (/DevTools listening on ws:\/\//.test(chromeErr)) res();
      });
      browser.once("error", rej);
      setTimeout(
        () =>
          rej(new Error(`Headless Chrome did not emit DevTools URL:\n${chromeErr.slice(-400)}`)),
        12_000,
      );
    });
    await chromeReady;
    const list = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as Array<{
      type?: string;
      webSocketDebuggerUrl?: string;
    }>;
    const wsUrl =
      list.find((t) => t.type === "page" && t.webSocketDebuggerUrl)?.webSocketDebuggerUrl ?? "";
    if (!wsUrl) throw new Error("Headless Chrome CDP did not expose a page target.");

    cdp = await CdpPage.connect(wsUrl);
    await cdp.send("Page.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: pairUrl });

    // Wait for pairing to settle and the real T3 app shell (sidebar + composer or thread) to mount.
    try {
      await cdp.waitFor(
        `document.querySelector('[data-slot="sidebar-inner"]') && !location.pathname.startsWith('/pair')`,
        60_000,
        "real T3 app pairing and shell mount",
      );
    } catch (err) {
      const diag = await cdp
        .eval(`({ href: location.href, text: (document.body?.innerText || '').slice(0, 400) })`)
        .catch(() => null);
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\nPage: ${JSON.stringify(diag)}\nPairUrl: ${pairUrl}`,
        { cause: err },
      );
    }

    // Navigate directly to the showcase thread if not already open.
    if (threadId) {
      await cdp.eval(`
        (() => {
          const links = [...document.querySelectorAll('a, button, [role="button"]')];
          const match = links.find((el) => (el.textContent || '').includes('Holiday Theme Showcase'));
          if (match) match.click();
        })()
      `);
      await cdp.waitFor(
        `document.querySelector('[data-slot="composer-host"]') && (document.body.innerText.includes('Holiday Theme Showcase') || document.body.innerText.includes('Show headings'))`,
        12_000,
        "showcase thread messages",
      );
    }

    const saved: string[] = [];
    for (const target of opts.targets) {
      const { isStock } = stageTargetTheme(userDataDir, target);
      const themeCmd = isStock
        ? [serverBin, "theme", "clear", "--base-dir", baseDir]
        : [
            serverBin,
            "theme",
            "set",
            "--base-dir",
            baseDir,
            "--id",
            target.themeId,
            join(userDataDir, "themes", `${target.themeId}.json`),
          ];
      const setRes = spawnSync(nodeExe, themeCmd, {
        encoding: "utf8",
        timeout: 10_000,
      });
      if (setRes.status !== 0) {
        throw new Error(
          `t3 theme ${isStock ? "clear" : `set ${target.themeId}`} failed: ${(setRes.stderr || setRes.stdout || "").trim()}`,
        );
      }

      // Mark the old document before reload so waitFor never matches pre-reload DOM, then reload cleanly.
      await cdp.eval(`
        (() => {
          localStorage.setItem('t3code:theme-appearance', ${JSON.stringify(target.mode)});
          localStorage.setItem('theme', ${JSON.stringify(target.mode)});
          window.__previewReloadMarker = 1;
        })()
      `);
      const loaded = cdp.waitEvent("Page.loadEventFired", 15_000);
      await cdp.send("Page.reload", { ignoreCache: true });
      await loaded;
      const expectBg = !isStock && Boolean(target.backgroundPath);
      await cdp.waitFor(
        `!window.__previewReloadMarker && document.querySelector('[data-slot="sidebar-inner"]') && document.querySelector('[data-slot="composer-host"]') && document.body.innerText.includes('This turn is a replay') && (!document.querySelector('pre') || document.querySelector('pre').innerText.trim().length > 5) && (${JSON.stringify(!expectBg)} || getComputedStyle(document.documentElement).getPropertyValue('--theme-background-image').includes('url('))`,
        20_000,
        `theme ${target.themeId} (${target.mode}) hydrated render`,
      );
      await cdp.eval(`
        (async () => {
          document.documentElement.classList.toggle('dark', ${JSON.stringify(target.mode === "dark")});
          if (document.fonts) await document.fonts.ready;
          const bg = getComputedStyle(document.documentElement).getPropertyValue('--theme-background-image');
          const m = /url\\(["']?([^"')]+)["']?\\)/.exec(bg || '');
          if (m && m[1]) {
            const img = new Image();
            img.src = m[1];
            await img.decode().catch(() => {});
          }
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return true;
        })()
      `);

      if (opts.usageSource) {
        const limitsLoaded = cdp.waitEvent("Page.loadEventFired", 15_000);
        await cdp.send("Page.navigate", { url: `http://127.0.0.1:${serverPort}/usage` });
        await limitsLoaded;
        await cdp.waitFor(
          `document.querySelector('[aria-label="Usage metric"]')`,
          15_000,
          "Usage page",
        );
        await cdp.eval(
          `[...document.querySelectorAll('[aria-label="Usage metric"] button, [aria-label="Usage metric"] [role="radio"]')].find((el) => (el.textContent || '').trim() === 'Limits')?.click()`,
        );
        // The disposable instance must not read the real agents' sign-ins, so decline the usage-access prompt.
        const declineButton = `[...document.querySelectorAll('button')].find((b) => /^Don.t allow$/.test((b.textContent || '').trim()))`;
        await cdp.waitFor(
          `Boolean(${declineButton}) || (document.body.innerText.includes('reports subscription limits') && !document.querySelector('[role="dialog"]'))`,
          15_000,
          "Usage limits view or access prompt",
        );
        await cdp.eval(`${declineButton}?.click()`);
        await cdp.waitFor(`!${declineButton}`, 10_000, "usage access prompt dismissed");
        const settle = `new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 300))`;
        await cdp.eval(settle);
        const beforePath = target.pngPath.replace(/\.png$/i, "-usage-before.png");
        writeFileSync(
          beforePath,
          Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"),
        );
        saved.push(beforePath);
        // The isolated server watches its own settings file, as the Settings dialog's save would update it.
        const settingsPath = join(userDataDir, "settings.json");
        const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
        settings.usageLimitSources = {
          "preview-usage-source": {
            kind: "http",
            label: opts.usageSource.label,
            url: opts.usageSource.url,
            managementKey: "",
            enabled: true,
          },
        };
        writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");
        await cdp.waitFor(
          `document.body.innerText.includes(${JSON.stringify(opts.usageSource.label)})`,
          30_000,
          "registered usage source section",
        );
        await cdp.eval(settle);
        const afterPath = target.pngPath.replace(/\.png$/i, "-usage.png");
        writeFileSync(
          afterPath,
          Buffer.from((await cdp.send("Page.captureScreenshot", { format: "png" })).data, "base64"),
        );
        saved.push(afterPath);
        continue;
      }

      if (opts.picker) {
        await cdp.eval(`document.querySelector('[aria-label="New thread"]')?.click()`);
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 390,
          height: 780,
          deviceScaleFactor: 1,
          mobile: true,
        });
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true });
        await cdp.waitFor(
          'document.querySelector("[data-draft-project-trigger], [role=listbox]")',
          6000,
          "New Chat",
        );
        await cdp.eval(
          'if (!document.querySelector("[role=listbox]")) document.querySelector("[data-draft-project-trigger]")?.click()',
        );

        await cdp.waitFor(
          'document.querySelector("[role=listbox] [role=option]")',
          6000,
          "project list",
        );
        await cdp.eval(
          "Promise.all(document.getAnimations().filter(a=>a.effect?.getComputedTiming().iterations===1).map(a=>a.finished.catch(()=>{})))",
        );
      }
      mkdirSync(resolve(target.pngPath, ".."), { recursive: true });
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(target.pngPath, Buffer.from(shot.data, "base64"));
      saved.push(target.pngPath);

      if (opts.picker) {
        const rect = await cdp.eval(
          "document.querySelector('[role=listbox]').getBoundingClientRect().toJSON()",
        );
        for (let i = 0; i <= 12; i++) {
          await cdp.send("Input.dispatchTouchEvent", {
            type: i === 0 ? "touchStart" : "touchMove",
            touchPoints: [
              { x: rect.x + rect.width / 2, y: rect.y + rect.height * (0.85 - i * 0.055) },
            ],
          });
          await cdp.eval("new Promise(requestAnimationFrame)");
        }
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

        await cdp.waitFor(
          "Array.from(document.querySelectorAll('[role=listbox], [role=listbox] *')).some(el=>el.scrollTop>30)",
          5000,
          "New Chat touch scroll",
        );
        const scrolled = target.pngPath.replace(/\.png$/, "-scrolled.png");
        const result = await cdp.send("Page.captureScreenshot", { format: "png" });
        writeFileSync(scrolled, Buffer.from(result.data, "base64"));
        saved.push(scrolled);
      }

      if (opts.asks && saved.length === 1) {
        await cdp.waitFor(
          `document.querySelectorAll('[data-open-ask]').length === 6`,
          10_000,
          "6 seeded open-ask strips above the composer",
        );
        const askRect = await cdp.eval<{ x: number; y: number } | null>(`
          (() => {
            const el = document.querySelectorAll('[data-open-ask]')[3];
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
          })()
        `);
        if (askRect) {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: askRect.x,
            y: askRect.y,
          });
          await cdp.waitFor(
            `document.querySelectorAll('[data-open-ask]')[3]?.offsetHeight > 60`,
            5_000,
            "hovered open-ask strip expands",
          );
          await cdp.eval(
            `new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 350))`,
          );
          const askHoverPath = target.pngPath.replace(/\.png$/i, "-asks-hover.png");
          const askHoverShot = await cdp.send("Page.captureScreenshot", { format: "png" });
          writeFileSync(askHoverPath, Buffer.from(askHoverShot.data, "base64"));
          saved.push(askHoverPath);
        }
      }

      if (opts.subagents && saved[0] === target.pngPath) {
        await cdp.waitFor(
          `document.querySelectorAll('[data-subagent-robot]').length === 5`,
          10_000,
          "5 current-wave subagent robots (excluding yesterday's wave)",
        );
        const dockCheck = await cdp.eval<{
          robotCount: number;
          hasWaitingLine: boolean;
          emberRect: { x: number; y: number } | null;
          geminiRect: { x: number; y: number } | null;
          pathBefore: string;
        }>(`
          (() => {
            const robots = [...document.querySelectorAll('[data-subagent-robot]')];
            const center = (el) => {
              if (!el) return null;
              const r = el.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
            };
            const ember = robots.find((r) => r.getAttribute('data-subagent-robot-brand') === 'ember');
            const gemini = robots.find((r) => r.getAttribute('data-subagent-robot-brand') === 'google');
            return {
              robotCount: robots.length,
              hasWaitingLine: document.body.innerText.includes('Waiting on 5 subagents'),
              emberRect: center(ember),
              geminiRect: center(gemini),
              pathBefore: location.pathname,
            };
          })()
        `);
        if (dockCheck.hasWaitingLine) {
          throw new Error("Unexpected 'Waiting on 5 subagents' banner still visible!");
        }

        // Capture real hover popover state on the Ember rainbow robot.
        if (dockCheck.emberRect) {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: dockCheck.emberRect.x,
            y: dockCheck.emberRect.y,
          });
          await cdp.waitFor(
            `document.querySelector('[data-slot="popover-popup"]') !== null`,
            5_000,
            "robot hover popover card",
          );
          await cdp.eval(
            `new Promise((r) => setTimeout(() => requestAnimationFrame(() => requestAnimationFrame(r)), 120))`,
          );
          const hoverPath = target.pngPath.replace(/\.png$/i, "-hover.png");
          const hoverShot = await cdp.send("Page.captureScreenshot", { format: "png" });
          writeFileSync(hoverPath, Buffer.from(hoverShot.data, "base64"));
          saved.push(hoverPath);
        }

        // Capture real left-click state: must open in right panel and NEVER change main panel!
        if (dockCheck.geminiRect) {
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseMoved",
            x: dockCheck.geminiRect.x,
            y: dockCheck.geminiRect.y,
          });
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mousePressed",
            x: dockCheck.geminiRect.x,
            y: dockCheck.geminiRect.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.send("Input.dispatchMouseEvent", {
            type: "mouseReleased",
            x: dockCheck.geminiRect.x,
            y: dockCheck.geminiRect.y,
            button: "left",
            clickCount: 1,
          });
          await cdp.waitFor(
            `document.querySelector('[data-side-chat-pane]') !== null`,
            8_000,
            "subagent opening in right panel",
          );
          const pathAfter = await cdp.eval<string>(`location.pathname`);
          if (pathAfter !== dockCheck.pathBefore) {
            throw new Error(
              `Left-clicking a robot changed the main panel route from ${dockCheck.pathBefore} to ${pathAfter}!`,
            );
          }
          await cdp.eval(
            `new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`,
          );
          const clickedPath = target.pngPath.replace(/\.png$/i, "-right-panel.png");
          const clickedShot = await cdp.send("Page.captureScreenshot", { format: "png" });
          writeFileSync(clickedPath, Buffer.from(clickedShot.data, "base64"));
          saved.push(clickedPath);
        }
      }
    }

    return saved;
  } finally {
    cdp?.close();
    try {
      chrome?.kill();
    } catch {}
    try {
      activeServer.proc.kill();
    } catch {}
    await Promise.all([chrome && exited(chrome), exited(activeServer.proc)]);
    try {
      rmSync(baseDir, { recursive: true, force: true });
    } catch {}
  }
}
