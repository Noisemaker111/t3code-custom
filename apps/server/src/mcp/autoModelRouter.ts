// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- a promise client of the local router, run through Effect.promise with no Effect context of its own.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { fleetEmit } from "../telemetry/FleetEmit.ts";

// Ettin owns intent. On failure the child inherits its parent selection.

// Only send the bounded lead prompt to the host-local planner. A response selects
// fixed guidance, never arbitrary text from a service in the provider context.
export async function leadPlanningHint(
  prompt: string,
  cwd: string,
  fetchFn = globalThis.fetch,
): Promise<string> {
  if (
    process.env.T3_ETTIN_ROUTE_OFF === "1" ||
    process.env.T3_AUTO_ROUTE_OFF === "1" ||
    (routeLogInTests(process.env) && fetchFn === globalThis.fetch)
  )
    return "";
  try {
    const response = await fetchFn("http://127.0.0.1:47842/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: prompt.slice(0, 1200), project: NodePath.basename(cwd) }),
      redirect: "error",
      signal: AbortSignal.timeout(100),
    });
    if (!response.ok) return "";
    const { flow, intent } = (await response.json()) as { flow?: string; intent?: string };
    if (!intent) return "";
    if (flow !== "api" && flow !== "replay" && flow !== "general") return "";
    const evidence =
      flow === "api"
        ? "Use the stock API path planner for uncovered signatures."
        : flow === "replay"
          ? "Use the parity report planner for independent replay checks."
          : "Start from a reproducer.";
    return `[Ettin planning] ${evidence} Where delegation is authorized, check existing work and use delegate_task with automatic routing for independent evidence while you own the blocking decision. One outcome per worker with separate Goal:, Inputs:, Ownership:, Proof:, Stop: lines. One writer per resource. Reuse proven results, escalate conflicting evidence and verify the integrated outcome. Respect any limits in the request.`;
  } catch {
    return "";
  }
}

export function scopeCorrection(decision: AutoRouteDecision): string | undefined {
  if (decision.allowSubagent !== false) return undefined;
  if (decision.executionMode === "inline")
    return "Handle this small step inline. Do not retry the same delegation.";
  if (decision.executionMode === "split")
    return "Separate independent outcomes first. Give each worker one Goal:, Inputs:, Ownership:, Proof: and Stop: on separate lines. Keep shared decisions and integrated verification with the lead.";
  return undefined;
}

export type AutoRouteEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type AutoRouteMode = "normal" | "overnight";

export interface AutoRouteCandidate {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
  readonly t3_target?: {
    readonly providerInstanceId: string;
    readonly model: string;
  };
}

export interface AutoRouteDecision extends AutoRouteCandidate {
  readonly effort: string;
  readonly executionMode?: string;
  readonly allowSubagent?: boolean;
  readonly subagentReason?: string;
  readonly fallbackChain?: ReadonlyArray<AutoRouteCandidate>;
  /** Checkpoint version reported by Ettin `/route` (e.g. `ettin-v2-fp16`). */
  readonly model_version?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly telemetry?:
    | {
        readonly intent?: string | undefined;
        readonly task_complexity?: string | undefined;
      }
    | undefined;
  /** 20-D task vector emitted by `model-router.ts` (`--json`), when present. */
  readonly vector?: Readonly<Record<string, number>> | undefined;
  /** Ettin's reasons for the pick; logged so the Ettin page can say why. */
  readonly why?: ReadonlyArray<string> | undefined;
}

export interface AutoRouteOptionDescriptor {
  readonly id: string;
  readonly type: string;
  readonly options?: ReadonlyArray<{ readonly id: string }> | undefined;
}

export type AutoRouteModel =
  | string
  | {
      readonly slug: string;
      readonly aliases?: ReadonlyArray<string> | undefined;
      readonly capabilities?:
        | {
            readonly optionDescriptors?: ReadonlyArray<AutoRouteOptionDescriptor> | undefined;
          }
        | null
        | undefined;
    };

export interface AutoRouteAvailableProvider {
  readonly instanceId: string;
  readonly driver: string;
  readonly enabled?: boolean | undefined;
  readonly models: ReadonlyArray<AutoRouteModel>;
}

export interface AutoRouteRequest {
  readonly prompt: string;
  readonly mode: AutoRouteMode;
  readonly routerPath: string;
  readonly timeoutMs: number;
  readonly isBatch?: boolean;
  readonly explicitUserSubagent?: boolean;
  readonly environmentId?: string | undefined;
  readonly availableProviders?: ReadonlyArray<AutoRouteAvailableProvider> | undefined;
  /** The tool asking, such as `create_threads`; Ettin logs its decision under it. */
  readonly stream?: string | undefined;
}

export type RunAutoRouter = (request: AutoRouteRequest) => Promise<unknown>;
export type ReadBriefText = (filePath: string) => Promise<string>;

export interface AutoRouteResult {
  readonly instanceId: string;
  /** The T3 driver of the matched provider instance. */
  readonly provider: string;
  readonly model: string;
  readonly effort: AutoRouteEffort;
  readonly options: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly decision: AutoRouteDecision;
}

export interface ResolveAutoModelRouteInput {
  readonly task: string;
  readonly cwd?: string | undefined;
  readonly isBatch?: boolean;
  readonly explicitUserSubagent?: boolean;
  readonly environmentId?: string | undefined;
  readonly availableProviders: ReadonlyArray<AutoRouteAvailableProvider>;
  readonly stream?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Injectable clock for the overnight window; defaults to `new Date()`. */
  readonly now?: Date | undefined;
  readonly timeoutMs?: number | undefined;
  readonly runRouter?: RunAutoRouter | undefined;
  readonly readBriefText?: ReadBriefText | undefined;
}

const DEFAULT_AUTO_ROUTER_TIMEOUT_MS = 1_500;
const DEFAULT_ETTIN_ROUTE_URL = "http://127.0.0.1:47842/route";
// Real delegation briefs measured 84 ms p50, 515 ms p95, 742 ms p99, 898 ms max under load
// (Ettin route-bench --history, Dec 21). 300 ms dropped 1 in 7 routes to the fallback.
const DEFAULT_ETTIN_ROUTE_TIMEOUT_MS = 1_000;
const DEFAULT_MODEL_ROUTER_PATH =
  "C:\\Users\\Jk101\\Projects\\tokens-and-context\\tools\\model-router.ts";

/**
 * Router provider names hosted by a differently-drivered T3 provider: `opencode` serves the
 * `ember-router` and `hydrogen-command` models while the `muse` instance is disabled.
 */
const ROUTER_PROVIDER_DRIVER_ALIASES: Readonly<Record<string, ReadonlyArray<string>>> = {
  muse: ["opencode", "muse"],
  "ember-router": ["opencode", "muse", "ember-router"],
  "hydrogen-command": ["opencode"],
};

/** Effort option id per T3 driver; drivers absent here omit effort entirely. */
const EFFORT_OPTION_BY_DRIVER: Readonly<Record<string, string>> = {
  antigravity: "thought_level",
  claudeAgent: "effort",
  codex: "reasoningEffort",
  opencode: "variant",
};

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const EFFORTS: ReadonlySet<string> = new Set(EFFORT_LEVELS);

export function runEffort(
  options: ReadonlyArray<{ readonly id: string; readonly value: unknown }> | undefined,
): string | undefined {
  const levels = new Set<string>();
  for (const { id, value } of options ?? []) {
    if (typeof value !== "string" || !(EFFORTS.has(value) || value === "minimal")) continue;
    if (Object.values(EFFORT_OPTION_BY_DRIVER).includes(id)) levels.add(value);
  }
  return levels.size === 1 ? levels.values().next().value : undefined;
}

export interface AutoRouteTargetLike {
  readonly model?: string | undefined;
  readonly providerInstanceId?: string | undefined;
}

/**
 * Auto-routing is wanted when the caller asks for `model: "auto"`, or when
 * the caller named neither model nor provider instance and the operator
 * enabled planning or opted the whole server in with `T3_AUTO_ROUTE=1`. `T3_AUTO_ROUTE_OFF=1`
 * always wins.
 */
export function shouldAutoRoute(input: {
  readonly target: AutoRouteTargetLike | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (input.env.T3_AUTO_ROUTE_OFF === "1") return false;
  if (input.target?.model === "auto") return true;
  return (
    input.target?.model === undefined &&
    input.target?.providerInstanceId === undefined &&
    input.env.T3_AUTO_ROUTE !== "0"
  );
}

/** Router mode for a local time: overnight during 00:00–08:00. */
export function autoRouteModeFor(now: Date): AutoRouteMode {
  const hour = now.getHours();
  return hour >= 0 && hour < 8 ? "overnight" : "normal";
}

// Only extract file addresses here. Assignment meaning belongs to Ettin.
const BRIEF_PATH_PATTERN =
  /"([^"\r\n]+?\.md)"|'([^'\r\n]+?\.md)'|(?<![^\s"'`<>(])([^\s"'`<>|]+?\.md)(?=$|[\s"'`<>)]|[.,;!?](?:\s|$))/gi;

async function readPersonalBrief(file: string, root: string): Promise<string> {
  for (const dir of [root, NodePath.dirname(NodePath.dirname(file)), NodePath.dirname(file)]) {
    if (!(await NodeFSP.lstat(dir)).isDirectory()) return "";
  }
  const expected = await NodeFSP.lstat(file);
  if (
    !expected.isFile() ||
    expected.nlink !== 1 ||
    NodePath.relative(file, await NodeFSP.realpath(file))
  ) {
    return "";
  }

  // Read from the verified handle, never a second path lookup. Reject a
  // replaced file or redirected parent before reading even the first byte.
  const handle = await NodeFSP.open(
    file,
    NodeFSP.constants.O_RDONLY | (NodeFSP.constants.O_NOFOLLOW ?? 0),
  );
  try {
    const current = await handle.stat();
    if (
      current.dev !== expected.dev ||
      current.ino !== expected.ino ||
      current.nlink !== 1 ||
      NodePath.relative(file, await NodeFSP.realpath(file))
    ) {
      return "";
    }
    const bytes = Buffer.alloc(4_096);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return new TextDecoder().decode(bytes.subarray(0, bytesRead), { stream: true });
  } finally {
    await handle.close();
  }
}

/** Expand a personal handoff in place so the task's closing instructions survive truncation. */
export async function promptWithBriefContext(
  task: string,
  cwd: string | undefined,
  readBriefText?: ReadBriefText,
  root = NodePath.join(NodeOS.homedir(), ".handoffs"),
): Promise<string> {
  for (const match of task.matchAll(BRIEF_PATH_PATTERN)) {
    const ref = match[1] ?? match[2] ?? match[3];
    if (!ref || ref.split(/[\\/]/).includes("..")) continue;
    const file = /^[~][\\/]/.test(ref)
      ? NodePath.resolve(NodePath.dirname(root), ref.slice(2))
      : NodePath.resolve(cwd ?? process.cwd(), ref);
    const parts = NodePath.relative(root, file).split(NodePath.sep);
    if (
      parts.length !== 3 ||
      parts[2] !== "brief.md" ||
      parts
        .slice(0, 2)
        .some((part) => !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(part) || part.endsWith("."))
    ) {
      continue;
    }
    try {
      const brief = readBriefText ? await readBriefText(file) : await readPersonalBrief(file, root);
      const content = brief.slice(0, 4_096).trim();
      if (!content) return task;
      return (
        task.slice(0, match.index) +
        "\n\n" +
        content +
        "\n\n" +
        task.slice(match.index + match[0].length)
      );
    } catch {
      return task;
    }
  }
  return task;
}

function modelSlug(model: AutoRouteModel): string {
  return typeof model === "string" ? model : model.slug;
}

/**
 * Slug spellings that can name the same hosted model: the bare candidate,
 * the router-provider-prefixed slug a host provider advertises (e.g.
 * `ember-router/muse-ember-1.1` on `opencode`), and the candidate's last
 * segment for an already-prefixed candidate.
 */
function modelSlugForms(routerProvider: string, candidateModel: string): ReadonlyArray<string> {
  const forms = [candidateModel, `${routerProvider}/${candidateModel}`];
  const slash = candidateModel.lastIndexOf("/");
  if (slash > 0) forms.push(candidateModel.slice(slash + 1));
  return forms;
}

interface MatchedAutoRouteModel {
  readonly model: AutoRouteModel;
  /** Slug to send downstream: the advertised slug, except Antigravity family matches. */
  readonly slug: string;
}

function matchAutoRouteModel(
  provider: AutoRouteAvailableProvider,
  driver: string,
  routerProvider: string,
  candidateModel: string,
): MatchedAutoRouteModel | undefined {
  // A provider listing no models accepts any slug (mirrors the advertised-model check).
  if (provider.models.length === 0) return undefined;
  if (candidateModel.startsWith("google-vertex/")) {
    const model = provider.models.find((item) => modelSlug(item) === candidateModel);
    return model === undefined ? undefined : { model, slug: candidateModel };
  }
  const forms = modelSlugForms(routerProvider, candidateModel);
  const direct = provider.models.find((model) => {
    if (forms.includes(modelSlug(model))) return true;
    return (
      typeof model !== "string" &&
      model.aliases?.some((alias) =>
        forms.some((form) => alias.toLowerCase() === form.toLowerCase()),
      )
    );
  });
  if (direct !== undefined) return { model: direct, slug: modelSlug(direct) };
  // Antigravity suffixed ids (`gemini-x-high`): the base family being
  // advertised is enough; target resolution re-derives the thinking option,
  // so the suffixed candidate slug is preserved downstream.
  if (driver === "antigravity") {
    const family = candidateModel.slice(0, candidateModel.lastIndexOf("-"));
    if (family.length > 0) {
      const familyModel = provider.models.find((model) => modelSlug(model) === family);
      if (familyModel !== undefined) return { model: familyModel, slug: candidateModel };
    }
  }
  return undefined;
}

function driversForRouterProvider(routerProvider: string): ReadonlyArray<string> {
  return ROUTER_PROVIDER_DRIVER_ALIASES[routerProvider] ?? [routerProvider];
}

/** Maps router effort onto provider options, validated against the model's descriptors when it declares any. */
function effortOptionsFor(
  driver: string,
  effort: AutoRouteEffort,
  matchedModel: AutoRouteModel | undefined,
): ReadonlyArray<{ readonly id: string; readonly value: string }> {
  const optionId = EFFORT_OPTION_BY_DRIVER[driver];
  if (optionId === undefined) return [];
  const descriptors =
    typeof matchedModel === "string" ? undefined : matchedModel?.capabilities?.optionDescriptors;
  if (
    optionId === "variant" &&
    !descriptors?.some((item) => item.id === optionId && item.type === "select")
  ) {
    return [];
  }
  if (descriptors !== undefined) {
    const descriptor = descriptors.find((candidate) => candidate.id === optionId);
    if (
      descriptor === undefined ||
      (descriptor.type === "select" && !descriptor.options?.some((choice) => choice.id === effort))
    ) {
      return [];
    }
  }
  return [{ id: optionId, value: effort }];
}

function advertisedEfforts(
  driver: string,
  model: AutoRouteModel,
): readonly AutoRouteEffort[] | undefined {
  const hasDescriptors =
    typeof model !== "string" && model.capabilities?.optionDescriptors !== undefined;
  if (!hasDescriptors && driver !== "opencode" && !modelSlug(model).startsWith("google-vertex/")) {
    return undefined;
  }
  return EFFORT_LEVELS.filter((effort) => effortOptionsFor(driver, effort, model).length > 0);
}

function normalizeEffort(value: string | undefined): AutoRouteEffort {
  return value !== undefined && EFFORTS.has(value) ? (value as AutoRouteEffort) : "medium";
}

/** Walks the decision and its fallback chain to the first live provider/model. */
export function pickAutoRoute(
  decision: AutoRouteDecision,
  availableProviders: ReadonlyArray<AutoRouteAvailableProvider>,
): Omit<AutoRouteResult, "decision"> | null {
  const candidates: ReadonlyArray<AutoRouteCandidate> = [
    decision,
    ...(decision.fallbackChain ?? []),
  ];
  for (const candidate of candidates) {
    if (candidate.provider.length === 0 || candidate.model.length === 0) continue;
    const effort = normalizeEffort(candidate.effort ?? decision.effort);
    const exact = candidate.t3_target;
    if (decision.t3_target !== undefined && !exact) continue;
    const vertex = (exact?.model ?? candidate.model).startsWith("google-vertex/");
    const drivers = driversForRouterProvider(candidate.provider);
    for (const provider of availableProviders) {
      if (provider.enabled === false) continue;
      const available = exact
        ? provider.instanceId === exact.providerInstanceId
        : drivers.includes(provider.driver) || drivers.includes(provider.instanceId);
      if (!available) continue;
      let matched: MatchedAutoRouteModel | undefined;
      if (exact) {
        const model = provider.models.find((item) => modelSlug(item) === exact.model);
        if (model === undefined) continue;
        if (advertisedEfforts(provider.driver, model)?.includes(effort) === false) continue;
        matched = { model, slug: exact.model };
      } else if (provider.models.length > 0) {
        matched = matchAutoRouteModel(
          provider,
          provider.driver,
          candidate.provider,
          candidate.model,
        );
      }
      if ((vertex || provider.models.length > 0) && matched === undefined) {
        continue;
      }
      const options = effortOptionsFor(provider.driver, effort, matched?.model);
      // A measured setting must survive resolution. Never silently run it at default.
      if ((vertex || effort === "xhigh" || effort === "max") && options.length === 0) continue;
      return {
        instanceId: provider.instanceId,
        provider: provider.driver,
        model: matched?.slug ?? candidate.model,
        effort,
        options,
      };
    }
  }
  return null;
}

function isDecision(value: unknown): value is AutoRouteDecision {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.provider === "string" &&
    candidate.provider.length > 0 &&
    typeof candidate.model === "string" &&
    candidate.model.length > 0
  );
}

function runModelRouterCli(request: AutoRouteRequest): Promise<unknown> {
  const runtime = process.env.T3_MODEL_ROUTER_RUNTIME ?? "bun";
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      runtime,
      [request.routerPath, "--prompt", request.prompt, "--mode", request.mode, "--json"],
      { windowsHide: true },
    );
    let stdout = "";
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      reject(error);
    };
    const timer = setTimeout(
      () => fail(new Error(`model router timed out after ${request.timeoutMs} ms`)),
      request.timeoutMs,
    );
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.on("error", fail);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`model router exited with code ${code}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout) as unknown);
      } catch {
        reject(new Error("model router did not emit JSON"));
      }
    });
  });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`model router timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Request a learned decision from Ettin. Preserve abstention on errors.
 */
export async function runEttinRouteHttp(
  request: Pick<
    AutoRouteRequest,
    | "prompt"
    | "mode"
    | "timeoutMs"
    | "environmentId"
    | "availableProviders"
    | "explicitUserSubagent"
    | "isBatch"
    | "stream"
  >,
  opts: {
    readonly url?: string | undefined;
    readonly fetchFn?: typeof fetch | undefined;
    readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  } = {},
): Promise<unknown> {
  const env = opts.env ?? process.env;
  if (env.T3_ETTIN_ROUTE_OFF === "1") {
    throw new Error("ettin http route disabled");
  }
  const fetchFn = opts.fetchFn ?? fetch;
  const url = opts.url ?? env.T3_ETTIN_ROUTE_URL ?? DEFAULT_ETTIN_ROUTE_URL;
  const timeoutMs = Math.min(request.timeoutMs, DEFAULT_ETTIN_ROUTE_TIMEOUT_MS);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const payload: Record<string, unknown> = {
      prompt: request.prompt,
      mode: request.mode,
      stream: request.stream ?? "delegate_task",
      ...(request.isBatch ? { isBatch: true } : {}),
      ...(request.explicitUserSubagent ? { explicitUserSubagent: true } : {}),
    };
    if (request.environmentId !== undefined && request.environmentId.length > 0) {
      payload.environmentId = request.environmentId;
    }
    if (request.availableProviders !== undefined) {
      payload.availableProviders = request.availableProviders.map((provider) => ({
        instanceId: provider.instanceId,
        driver: provider.driver,
        enabled: provider.enabled ?? true,
        models: provider.models.map((model) => {
          const slug = modelSlug(model);
          const efforts = advertisedEfforts(provider.driver, model);
          return efforts === undefined ? slug : { slug, efforts };
        }),
      }));
    }
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      redirect: "error",
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`ettin /route HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    // Older servers also returned router=ettin after a keyword fallback.
    const telemetry = body?.telemetry as { intent?: unknown } | undefined;
    if (
      body?.router !== "ettin" ||
      body.abstained ||
      typeof telemetry?.intent !== "string" ||
      !telemetry.intent ||
      !isDecision(body)
    ) {
      throw new Error("invalid ettin /route response");
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/** Ettin's answer: a live route, a failure worth reporting, or no attempt (routing off, or tests with no router). */
export type EttinConsult =
  | { readonly kind: "routed"; readonly route: AutoRouteResult }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "skipped" };

/** Asks Ettin for a route. Never rejects. */
export async function consultEttin(input: ResolveAutoModelRouteInput): Promise<EttinConsult> {
  const env = input.env ?? process.env;
  if (env.T3_AUTO_ROUTE_OFF === "1") return { kind: "skipped" };
  if (
    routeLogInTests(env) &&
    !input.runRouter &&
    !env.T3_ETTIN_ROUTE_URL &&
    !env.T3_MODEL_ROUTER_PATH
  )
    return { kind: "skipped" };
  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTO_ROUTER_TIMEOUT_MS;
  const routerPath = env.T3_MODEL_ROUTER_PATH ?? DEFAULT_MODEL_ROUTER_PATH;
  try {
    const prompt = await promptWithBriefContext(input.task, input.cwd, input.readBriefText);
    const mode = autoRouteModeFor(input.now ?? new Date());
    const runRouter =
      input.runRouter ??
      (async (req: AutoRouteRequest) => {
        if (routeLogInTests(env) && env.T3_MODEL_ROUTER_PATH && !env.T3_ETTIN_ROUTE_URL) {
          return runModelRouterCli(req);
        }
        return runEttinRouteHttp(req, { env });
      });
    const raw = await withTimeout(
      Promise.resolve(
        runRouter({
          prompt,
          mode,
          routerPath,
          timeoutMs,
          ...(input.isBatch ? { isBatch: true } : {}),
          ...(input.explicitUserSubagent ? { explicitUserSubagent: true } : {}),
          ...(input.stream === undefined ? {} : { stream: input.stream }),
          environmentId: input.environmentId,
          availableProviders: input.availableProviders,
        }),
      ),
      timeoutMs,
    );
    if (!isDecision(raw)) return { kind: "failed", reason: "Ettin returned no decision" };
    const picked = pickAutoRoute(raw, input.availableProviders);
    return picked === null
      ? {
          kind: "failed",
          reason: `Ettin picked ${raw.provider}/${raw.model}, which no usable provider here offers`,
        }
      : { kind: "routed", route: { ...picked, decision: raw } };
  } catch (error) {
    return { kind: "failed", reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Resolves an auto route for a task, or `null` to inherit. Never rejects.
 */
export async function resolveAutoModelRoute(
  input: ResolveAutoModelRouteInput,
): Promise<AutoRouteResult | null> {
  const consulted = await consultEttin(input);
  return consulted.kind === "routed" ? consulted.route : null;
}

const NON_OPUS_FALLBACK_ORDER = [
  "gemini-helium",
  "claude-sonnet-5-6",
  "claude-sonnet-4-6",
] as const;

export const isOpusModel = (slug: string) => slug.toLowerCase().includes("opus");

const isDisallowedWorkerFallback = (slug: string) => {
  const lower = slug.toLowerCase();
  return lower.includes("opus") || lower.includes("fable");
};

/**
 * Picks a safe non-Opus, non-Fable worker model when Ettin is down, slow, or
 * fails, so delegated children never silently inherit an Opus parent (ask 80).
 */
export function nonOpusFallback(
  availableProviders: ReadonlyArray<AutoRouteAvailableProvider> | undefined,
): { readonly instanceId: string; readonly provider: string; readonly model: string } | null {
  const candidates: Array<{ instanceId: string; provider: string; model: string }> = [];
  for (const p of availableProviders ?? []) {
    if (p.enabled === false) continue;
    for (const m of p.models) {
      const slug = modelSlug(m);
      if (isDisallowedWorkerFallback(slug)) continue;
      candidates.push({ instanceId: p.instanceId, provider: p.driver, model: slug });
    }
  }
  if (candidates.length === 0) return null;
  for (const preferred of NON_OPUS_FALLBACK_ORDER) {
    const hit = candidates.find((c) => {
      const s = c.model.toLowerCase();
      return s === preferred || s.endsWith(`/${preferred}`);
    });
    if (hit) return hit;
  }
  const sonnet = candidates.find((c) => c.model.toLowerCase().includes("sonnet"));
  return sonnet ?? candidates[0] ?? null;
}

// Send the full decision on settlement so a missed dispatch post loses no fields.
const DEFAULT_ROUTE_LOG_URL = "http://127.0.0.1:47842/log-route";
const DEFAULT_ROUTE_LOG_TIMEOUT_MS = 200;
const MAX_TRACKED_AUTO_ROUTES = 500;

export type AutoRouteOutcome = "completed" | "failed" | "interrupted";

interface RouteExecution {
  readonly childThreadId?: string | undefined;
  readonly executedProvider?: string | undefined;
  readonly executedModel?: string | undefined;
  /** Explicit effort option on the executing run. Providers do not attest effort. */
  readonly executedEffort?: string | undefined;
}

export interface AutoRouteLogPayload extends RouteExecution {
  readonly decisionId: string;
  readonly taskId?: string | undefined;
  readonly stream: string;
  readonly task_vec: Readonly<Record<string, number>>;
  readonly modelVersion: string;
  readonly chosenProvider: string;
  readonly chosenModel: string;
  readonly chosenEffort: string;
  readonly promptPreview: string;
  readonly why?: ReadonlyArray<string> | undefined;
  readonly threadId?: string | undefined;
  readonly project?: string | undefined;
  readonly task_complexity?: string | undefined;
  readonly outcome?: AutoRouteOutcome | undefined;
  readonly grossUncached?: number | undefined;
  readonly outputTok?: number | undefined;
  readonly failStreaks?: number | undefined;
  readonly wallMs?: number | undefined;
  readonly userFriction?: number | undefined;
}

export interface PostAutoRouteLogOptions {
  readonly fetchFn?: typeof fetch | undefined;
  readonly url?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

function routeLogEnv(opts?: PostAutoRouteLogOptions): Readonly<Record<string, string | undefined>> {
  return opts?.env ?? process.env;
}

function routeLogDisabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.T3_AUTO_ROUTE_LOG_OFF === "1";
}

/** True under `vp test`/vitest-style runners, where live HTTP must never leak. */
function routeLogInTests(env: Readonly<Record<string, string | undefined>>): boolean {
  return env.VITEST !== undefined || env.NODE_ENV === "test";
}

/**
 * Send gateway outages and authentication verdicts, scoped to the actual provider.
 * The input is a provider error item. Never pass a task, report or assistant message.
 */
export async function reportProviderAvailability(
  input: {
    readonly providerInstanceId: string;
    readonly model: string;
    readonly failure: { readonly code: string | null; readonly message: string };
    readonly retryAttempt?: number | undefined;
  },
  opts?: PostAutoRouteLogOptions,
): Promise<void> {
  const { code, message } = input.failure;
  const authUnavailable =
    code === "auth_unavailable" ||
    (code === "api_error_503" && /^API Error:\s*503\s+auth_unavailable\b/u.test(message));
  const failureCode = authUnavailable
    ? "auth_unavailable"
    : code === "api_error_503" && (input.retryAttempt ?? 0) >= 2
      ? "provider_retry_503"
      : undefined;
  if (failureCode === undefined) return;
  const env = routeLogEnv(opts);
  if (
    env.T3_ETTIN_ROUTE_OFF === "1" ||
    (opts?.fetchFn === undefined && opts?.url === undefined && routeLogInTests(env))
  )
    return;
  try {
    const url =
      opts?.url ?? new URL("report-failure", env.T3_ETTIN_ROUTE_URL ?? DEFAULT_ETTIN_ROUTE_URL);
    await (opts?.fetchFn ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        failureCode,
        providerInstanceId: input.providerInstanceId,
        model: input.model,
      }),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_ROUTE_LOG_TIMEOUT_MS),
    });
  } catch {
    // Health reporting must never break task completion.
  }
}

/** Fail-open POST to `/log-route`. Never throws; resolves `true` only on 2xx. */
export async function postAutoRouteLog(
  payload: AutoRouteLogPayload,
  opts?: PostAutoRouteLogOptions,
): Promise<boolean> {
  const env = routeLogEnv(opts);
  if (routeLogDisabled(env)) return false;
  // Unit tests must never leak a live call to 127.0.0.1:47842: without an
  // injected fetchFn or an explicit URL, a test environment is a no-op.
  if (opts?.fetchFn === undefined && opts?.url === undefined && routeLogInTests(env)) {
    return false;
  }
  const fetchFn = opts?.fetchFn ?? fetch;
  const url = opts?.url ?? env.T3_ROUTE_LOG_URL ?? DEFAULT_ROUTE_LOG_URL;
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(opts?.timeoutMs ?? DEFAULT_ROUTE_LOG_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

interface AutoRouteRecord {
  readonly startedAt: number;
  readonly decision: AutoRouteLogPayload;
  settlement?: AutoRouteLogPayload;
  posting?: boolean;
}

export interface LogAutoRouteDecisionInput {
  readonly taskId: string;
  readonly childThreadId?: string | undefined;
  readonly modelVersion?: string | undefined;
  readonly taskVec?: Readonly<Record<string, number>> | undefined;
  readonly chosenProvider: string;
  readonly chosenModel: string;
  readonly chosenEffort: string;
  readonly project?: string | undefined;
  readonly promptPreview?: string | undefined;
  readonly why?: ReadonlyArray<unknown> | undefined;
  readonly threadId?: string | undefined;
  readonly stream?: string | undefined;
  readonly taskComplexity?: string | undefined;
  readonly now: number;
}

/** Bounded FIFO store of in-flight auto-routed tasks awaiting settlement. */
const trackedAutoRoutes = new Map<string, AutoRouteRecord>();

function trackAutoRoute(taskId: string, record: AutoRouteRecord): void {
  trackedAutoRoutes.delete(taskId);
  trackedAutoRoutes.set(taskId, record);
  while (trackedAutoRoutes.size > MAX_TRACKED_AUTO_ROUTES) {
    const oldest = trackedAutoRoutes.keys().next().value;
    if (oldest === undefined) break;
    trackedAutoRoutes.delete(oldest);
  }
}

/**
 * Records an auto-routed dispatch and fire-and-forget posts the decision
 * (`outcome` unset) to `/log-route`. Returns the `decisionId`, or `null` when
 * logging is disabled. Never throws. Callers should not await in hot paths.
 */
export async function logAutoRouteDecision(
  input: LogAutoRouteDecisionInput,
  opts?: PostAutoRouteLogOptions,
): Promise<string | null> {
  try {
    const env = routeLogEnv(opts);
    if (routeLogDisabled(env)) return null;
    const decisionId = `rt-task:${input.taskId}`;
    const decision: AutoRouteLogPayload = {
      decisionId,
      taskId: input.taskId,
      childThreadId: input.childThreadId,
      task_vec: input.taskVec ?? {},
      modelVersion: input.modelVersion ?? "unknown",
      chosenProvider: input.chosenProvider,
      chosenModel: input.chosenModel,
      chosenEffort: input.chosenEffort,
      project: input.project,
      promptPreview: (input.promptPreview ?? "").slice(0, 240),
      ...(Array.isArray(input.why)
        ? { why: input.why.filter((w): w is string => typeof w === "string").slice(0, 8) }
        : {}),
      threadId: input.threadId,
      stream: input.stream ?? "delegate_task",
      task_complexity: input.taskComplexity,
    };
    trackAutoRoute(input.taskId, { startedAt: input.now, decision });
    await postAutoRouteLog(decision, opts);
    fleetEmit("ettin.dispatch", `stream=${input.stream ?? "delegate_task"}`);
    return decisionId;
  } catch {
    return null;
  }
}

export interface RecordAutoRouteSettlementInput extends RouteExecution {
  readonly taskId: string;
  readonly outcome: AutoRouteOutcome;
  readonly grossUncached?: number | undefined;
  readonly outputTok?: number | undefined;
  readonly failStreaks?: number | undefined;
  /** Explicit wall time; defaults to elapsed since the dispatch record. */
  readonly wallMs?: number | undefined;
  readonly now: number;
}

/**
 * Preserve the first terminal payload across retries, including the original elapsed time.
 * Never release a newer dispatch when an older post completes.
 */
export async function recordAutoRouteSettlement(
  input: RecordAutoRouteSettlementInput,
  opts?: PostAutoRouteLogOptions,
): Promise<boolean> {
  try {
    const record = trackedAutoRoutes.get(input.taskId);
    if (record === undefined || record.posting || routeLogDisabled(routeLogEnv(opts))) return false;
    record.settlement ??= {
      ...record.decision,
      childThreadId: input.childThreadId ?? record.decision.childThreadId,
      executedProvider: input.executedProvider,
      executedModel: input.executedModel,
      executedEffort: input.executedEffort,
      outcome: input.outcome,
      grossUncached: input.grossUncached,
      outputTok: input.outputTok,
      failStreaks: input.failStreaks,
      wallMs: input.wallMs ?? Math.max(0, input.now - record.startedAt),
    };
    record.posting = true;
    try {
      const posted =
        (await postAutoRouteLog(record.settlement, opts)) ||
        (trackedAutoRoutes.get(input.taskId) === record &&
          (await postAutoRouteLog(record.settlement, opts)));
      if (posted && trackedAutoRoutes.get(input.taskId) === record) {
        trackedAutoRoutes.delete(input.taskId);
      }
      fleetEmit("ettin.settled", `outcome=${input.outcome} posted=${posted}`);
      return posted;
    } finally {
      record.posting = false;
    }
  } catch {
    return false;
  }
}
