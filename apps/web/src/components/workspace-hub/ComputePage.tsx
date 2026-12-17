import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CheckIcon,
  CopyIcon,
  PauseIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  ThermometerIcon,
} from "lucide-react";
import { HubButton, HubPage, HubSegmented } from "./ui";
import { fmtDetroit, hubGet, hubPeek, hubPost, hubPut } from "./hubApi";

// ── Types matching /api/compute/pool ────────────────────────────────────────

interface HistoryPoint {
  ts: number;
  cpuPct: number;
  ramPct: number;
  gpuPct: number | null;
  cpuTempC: number | null;
  gpuTempC: number | null;
}

interface ComputePlace {
  id: string;
  rawId?: string;
  fleetNodeId?: string;
  label: string;
  kind: "pc" | "vps" | "fleet" | "boat" | "colab" | "gcp" | string;
  online: boolean;
  status: string;
  statusDetail?: string;
  cpuModel?: string;
  physicalCores?: number;
  cpuCoresTotal: number;
  cpuCoresInUse: number;
  cpuCoresHeldForJon?: number;
  cpuPct: number;
  cpuTempC?: number | null;
  coreUtilPct?: number[];
  ramTotalGb: number;
  ramInUseGb: number;
  ramHeldForJonGb?: number;
  ramFreeGb?: number;
  gpuName?: string | null;
  gpuUtilPct?: number | null;
  gpuTempC?: number | null;
  vramTotalGb?: number;
  vramInUseGb?: number;
  vramHeldForJonGb?: number;
  diskFreeGb?: number | null;
  diskTotalGb?: number | null;
  billingSummary?: string;
  history?: HistoryPoint[];
}

interface ComputeJob {
  id: string;
  source?: string;
  nodeId?: string;
  repo?: string;
  cmd: string;
  displayCmd?: string;
  decodedCmd?: string;
  place?: string;
  placeLabel?: string;
  reason?: string;
  startedAt?: string;
  ts?: string;
  wallMs?: number;
  durationMs?: number;
  cores?: number;
  ramGb?: number;
  procMemoryMb?: number;
  costLabel?: string;
  estCuPerHour?: number;
  estUsdPerHour?: number;
  stoppable?: boolean;
  category?: string;
  exitCode?: number | null;
}

interface ComputeEvent {
  id: string;
  nodeId?: string;
  nodeLabel?: string;
  phase: "start" | "exit" | string;
  ts: string;
  durationMs?: number | null;
  exitCode?: number | null;
  cores?: number | null;
  repo?: string;
  cmd?: string;
  displayCmd?: string;
  decodedCmd?: string;
}

interface ExpiringPool {
  id: string;
  label: string;
  unit: string;
  remaining: number;
  floor?: number;
  daysLeft?: number;
  deadlineNote?: string;
}

interface RoutingPolicy {
  cpuOrder: string[];
  gpuOrder: string[];
  disabled: string[];
  updatedAt?: string;
}

interface HostGuardLimits {
  cpuCapPct: number;
  ramCapPct: number;
  spillCpuPct: number;
  spillRamPct: number;
  threadCapPct: number;
}

interface GuardPolicy {
  normalizerMode?: string;
  hosts: Record<string, HostGuardLimits>;
  pinnedLocal?: string[];
  updatedAt?: string;
}

interface ComputePoolResponse {
  fetchedAt?: string;
  generatedAt?: string;
  places: ComputePlace[];
  runningJobs: ComputeJob[];
  recentJobs: ComputeJob[];
  recentEvents: ComputeEvent[];
  expiring: ExpiringPool[];
  routing?: RoutingPolicy;
  guardPolicy?: GuardPolicy;
  queue?: { summary?: { queued: number; running: number } };
}

type FocusZone = "all" | "cpu" | "gpu" | "ram" | "cloud";
type ProcViewMode = "split" | "gantt" | "table";
type ProcScope = "pool" | "recent" | "all";
type GanttWindowMin = 5 | 15 | 60;

interface InspectorPayload {
  title: string;
  meta: string;
  command?: string;
  reason?: string;
  job?: ComputeJob;
}

interface UnifiedRow {
  id: string;
  project: string;
  cmd: string;
  fullCmd: string;
  host: string;
  alloc: string;
  durText: string;
  color: string;
  running: boolean;
  failed: boolean;
  costLabel?: string;
  reason?: string;
  job?: ComputeJob;
}

// ── Vivid soft-pastel palette (zero purple/aurora, pops in both light & dark) ──

const PROJECT_PASTELS = [
  "#7DD3FC", // sky
  "#6EE7B7", // mint
  "#FDBA74", // peach
  "#67E8F9", // aqua
  "#F9A8D4", // pink
  "#BEF264", // lime
  "#FCA5A5", // coral
  "#93C5FD", // cornflower
] as const;

const COLOR_HOST = "#94A3B8";
const COLOR_CAP = "#FDE047";
const COLOR_GPU = "#67E8F9";
const COLOR_VRAM = "#F9A8D4";

function deriveProjectLabel(repo?: string, cmd?: string): string {
  const r = (repo || "").trim();
  const c = (cmd || "").toLowerCase();
  if (r && r.toLowerCase() !== "pool") return r;
  if (c.includes("train") || c.includes("gpu")) return "train";
  if (c.includes("openark") || c.includes("arkpdb") || c.includes("ark-render")) return "openark";
  if (c.includes("cargo") || c.includes("rustc")) return "rust";
  if (c.includes("gradle") || c.includes("mchyper")) return "mchyper";
  if (c.includes("check.mjs") || c.includes("compute")) return "compute";
  if (c.includes("bun") || c.includes("vitest") || c.includes("vite")) return "bun";
  return r || "pool";
}

function pastelForProject(name: string): string {
  const key = name.toLowerCase();
  if (key === "host" || key === "os" || key === "ark" || key === "t3-sandbox" || key === "pc-sandbox") {
    return COLOR_HOST;
  }
  if (key === "cap" || key === "reserved") return COLOR_CAP;
  if (key === "gpu") return COLOR_GPU;
  if (key === "vram") return COLOR_VRAM;
  if (key === "train" || key === "openark") return "#7DD3FC";
  if (key === "compute" || key === "rust") return "#6EE7B7";
  if (key === "mchyper" || key === "bun") return "#FDBA74";
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return PROJECT_PASTELS[hash % PROJECT_PASTELS.length]!;
}

function isOwnedPlace(p: ComputePlace): boolean {
  return p.kind === "pc" || p.kind === "vps" || p.kind === "fleet";
}

function isPoolJobRow(j: ComputeJob): boolean {
  if (j.source === "lease") return true;
  if (j.repo === "pc-sandbox" || j.repo === "t3-sandbox") return false;
  if (j.category === "server") return false;
  return true;
}

function normHostName(raw?: string): string {
  const s = String(raw ?? "").toLowerCase();
  if (s.includes("68e543") || s.includes("contabo")) return "Contabo";
  if (s.includes("fc7e4c") || s.includes("dev-box") || s === "vps") return "dev-box";
  if (s.includes("colab")) return "Colab";
  if (s.includes("boat")) return "Boat";
  if (s.includes("gcp")) return "GCP";
  if (s.includes("pc")) return "Jon's PC";
  return raw || "Pool";
}

function effectiveRamUsedGb(p: ComputePlace): { used: number; pool: number; host: number } {
  const total = Math.max(0.1, p.ramTotalGb || 0);
  const inUse = Math.max(0, p.ramInUseGb || 0);
  const free = typeof p.ramFreeGb === "number" && Number.isFinite(p.ramFreeGb) ? Math.max(0, p.ramFreeGb) : null;
  const used = free != null && free < total ? Math.max(inUse, total - free) : inUse;
  if (p.kind === "pc") {
    return { used: Math.min(total, used), pool: 0, host: Math.min(total, used) };
  }
  const poolShare = Math.min(used, inUse * 0.35);
  return { used: Math.min(total, used), pool: poolShare, host: Math.max(0, Math.min(total, used) - poolShare) };
}

function fmtDurMs(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return `${m}m ${String(rem).padStart(2, "0")}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function fmtGb(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "0";
  return v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, "");
}

function fmtShortClock(tsMs: number): string {
  return new Date(tsMs).toLocaleTimeString("en-US", {
    timeZone: "America/Detroit",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}

function hostKeyForGuard(p: ComputePlace): string {
  if (p.kind === "pc") return "pc";
  if (p.label.toLowerCase().includes("contabo") || p.fleetNodeId === "dev-box-68e543") return "contabo";
  return "vps";
}

function friendlyOrderLabel(id: string): string {
  if (id === "fleet:dev-box-68e543" || id === "contabo") return "Contabo";
  if (id === "vps") return "dev-box";
  if (id === "pc") return "PC";
  if (id === "boat") return "Boat";
  if (id === "colab") return "Colab";
  if (id === "gcp") return "GCP";
  return id;
}

function cloudHeadline(c: ComputePlace, exp?: ExpiringPool, activeCount = 0): string {
  if (exp && exp.remaining > 0) {
    return exp.unit === "USD" ? `$${exp.remaining.toFixed(2)}` : `${Math.round(exp.remaining)} ${exp.unit}`;
  }
  if (activeCount > 0) return `${activeCount} running`;
  const bill = (c.billingSummary || "").trim();
  if (bill && !/^0(\.0+)?\s/.test(bill)) return bill;
  return c.id === "boat" ? "Paid plan" : c.id === "colab" ? "GPU ready" : "Ready";
}

// ── Full-Width Labeled-Axis SVG Trend Chart ─────────────────────────────────

function LabeledTrendChart({
  series,
  capPct,
  capLabel,
  height = 148,
  unit = "%",
  onHoverPoint,
}: {
  series: Array<{ name: string; color: string; points: Array<{ ts: number; value: number }> }>;
  capPct?: number | null;
  capLabel?: string;
  height?: number;
  unit?: string;
  onHoverPoint?: (info: string) => void;
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const w = 960;
  const padL = 40;
  const padR = 14;
  const padT = 12;
  const padB = 24;
  const plotW = w - padL - padR;
  const plotH = height - padT - padB;

  const maxLen = Math.max(2, ...series.map((s) => s.points.length));
  const refPts = series.find((s) => s.points.length === maxLen)?.points ?? [];
  const firstTs = refPts[0]?.ts ?? Date.now() - 12 * 60_000;
  const lastTs = refPts[refPts.length - 1]?.ts ?? Date.now();
  const q1Ts = Math.round(firstTs + (lastTs - firstTs) * 0.33);
  const q2Ts = Math.round(firstTs + (lastTs - firstTs) * 0.66);

  const yOf = (val: number) => padT + plotH - (Math.max(0, Math.min(100, val)) / 100) * plotH;
  const xOf = (idx: number, len: number) => padL + (len <= 1 ? plotW : (idx / (len - 1)) * plotW);

  const handleMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * w;
    const clamped = Math.max(0, Math.min(plotW, relX - padL));
    const idx = Math.round((clamped / plotW) * (maxLen - 1));
    setHoverIdx(idx);
    if (onHoverPoint) {
      const summary = series
        .map((s) => {
          const pt = s.points[Math.min(idx, s.points.length - 1)];
          return pt ? `${s.name} ${pt.value}${unit}` : null;
        })
        .filter(Boolean)
        .join(" · ");
      const ts = refPts[Math.min(idx, refPts.length - 1)]?.ts ?? lastTs;
      onHoverPoint(`${fmtShortClock(ts)} — ${summary}`);
    }
  };

  return (
    <svg
      viewBox={`0 0 ${w} ${height}`}
      className="block w-full select-none"
      style={{ height }}
      onMouseMove={handleMove}
      onMouseLeave={() => setHoverIdx(null)}
    >
      {[0, 25, 50, 75, 100].map((tick) => {
        const y = yOf(tick);
        return (
          <g key={tick}>
            <line
              x1={padL}
              y1={y}
              x2={w - padR}
              y2={y}
              stroke="currentColor"
              strokeOpacity={tick === 0 || tick === 100 ? 0.14 : 0.08}
              strokeWidth={1}
            />
            {tick % 50 === 0 ? (
              <text
                x={padL - 7}
                y={y + 3.5}
                textAnchor="end"
                fill="currentColor"
                fillOpacity={0.6}
                fontSize={10.5}
                fontFamily="JetBrains Mono, ui-monospace, monospace"
              >
                {tick}
                {unit}
              </text>
            ) : null}
          </g>
        );
      })}

      {capPct != null && Number.isFinite(capPct) ? (
        <g>
          <line
            x1={padL}
            y1={yOf(capPct)}
            x2={w - padR}
            y2={yOf(capPct)}
            stroke="#d97706"
            strokeOpacity={0.8}
            strokeWidth={1.3}
            strokeDasharray="5 3"
          />
          <text
            x={w - padR - 2}
            y={yOf(capPct) - 4}
            textAnchor="end"
            fill="#d97706"
            fontSize={10}
            fontWeight={700}
            fontFamily="JetBrains Mono, ui-monospace, monospace"
          >
            {capLabel ?? `cap ${capPct}%`}
          </text>
        </g>
      ) : null}

      {series.map((s) => {
        if (s.points.length < 2) return null;
        const path = s.points
          .map((pt, i) => `${i === 0 ? "M" : "L"}${xOf(i, s.points.length).toFixed(1)} ${yOf(pt.value).toFixed(1)}`)
          .join(" ");
        const area = `${path} L${xOf(s.points.length - 1, s.points.length).toFixed(1)} ${(padT + plotH).toFixed(1)} L${padL} ${(padT + plotH).toFixed(1)} Z`;
        return (
          <g key={s.name}>
            <path d={area} fill={s.color} fillOpacity={0.14} />
            <path d={path} fill="none" stroke={s.color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" />
          </g>
        );
      })}

      {hoverIdx != null ? (
        <line
          x1={xOf(hoverIdx, maxLen)}
          y1={padT}
          x2={xOf(hoverIdx, maxLen)}
          y2={padT + plotH}
          stroke="currentColor"
          strokeOpacity={0.4}
          strokeWidth={1}
          strokeDasharray="2 2"
        />
      ) : null}

      {[
        [padL, fmtShortClock(firstTs), "start"],
        [padL + plotW * 0.33, fmtShortClock(q1Ts), "middle"],
        [padL + plotW * 0.66, fmtShortClock(q2Ts), "middle"],
        [w - padR, "now", "end"],
      ].map(([x, txt, anchor]) => (
        <text
          key={String(txt) + String(x)}
          x={Number(x)}
          y={height - 6}
          textAnchor={anchor as "start" | "middle" | "end"}
          fill="currentColor"
          fillOpacity={0.6}
          fontSize={10.5}
          fontFamily="JetBrains Mono, ui-monospace, monospace"
        >
          {String(txt)}
        </text>
      ))}
    </svg>
  );
}

function MiniRailSpark({
  values,
  color,
  capPct,
}: {
  values: number[];
  color: string;
  capPct?: number;
}) {
  const pts = values.length >= 2 ? values : [values[0] ?? 0, values[0] ?? 0];
  const w = 148;
  const h = 30;
  const padL = 22;
  const plotW = w - padL - 2;
  const plotH = h - 6;
  const yOf = (v: number) => 3 + plotH - (Math.max(0, Math.min(100, v)) / 100) * plotH;
  const d = pts.map((v, i) => `${i === 0 ? "M" : "L"}${(padL + (i / (pts.length - 1)) * plotW).toFixed(1)} ${yOf(v).toFixed(1)}`).join(" ");
  const area = `${d} L${(padL + plotW).toFixed(1)} ${h - 3} L${padL} ${h - 3} Z`;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className="block h-[30px] w-full" aria-hidden="true">
      <text x={padL - 3} y={8} textAnchor="end" fill="currentColor" fillOpacity={0.48} fontSize={7.5} fontFamily="JetBrains Mono, monospace">100</text>
      <text x={padL - 3} y={h - 3} textAnchor="end" fill="currentColor" fillOpacity={0.48} fontSize={7.5} fontFamily="JetBrains Mono, monospace">0</text>
      <line x1={padL} y1={3} x2={w - 2} y2={3} stroke="currentColor" strokeOpacity={0.08} strokeWidth={1} />
      <line x1={padL} y1={h - 3} x2={w - 2} y2={h - 3} stroke="currentColor" strokeOpacity={0.08} strokeWidth={1} />
      {capPct != null ? (
        <line x1={padL} y1={yOf(capPct)} x2={w - 2} y2={yOf(capPct)} stroke="#d97706" strokeOpacity={0.55} strokeDasharray="2 2" strokeWidth={1} />
      ) : null}
      <path d={area} fill={color} fillOpacity={0.22} />
      <path d={d} fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

// ── Main Compute Page ───────────────────────────────────────────────────────

export function ComputePage() {
  const [pool, setPool] = useState<ComputePoolResponse | null>(() => hubPeek<ComputePoolResponse>("/api/compute/pool"));
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const [focus, setFocus] = useState<FocusZone>("all");
  const [selectedHost, setSelectedHost] = useState<string>("all");
  const [activeProject, setActiveProject] = useState<string>("all");
  const [procView, setProcView] = useState<ProcViewMode>("split");
  const [procScope, setProcScope] = useState<ProcScope>("pool");
  const [ganttMin, setGanttMin] = useState<GanttWindowMin>(15);
  const [showAllProcs, setShowAllProcs] = useState(false);
  const [inspector, setInspector] = useState<InspectorPayload | null>(null);
  const [pinnedInspector, setPinnedInspector] = useState<InspectorPayload | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const [savingControl, setSavingControl] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [orderDraft, setOrderDraft] = useState<string[] | null>(null);
  const [disabledDraft, setDisabledDraft] = useState<string[] | null>(null);
  const [guardDraft, setGuardDraft] = useState<Record<string, HostGuardLimits> | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const fetchPool = useCallback(async (force = false) => {
    try {
      const res = await hubGet<ComputePoolResponse>(`/api/compute/pool${force ? "?refresh=1" : ""}`, { force });
      setPool(res);
      setError(null);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach local hub on 127.0.0.1:3775");
    }
  }, []);

  useEffect(() => {
    void fetchPool(false);
  }, [fetchPool]);

  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      void fetchPool(false);
    }, 2000);
    return () => window.clearInterval(id);
  }, [paused, fetchPool]);

  const ownedPlaces = useMemo(() => {
    const rank = (p: ComputePlace) =>
      p.label.toLowerCase().includes("contabo") ? 0 : p.label.toLowerCase().includes("dev-box") ? 1 : 2;
    return (pool?.places ?? []).filter(isOwnedPlace).sort((a, b) => rank(a) - rank(b));
  }, [pool]);

  const cloudPlaces = useMemo(
    () => (pool?.places ?? []).filter((p) => !isOwnedPlace(p)),
    [pool],
  );

  const visibleOwned = useMemo(
    () => (selectedHost === "all" ? ownedPlaces : ownedPlaces.filter((p) => p.id === selectedHost)),
    [ownedPlaces, selectedHost],
  );

  const runningJobs = pool?.runningJobs ?? [];
  const poolRunning = useMemo(() => runningJobs.filter(isPoolJobRow), [runningJobs]);

  const totals = useMemo(() => {
    const totalCores = ownedPlaces.reduce((s, p) => s + (p.cpuCoresTotal || 0), 0);
    const busyCores = ownedPlaces.reduce((s, p) => s + ((p.cpuPct || 0) / 100) * (p.cpuCoresTotal || 0), 0);
    const cpuPct = totalCores > 0 ? Math.round((busyCores / totalCores) * 100) : 0;

    const totalRam = ownedPlaces.reduce((s, p) => s + (p.ramTotalGb || 0), 0);
    const usedRam = ownedPlaces.reduce((s, p) => s + effectiveRamUsedGb(p).used, 0);
    const ramPct = totalRam > 0 ? Math.round((usedRam / totalRam) * 100) : 0;

    const gpuHost = ownedPlaces.find((p) => p.gpuName) ?? null;
    const gpuPct = gpuHost?.gpuUtilPct ?? 0;
    const gpuTemp = gpuHost?.gpuTempC ?? null;
    const maxCpuTemp = ownedPlaces.reduce<number | null>((mx, p) => {
      if (p.cpuTempC == null) return mx;
      return mx == null ? p.cpuTempC : Math.max(mx, p.cpuTempC);
    }, null);

    return { totalCores, busyCores, cpuPct, totalRam, usedRam, ramPct, gpuHost, gpuPct, gpuTemp, maxCpuTemp };
  }, [ownedPlaces]);

  const projectList = useMemo(() => {
    const names = new Set<string>();
    for (const j of poolRunning) {
      names.add(deriveProjectLabel(j.repo, j.displayCmd || j.cmd));
    }
    return ["all", ...[...names].sort(), "host", "cap"];
  }, [poolRunning]);

  const railHistory = useMemo(() => {
    const len = Math.max(2, ...ownedPlaces.map((p) => p.history?.length ?? 0));
    const cpuPts: number[] = [];
    const ramPts: number[] = [];
    const gpuPts: number[] = [];
    for (let i = 0; i < len; i++) {
      let cSum = 0;
      let cN = 0;
      let rSum = 0;
      let rN = 0;
      for (const p of ownedPlaces) {
        const h = p.history?.[Math.min(i, (p.history?.length ?? 1) - 1)];
        if (h) {
          cSum += h.cpuPct;
          cN++;
          rSum += h.ramPct;
          rN++;
          if (h.gpuPct != null) gpuPts[i] = h.gpuPct;
        }
      }
      cpuPts.push(cN ? Math.round(cSum / cN) : 0);
      ramPts.push(rN ? Math.round(rSum / rN) : 0);
      if (gpuPts[i] == null) gpuPts[i] = totals.gpuPct;
    }
    return { cpuPts, ramPts, gpuPts };
  }, [ownedPlaces, totals.gpuPct]);

  const recentExitRows = useMemo<UnifiedRow[]>(() => {
    const seen = new Set<string>();
    const out: UnifiedRow[] = [];
    for (const ev of pool?.recentEvents ?? []) {
      if (ev.phase !== "exit") continue;
      if (seen.has(ev.id)) continue;
      seen.add(ev.id);
      const proj = deriveProjectLabel(ev.repo, ev.displayCmd || ev.cmd);
      const host = normHostName(ev.nodeLabel || ev.nodeId);
      out.push({
        id: ev.id,
        project: proj,
        cmd: ev.displayCmd || ev.cmd || proj,
        fullCmd: ev.decodedCmd || ev.cmd || "",
        host,
        alloc: ev.cores ? `${ev.cores}c` : "—",
        durText: fmtDurMs(ev.durationMs),
        color: pastelForProject(proj),
        running: false,
        failed: ev.exitCode != null && ev.exitCode !== 0,
      });
    }
    return out;
  }, [pool?.recentEvents]);

  const ganttLanes = useMemo(() => {
    const windowMs = ganttMin * 60_000;
    const startWindow = nowMs - windowMs;

    type Bar = {
      id: string;
      host: string;
      project: string;
      cmd: string;
      rawCmd: string;
      startMs: number;
      endMs: number;
      running: boolean;
      failed: boolean;
      color: string;
      job?: ComputeJob;
    };

    const bars: Bar[] = [];
    for (const j of runningJobs) {
      if (procScope === "pool" && !isPoolJobRow(j)) continue;
      const host = normHostName(j.placeLabel || j.place || j.nodeId);
      if (selectedHost !== "all") {
        const sel = ownedPlaces.find((p) => p.id === selectedHost)?.label;
        if (sel && host !== sel) continue;
      }
      const st = j.startedAt ? Date.parse(j.startedAt) : nowMs - 30_000;
      const project = deriveProjectLabel(j.repo, j.displayCmd || j.cmd);
      bars.push({
        id: j.id,
        host,
        project,
        cmd: j.displayCmd || j.cmd,
        rawCmd: j.decodedCmd || j.cmd,
        startMs: Number.isFinite(st) ? st : nowMs - 30_000,
        endMs: nowMs,
        running: true,
        failed: false,
        color: pastelForProject(project),
        job: j,
      });
    }

    for (const ev of pool?.recentEvents ?? []) {
      if (ev.phase !== "exit") continue;
      if (procScope === "pool" && (ev.repo === "pc-sandbox" || ev.repo === "t3-sandbox")) continue;
      const endMs = Date.parse(ev.ts);
      if (!Number.isFinite(endMs) || endMs < startWindow) continue;
      const dur = Math.max(1500, ev.durationMs ?? 2000);
      const host = normHostName(ev.nodeLabel || ev.nodeId);
      if (selectedHost !== "all") {
        const sel = ownedPlaces.find((p) => p.id === selectedHost)?.label;
        if (sel && host !== sel) continue;
      }
      const project = deriveProjectLabel(ev.repo, ev.displayCmd || ev.cmd);
      bars.push({
        id: ev.id,
        host,
        project,
        cmd: ev.displayCmd || ev.cmd || project,
        rawCmd: ev.decodedCmd || ev.cmd || "",
        startMs: endMs - dur,
        endMs,
        running: false,
        failed: ev.exitCode != null && ev.exitCode !== 0,
        color: pastelForProject(project),
      });
    }

    const laneOrder = ["Contabo", "dev-box", "Colab", "Boat", "GCP", "Jon's PC"];
    const map = new Map<string, Bar[]>();
    for (const b of bars) {
      const list = map.get(b.host) ?? [];
      list.push(b);
      map.set(b.host, list);
    }
    const lanes = laneOrder
      .filter((name) => map.has(name) || name === "Contabo" || name === "dev-box")
      .map((name) => ({
        name,
        bars: (map.get(name) ?? []).slice(0, 14),
      }));

    return { lanes, startWindow, windowMs };
  }, [runningJobs, pool?.recentEvents, ganttMin, nowMs, procScope, selectedHost, ownedPlaces]);

  const tableRows = useMemo<UnifiedRow[]>(() => {
    const toRow = (j: ComputeJob): UnifiedRow => {
      const project = deriveProjectLabel(j.repo, j.displayCmd || j.cmd);
      const elapsed = j.startedAt ? Math.max(0, nowMs - Date.parse(j.startedAt)) : 0;
      return {
        id: j.id,
        project,
        cmd: j.displayCmd || j.cmd,
        fullCmd: j.decodedCmd || j.cmd,
        host: normHostName(j.placeLabel || j.place || j.nodeId),
        alloc: `${j.cores ? `${j.cores}c` : ""}${j.cores && j.ramGb ? " · " : ""}${j.ramGb ? `${fmtGb(j.ramGb)}G` : j.procMemoryMb ? `${j.procMemoryMb}M` : "—"}`,
        durText: fmtDurMs(elapsed),
        color: pastelForProject(project),
        running: true,
        failed: false,
        costLabel: j.costLabel,
        reason: j.reason,
        job: j,
      };
    };

    const base =
      procScope === "recent"
        ? recentExitRows
        : (procScope === "pool" ? poolRunning : runningJobs).map(toRow);

    return base.filter((row) => {
      if (selectedHost !== "all") {
        const sel = ownedPlaces.find((p) => p.id === selectedHost)?.label;
        if (sel && row.host !== sel) return false;
      }
      if (activeProject !== "all") {
        if (activeProject === "host") return row.project === "pc-sandbox" || row.project === "t3-sandbox" || row.project === "host";
        return row.project.toLowerCase() === activeProject.toLowerCase();
      }
      return true;
    });
  }, [procScope, recentExitRows, poolRunning, runningJobs, selectedHost, ownedPlaces, activeProject, nowMs]);

  const displayedRows = showAllProcs ? tableRows : tableRows.slice(0, 8);

  const routingOrder = orderDraft ?? pool?.routing?.cpuOrder ?? ["fleet:dev-box-68e543", "vps", "boat", "colab", "gcp", "pc"];
  const routingDisabled = disabledDraft ?? pool?.routing?.disabled ?? ["pc"];
  const guardHosts = guardDraft ?? pool?.guardPolicy?.hosts ?? {};

  const moveOrder = (idx: number, dir: -1 | 1) => {
    const next = [...routingOrder];
    const target = idx + dir;
    if (target < 0 || target >= next.length) return;
    [next[idx], next[target]] = [next[target]!, next[idx]!];
    setOrderDraft(next);
  };

  const toggleDisabled = (id: string) => {
    const set = new Set(routingDisabled);
    if (set.has(id)) set.delete(id);
    else set.add(id);
    setDisabledDraft([...set]);
  };

  const saveRouting = async () => {
    setSavingControl("routing");
    try {
      await hubPut("/api/compute/routing", {
        cpuOrder: routingOrder,
        gpuOrder: pool?.routing?.gpuOrder ?? [],
        disabled: routingDisabled,
      });
      setOrderDraft(null);
      setDisabledDraft(null);
      showToast("Routing order saved");
      void fetchPool(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to save routing");
    } finally {
      setSavingControl(null);
    }
  };

  const updateGuardField = (hostKey: string, field: keyof HostGuardLimits, val: number) => {
    const base = guardDraft ?? pool?.guardPolicy?.hosts ?? {};
    const cur = base[hostKey] ?? { cpuCapPct: 70, ramCapPct: 75, spillCpuPct: 70, spillRamPct: 75, threadCapPct: 60 };
    setGuardDraft({
      ...base,
      [hostKey]: { ...cur, [field]: val },
    });
  };

  const saveGuard = async () => {
    if (!guardDraft) return;
    setSavingControl("guard");
    try {
      await hubPut("/api/compute/guard", {
        ...(pool?.guardPolicy ?? { normalizerMode: "active", pinnedLocal: [] }),
        hosts: guardDraft,
      });
      setGuardDraft(null);
      showToast("Host Guard caps saved");
      void fetchPool(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Failed to save Guard caps");
    } finally {
      setSavingControl(null);
    }
  };

  const handleStopJob = async (job: ComputeJob) => {
    setStoppingId(job.id);
    try {
      await hubPost("/api/compute/stop", { id: job.id, nodeId: job.nodeId, source: job.source });
      showToast(`Stopped ${deriveProjectLabel(job.repo, job.cmd)}`);
      void fetchPool(true);
    } catch (err) {
      showToast(err instanceof Error ? err.message : "Stop failed");
    } finally {
      setStoppingId(null);
    }
  };

  const activeInfo = pinnedInspector ?? inspector;

  const copyCommand = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 1500);
    } catch {
      // ignore
    }
  };

  // Per-host CPU pastel thread grid
  const renderCpuCells = (p: ComputePlace) => {
    const count = Math.max(1, p.coreUtilPct?.length || p.cpuCoresTotal || 8);
    const guard = guardHosts[hostKeyForGuard(p)];
    const capPct = guard?.cpuCapPct ?? (p.kind === "pc" ? 35 : 70);
    const hostJobs = poolRunning.filter((j) => normHostName(j.placeLabel || j.place || j.nodeId) === p.label);

    const poolAssignments: Array<{ project: string; color: string; job: ComputeJob }> = [];
    for (const j of hostJobs) {
      const c = Math.max(1, Math.round(j.cores || 1));
      const project = deriveProjectLabel(j.repo, j.displayCmd || j.cmd);
      for (let k = 0; k < c; k++) poolAssignments.push({ project, color: pastelForProject(project), job: j });
    }

    const capSlots = p.kind === "pc" ? Math.round(((100 - capPct) / 100) * count * 0.25) : 0;
    const cols = count >= 20 ? 12 : count >= 12 ? 12 : 8;

    return (
      <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
        {Array.from({ length: count }, (_, idx) => {
          const util = p.coreUtilPct?.[idx] ?? (idx < Math.round((p.cpuPct / 100) * count) ? p.cpuPct : 0);
          const poolSlot = poolAssignments[idx];
          let proj = "free";
          let bg = "var(--muted)";
          let opacity = 1;
          let label = `${p.label} · T${idx + 1}/${count} · ${util}% · Free`;

          if (poolSlot) {
            proj = poolSlot.project.toLowerCase();
            bg = poolSlot.color;
            label = `${p.label} · Core ${idx + 1} · ${poolSlot.project} (${poolSlot.job.displayCmd || poolSlot.job.cmd}) · ${Math.max(util, 55)}%`;
          } else if (util >= 12) {
            proj = "host";
            bg = COLOR_HOST;
            opacity = 0.5 + Math.min(0.5, (util / 100) * 0.5);
            label = `${p.label} · T${idx + 1} · Host/OS · ${util}%${p.cpuTempC ? ` · ${p.cpuTempC}°C` : ""}`;
          } else if (p.kind === "pc" && idx >= count - capSlots) {
            proj = "cap";
            bg = COLOR_CAP;
            label = `${p.label} · T${idx + 1} · Guard cap reserve (${capPct}% max)`;
          }

          const dimmed = activeProject !== "all" && proj !== activeProject.toLowerCase();
          return (
            <button
              key={idx}
              type="button"
              aria-label={label}
              onMouseEnter={() => setInspector({ title: `${p.label} T${idx + 1}`, meta: label, job: poolSlot?.job, command: poolSlot?.job?.decodedCmd })}
              onClick={() => setPinnedInspector({ title: `${p.label} T${idx + 1}`, meta: label, job: poolSlot?.job, command: poolSlot?.job?.decodedCmd })}
              className="h-[13px] rounded-[2.5px] transition-opacity duration-150 hover:ring-1 hover:ring-foreground"
              style={{ background: bg, opacity: dimmed ? 0.16 : opacity }}
            />
          );
        })}
      </div>
    );
  };

  // Per-host RAM pastel block grid (32 cells per host)
  const renderRamCells = (p: ComputePlace) => {
    const total = Math.max(1, p.ramTotalGb || 1);
    const cells = 32;
    const gbPerCell = total / cells;
    const ram = effectiveRamUsedGb(p);
    const guard = guardHosts[hostKeyForGuard(p)];
    const capPct = guard?.ramCapPct ?? (p.kind === "pc" ? 60 : 75);

    const poolCells = Math.round(ram.pool / gbPerCell);
    const hostCells = Math.round(ram.host / gbPerCell);
    const capCellIdx = Math.min(cells - 1, Math.round((capPct / 100) * cells));

    return (
      <div className="grid grid-cols-16 gap-[2.5px]">
        {Array.from({ length: cells }, (_, idx) => {
          let proj = "free";
          let bg = "var(--muted)";
          let detail = `${p.label} · RAM ${fmtGb((idx + 1) * gbPerCell)}/${fmtGb(total)} GB · Free`;

          if (idx < poolCells) {
            proj = poolRunning[0] ? deriveProjectLabel(poolRunning[0].repo, poolRunning[0].cmd).toLowerCase() : "pool";
            bg = pastelForProject(proj);
            detail = `${p.label} · RAM ${fmtGb(gbPerCell)} GB · Pool`;
          } else if (idx < poolCells + hostCells) {
            proj = "host";
            bg = COLOR_HOST;
            detail = `${p.label} · RAM ${fmtGb(gbPerCell)} GB · ${p.label === "dev-box" ? "ARK / Host" : p.kind === "pc" ? "Windows / Desktop" : "OS / Cache"}`;
          } else if (idx === capCellIdx) {
            proj = "cap";
            bg = COLOR_CAP;
            detail = `${p.label} · Guard RAM cap (${capPct}%)`;
          }

          const dimmed = activeProject !== "all" && proj !== activeProject.toLowerCase();
          return (
            <button
              key={idx}
              type="button"
              aria-label={detail}
              onMouseEnter={() => setInspector({ title: `${p.label} RAM`, meta: detail })}
              onClick={() => setPinnedInspector({ title: `${p.label} RAM`, meta: detail })}
              className="h-[10px] rounded-[2px] transition-opacity duration-150 hover:ring-1 hover:ring-foreground"
              style={{ background: bg, opacity: dimmed ? 0.16 : 1 }}
            />
          );
        })}
      </div>
    );
  };

  // GPU cleanly separated 2-row SM Compute (16) + VRAM (16) pastel matrix
  const renderGpuRows = (gpuHost: ComputePlace) => {
    const vramTotal = gpuHost.vramTotalGb || 8;
    const vramUsed = gpuHost.vramInUseGb || 0;
    const util = gpuHost.gpuUtilPct || 0;
    const computeCells = Math.round((util / 100) * 16);
    const vramCells = Math.round((vramUsed / vramTotal) * 16);

    return (
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-[78px_1fr] items-center gap-2">
          <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">SM {util}%</span>
          <div className="grid grid-cols-16 gap-[3px]">
            {Array.from({ length: 16 }, (_, idx) => {
              const busy = idx < computeCells;
              const dimmed = activeProject !== "all" && (busy ? "gpu" : "free") !== activeProject.toLowerCase();
              const detail = `${gpuHost.gpuName} · SM ${idx + 1}/16 · ${busy ? `${util}%` : "idle"}${gpuHost.gpuTempC ? ` · ${gpuHost.gpuTempC}°C` : ""}`;
              return (
                <button
                  key={idx}
                  type="button"
                  aria-label={detail}
                  onMouseEnter={() => setInspector({ title: "RTX 3070 SM", meta: detail })}
                  onClick={() => setPinnedInspector({ title: "RTX 3070 SM", meta: detail })}
                  className="h-[13px] rounded-[2.5px] transition-opacity duration-150 hover:ring-1 hover:ring-foreground"
                  style={{ background: busy ? COLOR_GPU : "var(--muted)", opacity: dimmed ? 0.16 : 1 }}
                />
              );
            })}
          </div>
        </div>
        <div className="grid grid-cols-[78px_1fr] items-center gap-2">
          <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
            VRAM {fmtGb(vramUsed)}/{vramTotal}G
          </span>
          <div className="grid grid-cols-16 gap-[3px]">
            {Array.from({ length: 16 }, (_, idx) => {
              const busy = idx < vramCells;
              const dimmed = activeProject !== "all" && (busy ? "vram" : "free") !== activeProject.toLowerCase();
              const detail = `${gpuHost.gpuName} · VRAM ${(idx + 1) * 0.5}/${vramTotal} GB · ${busy ? "allocated" : "free"}`;
              return (
                <button
                  key={idx}
                  type="button"
                  aria-label={detail}
                  onMouseEnter={() => setInspector({ title: "RTX 3070 VRAM", meta: detail })}
                  onClick={() => setPinnedInspector({ title: "RTX 3070 VRAM", meta: detail })}
                  className="h-[13px] rounded-[2.5px] transition-opacity duration-150 hover:ring-1 hover:ring-foreground"
                  style={{ background: busy ? COLOR_VRAM : "var(--muted)", opacity: dimmed ? 0.16 : 1 }}
                />
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  return (
    <HubPage
      title="Compute"
      headerCenter={
        <div className="flex items-center gap-2 font-mono text-[11.5px] tabular-nums text-muted-foreground">
          <span className="font-semibold text-foreground">{totals.cpuPct}% CPU</span>
          <span>·</span>
          <span className="font-semibold text-foreground">
            {fmtGb(totals.usedRam)}/{fmtGb(totals.totalRam)}G RAM
          </span>
          {totals.gpuHost ? (
            <>
              <span>·</span>
              <span className="font-semibold text-foreground">
                3070 {totals.gpuPct}%{totals.gpuTemp != null ? ` ${totals.gpuTemp}°C` : ""}
              </span>
            </>
          ) : null}
          <span>·</span>
          <span>{poolRunning.length} run{poolRunning.length === 1 ? "" : "s"}</span>
        </div>
      }
      headerRight={
        <>
          <HubButton onClick={() => setPaused((p) => !p)}>
            {paused ? <PlayIcon className="mr-1 inline size-3" /> : <PauseIcon className="mr-1 inline size-3" />}
            {paused ? "Resume" : "2s"}
          </HubButton>
          <HubButton onClick={() => void fetchPool(true)}>
            <RefreshCwIcon className="mr-1 inline size-3" />
            Refresh
          </HubButton>
        </>
      }
      statusLeft={
        activeInfo ? (
          <div className="flex min-w-0 items-center gap-2 font-mono text-[11px]">
            <span className="shrink-0 font-semibold text-foreground">{activeInfo.title}</span>
            <span className="truncate text-muted-foreground">{activeInfo.meta}</span>
            {activeInfo.command ? (
              <button
                type="button"
                onClick={() => void copyCommand(activeInfo.command!)}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-semibold text-foreground hover:bg-muted"
              >
                {copiedCmd ? <CheckIcon className="size-2.5" /> : <CopyIcon className="size-2.5" />}
                {copiedCmd ? "Copied" : "Copy"}
              </button>
            ) : null}
            {pinnedInspector ? (
              <button
                type="button"
                onClick={() => setPinnedInspector(null)}
                className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[10px] font-medium text-foreground hover:bg-muted"
              >
                Unpin
              </button>
            ) : null}
          </div>
        ) : (
          <span className="font-mono text-[11px]">
            {ownedPlaces.length} owned · {cloudPlaces.length} cloud · {poolRunning.length} active
          </span>
        )
      }
      statusRight={
        <div className="flex items-center gap-2">
          {toast ? <span className="font-medium text-foreground">{toast}</span> : null}
          <span>{pool?.fetchedAt ? fmtDetroit(pool.fetchedAt) : "—"}</span>
        </div>
      }
    >
      {error ? (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {error}
        </div>
      ) : null}

      {/* ── Host Usage & Temps Strip + Project Cross-Highlight Filter ── */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border/80 bg-card px-3 py-2">
        <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Host filter">
          <button
            type="button"
            onClick={() => setSelectedHost("all")}
            aria-pressed={selectedHost === "all"}
            className={`rounded-md border px-2.5 py-1 text-[11.5px] font-semibold transition-colors ${
              selectedHost === "all"
                ? "border-foreground bg-foreground text-background"
                : "border-border bg-background text-foreground hover:bg-muted"
            }`}
          >
            All ({ownedPlaces.length})
          </button>
          {ownedPlaces.map((p) => {
            const active = selectedHost === p.id;
            const temp = p.cpuTempC ?? p.gpuTempC;
            const tempKind = p.cpuTempC != null ? "" : p.gpuTempC != null ? " GPU" : "";
            const isOff = routingDisabled.includes(p.id) || (p.kind === "pc" && routingDisabled.includes("pc"));
            return (
              <button
                key={p.id}
                type="button"
                onClick={() => setSelectedHost(active ? "all" : p.id)}
                aria-pressed={active}
                className={`inline-flex items-center gap-2 rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-foreground hover:bg-muted"
                }`}
              >
                <span className="font-semibold">{p.label}</span>
                <span className="font-mono text-[11px] tabular-nums opacity-85">{p.cpuPct}%</span>
                {temp != null ? (
                  <span className="inline-flex items-center gap-0.5 font-mono text-[11px] tabular-nums opacity-85">
                    <ThermometerIcon className="size-3" />
                    {temp}°C{tempKind}
                  </span>
                ) : null}
                {isOff ? (
                  <span className="rounded bg-[#FEF08A] px-1 py-0.5 text-[9.5px] font-bold text-[#713F12]">OFF</span>
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Highlight project">
          {projectList.map((proj) => {
            const active = activeProject === proj;
            return (
              <button
                key={proj}
                type="button"
                onClick={() => setActiveProject(active && proj !== "all" ? "all" : proj)}
                aria-pressed={active}
                className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-muted-foreground hover:text-foreground"
                }`}
              >
                {proj !== "all" ? (
                  <span className="size-2 rounded-[2px]" style={{ background: pastelForProject(proj) }} />
                ) : null}
                {proj === "all" ? "All" : proj}
              </button>
            );
          })}
        </div>
      </div>

      {/* ── Main Task Manager Pro Split (reserved min-h prevents initial CLS) ── */}
      <div className="grid min-h-[680px] grid-cols-1 gap-3.5 lg:grid-cols-[196px_minmax(0,1fr)]">
        {/* Left Resource Rail */}
        <aside className="grid grid-cols-3 gap-2 lg:flex lg:flex-col">
          {/* Compact All-Resources summary button */}
          <button
            type="button"
            onClick={() => setFocus("all")}
            aria-pressed={focus === "all"}
            className={`col-span-3 flex items-center justify-between rounded-xl border px-3 py-2 text-left transition-colors lg:col-span-1 ${
              focus === "all"
                ? "border-foreground bg-card shadow-[inset_3px_0_0_#d9480f]"
                : "border-border/80 bg-card/70 hover:border-foreground/40"
            }`}
          >
            <span className="text-[12.5px] font-semibold text-foreground">All Resources</span>
            <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
              {ownedPlaces.length} boxes
            </span>
          </button>

          {(
            [
              {
                id: "cpu" as FocusZone,
                title: "CPU",
                stat: `${totals.cpuPct}%`,
                sub: `${totals.busyCores.toFixed(1)}/${totals.totalCores}t`,
                temp: totals.maxCpuTemp != null ? `${totals.maxCpuTemp}°C` : null,
                pts: railHistory.cpuPts,
                color: "#7DD3FC",
                cap: 70,
              },
              {
                id: "gpu" as FocusZone,
                title: "GPU",
                stat: `${totals.gpuPct}%`,
                sub: totals.gpuHost ? `${fmtGb(totals.gpuHost.vramInUseGb)}/${totals.gpuHost.vramTotalGb ?? 8}G` : "—",
                temp: totals.gpuTemp != null ? `${totals.gpuTemp}°C` : null,
                pts: railHistory.gpuPts,
                color: "#67E8F9",
                cap: 80,
              },
              {
                id: "ram" as FocusZone,
                title: "RAM",
                stat: `${totals.ramPct}%`,
                sub: `${fmtGb(totals.usedRam)}/${fmtGb(totals.totalRam)}G`,
                temp: null,
                pts: railHistory.ramPts,
                color: "#6EE7B7",
                cap: 75,
              },
            ] as const
          ).map((item) => {
            const active = focus === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setFocus(active ? "all" : item.id)}
                aria-pressed={active}
                className={`flex flex-col gap-1.5 rounded-xl border p-2.5 text-left transition-colors ${
                  active
                    ? "border-foreground bg-card shadow-[inset_3px_0_0_#d9480f]"
                    : "border-border/80 bg-card/70 hover:border-foreground/40"
                }`}
              >
                <div className="flex items-baseline justify-between gap-1">
                  <span className="text-[12px] font-semibold text-foreground">{item.title}</span>
                  <span className="font-mono text-[13px] font-bold tabular-nums text-foreground">{item.stat}</span>
                </div>
                <div className="flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
                  <span>{item.sub}</span>
                  {item.temp ? <span>{item.temp}</span> : null}
                </div>
                <MiniRailSpark values={item.pts} color={item.color} capPct={item.cap} />
              </button>
            );
          })}

          {/* Cloud burst rail card (dashed) */}
          <button
            type="button"
            onClick={() => setFocus(focus === "cloud" ? "all" : "cloud")}
            aria-pressed={focus === "cloud"}
            className={`col-span-3 flex flex-col gap-1.5 rounded-xl border border-dashed p-2.5 text-left transition-colors lg:col-span-1 ${
              focus === "cloud"
                ? "border-foreground bg-card shadow-[inset_3px_0_0_#d9480f]"
                : "border-border bg-card/40 hover:border-foreground/50"
            }`}
          >
            <div className="flex items-baseline justify-between">
              <span className="text-[12px] font-semibold text-foreground">Cloud</span>
              <span className="font-mono text-[10.5px] font-semibold text-muted-foreground">{cloudPlaces.length} pools</span>
            </div>
            <div className="space-y-1 font-mono text-[10px] tabular-nums text-muted-foreground">
              {cloudPlaces.map((c) => {
                const exp = pool?.expiring?.find((e) => e.id === c.id);
                const activeOnCloud = poolRunning.filter((j) => (j.place || "").startsWith(c.id)).length;
                return (
                  <div key={c.id} className="flex justify-between gap-1">
                    <span className="truncate">{c.label}</span>
                    <span className="shrink-0 text-foreground">{cloudHeadline(c, exp, activeOnCloud)}</span>
                  </div>
                );
              })}
            </div>
          </button>
        </aside>

        {/* Right Primary Resource Canvas */}
        <div className="flex min-w-0 flex-col gap-3.5">
          {/* ── Full-Width Labeled-Axis Chart when CPU / GPU / RAM selected ── */}
          {(focus === "cpu" || focus === "gpu" || focus === "ram") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="text-[13.5px] font-semibold text-foreground">
                    {focus === "cpu" ? "CPU Utilization" : focus === "gpu" ? "GPU Utilization" : "RAM Utilization"}
                  </h2>
                  <div className="flex items-center gap-2.5 text-[11px]">
                    {(focus === "gpu" && totals.gpuHost ? [totals.gpuHost] : visibleOwned).map((p, i) => (
                      <span key={p.id} className="inline-flex items-center gap-1.5 font-mono text-muted-foreground">
                        <span className="size-2 rounded-full" style={{ background: focus === "gpu" ? "#06B6D4" : PROJECT_PASTELS[i % PROJECT_PASTELS.length] }} />
                        {p.label}
                      </span>
                    ))}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setFocus("all")}
                  className="text-[11px] font-semibold text-muted-foreground hover:text-foreground"
                >
                  All resources →
                </button>
              </div>
              <LabeledTrendChart
                height={154}
                capPct={focus === "cpu" ? 70 : focus === "ram" ? 75 : 80}
                capLabel={focus === "cpu" ? "guard 70%" : focus === "ram" ? "guard 75%" : "80%"}
                series={
                  focus === "gpu" && totals.gpuHost
                    ? [
                        {
                          name: "RTX 3070",
                          color: "#06B6D4",
                          points: (totals.gpuHost.history ?? []).map((h) => ({ ts: h.ts, value: h.gpuPct ?? totals.gpuPct })),
                        },
                      ]
                    : visibleOwned.map((p, idx) => ({
                        name: p.label,
                        color: PROJECT_PASTELS[idx % PROJECT_PASTELS.length]!,
                        points: (p.history ?? []).map((h) => ({
                          ts: h.ts,
                          value: focus === "cpu" ? h.cpuPct : h.ramPct,
                        })),
                      }))
                }
                onHoverPoint={(meta) => setInspector({ title: `${focus.toUpperCase()}`, meta })}
              />
            </section>
          )}

          {/* ── CPU Pastel Grid ── */}
          {(focus === "all" || focus === "cpu") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5">
              <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-foreground">CPU</h2>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {totals.busyCores.toFixed(1)} / {totals.totalCores} threads ({totals.cpuPct}%)
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {visibleOwned.map((p) => {
                  const guard = guardHosts[hostKeyForGuard(p)];
                  return (
                    <div key={p.id} className="flex min-w-0 flex-col gap-1.5">
                      <div className="flex items-baseline justify-between gap-1 text-[11.5px]">
                        <span className="font-semibold text-foreground">{p.label}</span>
                        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                          {p.cpuPct}% · {p.cpuCoresTotal}t
                          {p.cpuTempC != null ? ` · ${p.cpuTempC}°C` : ""}
                          {guard ? ` · ${guard.cpuCapPct}% cap` : ""}
                        </span>
                      </div>
                      {renderCpuCells(p)}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── GPU Pastel Grid (2 cleanly labeled rows: SM + VRAM) ── */}
          {(focus === "all" || focus === "gpu") && totals.gpuHost && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5">
              <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-foreground">
                  GPU · {totals.gpuHost.gpuName}
                </h2>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {totals.gpuPct}% · {fmtGb(totals.gpuHost.vramInUseGb)}/{totals.gpuHost.vramTotalGb ?? 8} GB VRAM
                  {totals.gpuTemp != null ? ` · ${totals.gpuTemp}°C` : ""}
                </span>
              </div>
              <div className="grid grid-cols-1 items-center gap-3 md:grid-cols-[minmax(0,1.7fr)_minmax(0,1fr)]">
                {renderGpuRows(totals.gpuHost)}
                <div className="flex items-center justify-between rounded-lg border border-dashed border-border bg-background/60 px-3 py-2.5 text-[11.5px]">
                  <div>
                    <div className="font-semibold text-foreground">Colab GPU</div>
                    <div className="font-mono text-[10.5px] text-muted-foreground">L4 · T4 · A100</div>
                  </div>
                  <div className="text-right font-mono text-[11.5px] font-semibold tabular-nums text-foreground">
                    {poolRunning.filter((j) => (j.place || "").startsWith("colab")).length > 0
                      ? `${poolRunning.filter((j) => (j.place || "").startsWith("colab")).length} running`
                      : "Ready"}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* ── RAM & Disk Pastel Grid ── */}
          {(focus === "all" || focus === "ram") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5">
              <div className="mb-2.5 flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-[13px] font-semibold text-foreground">RAM &amp; Disk</h2>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {fmtGb(totals.usedRam)} / {fmtGb(totals.totalRam)} GB ({totals.ramPct}%)
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {visibleOwned.map((p) => {
                  const ram = effectiveRamUsedGb(p);
                  return (
                    <div key={p.id} className="flex min-w-0 flex-col gap-1.5">
                      <div className="flex items-baseline justify-between gap-1 text-[11.5px]">
                        <span className="font-semibold text-foreground">{p.label}</span>
                        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                          {fmtGb(ram.used)}/{fmtGb(p.ramTotalGb)}G
                          {p.diskFreeGb != null ? ` · ${Math.round(p.diskFreeGb)}G free` : ""}
                        </span>
                      </div>
                      {renderRamCells(p)}
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── Processes & Runs: Live Gantt + Readable Commands + Recent + Show More ── */}
          {focus !== "cloud" && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5">
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h2 className="text-[13px] font-semibold text-foreground">Processes &amp; Runs</h2>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    {tableRows.length} shown · {pool?.queue?.summary?.queued ?? 0} queued
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <HubSegmented
                    value={procScope}
                    onChange={(v) => {
                      setProcScope(v);
                      setShowAllProcs(false);
                    }}
                    options={[
                      { value: "pool" as ProcScope, label: `Pool (${poolRunning.length})` },
                      { value: "recent" as ProcScope, label: `Recent (${recentExitRows.length})` },
                      { value: "all" as ProcScope, label: `All (${runningJobs.length})` },
                    ]}
                  />
                  <HubSegmented
                    value={procView}
                    onChange={setProcView}
                    options={[
                      { value: "split" as ProcViewMode, label: "Split" },
                      { value: "gantt" as ProcViewMode, label: "Gantt" },
                      { value: "table" as ProcViewMode, label: "Table" },
                    ]}
                  />
                  {procView !== "table" ? (
                    <HubSegmented
                      value={ganttMin}
                      onChange={setGanttMin}
                      options={[
                        { value: 5 as GanttWindowMin, label: "5m" },
                        { value: 15 as GanttWindowMin, label: "15m" },
                        { value: 60 as GanttWindowMin, label: "1h" },
                      ]}
                    />
                  ) : null}
                </div>
              </div>

              {/* Gantt View with Real Labeled Time Axis */}
              {procView !== "table" && (
                <div className={procView === "split" ? "mb-3 border-b border-border/70 pb-3" : ""}>
                  <div className="mb-1 grid grid-cols-[78px_1fr] gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
                    <span>Host</span>
                    <div className="flex justify-between">
                      <span>{fmtShortClock(ganttLanes.startWindow)} (-{ganttMin}m)</span>
                      <span>{fmtShortClock(ganttLanes.startWindow + ganttLanes.windowMs / 2)}</span>
                      <span>now</span>
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {ganttLanes.lanes.map((lane) => (
                      <div key={lane.name} className="grid grid-cols-[78px_1fr] items-center gap-2">
                        <span className="truncate text-[11.5px] font-semibold text-foreground">{lane.name}</span>
                        <div className="relative h-[24px] overflow-hidden rounded-md border border-border/70 bg-muted/40">
                          {[25, 50, 75].map((pct) => (
                            <span
                              key={pct}
                              className="pointer-events-none absolute top-0 bottom-0 w-px bg-border/60"
                              style={{ left: `${pct}%` }}
                            />
                          ))}
                          {lane.bars.length === 0 ? (
                            <span className="flex h-full items-center px-2 font-mono text-[10px] text-muted-foreground/70">
                              idle
                            </span>
                          ) : (
                            lane.bars.map((b) => {
                              const leftPct = Math.max(
                                0,
                                Math.min(97, ((b.startMs - ganttLanes.startWindow) / ganttLanes.windowMs) * 100),
                              );
                              const widthPct = Math.max(
                                2.4,
                                Math.min(100 - leftPct, ((b.endMs - b.startMs) / ganttLanes.windowMs) * 100),
                              );
                              const dimmed = activeProject !== "all" && b.project.toLowerCase() !== activeProject.toLowerCase();
                              const durLabel = fmtDurMs(b.endMs - b.startMs);
                              return (
                                <button
                                  key={b.id}
                                  type="button"
                                  onMouseEnter={() =>
                                    setInspector({
                                      title: `${b.project} · ${b.host}`,
                                      meta: `${b.cmd} · ${durLabel}${b.running ? " (running)" : ""}`,
                                      command: b.rawCmd,
                                      job: b.job,
                                    })
                                  }
                                  onClick={() =>
                                    setPinnedInspector({
                                      title: `${b.project} · ${b.host}`,
                                      meta: `${b.cmd} · ${durLabel}`,
                                      command: b.rawCmd,
                                      job: b.job,
                                    })
                                  }
                                  className="absolute top-[2px] bottom-[2px] flex items-center justify-between overflow-hidden rounded-[4px] px-1.5 text-left text-[10px] font-semibold text-[#0F172A] transition-opacity hover:ring-1 hover:ring-foreground"
                                  style={{
                                    left: `${leftPct}%`,
                                    width: `${widthPct}%`,
                                    background: b.failed ? "#FCA5A5" : b.color,
                                    opacity: dimmed ? 0.16 : b.running ? 1 : 0.72,
                                  }}
                                >
                                  {widthPct >= 18 ? (
                                    <>
                                      <span className="truncate">
                                        {b.project} · {b.cmd}
                                      </span>
                                      <span className="ml-1.5 shrink-0 font-mono text-[9.5px]">{durLabel}</span>
                                    </>
                                  ) : widthPct >= 7 ? (
                                    <span className="truncate font-mono text-[9.5px]">{durLabel}</span>
                                  ) : null}
                                </button>
                              );
                            })
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Process & Command Table with Show More */}
              {procView !== "gantt" && (
                <div className="flex flex-col">
                  <div className="grid grid-cols-[minmax(0,2fr)_88px_76px_70px_60px] gap-2 border-b border-border/70 pb-1.5 text-[10.5px] font-semibold text-muted-foreground">
                    <span>Command</span>
                    <span>Host</span>
                    <span>Alloc</span>
                    <span>Time</span>
                    <span className="text-right">Action</span>
                  </div>
                  {displayedRows.length === 0 ? (
                    <div className="py-4 text-center font-mono text-[11px] text-muted-foreground">
                      No matching runs
                    </div>
                  ) : (
                    displayedRows.map((row) => (
                      <div
                        key={row.id}
                        onMouseEnter={() =>
                          setInspector({
                            title: `${row.project} · ${row.host}`,
                            meta: `${row.cmd}${row.costLabel ? ` · ${row.costLabel}` : ""}`,
                            command: row.fullCmd,
                            reason: row.reason,
                            job: row.job,
                          })
                        }
                        onClick={() =>
                          setPinnedInspector({
                            title: `${row.project} · ${row.host}`,
                            meta: `${row.cmd}${row.costLabel ? ` · ${row.costLabel}` : ""}`,
                            command: row.fullCmd,
                            reason: row.reason,
                            job: row.job,
                          })
                        }
                        className="grid cursor-pointer grid-cols-[minmax(0,2fr)_88px_76px_70px_60px] items-center gap-2 border-b border-border/50 py-1.5 text-[11.5px] last:border-b-0 hover:bg-muted/40"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: row.failed ? "#FCA5A5" : row.color }} />
                          <span className="shrink-0 font-semibold text-foreground">{row.project}</span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground" title={row.fullCmd}>
                            {row.cmd}
                          </span>
                        </div>
                        <span className="truncate text-[11px] text-foreground/85">{row.host}</span>
                        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">{row.alloc}</span>
                        <span className="font-mono text-[11px] tabular-nums text-foreground">{row.durText}</span>
                        <div className="flex justify-end gap-1">
                          {row.job?.stoppable ? (
                            <button
                              type="button"
                              disabled={stoppingId === row.id}
                              onClick={(e) => {
                                e.stopPropagation();
                                void handleStopJob(row.job!);
                              }}
                              className="inline-flex items-center gap-1 rounded border border-border bg-background px-1.5 py-0.5 text-[10.5px] font-semibold text-foreground hover:border-destructive hover:text-destructive disabled:opacity-50"
                            >
                              <SquareIcon className="size-2.5" />
                              {stoppingId === row.id ? "…" : "Stop"}
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                void copyCommand(row.fullCmd);
                              }}
                              className="rounded border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground hover:text-foreground"
                            >
                              Copy
                            </button>
                          )}
                        </div>
                      </div>
                    ))
                  )}
                  {tableRows.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllProcs((v) => !v)}
                      className="mt-2 self-start rounded-md border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-muted"
                    >
                      {showAllProcs ? "Show fewer" : `Show more (+${tableRows.length - 8})`}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* ── On-Demand Cloud (Dashed Separation) ── */}
          {(focus === "all" || focus === "cloud") && (
            <section className="rounded-xl border border-dashed border-border bg-card/50 p-3.5">
              <div className="mb-2 flex items-baseline justify-between">
                <h2 className="text-[13px] font-semibold text-foreground">On-Demand Cloud</h2>
                <span className="font-mono text-[10.5px] text-muted-foreground">Burst only</span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {cloudPlaces.map((c) => {
                  const exp = pool?.expiring?.find((e) => e.id === c.id);
                  const activeOnCloud = poolRunning.filter((j) => (j.place || "").startsWith(c.id)).length;
                  return (
                    <div key={c.id} className="rounded-lg border border-border/70 bg-background/70 px-3 py-2">
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="text-[12px] font-semibold text-foreground">{c.label}</span>
                        <span className="font-mono text-[11px] font-bold tabular-nums text-foreground">
                          {cloudHeadline(c, exp, activeOnCloud)}
                        </span>
                      </div>
                      <div className="mt-0.5 flex items-center justify-between font-mono text-[10.5px] text-muted-foreground">
                        <span>{exp?.floor ? `$${exp.floor} floor` : c.statusDetail || c.status}</span>
                        {activeOnCloud > 0 ? <span className="font-semibold text-foreground">{activeOnCloud} running</span> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── Interactive Routing Priority & Host Guard Caps ── */}
          {focus === "all" && (
            <section className="grid grid-cols-1 gap-3.5 xl:grid-cols-2">
              <div className="rounded-xl border border-border/85 bg-card p-3.5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h2 className="text-[13px] font-semibold text-foreground">Routing Priority</h2>
                  {orderDraft || disabledDraft ? (
                    <HubButton variant="primary" disabled={savingControl === "routing"} onClick={() => void saveRouting()}>
                      {savingControl === "routing" ? "Saving…" : "Save order"}
                    </HubButton>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {routingOrder.map((id, idx) => {
                    const off = routingDisabled.includes(id);
                    return (
                      <div
                        key={id}
                        className={`inline-flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] font-semibold ${
                          off
                            ? "border-dashed border-border bg-muted/40 text-muted-foreground line-through"
                            : idx === 0
                              ? "border-[#7DD3FC] bg-[#E0F2FE] text-[#0C4A6E]"
                              : "border-border bg-background text-foreground"
                        }`}
                      >
                        <span className="font-mono text-[10px] opacity-70">{idx + 1}</span>
                        <button type="button" onClick={() => toggleDisabled(id)} title="Toggle enabled">
                          {friendlyOrderLabel(id)}
                        </button>
                        <button
                          type="button"
                          onClick={() => moveOrder(idx, -1)}
                          disabled={idx === 0}
                          className="opacity-60 hover:opacity-100 disabled:opacity-20"
                          aria-label={`Move ${id} up`}
                        >
                          <ArrowUpIcon className="size-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveOrder(idx, 1)}
                          disabled={idx === routingOrder.length - 1}
                          className="opacity-60 hover:opacity-100 disabled:opacity-20"
                          aria-label={`Move ${id} down`}
                        >
                          <ArrowDownIcon className="size-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="rounded-xl border border-border/85 bg-card p-3.5">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h2 className="text-[13px] font-semibold text-foreground">Host Guard Caps</h2>
                  {guardDraft ? (
                    <HubButton variant="primary" disabled={savingControl === "guard"} onClick={() => void saveGuard()}>
                      {savingControl === "guard" ? "Saving…" : "Save caps"}
                    </HubButton>
                  ) : null}
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                  {(
                    [
                      ["pc", "Jon's PC"],
                      ["contabo", "Contabo"],
                      ["vps", "dev-box"],
                    ] as const
                  ).map(([key, name]) => {
                    const g = guardHosts[key] ?? { cpuCapPct: 70, ramCapPct: 75, spillCpuPct: 70, spillRamPct: 75, threadCapPct: 60 };
                    return (
                      <div key={key} className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-background/60 p-2">
                        <div className="flex items-baseline justify-between text-[11px]">
                          <span className="font-semibold text-foreground">{name}</span>
                          <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
                            {g.cpuCapPct}% / {g.ramCapPct}%
                          </span>
                        </div>
                        <label className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                          <span className="w-7">CPU</span>
                          <input
                            type="range"
                            min={20}
                            max={95}
                            value={g.cpuCapPct}
                            onChange={(e) => updateGuardField(key, "cpuCapPct", Number(e.target.value))}
                            className="h-1 flex-1 accent-[#d9480f]"
                          />
                        </label>
                        <label className="flex items-center gap-1.5 font-mono text-[10px] text-muted-foreground">
                          <span className="w-7">RAM</span>
                          <input
                            type="range"
                            min={30}
                            max={95}
                            value={g.ramCapPct}
                            onChange={(e) => updateGuardField(key, "ramCapPct", Number(e.target.value))}
                            className="h-1 flex-1 accent-[#d9480f]"
                          />
                        </label>
                      </div>
                    );
                  })}
                </div>
              </div>
            </section>
          )}
        </div>
      </div>
    </HubPage>
  );
}
