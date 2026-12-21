import { useCallback, useRef, useState } from "react";

export interface EttinProjectTarget {
  id: string;
  title: string;
  workspaceRoot: string;
}

export interface EttinHourBucket {
  hour: string;
  total: number;
  deterministic: number;
  ettin68m: number;
  ettinV2: number;
  other: number;
}

export interface EttinDayBucket {
  day: string;
  total: number;
  deterministic: number;
  ettin68m: number;
  ettinV2: number;
  other: number;
}

export interface EttinHeldoutMetric {
  n: number;
  r2: number;
  mdape: number;
  rank_acc: number;
  within20: number;
  within50: number;
  within2x: number;
  band80_coverage: number;
}

export interface EttinAnalyticsResponse {
  ok: boolean;
  url?: string;
  fetchedAt?: string;
  error?: string;
  dbPath?: string;
  dbSizeMb?: number;
  walSizeMb?: number;
  queue?: {
    capacity: number;
    dropped: number;
    pending: number;
  };
  telemetry?: {
    totalEvents: number;
    last24hTotal: number;
    byHour24h: EttinHourBucket[];
    byDay7d: EttinDayBucket[];
    last24hByDrift: Record<string, number>;
    last24hLoopPathology: Record<string, number>;
    last24hUserFriction?: {
      avgFriction: number;
      count: number;
      highFrictionCount: number;
    };
    last24hByProject: Array<{ project: string; count: number }>;
    last24hByModelVersion?: Record<string, number>;
    last24hByStream?: Record<string, number>;
    cmdBaselines: Array<{
      family: string;
      p50Ms: number;
      p90Ms: number;
      sampleCount: number;
      updatedAt: string;
    }>;
  };
  taskSizer?: {
    version?: string;
    encoder?: string;
    loaded?: boolean;
    models?: number;
    projects?: number;
    totalN?: number;
    trainN?: number;
    testN?: number;
    heldout?: Partial<Record<"duration_s" | "output_tok" | "cost_tok", EttinHeldoutMetric>>;
  };
  estimates?: {
    total: number;
    settled: number;
    pendingSettlement: number;
    liveBand80Coverage: number | null;
    liveMdape: number | null;
    liveWithin2x: number | null;
    recent: Array<{
      ts: string;
      chosenModel: string | null;
      modelVersion: string | null;
      predDurP10S: number | null;
      predDurP50S: number | null;
      predDurP90S: number | null;
      predOutP50: number | null;
      predCostP50: number | null;
      actualDurS: number | null;
      outcome: string | null;
    }>;
  };
  inject?: {
    total: number;
    last24h: {
      calls: number;
      hits: number;
      hitRate: number;
      trapHits: number;
      trapSemanticHits: number;
    };
    latency7dMs: {
      memoryP50: number;
      rerankP50: number;
      totalP50: number;
      totalP95: number;
    };
    latencyBuckets7d: Array<{ label: string; count: number }>;
    byHour24h?: Array<{ hour: string; calls: number; hits: number; traps: number; avgMs: number }>;
    topSelected7d: Array<{ id: string; count: number }>;
    recent: Array<{
      ts: string;
      project: string | null;
      memoryMs: number;
      rerankMs: number;
      totalMs: number;
      selectedCount: number;
      selectedIds: string[];
      topSemantic: number | null;
      trapHit: boolean;
      trapSemanticHit: boolean;
    }>;
  };
  routes?: {
    total: number;
    settled: number;
    attempts: number;
    byModel: Array<{
      model: string;
      total: number;
      settled: number;
      avgUncachedTok: number | null;
      avgWallMs: number | null;
    }>;
    byVersion: Array<{ version: string; count: number }>;
    daily7d: Array<{ day: string; total: number; completed: number; failed: number }>;
    recent: Array<{
      ts: string;
      project: string | null;
      modelVersion: string | null;
      chosenModel: string | null;
      chosenEffort: string | null;
      taskComplexity: string | null;
      outcome: string | null;
      wallMs: number | null;
      uncachedTok: number | null;
      promptPreview: string | null;
    }>;
  };
  incidents?: {
    total: number;
    open: number;
    inProgress: number;
    fixed: number;
    verifiedFixed: number;
    autoFiled: number;
    criticalCount: number;
    openWastedMinutes: number;
    openByOwner: Record<string, number>;
    topOpen: Array<{
      incidentId: string;
      priority: string;
      severityScore: number;
      ownerRepo: string;
      kind: string;
      title: string;
      hitCount: number;
      distinctThreads: number;
      wastedMinutes: number;
    }>;
  };
}

export interface EttinIncidentEvidence {
  eventId?: string;
  threadId?: string;
  project?: string;
  kind?: string;
  ts?: string;
  wallMs?: number;
  snippet?: string;
}

export interface EttinIncident {
  incidentId: string;
  priority: string;
  severityScore: number;
  ownerRepo: string;
  ownerConfidence: number;
  ownerPinned: boolean;
  sourceProject?: string;
  kind: string;
  status: string;
  title: string;
  summary?: string;
  rootCause?: string;
  sampleCommand?: string;
  sampleError?: string;
  sampleThreadId?: string;
  fixPrompt?: string;
  filedPath?: string;
  hitCount: number;
  distinctThreads: number;
  wastedMinutes: number;
  firstSeen?: string;
  lastSeen?: string;
  updatedAt?: string;
  fixedAt?: string | null;
  evidence?: EttinIncidentEvidence[];
  threadIds?: string[];
}

export interface EttinIncidentsResponse {
  ok: boolean;
  url?: string;
  fetchedAt?: string;
  error?: string;
  total?: number;
  autoFiled?: number;
  byStatus?: Record<string, number>;
  openByOwner?: Record<string, number>;
  summary?: {
    open?: number;
    inProgress?: number;
    fixed?: number;
    verifiedFixed?: number;
    dismissed?: number;
    autoFiled?: number;
    byPriority?: Record<string, number>;
    knownRepos?: string[];
    openChats?: number;
    openHits?: number;
    openWastedMinutes?: number;
    wastedByOwner?: Record<string, number>;
  };
  incidents?: EttinIncident[];
  projectMap?: Record<string, EttinProjectTarget>;
  projects?: EttinProjectTarget[];
}

export const INCIDENT_STATUS_OPTIONS = [
  { value: "open", label: "Open" },
  { value: "in_progress", label: "In progress" },
  { value: "fixed", label: "Fixed" },
  { value: "verified_fixed", label: "Verified" },
  { value: "dismissed", label: "Dismissed" },
] as const;

export function normalizeSlug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function resolveProjectTarget(
  ownerRepo: string | null | undefined,
  projectMap: Record<string, EttinProjectTarget> | undefined,
): EttinProjectTarget | null {
  if (!ownerRepo || !projectMap) return null;
  const slug = normalizeSlug(ownerRepo);
  if (projectMap[slug]) return projectMap[slug]!;
  const compact = ownerRepo.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
  if (projectMap[compact]) return projectMap[compact]!;
  return null;
}

export function fmtPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "—";
  return `${(v * 100).toFixed(digits)}%`;
}

export function fmtSec(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || !Number.isFinite(sec)) return "—";
  if (sec >= 3600) return `${(sec / 3600).toFixed(1)}h`;
  if (sec >= 60) return `${(sec / 60).toFixed(1)}m`;
  return `${sec.toFixed(0)}s`;
}

export function fmtHourLabel(hourIso: string): string {
  const m = hourIso.match(/T(\d{2})/);
  if (!m) return hourIso.slice(-5);
  const h = Number(m[1]);
  if (!Number.isFinite(h)) return hourIso;
  const suffix = h >= 12 ? "p" : "a";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}${suffix}`;
}

export function useCopyFeedback(timeoutMs = 1800) {
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const timerRef = useRef<number | null>(null);

  const copy = useCallback(
    async (id: string, text: string) => {
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
      } catch {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
      }
      setCopiedId(id);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopiedId(null), timeoutMs);
    },
    [timeoutMs],
  );

  return { copiedId, copy };
}

export function StackedSeriesChart({
  labels,
  series,
  height = 176,
}: {
  labels: string[];
  series: Array<{ name: string; color: string; values: number[] }>;
  height?: number;
}) {
  if (labels.length === 0) {
    return (
      <div className="flex h-[140px] items-center justify-center rounded-lg bg-muted/30 text-xs text-muted-foreground">
        No data yet.
      </div>
    );
  }
  const width = 640;
  const padL = 36;
  const padR = 8;
  const padT = 10;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const totals = labels.map((_, i) =>
    series.reduce((sum, s) => sum + Math.max(0, Number(s.values[i]) || 0), 0),
  );
  const maxTotal = Math.max(...totals, 1);
  const slotW = plotW / labels.length;
  const barW = Math.max(3, slotW * 0.72);
  const stride = Math.max(1, Math.ceil(labels.length / 8));

  return (
    <div className="flex flex-col gap-2">
      <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
        {[0, 0.5, 1].map((frac) => {
          const y = padT + plotH * (1 - frac);
          const val = maxTotal * frac;
          return (
            <g key={frac}>
              <line
                x1={padL}
                y1={y}
                x2={width - padR}
                y2={y}
                stroke="var(--border)"
                strokeOpacity={frac === 0 ? 0.9 : 0.55}
                strokeDasharray={frac === 0 ? undefined : "2 3"}
              />
              <text
                x={padL - 5}
                y={y + 3.5}
                textAnchor="end"
                fill="var(--muted-foreground)"
                fontSize="10"
              >
                {val >= 1000 ? `${(val / 1000).toFixed(val >= 10000 ? 0 : 1)}k` : Math.round(val)}
              </text>
            </g>
          );
        })}

        {labels.map((label, i) => {
          const x = padL + i * slotW + (slotW - barW) / 2;
          let yCursor = padT + plotH;
          const total = totals[i] ?? 0;
          const tooltipParts = series
            .map((s) => `${s.name}: ${Math.round(Number(s.values[i]) || 0)}`)
            .join(" · ");
          return (
            <g key={`${label}-${i}`}>
              <title>{`${label} — total ${Math.round(total)} (${tooltipParts})`}</title>
              {series.map((s) => {
                const v = Math.max(0, Number(s.values[i]) || 0);
                if (v === 0) return null;
                const h = Math.max(1.5, (v / maxTotal) * plotH);
                yCursor -= h;
                return (
                  <rect
                    key={s.name}
                    x={x}
                    y={yCursor}
                    width={barW}
                    height={h}
                    rx="1.5"
                    fill={s.color}
                    fillOpacity="0.9"
                  />
                );
              })}
              {i % stride === 0 || i === labels.length - 1 ? (
                <text
                  x={x + barW / 2}
                  y={height - 6}
                  textAnchor="middle"
                  fill="var(--muted-foreground)"
                  fontSize="9.5"
                >
                  {label}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-muted-foreground">
        {series.map((s) => (
          <span key={s.name} className="inline-flex items-center gap-1.5">
            <span className="size-2 rounded-[2px]" style={{ backgroundColor: s.color }} />
            <span>{s.name}</span>
          </span>
        ))}
      </div>
    </div>
  );
}

export function SimpleBarChart({
  items,
  color = "#2563eb",
  height = 148,
}: {
  items: Array<{ label: string; value: number; detail?: string }>;
  color?: string;
  height?: number;
}) {
  if (items.length === 0) {
    return (
      <div className="flex h-[120px] items-center justify-center rounded-lg bg-muted/30 text-xs text-muted-foreground">
        No buckets yet.
      </div>
    );
  }
  const width = 420;
  const padL = 28;
  const padR = 8;
  const padT = 12;
  const padB = 22;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;
  const maxVal = Math.max(...items.map((x) => x.value), 1);
  const slotW = plotW / items.length;
  const barW = Math.min(44, Math.max(10, slotW * 0.64));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
      <line
        x1={padL}
        y1={padT + plotH}
        x2={width - padR}
        y2={padT + plotH}
        stroke="var(--border)"
      />
      {items.map((item, i) => {
        const h = item.value > 0 ? Math.max(3, (item.value / maxVal) * plotH) : 0;
        const x = padL + i * slotW + (slotW - barW) / 2;
        const y = padT + plotH - h;
        return (
          <g key={`${item.label}-${i}`}>
            <title>{`${item.label}: ${item.value}${item.detail ? ` (${item.detail})` : ""}`}</title>
            <rect
              x={x}
              y={y}
              width={barW}
              height={h}
              rx="3"
              fill={color}
              fillOpacity="0.88"
            />
            <text
              x={x + barW / 2}
              y={Math.max(9, y - 4)}
              textAnchor="middle"
              fill="var(--foreground)"
              fontSize="9.5"
              fontWeight="600"
            >
              {item.value}
            </text>
            <text
              x={x + barW / 2}
              y={height - 6}
              textAnchor="middle"
              fill="var(--muted-foreground)"
              fontSize="9.5"
            >
              {item.label}
            </text>
          </g>
        );
      })}
    </svg>
  );
}
