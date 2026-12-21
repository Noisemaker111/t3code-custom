import { useEffect, useState } from "react";
import { ArrowLeftIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { isJonLabEnabled } from "@t3tools/contracts";

import {
  usePrimarySettings,
  usePrimarySettingsAvailable,
  useUpdatePrimarySettings,
} from "../../hooks/useSettings";
import { Switch } from "../ui/switch";
import { HubBadge, HubButton, HubPage, HubPanel, type HubTone } from "./ui";
import { fmtBytes, fmtCompact, fmtDetroit, fmtMs, getHubApiBase, hubGet, hubPeek } from "./hubApi";

interface EttinRoute {
  decision_id: string;
  ts: string;
  chosen_provider: string | null;
  chosen_model: string | null;
  chosen_effort: string | null;
  outcome: string | null;
  prompt_preview: string | null;
  // Older hubs omit these.
  gross_uncached?: number | null;
  output_tok?: number | null;
  wall_ms?: number | null;
  why?: string[] | null;
}

interface EttinModelTierEntry {
  model: string;
  displayName: string;
  provider: string;
  slug: string;
  tier: string;
  job: string;
  account: string;
  limitStatus: string;
  remainingPct: number | null;
  usedPct: number | null;
  creditsRemainingUsd: number | null;
  resetsAt: string | null;
  observedAt: string | null;
  ageSec: number | null;
  source: string;
  todayTurns: number;
  todaySharePct: number;
}

interface EttinModelTiersSnapshot {
  available: boolean;
  generatedAt: string | null;
  todayTotalTurns: number;
  tiers: EttinModelTierEntry[];
}

interface EttinStatusResponse {
  fetchedAt: string;
  health: {
    ok: boolean;
    error?: string;
    model?: string;
    modelVersion?: string;
    modelStage?: string;
    uptimeSec?: number;
    telemetryDropped?: number;
    heads: {
      routeLoaded: boolean;
      taskSizerLoaded: boolean;
      rerankerLoaded: boolean;
      sideLaneLoaded: boolean;
      unifiedProfilerLoaded: boolean;
    };
  };
  dashboard: {
    available: boolean;
    sizeBytes: number;
    updatedAt: string | null;
  };
  routing: {
    available: boolean;
    driftCounts: Array<{ kind: string; count: number }>;
    complexityCounts: Array<{ level: string; count: number }>;
    recentRoutes: EttinRoute[];
  };
  modelTiers?: EttinModelTiersSnapshot;
}

type Gt = ReturnType<typeof useGT>;

const HEADS = [
  { key: "routeLoaded", label: msg("Model routing") },
  { key: "taskSizerLoaded", label: msg("Task sizing") },
  { key: "sideLaneLoaded", label: msg("Quick-ask sorting") },
  { key: "rerankerLoaded", label: msg("Context ranking") },
  { key: "unifiedProfilerLoaded", label: msg("Prompt profiling") },
] as const satisfies ReadonlyArray<{
  key: keyof EttinStatusResponse["health"]["heads"];
  label: string;
}>;

const OUTCOME: Record<string, { label: string; tone: HubTone }> = {
  completed: { label: msg("Done"), tone: "ok" },
  failed: { label: msg("Failed"), tone: "err" },
  interrupted: { label: msg("Stopped"), tone: "warn" },
};
const RUNNING = { label: msg("Running"), tone: "info" as const };
// T3 reports a delegation's end within minutes; one silent this long never will.
const NO_RESULT = { label: msg("No result"), tone: "neutral" as const };
const RESULT_GRACE_MS = 6 * 3600_000;
const LIST_LIMIT = 12;

const HUB_TIMEOUT_MS = 10_000;
const POLL_MS = 15_000;

function fmtUptime(sec: number | undefined): string | null {
  if (!sec || !Number.isFinite(sec)) return null;
  if (sec >= 86400) return `${Math.floor(sec / 86400)}d ${Math.floor((sec % 86400) / 3600)}h`;
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  return `${Math.max(1, Math.floor(sec / 60))}m`;
}

/** Age relative to when the hub took its snapshot, so render stays pure. */
function fmtAgo(iso: string, asOf: number, gt: Gt): string {
  const ms = asOf - new Date(iso).getTime();
  if (!Number.isFinite(ms)) return "";
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return gt`just now`;
  if (minutes < 60) return gt`${{ minutes }}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return gt`${{ hours }}h ago`;
  return fmtDetroit(iso);
}

// Routes name the same model with and without a gateway prefix (muse/muse-ember-1.1).
function modelName(route: EttinRoute) {
  return (route.chosen_model ?? "unknown").split("/").at(-1) ?? "unknown";
}

function outcomeOf(route: EttinRoute, asOf: number) {
  if (route.outcome) {
    return OUTCOME[route.outcome] ?? { label: route.outcome, tone: "neutral" as const };
  }
  return asOf - new Date(route.ts).getTime() > RESULT_GRACE_MS ? NO_RESULT : RUNNING;
}

function routeTokens(route: EttinRoute): number | null {
  if (route.gross_uncached == null && route.output_tok == null) return null;
  return (route.gross_uncached ?? 0) + (route.output_tok ?? 0);
}

/**
 * Ettin's reasons, shortened to what a reader needs: the learned intent, the
 * objective that picked the model, and the first extra reason (quota, override).
 * Effort and execution mode are already on the row.
 */
function reasonSummary(why: ReadonlyArray<string> | null | undefined): string | null {
  if (!why || why.length === 0) return null;
  const parts: string[] = [];
  for (const line of why) {
    const intent = /^learned routing intent: (\w+)/.exec(line);
    if (intent?.[1]) parts.push(intent[1]);
    else if (/^\w+: AA \d/.test(line)) parts.push(line.split("; ").at(-1) ?? line);
    else if (/^(effort |executionMode=|ettin task_complexity=)/.test(line)) continue;
    else parts.push(line);
    if (parts.length >= 3) break;
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Recent decisions grouped by model: how often Ettin picked it and how those runs ended. */
function modelMix(routes: ReadonlyArray<EttinRoute>) {
  const byModel = new Map<string, { model: string; count: number; done: number; failed: number }>();
  for (const route of routes) {
    const model = modelName(route);
    const entry = byModel.get(model) ?? { model, count: 0, done: 0, failed: 0 };
    entry.count += 1;
    if (route.outcome === "completed") entry.done += 1;
    if (route.outcome === "failed" || route.outcome === "interrupted") entry.failed += 1;
    byModel.set(model, entry);
  }
  return [...byModel.values()].toSorted((a, b) => b.count - a.count);
}

/** Resolves to null when the hub errors or hangs; a hung request would otherwise leave stale data up with no warning. */
async function fetchEttinStatus(force: boolean): Promise<EttinStatusResponse | null> {
  let timer: number | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = window.setTimeout(() => reject(new Error("hub timeout")), HUB_TIMEOUT_MS);
    });
    const request = hubGet<EttinStatusResponse>(`/api/ettin/status${force ? "?refresh=1" : ""}`, {
      force,
    });
    return await Promise.race([request, timeout]);
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
  }
}

function fmtAgeSec(ageSec: number | null, gt: Gt): string | null {
  if (ageSec == null || !Number.isFinite(ageSec)) return null;
  if (ageSec < 90) return gt`live`;
  const mins = Math.round(ageSec / 60);
  if (mins < 60) return gt`${{ minutes: mins }}m old`;
  const hrs = Math.round(mins / 60);
  if (hrs < 48) return gt`${{ hours: hrs }}h old`;
  const days = Math.round(hrs / 24);
  return gt`${{ days }}d old`;
}

function tierLimitBadge(tier: EttinModelTierEntry, gt: Gt): { label: string; tone: HubTone } {
  if (tier.limitStatus === "limited") {
    return { label: gt`Drained · 0% left`, tone: "err" };
  }
  if (tier.limitStatus === "stale") {
    return { label: gt`Unknown (stale)`, tone: "warn" };
  }
  if (tier.limitStatus !== "ok" || tier.remainingPct == null) {
    return { label: gt`Unknown`, tone: "warn" };
  }
  const pct = `${Math.round(tier.remainingPct)}%`;
  const label =
    tier.creditsRemainingUsd != null
      ? gt`${{ pct }} left ($${{ usd: tier.creditsRemainingUsd.toFixed(0) }})`
      : gt`${{ pct }} left`;
  const tone: HubTone = tier.remainingPct <= 10 ? "err" : tier.remainingPct <= 25 ? "warn" : "ok";
  return { label, tone };
}

export function EttinPage() {
  const gt = useGT();
  const m = useMessages();
  const [status, setStatus] = useState<EttinStatusResponse | null>(() =>
    hubPeek<EttinStatusResponse>("/api/ettin/status"),
  );
  const [hubDown, setHubDown] = useState(false);
  // The peeked status can predate an app restart, so its health is not shown as current.
  const [live, setLive] = useState(false);
  const [loading, setLoading] = useState(false);
  const [showLearning, setShowLearning] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const [showAll, setShowAll] = useState(false);

  const ettinOn = usePrimarySettings((s) => isJonLabEnabled(s.jonLabsEnabled, "ettin"));
  const planningOn = usePrimarySettings((s) => isJonLabEnabled(s.jonLabsEnabled, "ettin-planning"));
  const canSave = usePrimarySettingsAvailable();
  const updateSettings = useUpdatePrimarySettings();

  const refresh = async () => {
    setLoading(true);
    const next = await fetchEttinStatus(true);
    if (next) setStatus(next);
    setHubDown(next === null);
    setLive(true);
    setLoading(false);
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the local workspace hub, which reads ettin-serve and its telemetry.
  useEffect(() => {
    let active = true;
    // The hub answers a plain request from its last snapshot, which can be hours old.
    let force = true;
    const poll = () => {
      const fresh = force;
      force = false;
      void fetchEttinStatus(fresh).then((next) => {
        if (!active) return;
        if (next) setStatus(next);
        setHubDown(next === null);
        setLive(true);
      });
    };
    poll();
    const id = window.setInterval(poll, POLL_MS);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, []);

  const health = status?.health;
  const serveUp = !hubDown && health?.ok === true;
  const routes = status?.routing.recentRoutes ?? [];
  const mix = modelMix(routes);
  const finished = routes.filter((r) => r.outcome !== null);
  const failed = finished.filter((r) => r.outcome !== "completed").length;
  const costed = routes.filter((r) => routeTokens(r) !== null);
  const spentTokens = costed.reduce((sum, r) => sum + (routeTokens(r) ?? 0), 0);
  const spentMs = routes.reduce((sum, r) => sum + (r.wall_ms ?? 0), 0);
  const headsDown = health ? HEADS.filter((h) => !health.heads[h.key]) : [];
  const dashboard = status?.dashboard;
  const dashboardUrl = `${getHubApiBase()}/api/ettin/dashboard`;
  const asOf = status ? new Date(status.fetchedAt).getTime() : Number.NaN;
  const title = gt`Ettin`;

  if (showLearning && dashboard?.available) {
    return (
      <HubPage
        title={title}
        subtitle={gt`Learning history`}
        headerRight={
          <>
            <HubButton onClick={() => setShowLearning(false)}>
              <ArrowLeftIcon className="size-3.5" />
              <T>Back</T>
            </HubButton>
            <HubButton onClick={() => setIframeKey((k) => k + 1)} title={gt`Reload snapshot`}>
              <RefreshCwIcon className="size-3.5" />
              <T>Reload</T>
            </HubButton>
            <a
              href={dashboardUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/85 bg-card px-2.5 py-1 text-xs font-medium text-foreground hover:bg-muted/70"
            >
              <ExternalLinkIcon className="size-3.5" />
              <T context="verb, opens a page in a new tab">Open</T>
            </a>
          </>
        }
      >
        <iframe
          key={iframeKey}
          title={gt`Ettin learning history`}
          src={dashboardUrl}
          // oxlint-disable-next-line react/iframe-missing-sandbox -- the hub dashboard is its own origin (127.0.0.1:3775) and needs scripts plus its own storage
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
          className="min-h-160 w-full flex-1 rounded-xl border border-border bg-white"
        />
      </HubPage>
    );
  }

  const healthDetails = [
    health?.modelVersion ?? health?.model ?? "ettin",
    fmtUptime(health?.uptimeSec) ? gt`up ${{ uptime: fmtUptime(health?.uptimeSec) }}` : null,
    headsDown.length > 0
      ? gt`not loaded: ${{ heads: headsDown.map((h) => m(h.label).toLowerCase()).join(", ") }}`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  const mixSubtitle =
    routes.length > 0
      ? [
          hubDown ? gt`Last known` : null,
          gt`${{ count: routes.length }} most recent delegations Ettin routed`,
          finished.length > 0
            ? gt`${{ clean: finished.length - failed }} of ${{ total: finished.length }} finished cleanly`
            : null,
          costed.length > 0
            ? gt`${{ tokens: fmtCompact(spentTokens) }} tokens, ${{ time: fmtMs(spentMs) }} of worker time`
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : gt`Delegations Ettin routed`;

  return (
    <HubPage
      title={title}
      headerRight={
        <HubButton onClick={() => void refresh()} disabled={loading} title={gt`Refresh`}>
          <RefreshCwIcon className={`size-3.5 ${loading ? "opacity-50" : ""}`} />
          <span className="hidden sm:inline">
            <T>Refresh</T>
          </span>
        </HubButton>
      }
    >
      <section className="mx-auto flex w-full max-w-3xl flex-col gap-3.5">
        <div className="rounded-2xl border border-border/85 bg-card p-4 sm:p-5">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0">
              <h1 className="text-xl font-semibold tracking-tight text-foreground">
                {ettinOn ? <T>Ettin is on</T> : <T>Ettin is off</T>}
              </h1>
              <p className="mt-1 text-sm text-muted-foreground">
                {ettinOn ? (
                  <T>
                    Picks the model and effort for delegated work, and sorts quick asks from full
                    turns.
                  </T>
                ) : (
                  <T>
                    Delegated work uses its parent's model and settings. T3 sends nothing to Ettin
                    to route.
                  </T>
                )}
              </p>
            </div>
            <Switch
              checked={ettinOn}
              disabled={!canSave}
              onCheckedChange={(checked) => updateSettings({ jonLabsEnabled: { ettin: checked } })}
              aria-label={title}
              className="mt-1 scale-125"
            />
          </div>

          <div className="mt-4 flex items-start gap-2 border-t border-border/70 pt-3 text-xs">
            <span
              aria-hidden
              className={`mt-1 size-2 shrink-0 rounded-full ${
                !live || hubDown || !health
                  ? "bg-muted-foreground/50"
                  : serveUp && headsDown.length === 0
                    ? "bg-success"
                    : serveUp
                      ? "bg-warning"
                      : "bg-destructive"
              }`}
            />
            <p className="min-w-0 text-muted-foreground">
              {!live ? (
                <T>Checking…</T>
              ) : hubDown || !health ? (
                <T>
                  Can't reach the workspace hub, so Ettin's health is unknown. The switch still
                  works.
                </T>
              ) : serveUp ? (
                <>
                  <span className="font-medium text-foreground">
                    <T>Healthy</T>
                  </span>
                  {` · ${healthDetails}`}
                </>
              ) : ettinOn ? (
                <T>
                  <span className="font-medium text-destructive">
                    ettin-serve isn't responding.
                  </span>{" "}
                  Until it's back, delegated work falls back to its parent's model.
                </T>
              ) : (
                <T>
                  <span className="font-medium text-destructive">
                    ettin-serve isn't responding.
                  </span>{" "}
                  Ettin can only route once it answers again.
                </T>
              )}
            </p>
          </div>

          <div className="mt-3 flex items-start justify-between gap-4 border-t border-border/70 pt-3">
            <div className="min-w-0">
              <div className="text-sm font-medium text-foreground">
                <T>Planning hints</T>
              </div>
              <p className="text-xs text-muted-foreground">
                {ettinOn ? (
                  <T>
                    Suggests splitting big work into independent workers and pushes back on tiny or
                    oversized delegations.
                  </T>
                ) : (
                  <T>Off while Ettin is off.</T>
                )}
              </p>
            </div>
            <Switch
              size="sm"
              checked={ettinOn && planningOn}
              disabled={!canSave || !ettinOn}
              onCheckedChange={(checked) =>
                updateSettings({ jonLabsEnabled: { "ettin-planning": checked } })
              }
              aria-label={gt`Planning hints`}
              className="mt-0.5"
            />
          </div>
        </div>

        {status?.modelTiers?.available && status.modelTiers.tiers.length > 0 ? (
          <HubPanel
            title={gt`Model tiers & limits`}
            subtitle={
              status.modelTiers.todayTotalTurns > 0
                ? gt`${{ turns: status.modelTiers.todayTotalTurns }} turns today · Opus stays on HQ unless you ask for it`
                : gt`Each model, what it is for, limit left, reset time, and today's share`
            }
          >
            <ul className="-mx-1 flex flex-col divide-y divide-border/60">
              {status.modelTiers.tiers.map((tier) => {
                const limit = tierLimitBadge(tier, gt);
                const age = fmtAgeSec(tier.ageSec, gt);
                const resetLabel = tier.resetsAt
                  ? gt`Resets ${{ when: fmtDetroit(tier.resetsAt) }}`
                  : tier.creditsRemainingUsd != null
                    ? gt`GCP credits`
                    : gt`Reset unknown`;
                const shareWidth =
                  tier.todayTurns > 0
                    ? Math.max(4, Math.min(100, Math.round(tier.todaySharePct)))
                    : 0;
                return (
                  <li key={tier.model} className="flex flex-col gap-1.5 px-1 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold text-foreground">
                          {tier.displayName}
                        </span>
                        <HubBadge tone={tier.tier === "hq_only" ? "info" : "neutral"}>
                          {tier.job}
                        </HubBadge>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <HubBadge tone={limit.tone}>{limit.label}</HubBadge>
                        {age ? (
                          <span className="text-2xs tabular-nums text-muted-foreground">{age}</span>
                        ) : null}
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                      <span>{resetLabel}</span>
                      <span className="tabular-nums">
                        {gt`${{ pct: tier.todaySharePct.toFixed(1) }}% today (${{ turns: tier.todayTurns }} turns)`}
                      </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                      <div
                        className={`h-full rounded-full ${tier.tier === "hq_only" ? "bg-info/70" : "bg-primary/70"}`}
                        style={{ width: `${shareWidth}%` }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          </HubPanel>
        ) : null}

        <HubPanel title={gt`Where work went`} subtitle={mixSubtitle}>
          {mix.length === 0 ? (
            <p className="py-3 text-xs text-muted-foreground">
              {hubDown ? (
                <T>No data while the hub is unreachable.</T>
              ) : (
                <T>No routed delegations yet.</T>
              )}
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {mix.map((entry) => (
                <li key={entry.model} className="flex flex-col gap-1">
                  <div className="flex items-baseline justify-between gap-3 text-xs">
                    <span className="min-w-0 truncate font-medium text-foreground">
                      {entry.model}
                    </span>
                    <span className="shrink-0 tabular-nums text-muted-foreground">
                      {entry.count}
                      {entry.failed > 0 ? (
                        <span className="text-destructive">
                          {" · "}
                          <T>
                            <Var>{entry.failed}</Var> failed
                          </T>
                        </span>
                      ) : null}
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full ${entry.failed > 0 && entry.done === 0 ? "bg-destructive/70" : "bg-primary/70"}`}
                      style={{
                        width: `${Math.max(4, Math.round((entry.count / routes.length) * 100))}%`,
                      }}
                    />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </HubPanel>

        {routes.length > 0 ? (
          <HubPanel title={gt`Recent decisions`}>
            <ul className="-mx-1 flex flex-col divide-y divide-border/60">
              {(showAll ? routes : routes.slice(0, LIST_LIMIT)).map((r) => {
                const outcome = outcomeOf(r, asOf);
                const tokens = routeTokens(r);
                const reason = reasonSummary(r.why);
                const cost = [
                  r.wall_ms ? fmtMs(r.wall_ms) : null,
                  tokens !== null ? gt`${{ tokens: fmtCompact(tokens) }} tokens` : null,
                ]
                  .filter(Boolean)
                  .join(" · ");
                return (
                  <li key={r.decision_id} className="flex flex-col gap-0.5 px-1 py-2">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0 truncate text-xs font-medium text-foreground">
                        {modelName(r)}
                        {r.chosen_effort ? (
                          <span className="font-normal text-muted-foreground">
                            {` · ${r.chosen_effort}`}
                          </span>
                        ) : null}
                      </span>
                      <span className="flex shrink-0 items-center gap-2">
                        {cost ? (
                          <span className="text-xs tabular-nums text-muted-foreground">{cost}</span>
                        ) : null}
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {fmtAgo(r.ts, asOf, gt)}
                        </span>
                        <HubBadge tone={outcome.tone}>{m(outcome.label)}</HubBadge>
                      </span>
                    </div>
                    {reason ? (
                      <p className="truncate text-xs text-foreground/80">
                        {gt`Why: ${{ reason }}`}
                      </p>
                    ) : null}
                    {r.prompt_preview ? (
                      <p className="truncate text-xs text-muted-foreground">
                        {r.prompt_preview.replace(/\s+/g, " ")}
                      </p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
            {routes.length > LIST_LIMIT ? (
              <button
                type="button"
                onClick={() => setShowAll((v) => !v)}
                className="mt-1 text-xs font-medium text-muted-foreground hover:text-foreground"
              >
                {showAll ? <T>Show fewer</T> : gt`Show all ${{ count: routes.length }}`}
              </button>
            ) : null}
          </HubPanel>
        ) : null}

        <details className="group rounded-xl border border-border/85 bg-card px-3.5 py-3">
          <summary className="cursor-pointer select-none text-sm font-medium text-foreground">
            <T>Brain details</T>
          </summary>
          <div className="mt-3 flex flex-col gap-3 text-xs">
            <div>
              <div className="mb-1.5 font-medium text-muted-foreground">
                <T>Model heads</T>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {HEADS.map((h) => {
                  const ok = Boolean(health?.heads[h.key]);
                  return (
                    <HubBadge key={h.key} tone={!health ? "neutral" : ok ? "ok" : "err"}>
                      {m(h.label)}
                    </HubBadge>
                  );
                })}
              </div>
            </div>
            {status?.routing.complexityCounts.length ? (
              <div>
                <div className="mb-1.5 font-medium text-muted-foreground">
                  <T>Task sizes, last 24h</T>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {status.routing.complexityCounts.map((c) => (
                    <HubBadge
                      key={c.level}
                    >{`${c.level.replaceAll("_", " ")} · ${c.count}`}</HubBadge>
                  ))}
                </div>
              </div>
            ) : null}
            {status?.routing.driftCounts.length ? (
              <div>
                <div className="mb-1.5 font-medium text-muted-foreground">
                  <T>Drift flags, last 24h</T>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {status.routing.driftCounts.map((d) => (
                    <HubBadge
                      key={d.kind}
                    >{`${d.kind.replaceAll("_", " ")} · ${d.count}`}</HubBadge>
                  ))}
                </div>
              </div>
            ) : null}
            {health?.ok && (health.telemetryDropped ?? 0) > 0 ? (
              <p className="text-warning">
                <T>
                  <Var>{health.telemetryDropped}</Var> telemetry events dropped since start.
                </T>
              </p>
            ) : null}
          </div>
        </details>

        <div className="flex items-center justify-between gap-3 rounded-xl border border-border/85 bg-card px-3.5 py-3">
          <div className="min-w-0">
            <div className="text-sm font-medium text-foreground">
              <T>Learning history</T>
            </div>
            <p className="truncate text-xs text-muted-foreground">
              {dashboard?.available
                ? gt`Training runs and benchmarks · updated ${{ updated: fmtDetroit(dashboard.updatedAt) }} · ${{ size: fmtBytes(dashboard.sizeBytes) }}`
                : gt`Not generated yet. Run ${{ command: "bun dashboard/checkpoint.ts" }} in the ettin project.`}
            </p>
          </div>
          {dashboard?.available ? (
            <HubButton onClick={() => setShowLearning(true)}>
              <T context="verb, opens a page">Open</T>
            </HubButton>
          ) : null}
        </div>
      </section>
    </HubPage>
  );
}
