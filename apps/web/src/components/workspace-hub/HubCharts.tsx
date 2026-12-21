import { fmtCompact, type InsightsReport, type ThoughtCategory } from "./hubApi";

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

export function SparklineSvg({
  values,
  color = "#2563eb",
  width = 96,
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
          strokeOpacity="0.35"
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
  const last = pts[pts.length - 1]!;
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path
        d={smoothPath(pts)}
        fill="none"
        stroke={color}
        strokeWidth="1.65"
        strokeLinecap="round"
      />
      <circle cx={last[0]} cy={last[1]} r="2.2" fill={color} />
    </svg>
  );
}

export function MultiLineSvg({
  labels,
  series,
  height = 220,
  formatY = fmtCompact,
  peakTitle = "Peak",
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
  formatY?: (n: number) => string;
  peakTitle?: string;
}) {
  const width = 680;
  const padL = 48;
  const padR = 16;
  const padT = 18;
  const padB = 26;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  if (labels.length === 0 || series.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-muted-foreground">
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
  const yMax = maxVal > 0 ? maxVal * 1.16 : 10;
  const xStep = labels.length > 1 ? plotW / (labels.length - 1) : 0;
  const stride = Math.max(1, Math.ceil(labels.length / 7));

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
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
              strokeDasharray={frac === 0 ? undefined : "3 3"}
            />
            <text
              x={padL - 8}
              y={y + 4}
              textAnchor="end"
              fill="var(--muted-foreground)"
              fontSize="10.5"
            >
              {formatY(yMax * frac)}
            </text>
          </g>
        );
      })}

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
            const boxW = 204;
            const boxX = Math.min(Math.max(px - boxW / 2, padL + 4), width - padR - boxW - 4);
            const boxY = Math.max(4, py - 46);
            return (
              <g>
                <line
                  x1={px}
                  y1={padT}
                  x2={px}
                  y2={padT + plotH}
                  stroke={peak.color}
                  strokeOpacity="0.35"
                  strokeDasharray="3 3"
                />
                <circle
                  cx={px}
                  cy={py}
                  r="4.5"
                  fill={peak.color}
                  stroke="var(--card)"
                  strokeWidth="2"
                />
                <g transform={`translate(${boxX}, ${boxY})`}>
                  <rect width={boxW} height="36" rx="6" fill="var(--card)" stroke="var(--border)" />
                  <text x="8" y="14" fontSize="10.5" fontWeight="600" fill={peak.color}>
                    {peakTitle}: {formatY(peak.value)}
                  </text>
                  <text x="8" y="28" fontSize="10" fill="var(--muted-foreground)">
                    {peak.series} · {peak.label}
                  </text>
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

export function ThoughtClusterSvg({
  breakdown,
  activeCategory,
  onSelectCategory,
}: {
  breakdown: InsightsReport["thoughtBreakdown"];
  activeCategory: ThoughtCategory | "";
  onSelectCategory: (cat: ThoughtCategory | "") => void;
}) {
  const width = 340;
  const height = 182;
  const clusters: Array<{
    id: ThoughtCategory;
    label: string;
    cx: number;
    cy: number;
    color: string;
    count: number;
  }> = [
    {
      id: "routine",
      label: "Routine",
      cx: 72,
      cy: 86,
      color: "#15803d",
      count: breakdown.routine?.count ?? 0,
    },
    {
      id: "verification_and_proof",
      label: "Verify",
      cx: 146,
      cy: 46,
      color: "#0284c7",
      count: breakdown.verification_and_proof?.count ?? 0,
    },
    {
      id: "doc_or_rule_drift",
      label: "Doc drift",
      cx: 254,
      cy: 46,
      color: "#d97706",
      count: breakdown.doc_or_rule_drift?.count ?? 0,
    },
    {
      id: "tooling_or_env_friction",
      label: "Env friction",
      cx: 264,
      cy: 114,
      color: "#dc2626",
      count: breakdown.tooling_or_env_friction?.count ?? 0,
    },
    {
      id: "retry_or_workaround",
      label: "Retries",
      cx: 174,
      cy: 148,
      color: "#d9480f",
      count: breakdown.retry_or_workaround?.count ?? 0,
    },
    {
      id: "stuck_or_confusion",
      label: "Outliers",
      cx: 64,
      cy: 150,
      color: "#be123c",
      count: breakdown.stuck_or_confusion?.count ?? 0,
    },
  ];

  const total = Math.max(
    1,
    clusters.reduce((a, c) => a + c.count, 0),
  );
  let seed = 42;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };

  const dots: Array<{
    key: string;
    x: number;
    y: number;
    color: string;
    opacity: number;
    id: ThoughtCategory;
  }> = [];
  for (const c of clusters) {
    const nDots =
      c.count === 0 ? 0 : Math.min(40, Math.max(4, Math.round((c.count / total) * 140)));
    const spread = Math.min(26, 9 + Math.sqrt(nDots) * 3.1);
    const opacity = activeCategory && activeCategory !== c.id ? 0.2 : 0.85;
    for (let i = 0; i < nDots; i++) {
      const a = rand() * Math.PI * 2;
      const r = Math.sqrt(rand()) * spread;
      dots.push({
        key: `${c.id}-${i}`,
        x: Math.min(width - 14, Math.max(14, c.cx + Math.cos(a) * r)),
        y: Math.min(height - 14, Math.max(14, c.cy + Math.sin(a) * r)),
        color: c.color,
        opacity,
        id: c.id,
      });
    }
  }

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="block w-full" style={{ height }}>
      <rect
        x="0"
        y="0"
        width={width}
        height={height}
        rx="8"
        fill="var(--muted)"
        fillOpacity="0.45"
      />
      {dots.map((d) => (
        <circle
          key={d.key}
          cx={d.x}
          cy={d.y}
          r="2.6"
          fill={d.color}
          fillOpacity={d.opacity}
          className="cursor-pointer"
          onClick={() => onSelectCategory(activeCategory === d.id ? "" : d.id)}
        />
      ))}
      {clusters
        .filter((c) => c.count > 0)
        .map((c) => {
          const lx = Math.min(width - 92, Math.max(6, c.cx - 42));
          const ly = Math.max(8, c.cy - 22);
          const selected = activeCategory === c.id;
          return (
            <g
              key={c.id}
              className="cursor-pointer"
              onClick={() => onSelectCategory(selected ? "" : c.id)}
            >
              <rect
                x={lx}
                y={ly}
                width="88"
                height="19"
                rx="5"
                fill="var(--card)"
                stroke={selected ? c.color : "var(--border)"}
                strokeWidth={selected ? 1.6 : 1}
              />
              <text
                x={lx + 44}
                y={ly + 13}
                textAnchor="middle"
                fontSize="10"
                fontWeight="600"
                fill={c.color}
              >
                {c.label} ({c.count})
              </text>
            </g>
          );
        })}
    </svg>
  );
}
