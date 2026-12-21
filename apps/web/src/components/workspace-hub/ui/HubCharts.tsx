import { useId } from "react";
import { fmtCompact, type InsightsReport, type ThoughtCategory } from "../hubApi";

function smoothPath(points: Array<[number, number]>): string {
  if (points.length === 0) return "";
  if (points.length === 1) return `M ${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`;
  let d = `M ${points[0]![0].toFixed(1)} ${points[0]![1].toFixed(1)}`;
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0] = points[i]!;
    const [x1, y1] = points[i + 1]!;
    const mx = ((x0 + x1) / 2).toFixed(1);
    d += ` C ${mx} ${y0.toFixed(1)}, ${mx} ${y1.toFixed(1)}, ${x1.toFixed(1)} ${y1.toFixed(1)}`;
  }
  return d;
}

export function HubSparkline({
  values,
  color = "#2563eb",
  width = 112,
  height = 22,
}: {
  values: number[];
  color?: string;
  width?: number;
  height?: number;
}) {
  if (values.length < 2) {
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
        <line
          x1="2"
          y1={height / 2}
          x2={width - 2}
          y2={height / 2}
          stroke={color}
          strokeOpacity="0.3"
          strokeWidth="1.5"
        />
      </svg>
    );
  }
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = Math.max(max - min, 1e-6);
  const pts: Array<[number, number]> = values.map((v, i) => [
    2 + (i / (values.length - 1)) * (width - 4),
    height - 3 - ((v - min) / span) * (height - 6),
  ]);
  const line = smoothPath(pts);
  const area = `${line} L ${pts[pts.length - 1]![0].toFixed(1)} ${height - 1} L ${pts[0]![0].toFixed(1)} ${height - 1} Z`;
  const last = pts[pts.length - 1]!;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={area} fill={color} fillOpacity="0.09" />
      <path d={line} fill="none" stroke={color} strokeWidth="1.75" strokeLinecap="round" />
      <circle cx={last[0]} cy={last[1]} r="2.2" fill={color} />
    </svg>
  );
}

export function HubMultiLineChart({
  labels,
  series,
  height = 232,
  compact = false,
  formatY = fmtCompact,
  calloutVariant = "peak",
  calloutTitle = "Peak Activity",
  calloutDetail,
  onCalloutAction,
  calloutActionLabel,
}: {
  labels: string[];
  series: Array<{
    name: string;
    color: string;
    values: number[];
    opacity?: number;
    width?: number;
  }>;
  height?: number;
  compact?: boolean;
  formatY?: (n: number) => string;
  calloutVariant?: "peak" | "spike";
  calloutTitle?: string;
  calloutDetail?: (peak: { series: string; value: number; label: string }) => string;
  onCalloutAction?: (seriesName: string) => void;
  calloutActionLabel?: string;
}) {
  const uid = useId().replace(/:/g, "");
  const width = compact ? 420 : 720;
  const padL = compact ? 38 : 50;
  const padR = 14;
  const padT = 16;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (labels.length === 0 || series.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-lg bg-muted/30 py-14 text-xs text-muted-foreground">
        No timeline points yet for this window.
      </div>
    );
  }

  let maxVal = 0;
  let peak: { series: string; color: string; index: number; value: number; label: string } | null =
    null;
  for (const s of series) {
    for (let i = 0; i < s.values.length; i++) {
      const v = Number(s.values[i]) || 0;
      if (v > maxVal) {
        maxVal = v;
        peak = { series: s.name, color: s.color, index: i, value: v, label: labels[i] ?? "" };
      }
    }
  }
  const yMax = maxVal > 0 ? maxVal * 1.18 : 10;
  const xStep = labels.length > 1 ? plotW / (labels.length - 1) : 0;
  const stride = Math.max(1, Math.ceil(labels.length / (compact ? 4 : 8)));

  const primarySeries = series[0];
  const primaryPts: Array<[number, number]> = primarySeries
    ? primarySeries.values.map((v, i) => [
        padL + i * xStep,
        padT + plotH - (Math.max(0, Number(v) || 0) / yMax) * plotH,
      ])
    : [];
  const primaryArea =
    primaryPts.length >= 2
      ? `${smoothPath(primaryPts)} L ${primaryPts[primaryPts.length - 1]![0].toFixed(1)} ${(padT + plotH).toFixed(1)} L ${primaryPts[0]![0].toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
      : "";

  const isSpike = calloutVariant === "spike";

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
      <defs>
        <linearGradient id={`area-${uid}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={primarySeries?.color ?? "#2563eb"} stopOpacity="0.16" />
          <stop offset="100%" stopColor={primarySeries?.color ?? "#2563eb"} stopOpacity="0.01" />
        </linearGradient>
        <filter id={`shadow-${uid}`} x="-10%" y="-10%" width="120%" height="130%">
          <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="#0f172a" floodOpacity="0.10" />
        </filter>
      </defs>

      {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
        const y = padT + plotH * (1 - frac);
        return (
          <g key={frac}>
            <line
              x1={padL}
              y1={y}
              x2={width - padR}
              y2={y}
              stroke="var(--border)"
              strokeOpacity={frac === 0 ? 0.9 : 0.6}
              strokeDasharray={frac === 0 ? undefined : "2 3"}
            />
            <text
              x={padL - 8}
              y={y + 3.5}
              textAnchor="end"
              fill="var(--muted-foreground)"
              fontSize="10.5"
            >
              {formatY(yMax * frac)}
            </text>
          </g>
        );
      })}

      {primaryArea ? <path d={primaryArea} fill={`url(#area-${uid})`} /> : null}

      {series.map((s) => {
        const pts: Array<[number, number]> = s.values.map((v, i) => [
          padL + i * xStep,
          padT + plotH - (Math.max(0, Number(v) || 0) / yMax) * plotH,
        ]);
        return (
          <path
            key={s.name}
            d={smoothPath(pts)}
            fill="none"
            stroke={s.color}
            strokeWidth={s.width ?? 2}
            strokeOpacity={s.opacity ?? 0.92}
            strokeLinecap="round"
          />
        );
      })}

      {peak && peak.value > 0
        ? (() => {
            const px = padL + peak.index * xStep;
            const py = padT + plotH - (peak.value / yMax) * plotH;
            const boxW = compact ? 186 : 228;
            const boxH = onCalloutAction ? 58 : 44;
            // Position card to left or right of spike so it doesn't cover the line
            const preferLeft = px > width * 0.56;
            const boxX = preferLeft
              ? Math.max(padL + 8, px - boxW - 14)
              : Math.min(width - padR - boxW - 8, px + 14);
            const boxY = Math.min(Math.max(6, py - 18), padT + plotH - boxH - 6);
            const accent = isSpike ? "#dc2626" : peak.color;
            const detailLine = calloutDetail
              ? calloutDetail(peak)
              : `${peak.series} · ${peak.label}`;
            return (
              <g>
                <line
                  x1={px}
                  y1={padT}
                  x2={px}
                  y2={padT + plotH}
                  stroke={accent}
                  strokeOpacity="0.45"
                  strokeWidth="1.25"
                />
                <circle cx={px} cy={py} r="8" fill={accent} fillOpacity="0.16" />
                <circle cx={px} cy={py} r="4" fill={accent} stroke="var(--card)" strokeWidth="2" />

                <g
                  transform={`translate(${boxX}, ${boxY})`}
                  filter={`url(#shadow-${uid})`}
                  className={onCalloutAction ? "cursor-pointer" : undefined}
                  onClick={() => onCalloutAction?.(peak!.series)}
                >
                  <rect
                    width={boxW}
                    height={boxH}
                    rx="8"
                    fill="var(--card)"
                    stroke={isSpike ? "rgba(220,38,38,0.35)" : "var(--border)"}
                    strokeWidth="1"
                  />
                  <text x="10" y="16" fontSize="10.5" fontWeight="700" fill={accent}>
                    {calloutTitle}: {formatY(peak.value)}
                  </text>
                  <text x="10" y="32" fontSize="10.5" fill="var(--muted-foreground)">
                    {detailLine.slice(0, 34)}
                  </text>
                  {onCalloutAction ? (
                    <g transform="translate(10, 39)">
                      <rect width="74" height="15" rx="4" fill="var(--muted)" />
                      <text
                        x="37"
                        y="10.5"
                        textAnchor="middle"
                        fontSize="9.5"
                        fontWeight="600"
                        fill="var(--foreground)"
                      >
                        {calloutActionLabel ?? "Inspect"}
                      </text>
                    </g>
                  ) : null}
                </g>
              </g>
            );
          })()
        : null}

      {labels.map((lb, idx) => {
        if (idx % stride !== 0 && idx !== labels.length - 1) return null;
        const x = padL + idx * xStep;
        const short = lb.length >= 10 ? lb.slice(5) : lb;
        return (
          <text
            key={`${lb}-${idx}`}
            x={x}
            y={height - 6}
            textAnchor="middle"
            fill="var(--muted-foreground)"
            fontSize="10.5"
          >
            {short}
          </text>
        );
      })}
    </svg>
  );
}

// High-density Statuspage-style 36-tick uptime / error-health bar
export function HubStatusTimeline({
  domain,
  ticks,
  rightText,
  rightTone = "muted",
  onClick,
}: {
  domain: string;
  ticks: Array<{ date: string; state: "ok" | "warn" | "err" | "empty"; title: string }>;
  rightText: string;
  rightTone?: "muted" | "err" | "ok";
  onClick?: () => void;
}) {
  const slots = 48;
  const padded: typeof ticks = [];
  if (ticks.length === 0) {
    for (let i = 0; i < slots; i++) padded.push({ date: "", state: "empty", title: "No data" });
  } else {
    // Expand available days across 48 razor-thin vertical ticks matching Statuspage density
    for (let i = 0; i < slots; i++) {
      const srcIdx = Math.min(ticks.length - 1, Math.floor((i / slots) * ticks.length));
      padded.push(ticks[srcIdx]!);
    }
  }

  return (
    <div
      onClick={onClick}
      className={`grid grid-cols-[136px_minmax(0,1fr)_54px] items-center gap-2.5 text-[12px] ${
        onClick ? "cursor-pointer rounded px-1 py-0.5 hover:bg-muted/40" : ""
      }`}
    >
      <span className="truncate font-medium text-foreground" title={domain}>
        {domain}
      </span>
      <div className="flex h-[15px] items-stretch gap-[1.5px]">
        {padded.map((t, i) => {
          const cls =
            t.state === "err"
              ? "bg-red-500"
              : t.state === "warn"
                ? "bg-amber-400"
                : t.state === "empty"
                  ? "bg-border/70"
                  : "bg-emerald-500/85";
          return <span key={i} className={`flex-1 rounded-[1.5px] ${cls}`} title={t.title} />;
        })}
      </div>
      <span
        className={`text-right text-[11.5px] tabular-nums ${
          rightTone === "err"
            ? "font-semibold text-destructive"
            : rightTone === "ok"
              ? "font-medium text-emerald-600 dark:text-emerald-400"
              : "text-muted-foreground"
        }`}
      >
        {rightText}
      </span>
    </div>
  );
}

// Organic Gaussian cluster scatter plot for Thought Classification & Outlier Patterns
export function HubThoughtScatter({
  breakdown,
  activeCategory,
  onSelectCategory,
}: {
  breakdown: InsightsReport["thoughtBreakdown"];
  activeCategory: ThoughtCategory | "";
  onSelectCategory: (cat: ThoughtCategory | "") => void;
}) {
  const uid = useId().replace(/:/g, "");
  const width = 360;
  const height = 192;
  const clusters: Array<{
    id: ThoughtCategory;
    label: string;
    cx: number;
    cy: number;
    color: string;
    pillX: number;
    pillY: number;
    pillW: number;
    count: number;
  }> = [
    {
      id: "routine",
      label: "Normal Execution",
      cx: 108,
      cy: 98,
      color: "#16a34a",
      pillX: 12,
      pillY: 16,
      pillW: 106,
      count: breakdown.routine?.count ?? 0,
    },
    {
      id: "doc_or_rule_drift",
      label: "Doc-Gap Patterns",
      cx: 214,
      cy: 56,
      color: "#d97706",
      pillX: 234,
      pillY: 14,
      pillW: 112,
      count: breakdown.doc_or_rule_drift?.count ?? 0,
    },
    {
      id: "tooling_or_env_friction",
      label: "Tool Friction",
      cx: 274,
      cy: 106,
      color: "#dc2626",
      pillX: 266,
      pillY: 66,
      pillW: 84,
      count: breakdown.tooling_or_env_friction?.count ?? 0,
    },
    {
      id: "retry_or_workaround",
      label: "Retry Loops",
      cx: 204,
      cy: 144,
      color: "#d9480f",
      pillX: 242,
      pillY: 158,
      pillW: 92,
      count: breakdown.retry_or_workaround?.count ?? 0,
    },
    {
      id: "stuck_or_confusion",
      label: "Outliers",
      cx: 66,
      cy: 152,
      color: "#be123c",
      pillX: 14,
      pillY: 158,
      pillW: 72,
      count: breakdown.stuck_or_confusion?.count ?? 0,
    },
    {
      id: "verification_and_proof",
      label: "Verify",
      cx: 156,
      cy: 54,
      color: "#0284c7",
      pillX: 132,
      pillY: 14,
      pillW: 64,
      count: breakdown.verification_and_proof?.count ?? 0,
    },
  ];

  const total = Math.max(
    1,
    clusters.reduce((a, c) => a + c.count, 0),
  );
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  // Box-Muller approximate Gaussian so clusters look genuinely organic like t-SNE/UMAP
  const gauss = () => {
    const u1 = Math.max(1e-6, rand());
    const u2 = rand();
    return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
  };

  const dots: Array<{
    key: string;
    x: number;
    y: number;
    r: number;
    color: string;
    opacity: number;
    id: ThoughtCategory;
  }> = [];
  for (const c of clusters) {
    const nDots =
      c.count === 0 ? 0 : Math.min(65, Math.max(6, Math.round((c.count / total) * 210)));
    const sigma = Math.min(18, 7 + Math.sqrt(nDots) * 1.45);
    const baseOp = activeCategory && activeCategory !== c.id ? 0.16 : 0.78;
    for (let i = 0; i < nDots; i++) {
      const x = Math.min(width - 12, Math.max(12, c.cx + gauss() * sigma));
      const y = Math.min(height - 12, Math.max(12, c.cy + gauss() * sigma));
      dots.push({
        key: `${c.id}-${i}`,
        x,
        y,
        r: 2.1 + rand() * 1.4,
        color: c.color,
        opacity: baseOp * (0.65 + rand() * 0.35),
        id: c.id,
      });
    }
  }

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
      <defs>
        <filter id={`pill-sh-${uid}`} x="-10%" y="-10%" width="120%" height="130%">
          <feDropShadow dx="0" dy="1" stdDeviation="1.5" floodColor="#0f172a" floodOpacity="0.08" />
        </filter>
      </defs>
      <rect
        x="0"
        y="0"
        width={width}
        height={height}
        rx="9"
        fill="var(--muted)"
        fillOpacity="0.35"
      />
      {dots.map((d) => (
        <circle
          key={d.key}
          cx={d.x}
          cy={d.y}
          r={d.r}
          fill={d.color}
          fillOpacity={d.opacity}
          className="cursor-pointer"
          onClick={() => onSelectCategory(activeCategory === d.id ? "" : d.id)}
        />
      ))}
      {clusters
        .filter((c) => c.count > 0)
        .map((c) => {
          const selected = activeCategory === c.id;
          return (
            <g
              key={c.id}
              filter={`url(#pill-sh-${uid})`}
              className="cursor-pointer"
              onClick={() => onSelectCategory(selected ? "" : c.id)}
            >
              <rect
                x={c.pillX}
                y={c.pillY}
                width={c.pillW}
                height="20"
                rx="5"
                fill="var(--card)"
                stroke={c.color}
                strokeOpacity={selected ? 1 : 0.45}
                strokeWidth={selected ? 1.6 : 1}
              />
              <text
                x={c.pillX + c.pillW / 2}
                y={c.pillY + 13.5}
                textAnchor="middle"
                fontSize="10"
                fontWeight="600"
                fill={c.color}
              >
                {c.label}
              </text>
            </g>
          );
        })}
    </svg>
  );
}
