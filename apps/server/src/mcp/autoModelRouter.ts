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

export type AutoRouteEffort = "low" | "medium" | "high";
export type AutoRouteMode = "normal" | "overnight";

export interface AutoRouteCandidate {
  readonly provider: string;
  readonly model: string;
  readonly effort?: string;
}

export interface AutoRouteDecision extends AutoRouteCandidate {
  readonly effort: string;
  readonly fallbackChain?: ReadonlyArray<AutoRouteCandidate>;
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
  readonly availableProviders: ReadonlyArray<AutoRouteAvailableProvider>;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Injectable clock for the overnight window; defaults to `new Date()`. */
  readonly now?: Date | undefined;
  readonly timeoutMs?: number | undefined;
  readonly runRouter?: RunAutoRouter | undefined;
  readonly readBriefText?: ReadBriefText | undefined;
}

export const DEFAULT_AUTO_ROUTER_TIMEOUT_MS = 1_500;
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
  "ember-router": ["opencode", "ember-router"],
  "hydrogen-command": ["opencode"],
};

/** Effort option id per T3 driver; drivers absent here omit effort entirely. */
const EFFORT_OPTION_BY_DRIVER: Readonly<Record<string, string>> = {
  antigravity: "thought_level",
  claudeAgent: "effort",
  codex: "reasoningEffort",
};

const EFFORTS: ReadonlySet<string> = new Set(["low", "medium", "high"]);

export interface AutoRouteTargetLike {
  readonly model?: string | undefined;
  readonly providerInstanceId?: string | undefined;
}

/**
 * Auto-routing is wanted when the caller asks for `model: "auto"`, or when
 * the caller named neither model nor provider instance and the operator
 * opted the whole server in with `T3_AUTO_ROUTE=1`. `T3_AUTO_ROUTE_OFF=1`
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
    input.env.T3_AUTO_ROUTE === "1"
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
      return {
        instanceId: provider.instanceId,
        provider: provider.driver,
        model: matched?.slug ?? candidate.model,
        effort,
        options: effortOptionsFor(provider.driver, effort, matched?.model),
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
 * Resolves an auto route for a task, or `null` to inherit. Never rejects.
 */
export async function resolveAutoModelRoute(
  input: ResolveAutoModelRouteInput,
): Promise<AutoRouteResult | null> {
  const env = input.env ?? process.env;
  if (env.T3_AUTO_ROUTE_OFF === "1") return null;
  const timeoutMs = input.timeoutMs ?? DEFAULT_AUTO_ROUTER_TIMEOUT_MS;
  const routerPath = env.T3_MODEL_ROUTER_PATH ?? DEFAULT_MODEL_ROUTER_PATH;
  try {
    const prompt = await promptWithBriefContext(
      input.task,
      input.cwd,
      input.readBriefText ?? ((filePath) => readFile(filePath, "utf8")),
    );
    const runRouter = input.runRouter ?? runModelRouterCli;
    const raw = await withTimeout(
      Promise.resolve(
        runRouter({
          prompt,
          mode: autoRouteModeFor(input.now ?? new Date()),
          routerPath,
          timeoutMs,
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
