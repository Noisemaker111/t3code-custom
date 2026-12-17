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

interface ColabSessionInfo {
  name: string;
  endpoint: string;
  accelerator: string;
  tier: string;
  shape: string;
  variant: string;
  busy: boolean;
  busyBy: string | null;
  activeJobCmd: string | null;
  activeJobId: string | null;
  cuBurned: string | null;
  cuPerHour: number | null;
  startedAt: string | null;
  tokenExpiresAt: string | null;
}

interface HostProcessRow {
  hostId: string;
  hostLabel: string;
  name: string;
  group: string;
  kind: "pool" | "game" | "app" | "system";
  cpuPct: number;
  cores: number;
  ramGb: number;
  count: number;
  sampleCmd?: string;
}

interface CloudSummary {
  boatPlanH: number | null;
  boatPackH: number | null;
  boatWarmCount: number;
  boatStartsLeftToday: number | null;
  colabCuRemaining: number | null;
  colabBurnPerDay: number | null;
  colabForecastLapse: number | null;
  gcpCreditUsd: number | null;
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
  liveCpuPct?: number | null;
  lastLine?: string | null;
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
  colabSessions?: ColabSessionInfo[];
  hostProcesses?: HostProcessRow[];
  cloudSummary?: CloudSummary;
  routing?: RoutingPolicy;
  guardPolicy?: GuardPolicy;
  queue?: { summary?: { queued: number; running: number } };
}

type FocusZone = "all" | "cpu" | "gpu" | "ram" | "cloud";
type ProcViewMode = "split" | "gantt" | "table";
type ProcScope = "procs" | "pool" | "recent" | "all";
type ProcSortKey = "cpu" | "ram";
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
  lastLine?: string | null;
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
const COLOR_SYSTEM = "#CBD5E1";
const COLOR_CAP = "#FDE047";
const COLOR_GPU = "#67E8F9";
const COLOR_VRAM = "#F9A8D4";

const PROCESS_PASTELS: Record<string, string> = {
  "ark servers": "#FDBA74",
  "ark ascended": "#FCA5A5",
  "ark-server": "#FCD34D",
  "t3 code": "#7DD3FC",
  "t3 server": "#7DD3FC",
  browser: "#67E8F9",
  "ai agents": "#F9A8D4",
  "mchyper-server": "#BEF264",
  "minecraft / java": "#BEF264",
  "rust / cargo": "#6EE7B7",
  "bun / node": "#93C5FD",
  "compute agent": "#93C5FD",
  python: "#5EEAD4",
  "python train": "#5EEAD4",
  discord: "#FDA4AF",
  "kache-engine": "#A7F3D0",
  defender: COLOR_SYSTEM,
  "windows os": COLOR_SYSTEM,
  "linux system": COLOR_SYSTEM,
};

function friendlyProcessGroup(row: HostProcessRow): string {
  const g = row.group || row.name;
  const cmd = (row.sampleCmd || "").toLowerCase();
  if (g === "GameThread" && cmd.includes("arkascended")) return "ARK Ascended";
  if (g === "MainThread" && (cmd.includes("compute-worker") || cmd.includes("compute-daemon"))) return "Compute Agent";
  if (g === "t3" && cmd.includes("t3 serve")) return "T3 Server";
  return g;
}

const FIXED_OWNED_SKELETON: ComputePlace[] = [
  { id: "fleet:dev-box-68e543", label: "Contabo", kind: "fleet", online: true, status: "ready", cpuCoresTotal: 12, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 47, ramInUseGb: 0 },
  { id: "vps", label: "dev-box", kind: "vps", online: true, status: "ready", cpuCoresTotal: 8, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 62.5, ramInUseGb: 0 },
  { id: "pc", label: "Jon's PC", kind: "pc", online: true, status: "ready", cpuCoresTotal: 24, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 64, ramInUseGb: 0, gpuName: "NVIDIA GeForce RTX 3070", gpuUtilPct: 0, vramTotalGb: 8, vramInUseGb: 0 },
];

const FIXED_CLOUD_SKELETON: ComputePlace[] = [
  { id: "boat", label: "Boat.dev", kind: "boat", online: true, status: "ready", cpuCoresTotal: 0, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 0, ramInUseGb: 0 },
  { id: "colab", label: "Google Colab", kind: "colab", online: true, status: "ready", cpuCoresTotal: 0, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 0, ramInUseGb: 0 },
  { id: "gcp", label: "GCP Spot", kind: "gcp", online: true, status: "ready", cpuCoresTotal: 0, cpuCoresInUse: 0, cpuPct: 0, ramTotalGb: 0, ramInUseGb: 0 },
];

const FIXED_GANTT_LANES = ["Contabo", "dev-box", "Jon's PC", "Colab", "Boat"] as const;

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
  if (PROCESS_PASTELS[key]) return PROCESS_PASTELS[key]!;
  if (key === "host" || key === "os" || key === "t3-sandbox" || key === "pc-sandbox") {
    return COLOR_HOST;
  }
  if (key === "cap" || key === "reserved") return COLOR_CAP;
  if (key === "gpu") return COLOR_GPU;
  if (key === "vram") return COLOR_VRAM;
  if (key === "colab") return "#5EEAD4";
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
  const bill = (c.billingSummary || "").trim();
  if (bill && !/^0(\.0+)?\s/.test(bill) && !/^ready$/i.test(bill)) return bill;
  if (exp && exp.remaining > 0) {
    return exp.unit === "USD" ? `$${exp.remaining.toFixed(2)}` : `${Math.round(exp.remaining).toLocaleString()} ${exp.unit}`;
  }
  if (activeCount > 0) return `${activeCount} running`;
  return c.id === "boat" ? "Paid plan" : c.id === "colab" ? "GPU ready" : "Ready";
}

/** Smooth monotone cubic-bezier SVG path so trend lines glide cleanly without sawtooth kinks. */
function buildSmoothPath(coords: Array<[number, number]>): string {
  if (coords.length === 0) return "";
  if (coords.length === 1) return `M${coords[0]![0].toFixed(1)} ${coords[0]![1].toFixed(1)}`;
  let d = `M${coords[0]![0].toFixed(1)} ${coords[0]![1].toFixed(1)}`;
  for (let i = 1; i < coords.length; i++) {
    const [x0, y0] = coords[i - 1]!;
    const [x1, y1] = coords[i]!;
    const cx = ((x0 + x1) / 2).toFixed(1);
    d += ` C${cx} ${y0.toFixed(1)} ${cx} ${y1.toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return d;
}

const FLUID_TRANSITION = "transform 680ms cubic-bezier(0.22, 1, 0.36, 1), background-color 480ms ease, opacity 350ms ease";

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
        const coords: Array<[number, number]> = s.points.map((pt, i) => [xOf(i, s.points.length), yOf(pt.value)]);
        const path = buildSmoothPath(coords);
        const area = `${path} L${coords[coords.length - 1]![0].toFixed(1)} ${(padT + plotH).toFixed(1)} L${padL} ${(padT + plotH).toFixed(1)} Z`;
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
  const coords: Array<[number, number]> = pts.map((v, i) => [padL + (i / (pts.length - 1)) * plotW, yOf(v)]);
  const d = buildSmoothPath(coords);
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
  const [procScope, setProcScope] = useState<ProcScope>("procs");
  const [procSort, setProcSort] = useState<ProcSortKey>("cpu");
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
  const inFlightRef = useRef(false);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToast(null), 2400);
  }, []);

  const fetchPool = useCallback(async (force = false) => {
    if (inFlightRef.current && !force) return;
    inFlightRef.current = true;
    try {
      const res = await hubGet<ComputePoolResponse>(`/api/compute/pool${force ? "?refresh=1" : ""}`, { force });
      setPool(res);
      setError(null);
      setNowMs(Date.now());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach local hub on 127.0.0.1:3775");
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void fetchPool(false);
  }, [fetchPool]);

  // Smooth 750ms live cadence (fluid updates without network pileup)
  useEffect(() => {
    if (paused) return;
    const id = window.setInterval(() => {
      void fetchPool(false);
    }, 750);
    return () => window.clearInterval(id);
  }, [paused, fetchPool]);

  // Always return a stable 3-host list even before first fetch -> 0 initial layout shift
  const ownedPlaces = useMemo(() => {
    const live = (pool?.places ?? []).filter(isOwnedPlace);
    if (live.length === 0) return FIXED_OWNED_SKELETON;
    const rank = (p: ComputePlace) =>
      p.label.toLowerCase().includes("contabo") ? 0 : p.label.toLowerCase().includes("dev-box") ? 1 : 2;
    return [...live].sort((a, b) => rank(a) - rank(b));
  }, [pool]);

  const cloudPlaces = useMemo(() => {
    const live = (pool?.places ?? []).filter((p) => !isOwnedPlace(p));
    return live.length > 0 ? live : FIXED_CLOUD_SKELETON;
  }, [pool]);

  const visibleOwned = useMemo(
    () => (selectedHost === "all" || selectedHost === "colab" ? ownedPlaces : ownedPlaces.filter((p) => p.id === selectedHost)),
    [ownedPlaces, selectedHost],
  );

  const runningJobs = pool?.runningJobs ?? [];
  const poolRunning = useMemo(() => runningJobs.filter(isPoolJobRow), [runningJobs]);
  const colabSessions = useMemo(() => pool?.colabSessions ?? [], [pool?.colabSessions]);
  const colabBusyCount = useMemo(() => colabSessions.filter((s) => s.busy).length, [colabSessions]);

  // Normalized per-host processes (clean display labels, merged if same label on same host)
  const hostProcesses = useMemo<HostProcessRow[]>(() => {
    const raw = pool?.hostProcesses ?? [];
    const merged = new Map<string, HostProcessRow>();
    for (const row of raw) {
      const group = friendlyProcessGroup(row);
      const key = `${row.hostId}::${group}`;
      const existing = merged.get(key);
      if (existing) {
        existing.cpuPct = Math.min(100, Math.round((existing.cpuPct + row.cpuPct) * 10) / 10);
        existing.cores = Math.round((existing.cores + row.cores) * 100) / 100;
        existing.ramGb = Math.round((existing.ramGb + row.ramGb) * 100) / 100;
        existing.count += row.count;
      } else {
        merged.set(key, { ...row, name: group, group });
      }
    }
    return [...merged.values()];
  }, [pool?.hostProcesses]);

  const hostProcsByHost = useMemo(() => {
    const map = new Map<string, HostProcessRow[]>();
    for (const p of hostProcesses) {
      const list = map.get(p.hostId) ?? [];
      list.push(p);
      map.set(p.hostId, list);
    }
    return map;
  }, [hostProcesses]);

  const sortedHostProcesses = useMemo(() => {
    return hostProcesses
      .filter((p) => {
        if (selectedHost !== "all" && selectedHost !== "colab" && p.hostId !== selectedHost) return false;
        if (selectedHost === "colab") return false;
        if (activeProject !== "all" && p.group.toLowerCase() !== activeProject.toLowerCase()) return false;
        return true;
      })
      .sort((a, b) => (procSort === "cpu" ? b.cores - a.cores || b.ramGb - a.ramGb : b.ramGb - a.ramGb || b.cores - a.cores));
  }, [hostProcesses, selectedHost, activeProject, procSort]);

  const totals = useMemo(() => {
    const totalCores = ownedPlaces.reduce((s, p) => s + (p.cpuCoresTotal || 0), 0);
    const busyCores = ownedPlaces.reduce((s, p) => s + ((p.cpuPct || 0) / 100) * (p.cpuCoresTotal || 0), 0);
    const cpuPct = totalCores > 0 ? Math.round((busyCores / totalCores) * 100) : 0;

    const totalRam = ownedPlaces.reduce((s, p) => s + (p.ramTotalGb || 0), 0);
    const usedRam = ownedPlaces.reduce((s, p) => s + effectiveRamUsedGb(p).used, 0);
    const ramPct = totalRam > 0 ? Math.round((usedRam / totalRam) * 100) : 0;

    const gpuHost = ownedPlaces.find((p) => p.gpuName) ?? FIXED_OWNED_SKELETON[2]!;
    const gpuPct = gpuHost.gpuUtilPct ?? 0;
    const gpuTemp = gpuHost.gpuTempC ?? null;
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
    // Add top real processes across hosts so Jon can cross-highlight what's eating CPU & RAM
    const procScore = new Map<string, number>();
    for (const p of hostProcesses) {
      if (p.kind === "system") continue;
      procScore.set(p.group, (procScore.get(p.group) ?? 0) + p.cores * 5 + p.ramGb);
    }
    const topProcs = [...procScore.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([name]) => name);
    for (const tp of topProcs) names.add(tp);
    return ["all", ...names];
  }, [poolRunning, hostProcesses]);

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

  // Fixed 5 Gantt lanes -> NEVER pops lanes in/out across live updates (0 vertical CLS!)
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
      if ((procScope === "pool" || procScope === "procs") && !isPoolJobRow(j)) continue;
      const host = normHostName(j.placeLabel || j.place || j.nodeId);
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
      if ((procScope === "pool" || procScope === "procs") && (ev.repo === "pc-sandbox" || ev.repo === "t3-sandbox")) continue;
      const endMs = Date.parse(ev.ts);
      if (!Number.isFinite(endMs) || endMs < startWindow) continue;
      const dur = Math.max(1500, ev.durationMs ?? 2000);
      const host = normHostName(ev.nodeLabel || ev.nodeId);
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

    const map = new Map<string, Bar[]>();
    for (const b of bars) {
      const list = map.get(b.host) ?? [];
      list.push(b);
      map.set(b.host, list);
    }

    const selectedLabel =
      selectedHost === "all"
        ? null
        : selectedHost === "colab"
          ? "Colab"
          : ownedPlaces.find((p) => p.id === selectedHost)?.label ?? null;
    const lanes = FIXED_GANTT_LANES.map((name) => ({
      name,
      dimmed: selectedLabel != null && name !== selectedLabel,
      bars: (map.get(name) ?? []).slice(0, 14),
    }));

    return { lanes, startWindow, windowMs };
  }, [runningJobs, pool?.recentEvents, ganttMin, nowMs, procScope, selectedHost, ownedPlaces]);

  const tableRows = useMemo<UnifiedRow[]>(() => {
    const toRow = (j: ComputeJob): UnifiedRow => {
      const project = deriveProjectLabel(j.repo, j.displayCmd || j.cmd);
      const elapsed = j.startedAt ? Math.max(0, nowMs - Date.parse(j.startedAt)) : 0;
      const cpuStr =
        j.liveCpuPct != null && j.liveCpuPct > 0
          ? `${(j.liveCpuPct / 100).toFixed(1)}c`
          : j.cores
            ? `${j.cores}c`
            : "";
      const memStr = j.ramGb ? `${fmtGb(j.ramGb)}G` : j.procMemoryMb ? `${j.procMemoryMb}M` : "";
      return {
        id: j.id,
        project,
        cmd: j.displayCmd || j.cmd,
        fullCmd: j.decodedCmd || j.cmd,
        lastLine: j.lastLine,
        host: normHostName(j.placeLabel || j.place || j.nodeId),
        alloc: cpuStr && memStr ? `${cpuStr} · ${memStr}` : cpuStr || memStr || "—",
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
        : (procScope === "pool" || procScope === "procs" ? poolRunning : runningJobs).map(toRow);

    return base.filter((row) => {
      if (selectedHost === "colab") {
        if (row.host !== "Colab") return false;
      } else if (selectedHost !== "all") {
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

  const displayedRows = showAllProcs ? tableRows : tableRows.slice(0, 6);
  const displayedProcs = showAllProcs ? sortedHostProcesses : sortedHostProcesses.slice(0, 8);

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

  // Fluid GPU-composited per-thread CPU pastel cells colored by real pool jobs + top host processes
  const renderCpuCells = (p: ComputePlace) => {
    const count = Math.max(1, p.coreUtilPct?.length || p.cpuCoresTotal || 8);
    const guard = guardHosts[hostKeyForGuard(p)];
    const capPct = guard?.cpuCapPct ?? (p.kind === "pc" ? 35 : 70);
    const hostJobs = poolRunning.filter((j) => normHostName(j.placeLabel || j.place || j.nodeId) === p.label);
    const hostProcs = [...(hostProcsByHost.get(p.id) ?? [])]
      .filter((r) => r.cores >= 0.02)
      .sort((a, b) => b.cores - a.cores);

    const poolAssignments: Array<{ project: string; color: string; job: ComputeJob }> = [];
    for (const j of hostJobs) {
      const c = Math.max(1, Math.round(j.cores || 1));
      const project = deriveProjectLabel(j.repo, j.displayCmd || j.cmd);
      for (let k = 0; k < c; k++) poolAssignments.push({ project, color: pastelForProject(project), job: j });
    }

    // Build proportional per-thread process assignments for busy non-pool cores
    const busyNonPoolIdxs: number[] = [];
    for (let i = 0; i < count; i++) {
      if (poolAssignments[i]) continue;
      const u = Math.max(0, Math.min(100, p.coreUtilPct?.[i] ?? (i < Math.round((p.cpuPct / 100) * count) ? p.cpuPct : 0)));
      if (u >= 4) busyNonPoolIdxs.push(i);
    }

    const procByIdx = new Map<number, HostProcessRow>();
    if (hostProcs.length > 0 && busyNonPoolIdxs.length > 0) {
      const totalProcCores = hostProcs.reduce((s, r) => s + r.cores, 0) || 1;
      let cursor = 0;
      for (let pi = 0; pi < hostProcs.length && cursor < busyNonPoolIdxs.length; pi++) {
        const proc = hostProcs[pi]!;
        const share = Math.max(1, Math.round((proc.cores / totalProcCores) * busyNonPoolIdxs.length));
        for (let k = 0; k < share && cursor < busyNonPoolIdxs.length; k++) {
          procByIdx.set(busyNonPoolIdxs[cursor++]!, proc);
        }
      }
    }

    const capSlots = p.kind === "pc" ? Math.round(((100 - capPct) / 100) * count * 0.25) : 0;
    const cols = count >= 20 ? 12 : count >= 12 ? 12 : 8;
    const topLegend = hostProcs.slice(0, 3);

    return (
      <div className="flex flex-col gap-1.5">
        <div className="grid gap-[3px]" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {Array.from({ length: count }, (_, idx) => {
            const util = Math.max(0, Math.min(100, p.coreUtilPct?.[idx] ?? (idx < Math.round((p.cpuPct / 100) * count) ? p.cpuPct : 0)));
            const poolSlot = poolAssignments[idx];
            const procSlot = procByIdx.get(idx);
            let proj = "free";
            let fillBg = COLOR_HOST;
            let fillScale = 0;
            let label = `${p.label} · T${idx + 1}/${count} · ${util}%`;
            let cmdPreview: string | undefined;

            if (poolSlot) {
              proj = poolSlot.project.toLowerCase();
              fillBg = poolSlot.color;
              fillScale = Math.max(0.35, util / 100);
              cmdPreview = poolSlot.job.decodedCmd;
              label = `${p.label} · Core ${idx + 1} · ${poolSlot.project} (${poolSlot.job.displayCmd || poolSlot.job.cmd}) · ${Math.max(util, 55)}%`;
            } else if (procSlot) {
              proj = procSlot.group.toLowerCase();
              fillBg = pastelForProject(procSlot.group);
              fillScale = Math.max(0.22, util / 100);
              cmdPreview = procSlot.sampleCmd;
              label = `${p.label} · T${idx + 1} · ${procSlot.group} (${procSlot.cores.toFixed(2)}c · ${procSlot.cpuPct}% · ${fmtGb(procSlot.ramGb)}G)${p.cpuTempC ? ` · ${p.cpuTempC}°C` : ""}`;
            } else if (util >= 4) {
              proj = "host";
              fillBg = COLOR_SYSTEM;
              fillScale = Math.max(0.18, util / 100);
              label = `${p.label} · T${idx + 1} · Host/OS · ${util}%${p.cpuTempC ? ` · ${p.cpuTempC}°C` : ""}`;
            } else if (p.kind === "pc" && idx >= count - capSlots) {
              proj = "cap";
              fillBg = COLOR_CAP;
              fillScale = 1;
              label = `${p.label} · T${idx + 1} · Guard cap reserve (${capPct}% max)`;
            }

            const dimmed = activeProject !== "all" && proj !== activeProject.toLowerCase();
            return (
              <button
                key={idx}
                type="button"
                aria-label={label}
                onMouseEnter={() => setInspector({ title: `${p.label} T${idx + 1}`, meta: label, job: poolSlot?.job, command: cmdPreview })}
                onClick={() => setPinnedInspector({ title: `${p.label} T${idx + 1}`, meta: label, job: poolSlot?.job, command: cmdPreview })}
                className="relative h-[16px] overflow-hidden rounded-[3px] bg-muted/75 hover:ring-1 hover:ring-foreground"
                style={{ opacity: dimmed ? 0.16 : 1, transition: "opacity 300ms ease" }}
              >
                <span
                  className="pointer-events-none absolute inset-0 origin-bottom rounded-[3px]"
                  style={{
                    background: fillBg,
                    transform: `scaleY(${fillScale.toFixed(3)})`,
                    transition: FLUID_TRANSITION,
                  }}
                />
              </button>
            );
          })}
        </div>
        <div className="flex h-[16px] items-center gap-2 overflow-hidden whitespace-nowrap font-mono text-[10px] tabular-nums text-muted-foreground">
          {topLegend.length > 0 ? (
            topLegend.map((r) => {
              const active = activeProject.toLowerCase() === r.group.toLowerCase();
              return (
                <button
                  key={r.group}
                  type="button"
                  onClick={() => setActiveProject(active ? "all" : r.group)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-0.5 transition-colors hover:text-foreground ${
                    active ? "font-semibold text-foreground underline" : ""
                  }`}
                >
                  <span className="size-1.5 rounded-[2px]" style={{ background: pastelForProject(r.group) }} />
                  <span className="max-w-[82px] truncate">{r.group}</span>
                  <span>{r.cpuPct >= 1 ? `${Math.round(r.cpuPct)}%` : `${r.cpuPct}%`}</span>
                </button>
              );
            })
          ) : (
            <span className="opacity-60">Idle</span>
          )}
        </div>
      </div>
    );
  };

  // Fluid RAM pastel block grid colored proportionally by real top host processes (32 cells per host)
  const renderRamCells = (p: ComputePlace) => {
    const total = Math.max(1, p.ramTotalGb || 1);
    const cells = 32;
    const gbPerCell = total / cells;
    const ram = effectiveRamUsedGb(p);
    const guard = guardHosts[hostKeyForGuard(p)];
    const capPct = guard?.ramCapPct ?? (p.kind === "pc" ? 60 : 75);
    const usedExact = Math.min(cells, (ram.pool + ram.host) / gbPerCell);
    const capCellIdx = Math.min(cells - 1, Math.round((capPct / 100) * cells));

    const hostProcs = [...(hostProcsByHost.get(p.id) ?? [])]
      .filter((r) => r.ramGb >= 0.08)
      .sort((a, b) => b.ramGb - a.ramGb);

    // Map each cell index to the process occupying that GB slice
    const cellOwner: Array<HostProcessRow | null> = [];
    let accGb = 0;
    let pIdx = 0;
    let procAccGb = hostProcs[0]?.ramGb ?? 0;
    for (let i = 0; i < cells; i++) {
      const cellMidGb = (i + 0.5) * gbPerCell;
      while (pIdx < hostProcs.length && cellMidGb > procAccGb) {
        pIdx++;
        if (pIdx < hostProcs.length) procAccGb += hostProcs[pIdx]!.ramGb;
      }
      if (pIdx < hostProcs.length && cellMidGb <= usedExact * gbPerCell) {
        cellOwner.push(hostProcs[pIdx]!);
      } else {
        cellOwner.push(null);
      }
      accGb += gbPerCell;
    }
    void accGb;

    const topLegend = hostProcs.slice(0, 3);

    return (
      <div className="flex flex-col gap-1.5">
        <div className="grid grid-cols-16 gap-[2.5px]">
          {Array.from({ length: cells }, (_, idx) => {
            let proj = "free";
            let fillBg = COLOR_SYSTEM;
            let fillScale = 0;
            let detail = `${p.label} · RAM ${fmtGb((idx + 1) * gbPerCell)}/${fmtGb(total)} GB · Free`;
            let cmdPreview: string | undefined;

            const owner = cellOwner[idx];
            if (owner && idx < usedExact) {
              proj = owner.group.toLowerCase();
              fillBg = pastelForProject(owner.group);
              fillScale = Math.min(1, Math.max(0.25, usedExact - idx));
              cmdPreview = owner.sampleCmd;
              detail = `${p.label} · RAM · ${owner.group} · ${fmtGb(owner.ramGb)} GB${owner.count > 1 ? ` (${owner.count} procs)` : ""}`;
            } else if (idx < usedExact) {
              proj = "host";
              fillBg = COLOR_SYSTEM;
              fillScale = Math.min(1, Math.max(0.25, usedExact - idx));
              detail = `${p.label} · RAM ${fmtGb(gbPerCell)} GB · OS / Page Cache`;
            } else if (idx === capCellIdx) {
              proj = "cap";
              fillBg = COLOR_CAP;
              fillScale = 1;
              detail = `${p.label} · Guard RAM cap (${capPct}%)`;
            }

            const dimmed = activeProject !== "all" && proj !== activeProject.toLowerCase();
            return (
              <button
                key={idx}
                type="button"
                aria-label={detail}
                onMouseEnter={() => setInspector({ title: `${p.label} RAM`, meta: detail, command: cmdPreview })}
                onClick={() => setPinnedInspector({ title: `${p.label} RAM`, meta: detail, command: cmdPreview })}
                className="relative h-[12px] overflow-hidden rounded-[2.5px] bg-muted/75 hover:ring-1 hover:ring-foreground"
                style={{ opacity: dimmed ? 0.16 : 1, transition: "opacity 300ms ease" }}
              >
                <span
                  className="pointer-events-none absolute inset-0 origin-left rounded-[2.5px]"
                  style={{
                    background: fillBg,
                    transform: `scaleX(${fillScale.toFixed(3)})`,
                    transition: FLUID_TRANSITION,
                  }}
                />
              </button>
            );
          })}
        </div>
        <div className="flex h-[16px] items-center gap-2 overflow-hidden whitespace-nowrap font-mono text-[10px] tabular-nums text-muted-foreground">
          {topLegend.length > 0 ? (
            topLegend.map((r) => {
              const active = activeProject.toLowerCase() === r.group.toLowerCase();
              return (
                <button
                  key={r.group}
                  type="button"
                  onClick={() => setActiveProject(active ? "all" : r.group)}
                  className={`inline-flex shrink-0 items-center gap-1 rounded px-0.5 transition-colors hover:text-foreground ${
                    active ? "font-semibold text-foreground underline" : ""
                  }`}
                >
                  <span className="size-1.5 rounded-[2px]" style={{ background: pastelForProject(r.group) }} />
                  <span className="max-w-[82px] truncate">{r.group}</span>
                  <span>{fmtGb(r.ramGb)}G</span>
                </button>
              );
            })
          ) : (
            <span className="opacity-60">OS / Cache</span>
          )}
        </div>
      </div>
    );
  };

  // Fluid GPU 2-row SM Compute (16) + VRAM (16) pastel matrix with fractional frontier fill
  const renderGpuRows = (gpuHost: ComputePlace) => {
    const vramTotal = gpuHost.vramTotalGb || 8;
    const vramUsed = gpuHost.vramInUseGb || 0;
    const util = gpuHost.gpuUtilPct || 0;
    const computeExact = (util / 100) * 16;
    const vramExact = (vramUsed / vramTotal) * 16;

    return (
      <div className="flex flex-col gap-2">
        <div className="grid grid-cols-[84px_1fr] items-center gap-2">
          <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
            SM <span className="inline-block w-[3ch] text-right text-foreground">{util}%</span>
          </span>
          <div className="grid grid-cols-16 gap-[3px]">
            {Array.from({ length: 16 }, (_, idx) => {
              const fill = Math.max(0, Math.min(1, computeExact - idx));
              const dimmed = activeProject !== "all" && (fill > 0 ? "gpu" : "free") !== activeProject.toLowerCase();
              const detail = `${gpuHost.gpuName} · SM ${idx + 1}/16 · ${util}%${gpuHost.gpuTempC ? ` · ${gpuHost.gpuTempC}°C` : ""}`;
              return (
                <button
                  key={idx}
                  type="button"
                  aria-label={detail}
                  onMouseEnter={() => setInspector({ title: "RTX 3070 SM", meta: detail })}
                  onClick={() => setPinnedInspector({ title: "RTX 3070 SM", meta: detail })}
                  className="relative h-[14px] overflow-hidden rounded-[2.5px] bg-muted/75 hover:ring-1 hover:ring-foreground"
                  style={{ opacity: dimmed ? 0.16 : 1, transition: "opacity 300ms ease" }}
                >
                  <span
                    className="pointer-events-none absolute inset-0 origin-left rounded-[2.5px]"
                    style={{ background: COLOR_GPU, transform: `scaleX(${fill.toFixed(3)})`, transition: FLUID_TRANSITION }}
                  />
                </button>
              );
            })}
          </div>
        </div>
        <div className="grid grid-cols-[84px_1fr] items-center gap-2">
          <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
            VRAM <span className="text-foreground">{fmtGb(vramUsed)}</span>/{vramTotal}G
          </span>
          <div className="grid grid-cols-16 gap-[3px]">
            {Array.from({ length: 16 }, (_, idx) => {
              const fill = Math.max(0, Math.min(1, vramExact - idx));
              const dimmed = activeProject !== "all" && (fill > 0 ? "vram" : "free") !== activeProject.toLowerCase();
              const detail = `${gpuHost.gpuName} · VRAM ${(idx + 1) * 0.5}/${vramTotal} GB`;
              return (
                <button
                  key={idx}
                  type="button"
                  aria-label={detail}
                  onMouseEnter={() => setInspector({ title: "RTX 3070 VRAM", meta: detail })}
                  onClick={() => setPinnedInspector({ title: "RTX 3070 VRAM", meta: detail })}
                  className="relative h-[14px] overflow-hidden rounded-[2.5px] bg-muted/75 hover:ring-1 hover:ring-foreground"
                  style={{ opacity: dimmed ? 0.16 : 1, transition: "opacity 300ms ease" }}
                >
                  <span
                    className="pointer-events-none absolute inset-0 origin-left rounded-[2.5px]"
                    style={{ background: COLOR_VRAM, transform: `scaleX(${fill.toFixed(3)})`, transition: FLUID_TRANSITION }}
                  />
                </button>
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
        <div className="flex items-center gap-2 whitespace-nowrap font-mono text-[11.5px] tabular-nums text-muted-foreground">
          <span className="font-semibold text-foreground">
            <span className="inline-block w-[3ch] text-right">{totals.cpuPct}</span>% CPU
          </span>
          <span>·</span>
          <span className="font-semibold text-foreground">
            <span className="inline-block w-[4ch] text-right">{fmtGb(totals.usedRam)}</span>/{fmtGb(totals.totalRam)}G RAM
          </span>
          <span>·</span>
          <span className="font-semibold text-foreground">
            3070 <span className="inline-block w-[3ch] text-right">{totals.gpuPct}</span>%
            <span className="inline-block w-[5ch] text-right">{totals.gpuTemp != null ? `${totals.gpuTemp}°C` : "—"}</span>
          </span>
          <span>·</span>
          <span className="font-semibold text-foreground">
            Colab{" "}
            <span className="inline-block w-[3ch] text-right">
              {colabBusyCount > 0 ? `${colabBusyCount}/${colabSessions.length}` : colabSessions.length}
            </span>
          </span>
          <span>·</span>
          <span className="inline-block w-[7ch]">
            {poolRunning.length} run{poolRunning.length === 1 ? "" : "s"}
          </span>
        </div>
      }
      headerRight={
        <>
          <HubButton onClick={() => setPaused((p) => !p)}>
            {paused ? <PlayIcon className="mr-1 inline size-3" /> : <PauseIcon className="mr-1 inline size-3" />}
            <span className="inline-block w-[5ch] text-left">{paused ? "Play" : "750ms"}</span>
          </HubButton>
          <HubButton onClick={() => void fetchPool(true)}>
            <RefreshCwIcon className="mr-1 inline size-3" />
            Refresh
          </HubButton>
        </>
      }
      statusLeft={
        <div className="flex h-[20px] min-w-0 items-center gap-2 overflow-hidden whitespace-nowrap font-mono text-[11px]">
          {activeInfo ? (
            <>
              <span className="shrink-0 font-semibold text-foreground">{activeInfo.title}</span>
              <span className="truncate text-muted-foreground">{activeInfo.meta}</span>
              {activeInfo.command ? (
                <button
                  type="button"
                  onClick={() => void copyCommand(activeInfo.command!)}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-background px-1.5 py-0 text-[10px] font-semibold text-foreground hover:bg-muted"
                >
                  {copiedCmd ? <CheckIcon className="size-2.5" /> : <CopyIcon className="size-2.5" />}
                  {copiedCmd ? "Copied" : "Copy"}
                </button>
              ) : null}
              {pinnedInspector ? (
                <button
                  type="button"
                  onClick={() => setPinnedInspector(null)}
                  className="shrink-0 rounded border border-border px-1.5 py-0 text-[10px] font-medium text-foreground hover:bg-muted"
                >
                  Unpin
                </button>
              ) : null}
            </>
          ) : (
            <span>
              {ownedPlaces.length} owned · {cloudPlaces.length} cloud · {poolRunning.length} active
            </span>
          )}
        </div>
      }
      statusRight={
        <div className="flex h-[20px] items-center gap-2 whitespace-nowrap tabular-nums">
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

      {/* ── Fixed-Height Single-Row Host Usage & Temps Strip + Project Filter (0px wrap shift) ── */}
      <div
        className="flex h-[44px] flex-nowrap items-center justify-between gap-2 overflow-x-auto rounded-xl border border-border/80 bg-card px-3"
        style={{ contain: "layout style" }}
      >
        <div className="flex shrink-0 flex-nowrap items-center gap-1.5" role="group" aria-label="Host filter">
          <button
            type="button"
            onClick={() => setSelectedHost("all")}
            aria-pressed={selectedHost === "all"}
            className={`shrink-0 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11.5px] font-semibold transition-colors ${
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
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "border-foreground bg-foreground text-background"
                    : "border-border bg-background text-foreground hover:bg-muted"
                }`}
              >
                <span className="font-semibold">{p.label}</span>
                <span className="inline-block w-[4ch] text-right font-mono text-[11px] tabular-nums opacity-85">
                  {p.cpuPct}%
                </span>
                {temp != null ? (
                  <span className="inline-flex items-center gap-0.5 font-mono text-[11px] tabular-nums opacity-85">
                    <ThermometerIcon className="size-3" />
                    <span className="inline-block w-[3.5ch] text-right">{temp}°C</span>
                    {tempKind}
                  </span>
                ) : null}
                {isOff ? (
                  <span className="rounded bg-[#FEF08A] px-1 py-0.5 text-[9.5px] font-bold text-[#713F12]">OFF</span>
                ) : null}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => {
              const next = selectedHost === "colab" ? "all" : "colab";
              setSelectedHost(next);
              if (next === "colab") setProcScope("pool");
            }}
            aria-pressed={selectedHost === "colab"}
            className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-dashed px-2.5 py-1 text-[11.5px] font-medium transition-colors ${
              selectedHost === "colab"
                ? "border-foreground bg-foreground text-background"
                : "border-border bg-background text-foreground hover:bg-muted"
            }`}
          >
            <span className="size-2 rounded-[2px]" style={{ background: "#5EEAD4" }} />
            <span className="font-semibold">Colab</span>
            <span className="font-mono text-[11px] tabular-nums opacity-85">
              {colabBusyCount > 0 ? `${colabBusyCount}/${colabSessions.length} busy` : `${colabSessions.length} warm`}
            </span>
          </button>
        </div>

        <div className="flex shrink-0 flex-nowrap items-center gap-1" role="group" aria-label="Highlight project">
          {projectList.map((proj) => {
            const active = activeProject === proj;
            return (
              <button
                key={proj}
                type="button"
                onClick={() => setActiveProject(active && proj !== "all" ? "all" : proj)}
                aria-pressed={active}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-0.5 text-[11px] font-semibold transition-colors ${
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

      {/* ── Main Task Manager Pro Split (locked containment & min-h) ── */}
      <div className="grid min-h-[700px] grid-cols-1 gap-3.5 lg:grid-cols-[196px_minmax(0,1fr)]">
        {/* Left Resource Rail */}
        <aside className="grid grid-cols-3 gap-2 lg:flex lg:flex-col" style={{ contain: "layout style" }}>
          <button
            type="button"
            onClick={() => setFocus("all")}
            aria-pressed={focus === "all"}
            className={`col-span-3 flex h-[38px] items-center justify-between rounded-xl border px-3 text-left transition-colors lg:col-span-1 ${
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
                temp: totals.maxCpuTemp != null ? `${totals.maxCpuTemp}°C` : "—",
                pts: railHistory.cpuPts,
                color: "#7DD3FC",
                cap: 70,
              },
              {
                id: "gpu" as FocusZone,
                title: "GPU & Colab",
                stat: `${totals.gpuPct}%`,
                sub: `${fmtGb(totals.gpuHost.vramInUseGb)}/${totals.gpuHost.vramTotalGb ?? 8}G · ${colabSessions.length} Colab`,
                temp: totals.gpuTemp != null ? `${totals.gpuTemp}°C` : "—",
                pts: railHistory.gpuPts,
                color: "#67E8F9",
                cap: 80,
              },
              {
                id: "ram" as FocusZone,
                title: "RAM",
                stat: `${totals.ramPct}%`,
                sub: `${fmtGb(totals.usedRam)}/${fmtGb(totals.totalRam)}G`,
                temp: "",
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
                className={`flex h-[94px] flex-col justify-between rounded-xl border p-2.5 text-left transition-colors ${
                  active
                    ? "border-foreground bg-card shadow-[inset_3px_0_0_#d9480f]"
                    : "border-border/80 bg-card/70 hover:border-foreground/40"
                }`}
              >
                <div className="flex items-baseline justify-between gap-1">
                  <span className="text-[12px] font-semibold text-foreground">{item.title}</span>
                  <span className="inline-block w-[4ch] text-right font-mono text-[13px] font-bold tabular-nums text-foreground">
                    {item.stat}
                  </span>
                </div>
                <div className="flex items-center justify-between font-mono text-[10px] tabular-nums text-muted-foreground">
                  <span className="truncate">{item.sub}</span>
                  <span className="shrink-0">{item.temp}</span>
                </div>
                <MiniRailSpark values={item.pts} color={item.color} capPct={item.cap} />
              </button>
            );
          })}

          <button
            type="button"
            onClick={() => setFocus(focus === "cloud" ? "all" : "cloud")}
            aria-pressed={focus === "cloud"}
            className={`col-span-3 flex h-[106px] flex-col justify-between rounded-xl border border-dashed p-2.5 text-left transition-colors lg:col-span-1 ${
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
            <section className="rounded-xl border border-border/85 bg-card p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2 flex h-[22px] items-center justify-between gap-2 whitespace-nowrap">
                <div className="flex items-center gap-3 overflow-hidden">
                  <h2 className="text-[13.5px] font-semibold text-foreground">
                    {focus === "cpu" ? "CPU Utilization" : focus === "gpu" ? "GPU Utilization" : "RAM Utilization"}
                  </h2>
                  <div className="flex items-center gap-2.5 text-[11px]">
                    {(focus === "gpu" ? [totals.gpuHost] : visibleOwned).map((p, i) => (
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
                  className="shrink-0 text-[11px] font-semibold text-muted-foreground hover:text-foreground"
                >
                  All resources →
                </button>
              </div>
              <LabeledTrendChart
                height={154}
                capPct={focus === "cpu" ? 70 : focus === "ram" ? 75 : 80}
                capLabel={focus === "cpu" ? "guard 70%" : focus === "ram" ? "guard 75%" : "80%"}
                series={
                  focus === "gpu"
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

          {/* ── CPU Fluid Pastel Grid ── */}
          {(focus === "all" || focus === "cpu") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2.5 flex h-[20px] items-baseline justify-between gap-2 whitespace-nowrap">
                <h2 className="text-[13px] font-semibold text-foreground">CPU</h2>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span className="inline-block w-[4ch] text-right text-foreground">{totals.busyCores.toFixed(1)}</span> / {totals.totalCores} threads (<span className="inline-block w-[3ch] text-right">{totals.cpuPct}</span>%)
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {visibleOwned.map((p) => {
                  const guard = guardHosts[hostKeyForGuard(p)];
                  return (
                    <div key={p.id} className="flex min-w-0 flex-col gap-1.5">
                      <div className="flex h-[18px] items-baseline justify-between gap-1 whitespace-nowrap text-[11.5px]">
                        <span className="font-semibold text-foreground">{p.label}</span>
                        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                          <span className="inline-block w-[3ch] text-right text-foreground">{p.cpuPct}</span>% · {p.cpuCoresTotal}t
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

          {/* ── GPU & Colab Runtimes Fluid Pastel Grid ── */}
          {(focus === "all" || focus === "gpu") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2.5 flex h-[20px] items-baseline justify-between gap-2 whitespace-nowrap">
                <h2 className="truncate text-[13px] font-semibold text-foreground">
                  GPU &amp; Colab · {totals.gpuHost.gpuName || "RTX 3070"}
                </h2>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span className="inline-block w-[3ch] text-right text-foreground">{totals.gpuPct}</span>% · {fmtGb(totals.gpuHost.vramInUseGb)}/{totals.gpuHost.vramTotalGb ?? 8} GB VRAM
                  {totals.gpuTemp != null ? ` · ${totals.gpuTemp}°C` : ""}
                </span>
              </div>
              <div className="grid grid-cols-1 items-start gap-4 md:grid-cols-[minmax(0,1.35fr)_minmax(0,1.15fr)]">
                {renderGpuRows(totals.gpuHost)}
                <div className="flex min-h-[68px] flex-col gap-1.5 border-t border-border/70 pt-2.5 md:border-t-0 md:border-l md:pt-0 md:pl-3.5">
                  <div className="flex h-[18px] items-baseline justify-between gap-2 whitespace-nowrap text-[11.5px]">
                    <span className="font-semibold text-foreground">Google Colab Runtimes</span>
                    <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                      <span className="font-semibold text-foreground">
                        {pool?.cloudSummary?.colabCuRemaining != null
                          ? `${Math.round(pool.cloudSummary.colabCuRemaining).toLocaleString()} CU`
                          : "Ready"}
                      </span>
                      {pool?.cloudSummary?.colabBurnPerDay != null ? ` · ${pool.cloudSummary.colabBurnPerDay.toFixed(1)}/d` : ""}
                    </span>
                  </div>
                  {colabSessions.length === 0 ? (
                    <div className="flex h-[32px] items-center justify-between font-mono text-[10.5px] text-muted-foreground">
                      <span>No warm sessions</span>
                      <span>L4 · T4 · A100 on demand</span>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      {colabSessions.slice(0, 4).map((s) => {
                        const matchedJob = s.activeJobId ? runningJobs.find((j) => j.id === s.activeJobId) : undefined;
                        const meta = `${s.name} · ${s.tier} (${s.shape}) · ${s.busy ? s.activeJobCmd || "Running job" : "Warm standby"}${s.cuBurned ? ` · ${s.cuBurned}` : ""}${s.cuPerHour ? ` · ${s.cuPerHour} CU/h` : ""} · ${s.endpoint}`;
                        return (
                          <div
                            key={s.name}
                            onMouseEnter={() =>
                              setInspector({
                                title: `Colab · ${s.name}`,
                                meta,
                                command: matchedJob?.decodedCmd ?? s.activeJobCmd ?? undefined,
                                job: matchedJob,
                              })
                            }
                            onClick={() =>
                              setPinnedInspector({
                                title: `Colab · ${s.name}`,
                                meta,
                                command: matchedJob?.decodedCmd ?? s.activeJobCmd ?? undefined,
                                job: matchedJob,
                              })
                            }
                            className="flex h-[26px] cursor-pointer items-center justify-between gap-2 rounded-md bg-muted/45 px-2 text-[11px] hover:bg-muted/75"
                          >
                            <div className="flex min-w-0 items-center gap-1.5">
                              <div className="grid w-[38px] shrink-0 grid-cols-6 gap-[1.5px]" aria-hidden="true">
                                {Array.from({ length: 6 }, (_, i) => (
                                  <span
                                    key={i}
                                    className="h-[10px] rounded-[1.5px]"
                                    style={{
                                      background: s.busy ? "#7DD3FC" : i < 2 ? "#5EEAD4" : "var(--muted)",
                                      opacity: s.busy ? 1 : i < 2 ? 0.85 : 0.45,
                                      transition: FLUID_TRANSITION,
                                    }}
                                  />
                                ))}
                              </div>
                              <span className="shrink-0 rounded bg-background/80 px-1 py-0.5 font-mono text-[9.5px] font-bold text-foreground">
                                {s.tier}
                              </span>
                              <span className="truncate font-mono text-[10.5px] font-medium text-foreground">{s.name}</span>
                              {s.activeJobCmd ? (
                                <span className="truncate font-mono text-[10px] text-muted-foreground">{s.activeJobCmd}</span>
                              ) : null}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5 font-mono text-[10px] tabular-nums text-muted-foreground">
                              <span className={s.busy ? "font-semibold text-foreground" : ""}>
                                {s.busy ? s.cuBurned || "Running" : "Warm"}
                              </span>
                              {matchedJob?.stoppable ? (
                                <button
                                  type="button"
                                  disabled={stoppingId === matchedJob.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleStopJob(matchedJob);
                                  }}
                                  className="inline-flex items-center gap-0.5 rounded border border-border bg-background px-1 py-0 text-[9.5px] font-semibold text-foreground hover:border-destructive hover:text-destructive"
                                >
                                  <SquareIcon className="size-2" />
                                  Stop
                                </button>
                              ) : null}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* ── RAM & Disk Fluid Pastel Grid ── */}
          {(focus === "all" || focus === "ram") && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2.5 flex h-[20px] items-baseline justify-between gap-2 whitespace-nowrap">
                <h2 className="text-[13px] font-semibold text-foreground">RAM &amp; Disk</h2>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  <span className="inline-block w-[4ch] text-right text-foreground">{fmtGb(totals.usedRam)}</span> / {fmtGb(totals.totalRam)} GB (<span className="inline-block w-[3ch] text-right">{totals.ramPct}</span>%)
                </span>
              </div>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                {visibleOwned.map((p) => {
                  const ram = effectiveRamUsedGb(p);
                  return (
                    <div key={p.id} className="flex min-w-0 flex-col gap-1.5">
                      <div className="flex h-[18px] items-baseline justify-between gap-1 whitespace-nowrap text-[11.5px]">
                        <span className="font-semibold text-foreground">{p.label}</span>
                        <span className="font-mono text-[10.5px] tabular-nums text-muted-foreground">
                          <span className="inline-block w-[4ch] text-right text-foreground">{fmtGb(ram.used)}</span>/{fmtGb(p.ramTotalGb)}G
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

          {/* ── Processes & Runs: Fixed-Lane Live Gantt + Locked-Height Table ── */}
          {focus !== "cloud" && (
            <section className="rounded-xl border border-border/85 bg-card p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <h2 className="text-[13px] font-semibold text-foreground">Processes &amp; Runs</h2>
                  <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                    <span className="inline-block w-[2ch] text-right">
                      {procScope === "procs" ? sortedHostProcesses.length : tableRows.length}
                    </span>{" "}
                    shown · {pool?.queue?.summary?.queued ?? 0} queued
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
                      { value: "procs" as ProcScope, label: `Top Procs (${sortedHostProcesses.length})` },
                      { value: "pool" as ProcScope, label: `Pool (${poolRunning.length})` },
                      { value: "recent" as ProcScope, label: `Recent (${recentExitRows.length})` },
                      { value: "all" as ProcScope, label: `All (${runningJobs.length})` },
                    ]}
                  />
                  {procScope === "procs" ? (
                    <HubSegmented
                      value={procSort}
                      onChange={setProcSort}
                      options={[
                        { value: "cpu" as ProcSortKey, label: "By CPU" },
                        { value: "ram" as ProcSortKey, label: "By RAM" },
                      ]}
                    />
                  ) : null}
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

              {/* Fixed 5-Lane Gantt View (zero lane pop-in/out shifts, fluid horizontal gliding) */}
              {procView !== "table" && (
                <div className={procView === "split" ? "mb-3 border-b border-border/70 pb-3" : ""}>
                  <div className="mb-1 grid h-[16px] grid-cols-[78px_1fr] gap-2 font-mono text-[10px] tabular-nums text-muted-foreground">
                    <span>Host</span>
                    <div className="flex justify-between">
                      <span>{fmtShortClock(ganttLanes.startWindow)} (-{ganttMin}m)</span>
                      <span>{fmtShortClock(ganttLanes.startWindow + ganttLanes.windowMs / 2)}</span>
                      <span>now</span>
                    </div>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {ganttLanes.lanes.map((lane) => (
                      <div
                        key={lane.name}
                        className="grid h-[24px] grid-cols-[78px_1fr] items-center gap-2 transition-opacity duration-200"
                        style={{ opacity: lane.dimmed ? 0.25 : 1 }}
                      >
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
                            <span className="flex h-full items-center px-2 font-mono text-[10px] text-muted-foreground/60">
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
                                  className="absolute top-[2px] bottom-[2px] flex items-center justify-between overflow-hidden rounded-[4px] px-1.5 text-left text-[10px] font-semibold text-[#0F172A] hover:ring-1 hover:ring-foreground"
                                  style={{
                                    left: `${leftPct.toFixed(2)}%`,
                                    width: `${widthPct.toFixed(2)}%`,
                                    background: b.failed ? "#FCA5A5" : b.color,
                                    opacity: dimmed ? 0.16 : b.running ? 1 : 0.72,
                                    transition: "left 700ms linear, width 700ms linear, opacity 220ms ease",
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

              {/* Locked min-height Process & Command Table */}
              {procView !== "gantt" && procScope === "procs" && (
                <div className="flex min-h-[224px] flex-col">
                  <div className="grid h-[22px] grid-cols-[minmax(0,1.6fr)_84px_102px_72px_minmax(76px,1fr)] items-center gap-2 border-b border-border/70 text-[10.5px] font-semibold text-muted-foreground">
                    <span>Process</span>
                    <span>Host</span>
                    <span>CPU</span>
                    <span>RAM</span>
                    <span>Share ({procSort === "cpu" ? "CPU" : "RAM"})</span>
                  </div>
                  {displayedProcs.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center font-mono text-[11px] text-muted-foreground">
                      Sampling host processes…
                    </div>
                  ) : (
                    (() => {
                      const maxVal = Math.max(
                        0.1,
                        ...displayedProcs.map((r) => (procSort === "cpu" ? r.cores : r.ramGb)),
                      );
                      return displayedProcs.map((proc) => {
                        const swatch = pastelForProject(proc.group);
                        const ratio = Math.max(0.03, Math.min(1, (procSort === "cpu" ? proc.cores : proc.ramGb) / maxVal));
                        const highlighted = activeProject.toLowerCase() === proc.group.toLowerCase();
                        const meta = `${proc.hostLabel} · ${proc.group} (${proc.count} proc${proc.count === 1 ? "" : "s"}) · ${proc.cores.toFixed(2)}c (${proc.cpuPct}%) · ${fmtGb(proc.ramGb)} GB${proc.sampleCmd ? ` · ${proc.sampleCmd}` : ""}`;
                        return (
                          <div
                            key={`${proc.hostId}-${proc.group}`}
                            onMouseEnter={() =>
                              setInspector({
                                title: `${proc.group} · ${proc.hostLabel}`,
                                meta,
                                command: proc.sampleCmd,
                              })
                            }
                            onClick={() => {
                              setActiveProject(highlighted ? "all" : proc.group);
                              setPinnedInspector({
                                title: `${proc.group} · ${proc.hostLabel}`,
                                meta,
                                command: proc.sampleCmd,
                              });
                            }}
                            className={`grid h-[30px] cursor-pointer grid-cols-[minmax(0,1.6fr)_84px_102px_72px_minmax(76px,1fr)] items-center gap-2 border-b border-border/50 text-[11.5px] last:border-b-0 hover:bg-muted/40 ${
                              highlighted ? "bg-muted/50" : ""
                            }`}
                          >
                            <div className="flex min-w-0 items-center gap-2">
                              <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: swatch }} />
                              <span className="truncate font-semibold text-foreground">{proc.group}</span>
                              {proc.count > 1 ? (
                                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">×{proc.count}</span>
                              ) : null}
                            </div>
                            <span className="truncate text-[11px] text-foreground/85">{proc.hostLabel}</span>
                            <span className="font-mono text-[11px] tabular-nums text-foreground">
                              {proc.cores.toFixed(2)}c{" "}
                              <span className="text-muted-foreground">({proc.cpuPct}%)</span>
                            </span>
                            <span className="font-mono text-[11px] tabular-nums text-foreground">
                              {fmtGb(proc.ramGb)} GB
                            </span>
                            <div className="relative h-[10px] overflow-hidden rounded-[3px] bg-muted/70">
                              <span
                                className="pointer-events-none absolute inset-0 origin-left rounded-[3px]"
                                style={{
                                  background: swatch,
                                  transform: `scaleX(${ratio.toFixed(3)})`,
                                  transition: FLUID_TRANSITION,
                                }}
                              />
                            </div>
                          </div>
                        );
                      });
                    })()
                  )}
                  {sortedHostProcesses.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllProcs((v) => !v)}
                      className="mt-2 self-start rounded-md border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-muted"
                    >
                      {showAllProcs ? "Show fewer" : `Show all (+${sortedHostProcesses.length - 8})`}
                    </button>
                  )}
                </div>
              )}

              {procView !== "gantt" && procScope !== "procs" && (
                <div className="flex min-h-[164px] flex-col">
                  <div className="grid h-[22px] grid-cols-[minmax(0,2fr)_88px_92px_70px_60px] items-center gap-2 border-b border-border/70 text-[10.5px] font-semibold text-muted-foreground">
                    <span>Command</span>
                    <span>Host</span>
                    <span>Alloc</span>
                    <span>Time</span>
                    <span className="text-right">Action</span>
                  </div>
                  {displayedRows.length === 0 ? (
                    <div className="flex flex-1 items-center justify-center font-mono text-[11px] text-muted-foreground">
                      No matching runs
                    </div>
                  ) : (
                    displayedRows.map((row) => (
                      <div
                        key={row.id}
                        onMouseEnter={() =>
                          setInspector({
                            title: `${row.project} · ${row.host}`,
                            meta: `${row.lastLine ? `${row.lastLine} · ` : ""}${row.cmd}${row.costLabel ? ` · ${row.costLabel}` : ""}`,
                            command: row.fullCmd,
                            reason: row.reason,
                            job: row.job,
                          })
                        }
                        onClick={() =>
                          setPinnedInspector({
                            title: `${row.project} · ${row.host}`,
                            meta: `${row.lastLine ? `${row.lastLine} · ` : ""}${row.cmd}${row.costLabel ? ` · ${row.costLabel}` : ""}`,
                            command: row.fullCmd,
                            reason: row.reason,
                            job: row.job,
                          })
                        }
                        className="grid h-[30px] cursor-pointer grid-cols-[minmax(0,2fr)_88px_92px_70px_60px] items-center gap-2 border-b border-border/50 text-[11.5px] last:border-b-0 hover:bg-muted/40"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <span className="size-2.5 shrink-0 rounded-[2px]" style={{ background: row.failed ? "#FCA5A5" : row.color }} />
                          <span className="shrink-0 font-semibold text-foreground">{row.project}</span>
                          <span className="truncate font-mono text-[11px] text-muted-foreground" title={row.lastLine || row.fullCmd}>
                            {row.lastLine || row.cmd}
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
                  {tableRows.length > 6 && (
                    <button
                      type="button"
                      onClick={() => setShowAllProcs((v) => !v)}
                      className="mt-2 self-start rounded-md border border-border px-2.5 py-1 text-[11px] font-semibold text-foreground hover:bg-muted"
                    >
                      {showAllProcs ? "Show fewer" : `Show more (+${tableRows.length - 6})`}
                    </button>
                  )}
                </div>
              )}
            </section>
          )}

          {/* ── On-Demand Cloud (Dashed Separation) ── */}
          {(focus === "all" || focus === "cloud") && (
            <section className="rounded-xl border border-dashed border-border bg-card/50 p-3.5" style={{ contain: "layout style" }}>
              <div className="mb-2 flex h-[20px] items-baseline justify-between">
                <h2 className="text-[13px] font-semibold text-foreground">On-Demand Cloud</h2>
                <span className="font-mono text-[10.5px] text-muted-foreground">Burst only</span>
              </div>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                {cloudPlaces.map((c) => {
                  const exp = pool?.expiring?.find((e) => e.id === c.id);
                  const activeOnCloud = poolRunning.filter((j) => (j.place || "").startsWith(c.id)).length;
                  return (
                    <div key={c.id} className="h-[58px] rounded-lg border border-border/70 bg-background/70 px-3 py-2">
                      <div className="flex items-baseline justify-between gap-2 whitespace-nowrap">
                        <span className="text-[12px] font-semibold text-foreground">{c.label}</span>
                        <span className="font-mono text-[11px] font-bold tabular-nums text-foreground">
                          {cloudHeadline(c, exp, activeOnCloud)}
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between whitespace-nowrap font-mono text-[10.5px] text-muted-foreground">
                        <span className="truncate">{c.statusDetail || (exp?.floor ? `$${exp.floor} floor` : c.status)}</span>
                        {activeOnCloud > 0 ? <span className="ml-2 shrink-0 font-semibold text-foreground">{activeOnCloud} running</span> : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          )}

          {/* ── Interactive Routing Priority & Host Guard Caps ── */}
          {focus === "all" && (
            <section className="grid grid-cols-1 gap-3.5 xl:grid-cols-2" style={{ contain: "layout style" }}>
              <div className="rounded-xl border border-border/85 bg-card p-3.5">
                <div className="mb-2 flex h-[26px] items-center justify-between gap-2">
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
                <div className="mb-2 flex h-[26px] items-center justify-between gap-2">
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
