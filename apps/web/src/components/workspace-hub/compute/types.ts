// The Compute section (customize wall-pages.ts).

export interface History {
  ts: number[];
  cpu: Array<number | null>;
  ram: Array<number | null>;
  gpu: Array<number | null>;
  cpuTemp: Array<number | null>;
  gpuTemp: Array<number | null>;
}

export interface Capabilities {
  os?: string;
  singleMips?: number;
  allMips?: number;
  scaling?: number;
  diskWriteMBs?: number;
  diskReadMBs?: number;
  fsyncPerS?: number;
  tools?: Record<string, string | number | null>;
  warmRepos?: string[];
  probedAt?: string;
  gpuApis?: string[];
  gpuSoftware?: boolean;
  crossTargets?: string[];
}

export interface Place {
  id: string;
  fleetNodeId?: string;
  label: string;
  kind: string;
  online: boolean;
  status: string;
  statusDetail?: string;
  platform?: string;
  cpuModel?: string;
  physicalCores?: number;
  diskModel?: string;
  cpuCoresTotal: number;
  cpuCoresInUse: number;
  cpuCoresHeldForOwner?: number;
  cpuPct: number;
  cpuTempC?: number | null;
  coreUtilPct?: number[];
  wakeP99Ms?: number | null;
  ramTotalGb: number;
  ramInUseGb: number;
  ramHeldForOwnerGb?: number;
  ramFreeGb?: number | null;
  gpuName?: string | null;
  gpuUtilPct?: number | null;
  gpuTempC?: number | null;
  vramTotalGb?: number;
  vramInUseGb?: number;
  vramHeldForOwnerGb?: number;
  diskFreeGb?: number | null;
  diskTotalGb?: number | null;
  billingSummary?: string;
  capabilities?: Capabilities | null;
  warmRepos?: string[];
  missingToolchains?: string[];
  history: History;
}

export interface FleetNode {
  id: string;
  label: string;
  online: boolean;
  connectedAt: string | null;
  lastSeenAt: string | null;
  hardware: Record<string, string | number | null> | null;
  telemetry: Record<string, unknown> | null;
  limits: Record<string, string | number | boolean> | null;
  caps: string[];
  capabilities: Capabilities | null;
  envVerify: {
    ok: boolean;
    passed: number;
    total: number;
    failed: string[];
    reason?: string;
  } | null;
  facts: Record<string, unknown> | null;
}

export interface Job {
  id: string;
  source?: string;
  nodeId?: string;
  nodeLabel?: string;
  repo?: string;
  cmd: string;
  command: string;
  place?: string;
  placeLabel?: string;
  reason?: string;
  startedAt?: string;
  ts?: string;
  wallMs?: number;
  billedMs?: number;
  durationMs?: number | null;
  cores?: number | null;
  ramGb?: number | null;
  procMemoryMb?: number;
  usd?: number;
  cu?: number;
  planH?: number;
  costLabel?: string;
  estCuPerHour?: number;
  estUsdPerHour?: number;
  exitCode?: number | null;
  stoppable?: boolean;
  category?: string;
  phase?: string;
  kind?: string;
  jobNum?: number;
  lastLine: string | null;
  liveCpuPct: number | null;
}

export interface QueueJob {
  id: string;
  cmd: string;
  repo?: string;
  priority?: string;
  status: string;
  attempts?: number;
  maxRetries?: number;
  requestedBy?: string;
  assignedNodeLabel?: string | null;
  waitingReason?: string | null;
  exitCode?: number | null;
  lastError?: string | null;
  createdAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  needs?: Record<string, string | number> | null;
}

export interface GuardLimits {
  cpuCapPct: number;
  ramCapPct: number;
  spillCpuPct: number;
  spillRamPct: number;
  threadCapPct: number;
}

export interface Resource {
  total: number;
  inUse: number;
  free: number;
  heldForOwner: number;
  segments: Array<{
    placeId: string;
    label: string;
    inUse: number;
    free: number;
    heldForOwner: number;
  }>;
}

export interface Expiring {
  id: string;
  label: string;
  unit: string;
  remaining: number;
  floor?: number;
  deadlineIso?: string;
  deadlineNote?: string;
  used7d?: number;
  dailyActual?: number[];
  needPerDay?: number;
  actualPerDay?: number;
  daysLeft?: number;
  underUsed?: boolean;
}

export interface Trends {
  days: Array<{
    day: string;
    byProject: Record<string, number>;
    byPlace: Record<string, number>;
    totalHours: number;
    jobs: number;
  }>;
  byProjectTotals: Array<{ project: string; hours: number; jobs: number }>;
  byPlaceTotals: Array<{ place: string; hours: number; jobs: number }>;
  topCommands: Array<{
    repo: string;
    sig: string;
    placeClass: string;
    runs: number;
    p50Ms: number;
    p90Ms: number;
    p99Ms: number;
    lastMs: number;
    recentMs: number[];
  }>;
  totalJobs30d: number;
  totalHours30d: number;
}

export interface ProcessRow {
  hostId: string;
  hostLabel: string;
  group: string;
  kind: string;
  cpuPct: number;
  cores: number;
  ramGb: number;
  count: number;
  sampleCmd?: string;
}

export interface ColabSession {
  name: string;
  accelerator: string;
  tier: string;
  shape: string;
  variant: string;
  busy: boolean;
  busyBy: string | null;
  activeJobCmd: string | null;
  cuBurned: string | null;
  cuPerHour: number | null;
  startedAt: string | null;
}

export interface ComputeSection {
  error: string | null;
  live: boolean;
  snapshotAt: number | null;
  resources: { cpu: Resource; ram: Resource; vram: Resource } | null;
  places: Place[];
  nodes: FleetNode[];
  running: Job[];
  recent: Job[];
  events: Job[];
  queue: { summary: Record<string, number>; jobs: QueueJob[] };
  expiring: Expiring[];
  trends: Trends | null;
  routing: { cpuOrder: string[]; gpuOrder: string[]; disabled: string[] } | null;
  guard: {
    normalizerMode?: string;
    hosts: Record<string, GuardLimits>;
    pinnedLocal?: string[];
  } | null;
  guardMetrics: Record<string, unknown> | null;
  gpuLeases: Array<Record<string, unknown>>;
  colab: ColabSession[];
  processes: ProcessRow[];
  cloud: Record<string, number | null> | null;
}
