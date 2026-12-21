import {
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CopyIcon,
  ExternalLinkIcon,
  PinIcon,
  SearchIcon,
  SendIcon,
  ShieldOffIcon,
} from "lucide-react";
import { useMemo, useState } from "react";
import { fmtDetroit, hubPost } from "./hubApi";
import {
  type EttinIncident,
  type EttinIncidentsResponse,
  INCIDENT_STATUS_OPTIONS,
  resolveProjectTarget,
  useCopyFeedback,
} from "./ettinTypes";
import { HubBadge, HubButton, HubKpiCard, HubPanel, type HubTone } from "./ui";

function priorityTone(p: string): HubTone {
  if (p === "P0") return "err";
  if (p === "P1") return "warn";
  if (p === "P2") return "info";
  return "neutral";
}

function statusTone(s: string): HubTone {
  if (s === "verified_fixed" || s === "fixed") return "ok";
  if (s === "in_progress") return "info";
  if (s === "dismissed") return "neutral";
  return "warn";
}

export function EttinIncidentsTab({
  data,
  loading,
  onReload,
}: {
  data: EttinIncidentsResponse | null;
  loading: boolean;
  onReload: (force?: boolean) => Promise<void>;
}) {
  const { copiedId, copy } = useCopyFeedback();
  const [statusFilter, setStatusFilter] = useState<string>("open");
  const [ownerFilter, setOwnerFilter] = useState<string>("all");
  const [priorityFilter, setPriorityFilter] = useState<string>("all");
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [dispatchState, setDispatchState] = useState<
    Record<string, { ok: boolean; message: string; t3Url?: string }>
  >({});

  const incidents = data?.incidents ?? [];
  const summary = data?.summary;
  const projectMap = data?.projectMap;

  const knownOwners = useMemo(() => {
    const set = new Set<string>(summary?.knownRepos ?? []);
    for (const key of Object.keys(data?.openByOwner ?? {})) set.add(key);
    for (const inc of incidents) {
      if (inc.ownerRepo) set.add(inc.ownerRepo);
    }
    return Array.from(set).sort();
  }, [data?.openByOwner, incidents, summary?.knownRepos]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return incidents.filter((inc) => {
      if (statusFilter !== "all" && inc.status !== statusFilter) return false;
      if (ownerFilter !== "all" && inc.ownerRepo !== ownerFilter) return false;
      if (priorityFilter !== "all" && inc.priority !== priorityFilter) return false;
      if (q) {
        const hay = `${inc.incidentId} ${inc.title} ${inc.summary ?? ""} ${inc.ownerRepo} ${inc.rootCause ?? ""} ${inc.sampleCommand ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [incidents, ownerFilter, priorityFilter, query, statusFilter]);

  async function updateStatus(incidentId: string, nextStatus: string) {
    setBusyId(incidentId);
    try {
      await hubPost("/api/ettin/incidents/status", { incidentId, status: nextStatus });
      await onReload(true);
    } catch (err) {
      setDispatchState((prev) => ({
        ...prev,
        [incidentId]: {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setBusyId(null);
    }
  }

  async function updateOwner(incidentId: string, ownerRepo: string) {
    setBusyId(incidentId);
    try {
      await hubPost("/api/ettin/incidents/owner", { incidentId, ownerRepo });
      await onReload(true);
    } catch (err) {
      setDispatchState((prev) => ({
        ...prev,
        [incidentId]: {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setBusyId(null);
    }
  }

  async function dispatchFix(inc: EttinIncident) {
    const prompt =
      inc.fixPrompt?.trim() ||
      `Fix Ettin incident ${inc.incidentId} [${inc.priority} · owner: ${inc.ownerRepo}]: ${inc.title}\n\n${inc.summary ?? ""}\n${inc.sampleError ?? ""}`.trim();
    const target = resolveProjectTarget(inc.ownerRepo, projectMap);
    setBusyId(inc.incidentId);
    setDispatchState((prev) => {
      const next = { ...prev };
      delete next[inc.incidentId];
      return next;
    });
    try {
      const res = await hubPost<{
        ok: boolean;
        threadId?: string;
        t3Url?: string;
        error?: string;
        resolvedProjectTitle?: string | null;
      }>("/api/threads/start", {
        ...(target ? { projectId: target.id } : {}),
        ownerRepo: inc.ownerRepo,
        message: prompt,
      });
      if (res.ok) {
        setDispatchState((prev) => ({
          ...prev,
          [inc.incidentId]: {
            ok: true,
            message: `Sent to ${target?.title ?? res.resolvedProjectTitle ?? inc.ownerRepo} (Ettin auto-route)`,
            t3Url: res.t3Url,
          },
        }));
      } else {
        setDispatchState((prev) => ({
          ...prev,
          [inc.incidentId]: {
            ok: false,
            message: res.error || "Could not start agent thread.",
          },
        }));
      }
    } catch (err) {
      setDispatchState((prev) => ({
        ...prev,
        [inc.incidentId]: {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setBusyId(null);
    }
  }

  if (!data) {
    return (
      <HubPanel title="Incidents" subtitle="Manual / on-demand board proxied from ettin-serve">
        <div className="py-10 text-center text-xs text-muted-foreground">
          {loading ? "Loading Ettin incidents..." : "Waiting for incidents snapshot."}
        </div>
      </HubPanel>
    );
  }

  if (!data.ok) {
    return (
      <HubPanel title="Incidents unavailable" subtitle={data.url ?? "Local ettin-serve offline"}>
        <p className="text-[12.5px] text-destructive">
          {data.error || "Could not load /api/ettin/incidents."}
        </p>
      </HubPanel>
    );
  }

  const p0 = summary?.byPriority?.P0 ?? 0;
  const p1 = summary?.byPriority?.P1 ?? 0;

  return (
    <div className="flex flex-col gap-3.5">
      {/* Guardrail banner: Auto-scan OFF */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-muted/35 px-3.5 py-2 text-[12px]">
        <div className="flex items-center gap-2">
          <HubBadge tone="neutral">
            <ShieldOffIcon className="size-3" />
            Auto-scan OFF
          </HubBadge>
          <span className="text-muted-foreground">
            Manual refresh only. <strong>Fix with Agent</strong> launches in the owning repo with{" "}
            <strong>no model pinned</strong> so Ettin auto-routes.
          </span>
        </div>
        <span className="text-[11px] text-muted-foreground tabular-nums">
          {data.autoFiled ?? 0} auto-filed · {data.total ?? incidents.length} total
        </span>
      </div>

      {/* Summary KPIs */}
      <section className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <HubKpiCard
          label="Open incidents"
          value={String(summary?.open ?? data.byStatus?.open ?? 0)}
          sub={`${summary?.inProgress ?? 0} in progress · ${summary?.fixed ?? 0} fixed`}
          tone={(summary?.open ?? 0) > 0 ? "warn" : "default"}
        />
        <HubKpiCard
          label="Critical (P0 / P1)"
          value={String(p0 + p1)}
          sub={`P0: ${p0} · P1: ${p1} · P2: ${summary?.byPriority?.P2 ?? 0}`}
          tone={p0 > 0 ? "err" : p1 > 0 ? "warn" : "default"}
        />
        <HubKpiCard
          label="Affected chats"
          value={String(summary?.openChats ?? 0)}
          sub={`${summary?.openHits ?? 0} open occurrences`}
        />
        <HubKpiCard
          label="Time burned"
          value={`${Math.round(summary?.openWastedMinutes ?? 0)}`}
          unit="min"
          sub="Across open incidents"
          tone={(summary?.openWastedMinutes ?? 0) > 120 ? "err" : "default"}
        />
      </section>

      {/* Filter toolbar */}
      <HubPanel title="Incident Queue" subtitle={`Showing ${filtered.length} of ${incidents.length}`}>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1">
            <SearchIcon className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search id, title, command, root cause..."
              className="h-8 w-full rounded-lg border border-border bg-background pl-8 pr-2.5 text-[12px] text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-ring"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            aria-label="Filter by status"
            className="h-8 rounded-lg border border-border bg-background px-2 text-[12px] text-foreground"
          >
            <option value="all">All statuses</option>
            {INCIDENT_STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label} ({data.byStatus?.[opt.value] ?? 0})
              </option>
            ))}
          </select>

          <select
            value={ownerFilter}
            onChange={(e) => setOwnerFilter(e.target.value)}
            aria-label="Filter by owner repo"
            className="h-8 rounded-lg border border-border bg-background px-2 text-[12px] text-foreground"
          >
            <option value="all">All repos</option>
            {knownOwners.map((owner) => (
              <option key={owner} value={owner}>
                {owner} ({data.openByOwner?.[owner] ?? 0})
              </option>
            ))}
          </select>

          <select
            value={priorityFilter}
            onChange={(e) => setPriorityFilter(e.target.value)}
            aria-label="Filter by priority"
            className="h-8 rounded-lg border border-border bg-background px-2 text-[12px] text-foreground"
          >
            <option value="all">All priorities</option>
            <option value="P0">P0</option>
            <option value="P1">P1</option>
            <option value="P2">P2</option>
            <option value="P3">P3</option>
          </select>
        </div>

        {/* Incident Cards */}
        <div className="flex flex-col gap-2.5 pt-1">
          {filtered.length === 0 ? (
            <div className="rounded-lg border border-border/60 bg-muted/20 py-8 text-center text-xs text-muted-foreground">
              No incidents match the current filters.
            </div>
          ) : (
            filtered.map((inc) => {
              const isOpen = Boolean(expanded[inc.incidentId]);
              const target = resolveProjectTarget(inc.ownerRepo, projectMap);
              const fixText = inc.fixPrompt ?? "";
              const dState = dispatchState[inc.incidentId];
              const isBusy = busyId === inc.incidentId;

              return (
                <article
                  key={inc.incidentId}
                  className="flex flex-col gap-2 rounded-xl border border-border/80 bg-background/70 p-3"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex flex-wrap items-center gap-1.5">
                        <HubBadge tone={priorityTone(inc.priority)}>{inc.priority}</HubBadge>
                        <HubBadge tone={statusTone(inc.status)}>{inc.status}</HubBadge>
                        <span className="font-mono text-[11px] text-muted-foreground">
                          {inc.incidentId}
                        </span>
                        <span className="text-[11px] tabular-nums text-muted-foreground">
                          sev {inc.severityScore.toFixed(1)} · {inc.hitCount} hits ·{" "}
                          {inc.distinctThreads} chats · {inc.wastedMinutes.toFixed(1)}m
                        </span>
                        {inc.ownerPinned ? (
                          <HubBadge tone="accent">
                            <PinIcon className="size-2.5" />
                            pinned
                          </HubBadge>
                        ) : null}
                      </div>

                      <button
                        type="button"
                        onClick={() =>
                          setExpanded((prev) => ({ ...prev, [inc.incidentId]: !prev[inc.incidentId] }))
                        }
                        className="flex items-start gap-1 text-left text-[13px] font-semibold text-foreground hover:underline"
                      >
                        {isOpen ? (
                          <ChevronDownIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        ) : (
                          <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                        )}
                        <span>{inc.title}</span>
                      </button>

                      {inc.rootCause ? (
                        <p className="mt-1 line-clamp-2 font-mono text-[11px] text-muted-foreground sm:pl-5">
                          {inc.rootCause}
                        </p>
                      ) : null}
                    </div>

                    {/* Right actions: Copy + Fix with Agent (Ettin auto-route) */}
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <HubButton
                        onClick={() => void copy(`fix-${inc.incidentId}`, fixText || inc.title)}
                        title="Copy fix prompt"
                        className="h-7 px-2.5 text-[11.5px]"
                      >
                        {copiedId === `fix-${inc.incidentId}` ? (
                          <>
                            <CheckIcon className="mr-1 inline size-3 text-emerald-600" />
                            Copied
                          </>
                        ) : (
                          <>
                            <CopyIcon className="mr-1 inline size-3" />
                            Copy
                          </>
                        )}
                      </HubButton>
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void dispatchFix(inc)}
                        title={`Launch in ${target?.title ?? inc.ownerRepo} with no model pinned (Ettin auto-routes)`}
                        className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[#d9480f] px-2.5 text-[11.5px] font-semibold text-white transition-colors hover:bg-[#c2410c] disabled:opacity-50"
                      >
                        <SendIcon className="size-3" />
                        {isBusy ? "Sending..." : `Fix (${target?.title ?? inc.ownerRepo})`}
                      </button>
                    </div>
                  </div>

                  {/* Controls row: owner override + status transition + dispatch feedback */}
                  <div className="flex flex-wrap items-center gap-2 text-[11px] sm:pl-5">
                    <label className="inline-flex items-center gap-1 text-muted-foreground">
                      Owner:
                      <select
                        value={inc.ownerRepo}
                        disabled={isBusy}
                        onChange={(e) => void updateOwner(inc.incidentId, e.target.value)}
                        className="h-6 rounded border border-border bg-card px-1.5 font-mono text-[11px] text-foreground"
                      >
                        {knownOwners.map((o) => (
                          <option key={o} value={o}>
                            {o}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="inline-flex items-center gap-1 text-muted-foreground">
                      Status:
                      <select
                        value={inc.status}
                        disabled={isBusy}
                        onChange={(e) => void updateStatus(inc.incidentId, e.target.value)}
                        className="h-6 rounded border border-border bg-card px-1.5 text-[11px] text-foreground"
                      >
                        {INCIDENT_STATUS_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <span className="text-muted-foreground">
                      last seen {fmtDetroit(inc.lastSeen)}
                    </span>
                    {!target ? (
                      <HubBadge tone="warn">no matching T3 project</HubBadge>
                    ) : null}

                    {dState ? (
                      <span
                        className={`ml-auto inline-flex items-center gap-1.5 font-medium ${
                          dState.ok ? "text-emerald-600 dark:text-emerald-400" : "text-destructive"
                        }`}
                      >
                        {dState.message}
                        {dState.t3Url ? (
                          <a
                            href={dState.t3Url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-0.5 underline"
                          >
                            Open thread <ExternalLinkIcon className="size-3" />
                          </a>
                        ) : null}
                      </span>
                    ) : null}
                  </div>

                  {/* Expanded details */}
                  {isOpen ? (
                    <div className="mt-1 flex flex-col gap-2.5 border-t border-border/60 pt-2.5 text-[11.5px] sm:pl-5">
                      {inc.sampleCommand ? (
                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                            <span>Sample command</span>
                            <button
                              type="button"
                              onClick={() => void copy(`cmd-${inc.incidentId}`, inc.sampleCommand!)}
                              className="inline-flex items-center gap-1 hover:text-foreground"
                            >
                              {copiedId === `cmd-${inc.incidentId}` ? (
                                <CheckIcon className="size-3 text-emerald-600" />
                              ) : (
                                <CopyIcon className="size-3" />
                              )}
                              Copy
                            </button>
                          </div>
                          <pre className="overflow-x-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap break-all">
                            {inc.sampleCommand}
                          </pre>
                        </div>
                      ) : null}

                      {inc.sampleError ? (
                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                            <span>Sample error</span>
                            <button
                              type="button"
                              onClick={() => void copy(`err-${inc.incidentId}`, inc.sampleError!)}
                              className="inline-flex items-center gap-1 hover:text-foreground"
                            >
                              {copiedId === `err-${inc.incidentId}` ? (
                                <CheckIcon className="size-3 text-emerald-600" />
                              ) : (
                                <CopyIcon className="size-3" />
                              )}
                              Copy
                            </button>
                          </div>
                          <pre className="max-h-48 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap break-words">
                            {inc.sampleError}
                          </pre>
                        </div>
                      ) : null}

                      {fixText ? (
                        <div>
                          <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-muted-foreground">
                            <span>Full fix prompt</span>
                            <button
                              type="button"
                              onClick={() => void copy(`prompt-${inc.incidentId}`, fixText)}
                              className="inline-flex items-center gap-1 hover:text-foreground"
                            >
                              {copiedId === `prompt-${inc.incidentId}` ? (
                                <CheckIcon className="size-3 text-emerald-600" />
                              ) : (
                                <CopyIcon className="size-3" />
                              )}
                              Copy
                            </button>
                          </div>
                          <pre className="max-h-48 overflow-auto rounded-lg border border-border/60 bg-muted/40 p-2 font-mono text-[11px] whitespace-pre-wrap break-words">
                            {fixText}
                          </pre>
                        </div>
                      ) : null}

                      {inc.evidence && inc.evidence.length > 0 ? (
                        <div>
                          <div className="mb-1 text-[11px] font-medium text-muted-foreground">
                            Recent evidence ({inc.evidence.length})
                          </div>
                          <div className="flex flex-col gap-1">
                            {inc.evidence.slice(0, 5).map((ev, i) => (
                              <div
                                key={`${ev.eventId ?? i}-${i}`}
                                className="flex items-start justify-between gap-2 rounded-md border border-border/50 bg-card/60 px-2 py-1.5"
                              >
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center gap-1.5 text-[10.5px] text-muted-foreground">
                                    <span className="font-mono">{ev.kind}</span>
                                    <span>·</span>
                                    <span>{fmtDetroit(ev.ts, false)}</span>
                                    {ev.wallMs ? (
                                      <>
                                        <span>·</span>
                                        <span className="tabular-nums">
                                          {(ev.wallMs / 1000).toFixed(1)}s
                                        </span>
                                      </>
                                    ) : null}
                                  </div>
                                  <div className="truncate font-mono text-[11px] text-foreground">
                                    {ev.snippet}
                                  </div>
                                </div>
                                {ev.snippet ? (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      void copy(`ev-${inc.incidentId}-${i}`, ev.snippet!)
                                    }
                                    className="shrink-0 p-1 text-muted-foreground hover:text-foreground"
                                    title="Copy evidence snippet"
                                  >
                                    {copiedId === `ev-${inc.incidentId}-${i}` ? (
                                      <CheckIcon className="size-3 text-emerald-600" />
                                    ) : (
                                      <CopyIcon className="size-3" />
                                    )}
                                  </button>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              );
            })
          )}
        </div>
      </HubPanel>
    </div>
  );
}
