import {
  AlertTriangleIcon,
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  SendIcon,
} from "lucide-react";
import { useState } from "react";
import {
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubPost,
} from "./hubApi";
import {
  type EttinAnalyticsResponse,
  type EttinProjectTarget,
  fmtHourLabel,
  fmtPct,
  fmtSec,
  resolveProjectTarget,
  SimpleBarChart,
  StackedSeriesChart,
  useCopyFeedback,
} from "./ettinTypes";
import { HubBadge, HubButton, HubKpiCard, HubPanel } from "./ui";

const SIZER_LABELS: Array<{ key: "duration_s" | "output_tok" | "cost_tok"; label: string }> = [
  { key: "duration_s", label: "Duration" },
  { key: "output_tok", label: "Output tokens" },
  { key: "cost_tok", label: "Cost tokens" },
];

export function EttinMetricsTab({
  analytics,
  loading,
  projectMap,
  onOpenIncidents,
}: {
  analytics: EttinAnalyticsResponse | null;
  loading: boolean;
  projectMap?: Record<string, EttinProjectTarget>;
  onOpenIncidents: () => void;
}) {
  const { copiedId, copy } = useCopyFeedback();
  const [sendingIdx, setSendingIdx] = useState<number | null>(null);
  const [sendResult, setSendResult] = useState<{
    idx: number;
    ok: boolean;
    message: string;
    t3Url?: string;
  } | null>(null);

  if (!analytics) {
    return (
      <HubPanel
        title="Live Metrics"
        subtitle="Proxied through Customize server from local ettin-serve"
      >
        <div className="py-10 text-center text-xs text-muted-foreground">
          {loading ? "Loading live Ettin metrics..." : "Waiting for Ettin analytics snapshot."}
        </div>
      </HubPanel>
    );
  }

  if (!analytics.ok) {
    return (
      <HubPanel
        title="Ettin metrics unavailable"
        subtitle={analytics.url ? `Upstream: ${analytics.url}` : "Local ettin-serve not reachable"}
      >
        <p className="text-[12.5px] text-destructive">
          {analytics.error || "Could not load /api/ettin/analytics."}
        </p>
      </HubPanel>
    );
  }

  const tel = analytics.telemetry;
  const sizer = analytics.taskSizer;
  const est = analytics.estimates;
  const inj = analytics.inject;
  const routes = analytics.routes;
  const inc = analytics.incidents;
  const queue = analytics.queue;

  const driftEntries = Object.entries(tel?.last24hByDrift ?? {}).sort((a, b) => b[1] - a[1]);
  const loopEntries = Object.entries(tel?.last24hLoopPathology ?? {}).sort((a, b) => b[1] - a[1]);
  const driftMax = Math.max(...driftEntries.map((x) => x[1]), 1);
  const loopMax = Math.max(...loopEntries.map((x) => x[1]), 1);

  const hourLabels = (tel?.byHour24h ?? []).map((h) => fmtHourLabel(h.hour));
  const dayLabels = (tel?.byDay7d ?? []).map((d) => d.day.slice(5));
  const dailyRouteLabels = (routes?.daily7d ?? []).map((d) => d.day.slice(5));

  const modelV2Count = tel?.byHour24h?.reduce((sum, h) => sum + (h.ettinV2 || 0), 0) ?? 0;
  const model68mCount = tel?.byHour24h?.reduce((sum, h) => sum + (h.ettin68m || 0), 0) ?? 0;
  const pendingBackendNote = (routes?.attempts ?? 0) === 0 || (est?.settled ?? 0) === 0;

  async function sendRoutePrompt(idx: number, projectRaw: string | null, prompt: string) {
    setSendingIdx(idx);
    setSendResult(null);
    const target = resolveProjectTarget(projectRaw, projectMap);
    try {
      const res = await hubPost<{
        ok: boolean;
        threadId?: string;
        t3Url?: string;
        error?: string;
        resolvedProjectTitle?: string | null;
      }>("/api/threads/start", {
        ...(target ? { projectId: target.id } : {}),
        ...(projectRaw ? { ownerRepo: projectRaw } : {}),
        message: prompt,
      });
      if (res.ok) {
        setSendResult({
          idx,
          ok: true,
          message: `Launched via Ettin auto-route${target?.title ? ` → ${target.title}` : ""}`,
          t3Url: res.t3Url,
        });
      } else {
        setSendResult({ idx, ok: false, message: res.error || "Launch failed" });
      }
    } catch (err) {
      setSendResult({
        idx,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSendingIdx(null);
    }
  }

  return (
    <div className="flex flex-col gap-3.5">
      {/* Guardrail / restart notice */}
      {pendingBackendNote ? (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-sky-500/25 bg-sky-500/8 px-3.5 py-2 text-[12px] text-foreground">
          <InfoIcon className="size-3.5 shrink-0 text-sky-600 dark:text-sky-400" />
          <span>
            <strong>routes.attempts</strong> ({routes?.attempts ?? 0}) and live settled{" "}
            <strong>estimates</strong> ({est?.settled ?? 0}/{est?.total ?? 0}) populate once T3
            restarts onto the newer backend build.
          </span>
          <span className="ml-auto text-[11px] text-muted-foreground tabular-nums">
            DB {analytics.dbSizeMb?.toFixed(1) ?? "—"} MB · WAL {analytics.walSizeMb?.toFixed(1) ?? "—"} MB · Queue{" "}
            {queue?.pending ?? 0}/{queue?.capacity ?? 0} (drop {queue?.dropped ?? 0})
          </span>
        </div>
      ) : null}

      {/* Top 4 KPIs */}
      <section className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <HubKpiCard
          label="Telemetry events (24h)"
          value={fmtCompact(tel?.last24hTotal)}
          sub={`${fmtCompact(tel?.totalEvents)} total · v2 ${fmtCompact(modelV2Count)} / 68m ${fmtCompact(model68mCount)}`}
          right={<HubBadge tone="info">68m → v2</HubBadge>}
        />
        <HubKpiCard
          label="Memory inject (24h)"
          value={fmtCompact(inj?.last24h.calls)}
          sub={`${fmtPct(inj?.last24h.hitRate)} hit · p50 ${Math.round(inj?.latency7dMs.totalP50 ?? 0)}ms · p95 ${Math.round(inj?.latency7dMs.totalP95 ?? 0)}ms`}
          right={
            (inj?.last24h.trapHits ?? 0) > 0 ? (
              <HubBadge tone="warn">{inj?.last24h.trapHits} traps</HubBadge>
            ) : undefined
          }
        />
        <HubKpiCard
          label="Task sizer (held-out)"
          value={fmtPct(sizer?.heldout?.duration_s?.band80_coverage)}
          unit="80% cov"
          sub={`${sizer?.version ?? "task-sizer"} · ${est?.total ?? 0} live est (${est?.pendingSettlement ?? 0} pending)`}
        />
        <HubKpiCard
          label="Routed decisions"
          value={fmtCompact(routes?.total)}
          sub={`${routes?.settled ?? 0} settled · ${routes?.attempts ?? 0} attempts`}
          onClick={onOpenIncidents}
          right={
            inc?.open ? (
              <HubBadge tone={inc.criticalCount > 0 ? "err" : "warn"}>
                {inc.open} open inc
              </HubBadge>
            ) : undefined
          }
        />
      </section>

      {/* All 4 Models Overview */}
      <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4">
        <HubPanel
          title="1. Unified Profiler"
          subtitle="jhu-clsp/ettin-encoder-68m → ettin-v2-fp16"
          right={<HubBadge tone={modelV2Count > 0 ? "ok" : "neutral"}>v2 live</HubBadge>}
        >
          <div className="grid grid-cols-2 gap-2 text-[12px]">
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10.5px] text-muted-foreground">v2 (24h)</div>
              <div className="font-semibold tabular-nums">{fmtCompact(modelV2Count)}</div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2.5 py-2">
              <div className="text-[10.5px] text-muted-foreground">68m (24h)</div>
              <div className="font-semibold tabular-nums">{fmtCompact(model68mCount)}</div>
            </div>
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>User friction avg</span>
            <span className="tabular-nums">
              {tel?.last24hUserFriction
                ? `${tel.last24hUserFriction.avgFriction.toFixed(3)} (${tel.last24hUserFriction.highFrictionCount}/${tel.last24hUserFriction.count} high)`
                : "—"}
            </span>
          </div>
        </HubPanel>

        <HubPanel
          title="2. Task Sizer"
          subtitle={sizer?.encoder ?? "bge-small-en-v1.5"}
          right={<HubBadge tone={sizer?.loaded ? "ok" : "err"}>{sizer?.loaded ? "Ready" : "Down"}</HubBadge>}
        >
          <div className="flex flex-col gap-1.5 text-[11.5px]">
            {SIZER_LABELS.map(({ key, label }) => {
              const m = sizer?.heldout?.[key];
              return (
                <div key={key} className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground">{label}</span>
                  <span className="font-mono text-[11px] tabular-nums">
                    {m
                      ? `b80 ${fmtPct(m.band80_coverage, 0)} · 2x ${fmtPct(m.within2x, 0)} · r ${fmtPct(m.rank_acc, 0)}`
                      : "—"}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>Train / test</span>
            <span className="tabular-nums">
              {sizer?.trainN ?? 0} / {sizer?.testN ?? 0} ({sizer?.projects ?? 0} proj)
            </span>
          </div>
        </HubPanel>

        <HubPanel
          title="3. Reranker / Inject"
          subtitle="Memory & trap retrieval latency (7d)"
          right={<HubBadge tone="ok">{fmtPct(inj?.last24h.hitRate, 0)} hit</HubBadge>}
        >
          <div className="grid grid-cols-3 gap-1.5 text-[12px]">
            <div className="rounded-lg bg-muted/40 px-2 py-1.5">
              <div className="text-[10px] text-muted-foreground">Mem p50</div>
              <div className="font-semibold tabular-nums">
                {inj?.latency7dMs.memoryP50.toFixed(1) ?? "—"}ms
              </div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2 py-1.5">
              <div className="text-[10px] text-muted-foreground">Rerank</div>
              <div className="font-semibold tabular-nums">
                {Math.round(inj?.latency7dMs.rerankP50 ?? 0)}ms
              </div>
            </div>
            <div className="rounded-lg bg-muted/40 px-2 py-1.5">
              <div className="text-[10px] text-muted-foreground">Total p95</div>
              <div className="font-semibold tabular-nums">
                {Math.round(inj?.latency7dMs.totalP95 ?? 0)}ms
              </div>
            </div>
          </div>
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>Trap hits (semantic)</span>
            <span className="tabular-nums">
              {inj?.last24h.trapHits ?? 0} ({inj?.last24h.trapSemanticHits ?? 0})
            </span>
          </div>
        </HubPanel>

        <HubPanel
          title="4. Route Policy"
          subtitle="Provider, model & effort selection"
          right={<HubBadge tone="neutral">{routes?.settled ?? 0} settled</HubBadge>}
        >
          <div className="flex flex-col gap-1 text-[11.5px]">
            {(routes?.byVersion ?? []).slice(0, 4).map((v) => (
              <div key={v.version} className="flex items-center justify-between gap-2">
                <span className="truncate font-mono text-[11px] text-muted-foreground">{v.version}</span>
                <span className="tabular-nums font-medium">{v.count}</span>
              </div>
            ))}
          </div>
        </HubPanel>
      </section>

      {/* Primary Charts: 24h Rollover + 7d History */}
      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
        <HubPanel
          title="24h Telemetry Rollover"
          subtitle="Hourly event volume showing ettin-encoder-68m → ettin-v2-fp16 handoff"
        >
          <StackedSeriesChart
            labels={hourLabels}
            series={[
              {
                name: "deterministic",
                color: "#64748b",
                values: (tel?.byHour24h ?? []).map((h) => h.deterministic),
              },
              {
                name: "ettin-68m",
                color: "#d97706",
                values: (tel?.byHour24h ?? []).map((h) => h.ettin68m),
              },
              {
                name: "ettin-v2",
                color: "#2563eb",
                values: (tel?.byHour24h ?? []).map((h) => h.ettinV2),
              },
              {
                name: "other",
                color: "#0d9488",
                values: (tel?.byHour24h ?? []).map((h) => h.other),
              },
            ]}
          />
        </HubPanel>

        <HubPanel
          title="7d Telemetry Volume"
          subtitle="Daily event tagging volume by model generation"
        >
          <StackedSeriesChart
            labels={dayLabels}
            series={[
              {
                name: "deterministic",
                color: "#64748b",
                values: (tel?.byDay7d ?? []).map((d) => d.deterministic),
              },
              {
                name: "ettin-68m",
                color: "#d97706",
                values: (tel?.byDay7d ?? []).map((d) => d.ettin68m),
              },
              {
                name: "ettin-v2",
                color: "#2563eb",
                values: (tel?.byDay7d ?? []).map((d) => d.ettinV2),
              },
            ]}
          />
        </HubPanel>
      </div>

      {/* Inject Latency Buckets + Daily Route Outcomes */}
      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
        <HubPanel
          title="Inject Latency Distribution (7d)"
          subtitle="End-to-end memory retrieval + rerank call latency buckets"
        >
          <SimpleBarChart
            items={(inj?.latencyBuckets7d ?? []).map((b) => ({ label: b.label, value: b.count }))}
            color="#0d9488"
          />
          {(inj?.topSelected7d ?? []).length > 0 ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-1">
              <span className="text-[11px] font-medium text-muted-foreground">Top selected:</span>
              {inj!.topSelected7d.slice(0, 6).map((t) => (
                <HubBadge key={t.id} tone="neutral">
                  <span className="font-mono">{t.id}</span> · {t.count}
                </HubBadge>
              ))}
            </div>
          ) : null}
        </HubPanel>

        <HubPanel
          title="Daily Route Outcomes (7d)"
          subtitle="Completed vs failed vs pending routed threads"
        >
          <StackedSeriesChart
            height={148}
            labels={dailyRouteLabels}
            series={[
              {
                name: "completed",
                color: "#15803d",
                values: (routes?.daily7d ?? []).map((d) => d.completed),
              },
              {
                name: "failed",
                color: "#dc2626",
                values: (routes?.daily7d ?? []).map((d) => d.failed),
              },
              {
                name: "pending",
                color: "#64748b",
                values: (routes?.daily7d ?? []).map((d) =>
                  Math.max(0, d.total - d.completed - d.failed),
                ),
              },
            ]}
          />
        </HubPanel>
      </div>

      {/* Drift & Loop Noise + Top Open Incidents */}
      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-3">
        <HubPanel
          title="Behavioral Drift & Loop Flags (24h)"
          subtitle="Raw tagger counts — noisy heuristic signal"
          right={
            <HubBadge tone="warn">
              <AlertTriangleIcon className="size-3" />
              Tagger ~50% F1
            </HubBadge>
          }
          className="xl:col-span-2"
        >
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            <div>
              <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium text-muted-foreground">
                <span>Drift flags</span>
                <span className="text-[10.5px]">treat as soft signal</span>
              </div>
              <div className="flex flex-col gap-2">
                {driftEntries.length === 0 ? (
                  <div className="text-xs text-muted-foreground">No drift flags in last 24h.</div>
                ) : (
                  driftEntries.map(([kind, count]) => (
                    <div key={kind} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="truncate font-mono text-foreground">{kind}</span>
                        <span className="tabular-nums text-muted-foreground">{count}</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-[#d9480f]"
                          style={{ width: `${Math.max(6, Math.round((count / driftMax) * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between text-[11.5px] font-medium text-muted-foreground">
                <span>Loop pathology</span>
                <span className="text-[10.5px]">~50% F1 tagger</span>
              </div>
              <div className="flex flex-col gap-2">
                {loopEntries.length === 0 ? (
                  <div className="text-xs text-muted-foreground">No loop flags in last 24h.</div>
                ) : (
                  loopEntries.map(([kind, count]) => (
                    <div key={kind} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[12px]">
                        <span className="truncate font-mono text-foreground">{kind}</span>
                        <span className="tabular-nums text-muted-foreground">{count}</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                        <div
                          className="h-full rounded-full bg-amber-500"
                          style={{ width: `${Math.max(6, Math.round((count / loopMax) * 100))}%` }}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        </HubPanel>

        <HubPanel
          title="Top Open Incidents"
          subtitle={`${inc?.open ?? 0} open · ${inc?.criticalCount ?? 0} P0/P1 · ${Math.round(inc?.openWastedMinutes ?? 0)} min burned`}
          right={<HubButton onClick={onOpenIncidents}>Open Board</HubButton>}
        >
          <div className="flex flex-col gap-2">
            {(inc?.topOpen ?? []).length === 0 ? (
              <div className="py-4 text-center text-xs text-muted-foreground">
                No open incidents reported.
              </div>
            ) : (
              inc!.topOpen.slice(0, 5).map((item) => (
                <button
                  key={item.incidentId}
                  type="button"
                  onClick={onOpenIncidents}
                  className="flex flex-col gap-1 rounded-lg border border-border/60 bg-background/60 px-2.5 py-2 text-left transition-colors hover:border-foreground/25"
                >
                  <div className="flex items-center gap-1.5">
                    <HubBadge tone={item.priority === "P0" ? "err" : item.priority === "P1" ? "warn" : "neutral"}>
                      {item.priority}
                    </HubBadge>
                    <span className="font-mono text-[11px] text-muted-foreground">{item.ownerRepo}</span>
                    <span className="ml-auto text-[11px] tabular-nums text-muted-foreground">
                      {item.wastedMinutes.toFixed(0)}m
                    </span>
                  </div>
                  <div className="line-clamp-2 text-[12px] font-medium text-foreground">
                    {item.title}
                  </div>
                  <div className="text-[10.5px] text-muted-foreground tabular-nums">
                    {item.hitCount} hits · {item.distinctThreads} chats · sev {item.severityScore.toFixed(1)}
                  </div>
                </button>
              ))
            )}
          </div>
        </HubPanel>
      </div>

      {/* Recent Route Decisions with Copy + Send (Ettin auto-route) */}
      <HubPanel
        title="Recent Routed Decisions"
        subtitle="Prompt previews are currently truncated at 110 chars by /analytics"
      >
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr className="border-b border-border/80 text-[11px] font-medium text-muted-foreground">
                <th className="py-1.5 pr-2">Time</th>
                <th className="py-1.5 px-2">Project</th>
                <th className="py-1.5 px-2">Model</th>
                <th className="py-1.5 px-2">Outcome</th>
                <th className="py-1.5 px-2">Prompt preview</th>
                <th className="py-1.5 pl-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/50">
              {(routes?.recent ?? []).length === 0 ? (
                <tr>
                  <td colSpan={6} className="py-6 text-center text-xs text-muted-foreground">
                    No recent routes recorded yet.
                  </td>
                </tr>
              ) : (
                routes!.recent.slice(0, 12).map((r, idx) => {
                  const preview = r.promptPreview ?? "";
                  const copyKey = `route-${idx}`;
                  const res = sendResult?.idx === idx ? sendResult : null;
                  return (
                    <tr key={`${r.ts}-${idx}`} className="align-top hover:bg-muted/35">
                      <td className="whitespace-nowrap py-2 pr-2 tabular-nums text-muted-foreground">
                        {fmtDetroit(r.ts, false)}
                      </td>
                      <td className="max-w-[130px] truncate whitespace-nowrap py-2 px-2 font-mono text-[11px]">
                        {r.project ? r.project.replace(/^mcp:/, "").slice(0, 14) : "—"}
                      </td>
                      <td className="whitespace-nowrap py-2 px-2 font-mono text-[11px]">
                        {r.chosenModel ?? "?"}
                        {r.chosenEffort ? ` (${r.chosenEffort})` : ""}
                      </td>
                      <td className="whitespace-nowrap py-2 px-2">
                        <HubBadge
                          tone={
                            r.outcome === "completed"
                              ? "ok"
                              : r.outcome === "failed"
                                ? "err"
                                : "neutral"
                          }
                        >
                          {r.outcome ?? "pending"}
                        </HubBadge>
                      </td>
                      <td className="max-w-[360px] py-2 px-2 text-muted-foreground">
                        <div className="line-clamp-2">{preview || "—"}</div>
                        {res ? (
                          <div
                            className={`mt-1 flex items-center gap-1.5 text-[11px] ${
                              res.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                            }`}
                          >
                            <span>{res.message}</span>
                            {res.t3Url ? (
                              <a
                                href={res.t3Url}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-0.5 underline"
                              >
                                Open <ExternalLinkIcon className="size-3" />
                              </a>
                            ) : null}
                          </div>
                        ) : null}
                      </td>
                      <td className="whitespace-nowrap py-2 pl-2 text-right">
                        {preview ? (
                          <div className="inline-flex items-center gap-1">
                            <HubButton
                              onClick={() => void copy(copyKey, preview)}
                              title="Copy prompt preview"
                              className="h-7 px-2 text-[11px]"
                            >
                              {copiedId === copyKey ? (
                                <CheckIcon className="size-3 text-emerald-600" />
                              ) : (
                                <CopyIcon className="size-3" />
                              )}
                            </HubButton>
                            <HubButton
                              onClick={() => void sendRoutePrompt(idx, r.project, preview)}
                              disabled={sendingIdx === idx}
                              title="Send to Agent (Ettin auto-route, no model pinned)"
                              className="h-7 px-2 text-[11px]"
                            >
                              <SendIcon className="mr-1 inline size-3" />
                              {sendingIdx === idx ? "..." : "Send"}
                            </HubButton>
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </HubPanel>

      {/* Estimates + Command Baselines + Projects */}
      <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-3">
        <HubPanel
          title="Recent Estimates"
          subtitle="Task-sizer p10 / p50 / p90 duration bands"
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11.5px]">
              <thead>
                <tr className="border-b border-border/80 text-[10.5px] font-medium text-muted-foreground">
                  <th className="py-1 pr-2">Model</th>
                  <th className="py-1 px-2">Pred p10–p90</th>
                  <th className="py-1 pl-2 text-right">Status</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {(est?.recent ?? []).slice(0, 8).map((e, i) => (
                  <tr key={`${e.ts}-${i}`}>
                    <td className="max-w-[130px] truncate py-1.5 pr-2 font-mono text-[11px]">
                      {e.chosenModel ?? "—"}
                    </td>
                    <td className="whitespace-nowrap py-1.5 px-2 tabular-nums text-muted-foreground">
                      {fmtSec(e.predDurP10S)} / <strong className="text-foreground">{fmtSec(e.predDurP50S)}</strong> /{" "}
                      {fmtSec(e.predDurP90S)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pl-2 text-right">
                      <HubBadge tone={e.outcome ? "ok" : "neutral"}>
                        {e.outcome ?? "pending"}
                      </HubBadge>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HubPanel>

        <HubPanel
          title="Command Baselines"
          subtitle="Observed wall-time p50 / p90 by command family"
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-[11.5px]">
              <thead>
                <tr className="border-b border-border/80 text-[10.5px] font-medium text-muted-foreground">
                  <th className="py-1 pr-2">Family</th>
                  <th className="py-1 px-2 text-right">p50</th>
                  <th className="py-1 px-2 text-right">p90</th>
                  <th className="py-1 pl-2 text-right">Samples</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border/50">
                {(tel?.cmdBaselines ?? []).slice(0, 8).map((b) => (
                  <tr key={b.family}>
                    <td className="py-1.5 pr-2 font-mono text-[11px]">{b.family}</td>
                    <td className="whitespace-nowrap py-1.5 px-2 text-right tabular-nums text-muted-foreground">
                      {fmtMs(b.p50Ms)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 px-2 text-right tabular-nums text-muted-foreground">
                      {fmtMs(b.p90Ms)}
                    </td>
                    <td className="whitespace-nowrap py-1.5 pl-2 text-right tabular-nums">
                      {fmtCompact(b.sampleCount)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </HubPanel>

        <HubPanel title="24h Events by Project" subtitle="Top telemetry producers">
          <div className="flex flex-col gap-1.5">
            {(tel?.last24hByProject ?? []).slice(0, 8).map((p) => {
              const max = Math.max(...(tel?.last24hByProject ?? []).map((x) => x.count), 1);
              return (
                <div key={p.project} className="flex flex-col gap-0.5">
                  <div className="flex items-center justify-between text-[12px]">
                    <span className="truncate font-medium text-foreground">{p.project}</span>
                    <span className="tabular-nums text-muted-foreground">{fmtCompact(p.count)}</span>
                  </div>
                  <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                    <div
                      className="h-full rounded-full bg-[#2563eb]"
                      style={{ width: `${Math.max(5, Math.round((p.count / max) * 100))}%` }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </HubPanel>
      </div>
    </div>
  );
}
