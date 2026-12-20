import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import * as path from "node:path";

/**
 * Automatic model routing for `delegate_task`.
 *
 * Delegates provider/model/effort selection to the clock-paced router in
 * `tokens-and-context/tools/model-router.ts`, then maps its decision onto a
 * provider instance actually registered (and advertising the model) in T3.
 *
 * Everything fails open: any error, timeout, malformed decision, or
 * no-live-candidate outcome resolves to `null`, and the caller keeps the
 * inherited provider/model exactly as if auto-routing did not exist.
 */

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
      body: JSON.stringify({ prompt: prompt.slice(0, 1200), project: path.basename(cwd) }),
      redirect: "error",
      signal: AbortSignal.timeout(100),
    });
    if (!response.ok) return "";
    const { flow } = (await response.json()) as { flow?: string };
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

export type AutoRouteEffort = "low" | "medium" | "high" | "xhigh";
export type AutoRouteMode = "normal" | "overnight";

export interface AutoRouteCandidate {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

export interface AutoRouteDecision extends AutoRouteCandidate {
  readonly effort: string;
  readonly executionMode?: string;
  readonly allowSubagent?: boolean;
  readonly subagentReason?: string;
  readonly fallbackChain?: ReadonlyArray<AutoRouteCandidate>;
  /** 20-D task vector emitted by `model-router.ts` (`--json`), when present. */
  readonly vector?: Readonly<Record<string, number>> | undefined;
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
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Injectable clock for the overnight window; defaults to `new Date()`. */
  readonly now?: Date | undefined;
  readonly timeoutMs?: number | undefined;
  readonly runRouter?: RunAutoRouter | undefined;
  readonly readBriefText?: ReadBriefText | undefined;
}

export const DEFAULT_AUTO_ROUTER_TIMEOUT_MS = 1_500;
export const DEFAULT_ETTIN_ROUTE_URL = "http://127.0.0.1:47842/route";
export const DEFAULT_ETTIN_ROUTE_TIMEOUT_MS = 300;
export const DEFAULT_MODEL_ROUTER_PATH =
  "C:\\Users\\Jk101\\Projects\\tokens-and-context\\tools\\model-router.ts";

/**
 * Router provider names that name a differently-drivered T3 provider.
 *
 * On this machine the `ember-router` and `hydrogen-command` models are
 * hosted by the enabled `opencode` provider instance (live capabilities:
 * `opencode` advertises `ember-router/muse-ember-1.1` and
 * `hydrogen-command/hydrogen-command`), while the `muse` driver instance
 * is disabled. Routing must therefore land on `opencode`, never on the
 * disabled `muse` instance.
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
};

const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high", "xhigh"]);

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
  readonly planning?: boolean;
  readonly target: AutoRouteTargetLike | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
}): boolean {
  if (input.env.T3_AUTO_ROUTE_OFF === "1") return false;
  if (input.target?.model === "auto") return true;
  return (
    input.target?.model === undefined &&
    input.target?.providerInstanceId === undefined &&
    (input.env.T3_AUTO_ROUTE === "1" ||
      (input.planning === true && input.env.T3_AUTO_ROUTE !== "0"))
  );
}

/** Router mode for a local time: overnight during 00:00–08:00. */
export function autoRouteModeFor(now: Date): AutoRouteMode {
  const hour = now.getHours();
  return hour >= 0 && hour < 8 ? "overnight" : "normal";
}

const BRIEF_PATH_PATTERN = /"([^"\r\n]+?\.md)"|'([^'\r\n]+?\.md)'|([^\s"'`<>|]+?\.md)\b/i;

/**
 * When the task is just a pointer at a brief file (`Do this C:\...\brief.md`),
 * score the brief's first 4 KB instead of the pointer. Reads fail open to
 * the original task text.
 */
export async function promptWithBriefContext(
  task: string,
  cwd: string | undefined,
  readBriefText: ReadBriefText = (filePath) => readFile(filePath, "utf8"),
): Promise<string> {
  const match = BRIEF_PATH_PATTERN.exec(task);
  const referenced = match?.[1] ?? match?.[2] ?? match?.[3];
  if (referenced === undefined) return task;
  const filePath = path.isAbsolute(referenced)
    ? referenced
    : path.resolve(cwd ?? process.cwd(), referenced);
  try {
    const brief = (await readBriefText(filePath)).slice(0, 4_096);
    return brief.trim().length === 0 ? task : `${task}\n\n${brief}`;
  } catch {
    return task;
  }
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
export function effortOptionsFor(
  driver: string,
  effort: AutoRouteEffort,
  matchedModel: AutoRouteModel | undefined,
): ReadonlyArray<{ readonly id: string; readonly value: string }> {
  const optionId = EFFORT_OPTION_BY_DRIVER[driver];
  if (optionId === undefined) return [];
  const descriptors =
    typeof matchedModel === "string" ? undefined : matchedModel?.capabilities?.optionDescriptors;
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
    for (const provider of availableProviders) {
      if (provider.enabled === false) continue;
      const drivers = driversForRouterProvider(candidate.provider);
      // Match on driver, or on the instance id itself (`opencode`): live
      // capabilities key the route by `providerInstanceId`.
      if (!drivers.includes(provider.driver) && !drivers.includes(provider.instanceId)) {
        continue;
      }
      const matched =
        provider.models.length > 0
          ? matchAutoRouteModel(provider, provider.driver, candidate.provider, candidate.model)
          : undefined;
      if (provider.models.length > 0 && matched === undefined) continue;
      const options = effortOptionsFor(provider.driver, effort, matched?.model);
      // An xhigh selection is benchmarked at that effort. Do not run it at the provider default.
      if (effort === "xhigh" && options.length === 0) continue;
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

export function runModelRouterCli(request: AutoRouteRequest): Promise<unknown> {
  const runtime = process.env.T3_MODEL_ROUTER_RUNTIME ?? "bun";
  return new Promise((resolve, reject) => {
    const child = spawn(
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
 * Primary route lookup: POST directly to Ettin's native Rust `POST /route`
 * (`:47842/route`, <5ms Lane A) with zero Bun subprocess spawn. Falls back to
 * `runModelRouterCli` only when Ettin is offline or unreachable.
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
      stream: "delegate_task",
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
        models: provider.models.map(modelSlug),
      }));
    }
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`ettin /route HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, unknown>;
    if (body?.router !== "ettin" || !isDecision(body)) {
      throw new Error("invalid ettin /route response");
    }
    return body;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolves an auto route for a task, or `null` to inherit. Never rejects.
 */
export async function resolveAutoModelRoute(
  input: ResolveAutoModelRouteInput,
): Promise<AutoRouteResult | null> {
  const env = input.env ?? process.env;
  if (env.T3_AUTO_ROUTE_OFF === "1") return null;
  if (
    routeLogInTests(env) &&
    !input.runRouter &&
    !env.T3_ETTIN_ROUTE_URL &&
    !env.T3_MODEL_ROUTER_PATH
  )
    return null;
  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTO_ROUTER_TIMEOUT_MS;
  const routerPath = env.T3_MODEL_ROUTER_PATH ?? DEFAULT_MODEL_ROUTER_PATH;
  try {
    const prompt = await promptWithBriefContext(
      input.task,
      input.cwd,
      input.readBriefText ?? ((filePath) => readFile(filePath, "utf8")),
    );
    const mode = autoRouteModeFor(input.now ?? new Date());
    const runRouter =
      input.runRouter ??
      (async (req: AutoRouteRequest) => {
        if (routeLogInTests(env) && !env.T3_ETTIN_ROUTE_URL) return runModelRouterCli(req);
        try {
          return await runEttinRouteHttp(req, { env });
        } catch {
          return await runModelRouterCli(req);
        }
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
          environmentId: input.environmentId,
          availableProviders: input.availableProviders,
        }),
      ),
      timeoutMs,
    );
    if (!isDecision(raw)) return null;
    const picked = pickAutoRoute(raw, input.availableProviders);
    return picked === null ? null : { ...picked, decision: raw };
  } catch {
    return null;
  }
}

/**
 * `/log-route` decision & outcome logging (Thread Control daemon ->
 * `route_decisions` in telemetry.sqlite, the router calibrator's closed-loop
 * outcome sink).
 *
 * Contract (verified against `thread-control/classifier/worker.py` `log_route`
 * and `telemetry_db.log_route_decision`): POST JSON with camelCase keys
 * (`decisionId`, `task_vec`, `chosenProvider`, `chosenModel`, `chosenEffort`,
 * `outcome`, `grossUncached`, `outputTok`, `wallMs`, ...). The store uses
 * `INSERT OR REPLACE` on `decision_id`, so a settlement post MUST resend the
 * full original row (task_vec + chosen_*) or those fields are wiped.
 *
 * Everything fails open: `T3_AUTO_ROUTE_LOG_OFF=1` disables it, errors and
 * timeouts resolve to `false`, and under a test runner no live HTTP call is
 * made unless a `fetchFn` or explicit URL is injected.
 */

export const DEFAULT_ROUTE_LOG_URL = "http://127.0.0.1:47842/log-route";
export const DEFAULT_ROUTE_LOG_TIMEOUT_MS = 200;
export const MAX_TRACKED_AUTO_ROUTES = 500;

export type AutoRouteOutcome = "completed" | "failed" | "interrupted";

export interface AutoRouteLogPayload {
  readonly decisionId: string;
  readonly stream: string;
  readonly task_vec: Readonly<Record<string, number>>;
  readonly modelVersion: string;
  readonly chosenProvider: string;
  readonly chosenModel: string;
  readonly chosenEffort: string;
  readonly promptPreview: string;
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
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts?.timeoutMs ?? DEFAULT_ROUTE_LOG_TIMEOUT_MS);
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface AutoRouteRecord {
  readonly decisionId: string;
  readonly startedAt: number;
  readonly taskVec: Readonly<Record<string, number>>;
  readonly chosenProvider: string;
  readonly chosenModel: string;
  readonly chosenEffort: string;
  readonly project?: string | undefined;
  readonly promptPreview: string;
  readonly threadId?: string | undefined;
  readonly stream?: string | undefined;
  readonly taskComplexity?: string | undefined;
}

export interface LogAutoRouteDecisionInput {
  readonly taskId: string;
  readonly taskVec?: Readonly<Record<string, number>> | undefined;
  readonly chosenProvider: string;
  readonly chosenModel: string;
  readonly chosenEffort: string;
  readonly project?: string | undefined;
  readonly promptPreview?: string | undefined;
  readonly threadId?: string | undefined;
  readonly stream?: string | undefined;
  readonly taskComplexity?: string | undefined;
  readonly decisionId?: string | undefined;
  /** Injectable clock (epoch ms); defaults to `Date.now()`. */
  readonly now?: number | undefined;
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

function autoRouteLogPayloadFromRecord(
  record: AutoRouteRecord,
  outcomeFields?: {
    readonly outcome: AutoRouteOutcome;
    readonly grossUncached?: number | undefined;
    readonly outputTok?: number | undefined;
    readonly failStreaks?: number | undefined;
    readonly wallMs?: number | undefined;
  },
): AutoRouteLogPayload {
  return {
    decisionId: record.decisionId,
    stream: record.stream ?? "delegate_task",
    task_vec: record.taskVec,
    modelVersion: "v1",
    chosenProvider: record.chosenProvider,
    chosenModel: record.chosenModel,
    chosenEffort: record.chosenEffort,
    promptPreview: record.promptPreview.slice(0, 240),
    ...(record.threadId === undefined ? {} : { threadId: record.threadId }),
    ...(record.project === undefined ? {} : { project: record.project }),
    ...(record.taskComplexity === undefined ? {} : { task_complexity: record.taskComplexity }),
    ...(outcomeFields === undefined
      ? {}
      : {
          outcome: outcomeFields.outcome,
          ...(outcomeFields.grossUncached === undefined
            ? {}
            : { grossUncached: outcomeFields.grossUncached }),
          ...(outcomeFields.outputTok === undefined ? {} : { outputTok: outcomeFields.outputTok }),
          ...(outcomeFields.failStreaks === undefined
            ? {}
            : { failStreaks: outcomeFields.failStreaks }),
          ...(outcomeFields.wallMs === undefined ? {} : { wallMs: outcomeFields.wallMs }),
        }),
  };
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
    const now = input.now ?? Date.now();
    const decisionId = input.decisionId ?? `rt-${now}-${Math.random().toString(36).slice(2, 10)}`;
    const record: AutoRouteRecord = {
      decisionId,
      startedAt: now,
      taskVec: input.taskVec ?? {},
      chosenProvider: input.chosenProvider,
      chosenModel: input.chosenModel,
      chosenEffort: input.chosenEffort,
      project: input.project,
      promptPreview: input.promptPreview ?? "",
      threadId: input.threadId,
      stream: input.stream,
      taskComplexity: input.taskComplexity,
    };
    trackAutoRoute(input.taskId, record);
    await postAutoRouteLog(autoRouteLogPayloadFromRecord(record), opts);
    return decisionId;
  } catch {
    return null;
  }
}

export interface RecordAutoRouteSettlementInput {
  readonly taskId: string;
  readonly outcome: AutoRouteOutcome;
  readonly grossUncached?: number | undefined;
  readonly outputTok?: number | undefined;
  readonly failStreaks?: number | undefined;
  /** Explicit wall time; defaults to elapsed since the dispatch record. */
  readonly wallMs?: number | undefined;
  /** Injectable clock (epoch ms); defaults to `Date.now()`. */
  readonly now?: number | undefined;
}

/**
 * Pops a tracked auto-routed task and fire-and-forget posts its settled
 * outcome, resending the full original row (the store is `INSERT OR REPLACE`).
 * Unknown `taskId`s (non-auto tasks) are a zero-op. Never throws; resolves
 * `true` only when the outcome post succeeds.
 */
export async function recordAutoRouteSettlement(
  input: RecordAutoRouteSettlementInput,
  opts?: PostAutoRouteLogOptions,
): Promise<boolean> {
  try {
    const record = trackedAutoRoutes.get(input.taskId);
    if (record === undefined) return false;
    trackedAutoRoutes.delete(input.taskId);
    const env = routeLogEnv(opts);
    if (routeLogDisabled(env)) return false;
    const wallMs = input.wallMs ?? Math.max(0, (input.now ?? Date.now()) - record.startedAt);
    return await postAutoRouteLog(
      autoRouteLogPayloadFromRecord(record, {
        outcome: input.outcome,
        grossUncached: input.grossUncached,
        outputTok: input.outputTok,
        failStreaks: input.failStreaks,
        wallMs,
      }),
      opts,
    );
  } catch {
    return false;
  }
}

/** Alias matching the dispatch-side `logAutoRouteDecision` naming. */
export const logAutoRouteOutcome = recordAutoRouteSettlement;
