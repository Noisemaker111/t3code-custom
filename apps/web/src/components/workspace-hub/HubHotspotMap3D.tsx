import { useEffect, useMemo, useRef, useState } from "react";
import {
  fmtCompact,
  fmtMs,
  type AssemblyLineStage,
  type AssemblyStageId,
  type HotspotNode3D,
  type InsightsReport,
} from "./hubApi";

export const ASSEMBLY_STAGE_ORDER: ReadonlyArray<{
  id: AssemblyStageId;
  shortLabel: string;
  label: string;
}> = [
  { id: "context_read", shortLabel: "Context", label: "Context & Read" },
  { id: "reasoning", shortLabel: "Reason", label: "Reasoning" },
  { id: "doc_drift", shortLabel: "Doc Drift", label: "Doc Drift" },
  { id: "edit_patch", shortLabel: "Edit", label: "Edit & Patch" },
  { id: "build_shell", shortLabel: "Shell", label: "Build & Shell" },
  { id: "wait_poll", shortLabel: "Wait", label: "Wait & Poll" },
  { id: "retry_fail", shortLabel: "Retry", label: "Retry & Fail" },
];

const STAGE_INDEX_BY_ID: Record<AssemblyStageId, number> = {
  context_read: 0,
  reasoning: 1,
  doc_drift: 2,
  edit_patch: 3,
  build_shell: 4,
  wait_poll: 5,
  retry_fail: 6,
};

type CameraPresetId = "orbit" | "assembly" | "latency" | "heat";

const CAMERA_PRESETS: Record<
  CameraPresetId,
  { label: string; yaw: number; pitch: number; zoom: number }
> = {
  orbit: { label: "3D Orbit", yaw: -0.56, pitch: 0.44, zoom: 1.0 },
  assembly: { label: "Assembly Line", yaw: 0.0, pitch: 0.24, zoom: 1.08 },
  latency: { label: "Latency", yaw: -0.05, pitch: 0.08, zoom: 1.06 },
  heat: { label: "Fail Heat", yaw: -0.06, pitch: 1.24, zoom: 1.05 },
};

interface WorldNode {
  node: HotspotNode3D;
  wx: number;
  wy: number;
  wz: number;
  baseR: number;
  rank: number;
}

interface ProjectedNode {
  world: WorldNode;
  sx: number;
  sy: number;
  floorX: number;
  floorY: number;
  sr: number;
  depth: number;
  scale: number;
}

interface ProjectedStageHit {
  stage: AssemblyStageId;
  x: number;
  y: number;
}

function hashUnit(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000) / 1000;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function inferToolStage(name: string, failPct: number): AssemblyStageId {
  const n = name.toLowerCase();
  if (/\b(watch|wait|sleep|poll|tail -f|start-sleep)\b/.test(n)) return "wait_poll";
  if (failPct >= 25) return "retry_fail";
  if (/\b(read|grep|glob|find|search|ls|dir|cat|rg|git status|git log|git diff)\b/.test(n)) {
    return "context_read";
  }
  if (/\b(edit|write|patch|apply|replace|create|delete)\b/.test(n)) return "edit_patch";
  return "build_shell";
}

function synthesizeFallbackHotspots(
  toolStats?: InsightsReport["toolStats"],
  thoughtBreakdown?: InsightsReport["thoughtBreakdown"],
  repeatedLoops?: InsightsReport["repeatedLoops"],
  assemblyLine?: AssemblyLineStage[],
): HotspotNode3D[] {
  const out: HotspotNode3D[] = [];
  const loopMap = new Map<
    string,
    { count: number; totalMs: number; threadId: string; threadTitle: string; project: string }
  >();
  for (const l of repeatedLoops ?? []) {
    const fam = l.command.split(" ").slice(0, 2).join(" ");
    const prev = loopMap.get(fam);
    if (!prev || l.count > prev.count) {
      loopMap.set(fam, {
        count: (prev?.count ?? 0) + l.count,
        totalMs: (prev?.totalMs ?? 0) + l.totalMs,
        threadId: l.threadId,
        threadTitle: l.threadTitle,
        project: l.projectTitle,
      });
    }
  }

  for (const t of (toolStats ?? []).slice(0, 14)) {
    const failPct = t.count > 0 ? Math.round((t.failedCount / t.count) * 1000) / 10 : 0;
    const loop = loopMap.get(t.name);
    const loops = loop?.count ?? 0;
    const stage = loops >= 6 && failPct >= 10 ? "retry_fail" : inferToolStage(t.name, failPct);
    const stageIndex = STAGE_INDEX_BY_ID[stage];
    const stageLabel = ASSEMBLY_STAGE_ORDER[stageIndex]!.label;
    const wastedMs = Math.round(
      t.totalMs * clamp((failPct / 100) * 0.85 + (stage === "wait_poll" ? 0.65 : 0), 0, 1),
    );
    const severity: "ok" | "warn" | "hot" =
      failPct >= 18 || loops >= 8 || (stage === "wait_poll" && t.totalMs >= 180_000)
        ? "hot"
        : failPct >= 6 || loops >= 3 || t.p95Ms >= 15_000
          ? "warn"
          : "ok";
    out.push({
      id: `tool:${t.name}`,
      stage,
      stageIndex,
      stageLabel,
      project: loop?.project ?? "Workspace",
      label: t.name,
      detail: `${t.count} calls · ${failPct}% fail · P95 ${fmtMs(t.p95Ms)}`,
      x: stageIndex / 6,
      y: t.totalMs,
      z: clamp(failPct / 45 + Math.min(0.6, loops / 15), 0, 1),
      radius: Math.max(6, Math.min(18, 6 + Math.sqrt(t.totalMs / 60_000) * 1.4)),
      calls: t.count,
      failPct,
      loops,
      p95Ms: t.p95Ms,
      totalMs: t.totalMs,
      wastedMs,
      sampleThreadId: loop?.threadId ?? null,
      sampleThreadTitle: loop?.threadTitle ?? null,
      severity,
    });
  }

  for (const l of (repeatedLoops ?? []).slice(0, 6)) {
    const isWait = /\b(watch|wait|sleep|poll|tail)\b/i.test(l.command);
    const stage: AssemblyStageId = isWait ? "wait_poll" : "retry_fail";
    const stageIndex = STAGE_INDEX_BY_ID[stage];
    out.push({
      id: `loop:${l.threadId}:${l.command.slice(0, 24)}`,
      stage,
      stageIndex,
      stageLabel: ASSEMBLY_STAGE_ORDER[stageIndex]!.label,
      project: l.projectTitle,
      label: l.command.slice(0, 28),
      detail: `${l.count}x repeated loop in ${l.projectTitle}`,
      x: stageIndex / 6,
      y: Math.max(l.totalMs, l.count * 4000),
      z: clamp(0.65 + Math.min(0.35, l.count / 20), 0, 1),
      radius: Math.max(8, Math.min(18, 7 + Math.sqrt(l.count) * 1.8)),
      calls: l.count,
      failPct: isWait ? 22 : 48,
      loops: l.count,
      p95Ms: Math.round(l.totalMs / Math.max(1, l.count)),
      totalMs: l.totalMs,
      wastedMs: Math.round(l.totalMs * 0.8),
      sampleThreadId: l.threadId,
      sampleThreadTitle: l.threadTitle,
      severity: l.count >= 6 ? "hot" : "warn",
    });
  }

  if (thoughtBreakdown) {
    const thoughtEntries: Array<{
      key: keyof InsightsReport["thoughtBreakdown"];
      stage: AssemblyStageId;
      label: string;
      heat: number;
    }> = [
      { key: "doc_or_rule_drift", stage: "doc_drift", label: "Doc & Rule Drift", heat: 0.62 },
      { key: "stuck_or_confusion", stage: "reasoning", label: "Stuck / Confusion", heat: 0.78 },
      { key: "retry_or_workaround", stage: "retry_fail", label: "Retry Workarounds", heat: 0.82 },
      {
        key: "tooling_or_env_friction",
        stage: "build_shell",
        label: "Tool Env Friction",
        heat: 0.68,
      },
      { key: "routine", stage: "reasoning", label: "Routine Reasoning", heat: 0.14 },
    ];
    for (const te of thoughtEntries) {
      const bucket = thoughtBreakdown[te.key];
      if (!bucket || bucket.count <= 0) continue;
      const stageIndex = STAGE_INDEX_BY_ID[te.stage];
      out.push({
        id: `thought:${te.key}`,
        stage: te.stage,
        stageIndex,
        stageLabel: ASSEMBLY_STAGE_ORDER[stageIndex]!.label,
        project: "Reasoning",
        label: te.label,
        detail: `${bucket.count} thoughts (${bucket.pct}%)`,
        x: stageIndex / 6,
        y: Math.max(bucket.totalMs, bucket.count * 1200),
        z: te.heat,
        radius: Math.max(7, Math.min(16, 6 + Math.sqrt(bucket.count) * 0.7)),
        calls: bucket.count,
        failPct: Math.round(te.heat * 40),
        loops: 0,
        p95Ms: Math.round(bucket.totalMs / Math.max(1, bucket.count)),
        totalMs: bucket.totalMs,
        wastedMs: te.heat > 0.5 ? Math.round(bucket.totalMs * 0.55) : 0,
        sampleThreadId: null,
        sampleThreadTitle: null,
        severity: te.heat >= 0.75 ? "hot" : te.heat >= 0.5 ? "warn" : "ok",
      });
    }
  }

  if (out.length === 0 && assemblyLine && assemblyLine.length > 0) {
    for (const s of assemblyLine) {
      if (s.totalMs <= 0 && s.count <= 0) continue;
      const stageIndex = STAGE_INDEX_BY_ID[s.id] ?? 0;
      out.push({
        id: `stage:${s.id}`,
        stage: s.id,
        stageIndex,
        stageLabel: s.label,
        project: s.topProject ?? "Workspace",
        label: s.topTool ?? s.label,
        detail: `${s.sharePct}% wall time · ${s.failPct}% fail`,
        x: stageIndex / 6,
        y: s.totalMs,
        z: clamp(s.failPct / 50, 0, 1),
        radius: Math.max(8, Math.min(18, 7 + Math.sqrt(s.sharePct) * 1.4)),
        calls: s.count,
        failPct: s.failPct,
        loops: 0,
        p95Ms: s.p95Ms,
        totalMs: s.totalMs,
        wastedMs: s.wastedMs,
        sampleThreadId: null,
        sampleThreadTitle: null,
        severity: s.severity,
      });
    }
  }

  return out;
}

function buildWorldNodes(rawNodes: HotspotNode3D[]): WorldNode[] {
  if (rawNodes.length === 0) return [];
  const xs = rawNodes.map((n) => n.x);
  const ys = rawNodes.map((n) => n.y);
  const zs = rawNodes.map((n) => n.z);

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const minZ = Math.min(...zs);
  const maxZ = Math.max(...zs);

  const xNormalized01 = minX >= -0.05 && maxX <= 1.05;
  const xNormalizedNeg = !xNormalized01 && minX >= -1.2 && maxX <= 1.2;
  const yNormalized01 = minY >= -0.05 && maxY <= 1.05 && maxY > 0;
  const zNormalized01 = minZ >= -0.05 && maxZ <= 1.05;
  const zNormalizedNeg = !zNormalized01 && minZ >= -1.2 && maxZ <= 1.2;

  const maxTotalMs = Math.max(1, ...rawNodes.map((n) => Math.max(n.totalMs, n.p95Ms, 1)));
  const maxRadius = Math.max(1, ...rawNodes.map((n) => n.radius || 1));

  // Rank hotspots by bottleneck severity score for clean top-6 labeling
  const scored = rawNodes
    .map((n) => ({
      node: n,
      score:
        (n.severity === "hot" ? 3.2 : n.severity === "warn" ? 1.7 : 0.8) *
        (Math.log10(Math.max(1000, n.wastedMs + n.totalMs * 0.45)) +
          n.failPct * 0.04 +
          n.loops * 0.14),
    }))
    .sort((a, b) => b.score - a.score);

  const rankById = new Map<string, number>();
  scored.forEach((s, idx) => rankById.set(s.node.id, idx));

  return rawNodes.map((node) => {
    const jitterX = (hashUnit(`${node.id}:x`) - 0.5) * 0.18;
    const jitterZ = (hashUnit(`${node.id}:z`) - 0.5) * 0.14;

    let wx: number;
    const stIdx = STAGE_INDEX_BY_ID[node.stage] ?? clamp(node.stageIndex, 0, 6);
    if (xNormalized01) {
      wx = (clamp(node.x, 0, 1) - 0.5) * 2.86 + jitterX * 0.55;
    } else if (xNormalizedNeg) {
      wx = clamp(node.x, -1, 1) * 1.43 + jitterX * 0.4;
    } else {
      wx = (stIdx / 6 - 0.5) * 2.86 + jitterX;
    }

    let wy: number;
    if (yNormalized01) {
      wy = 0.1 + clamp(node.y, 0, 1) * 1.24;
    } else {
      const val = Math.max(node.y, node.totalMs, node.p95Ms, 0);
      const logNorm = Math.log1p(val) / Math.log1p(Math.max(maxY, maxTotalMs));
      wy = 0.1 + clamp(logNorm, 0.04, 1) * 1.24;
    }

    let wz: number;
    if (zNormalized01) {
      wz = (clamp(node.z, 0, 1) - 0.5) * 1.92 + jitterZ * 0.45;
    } else if (zNormalizedNeg) {
      wz = clamp(node.z, -1, 1) * 0.96 + jitterZ * 0.35;
    } else {
      const heat = clamp((node.failPct / 45) * 0.72 + Math.min(1, node.loops / 14) * 0.28, 0, 1);
      wz = (heat - 0.5) * 1.92 + jitterZ;
    }

    const rNorm =
      maxRadius <= 1.2
        ? clamp(node.radius, 0.2, 1)
        : clamp(Math.sqrt(Math.max(node.totalMs, 1000) / maxTotalMs), 0.25, 1);
    const baseR = 7.2 + rNorm * 11.5;

    return {
      node,
      wx: clamp(wx, -1.55, 1.55),
      wy: clamp(wy, 0.08, 1.38),
      wz: clamp(wz, -1.02, 1.02),
      baseR,
      rank: rankById.get(node.id) ?? 99,
    };
  });
}

function getSphereColors(severity: HotspotNode3D["severity"], dark: boolean) {
  if (severity === "hot") {
    return dark
      ? {
          hi: "#fca5a5",
          mid: "#ef4444",
          rim: "#991b1b",
          ring: "rgba(248,113,113,",
          stem: "rgba(248,113,113,0.48)",
        }
      : {
          hi: "#fecaca",
          mid: "#dc2626",
          rim: "#7f1d1d",
          ring: "rgba(220,38,38,",
          stem: "rgba(220,38,38,0.42)",
        };
  }
  if (severity === "warn") {
    return dark
      ? {
          hi: "#fde68a",
          mid: "#f59e0b",
          rim: "#92400e",
          ring: "rgba(251,191,36,",
          stem: "rgba(251,191,36,0.42)",
        }
      : {
          hi: "#fef3c7",
          mid: "#d97706",
          rim: "#78350f",
          ring: "rgba(217,119,6,",
          stem: "rgba(217,119,6,0.38)",
        };
  }
  return dark
    ? {
        hi: "#93c5fd",
        mid: "#3b82f6",
        rim: "#1e3a8a",
        ring: "rgba(96,165,250,",
        stem: "rgba(96,165,250,0.34)",
      }
    : {
        hi: "#bfdbfe",
        mid: "#2563eb",
        rim: "#1e40af",
        ring: "rgba(37,99,235,",
        stem: "rgba(37,99,235,0.30)",
      };
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

export interface HubHotspotMap3DProps {
  hotspots?: HotspotNode3D[] | undefined;
  assemblyLine?: AssemblyLineStage[] | undefined;
  toolStats?: InsightsReport["toolStats"] | undefined;
  thoughtBreakdown?: InsightsReport["thoughtBreakdown"] | undefined;
  repeatedLoops?: InsightsReport["repeatedLoops"] | undefined;
  activeStage?: AssemblyStageId | "" | undefined;
  selectedNodeId?: string | null | undefined;
  expanded?: boolean | undefined;
  height?: number | undefined;
  onSelectStage?: ((stage: AssemblyStageId | "") => void) | undefined;
  onSelectNode?: ((node: HotspotNode3D) => void) | undefined;
  onInspectThread?: ((threadId: string) => void) | undefined;
}

export function HubHotspotMap3D({
  hotspots,
  assemblyLine,
  toolStats,
  thoughtBreakdown,
  repeatedLoops,
  activeStage = "",
  selectedNodeId = null,
  expanded = false,
  height = 228,
  onSelectStage,
  onSelectNode,
  onInspectThread,
}: HubHotspotMap3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const [preset, setPreset] = useState<CameraPresetId>("orbit");
  const [autoSpin, setAutoSpin] = useState(true);
  const [canvasFocused, setCanvasFocused] = useState(false);
  const [hovered, setHovered] = useState<{ node: HotspotNode3D; x: number; y: number } | null>(
    null,
  );
  const [isDark, setIsDark] = useState<boolean>(() =>
    typeof document !== "undefined" ? document.documentElement.classList.contains("dark") : true,
  );

  // Camera state in ref for 60fps animation with zero React re-renders per frame
  const camRef = useRef({
    yaw: CAMERA_PRESETS.orbit.yaw,
    pitch: CAMERA_PRESETS.orbit.pitch,
    zoom: CAMERA_PRESETS.orbit.zoom,
    targetYaw: CAMERA_PRESETS.orbit.yaw,
    targetPitch: CAMERA_PRESETS.orbit.pitch,
    targetZoom: CAMERA_PRESETS.orbit.zoom,
    dragging: false,
    movedDuringDrag: false,
    lastX: 0,
    lastY: 0,
    hoverId: null as string | null,
    sizeW: 400,
    sizeH: height,
  });

  const projectedRef = useRef<ProjectedNode[]>([]);
  const stageHitsRef = useRef<ProjectedStageHit[]>([]);
  const autoSpinRef = useRef(autoSpin);
  autoSpinRef.current = autoSpin;

  const activeStageRef = useRef(activeStage);
  activeStageRef.current = activeStage;

  const selectedNodeIdRef = useRef(selectedNodeId);
  selectedNodeIdRef.current = selectedNodeId;

  const isDarkRef = useRef(isDark);
  isDarkRef.current = isDark;

  const effectiveNodes = useMemo<HotspotNode3D[]>(() => {
    if (hotspots && hotspots.length > 0) return hotspots;
    return synthesizeFallbackHotspots(toolStats, thoughtBreakdown, repeatedLoops, assemblyLine);
  }, [hotspots, toolStats, thoughtBreakdown, repeatedLoops, assemblyLine]);

  const worldNodes = useMemo(() => buildWorldNodes(effectiveNodes), [effectiveNodes]);
  const worldNodesRef = useRef(worldNodes);
  worldNodesRef.current = worldNodes;

  // Watch html.dark class so switching Obsidian Dark <-> Crisp White updates immediately
  useEffect(() => {
    if (typeof document === "undefined") return;
    const el = document.documentElement;
    const sync = () => setIsDark(el.classList.contains("dark"));
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(el, { attributes: true, attributeFilter: ["class"] });
    return () => obs.disconnect();
  }, []);

  // Track container dimensions with ResizeObserver for crisp high-DPI backing store
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    const resize = () => {
      const rect = container.getBoundingClientRect();
      const w = Math.max(240, Math.floor(rect.width));
      const h = height;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      camRef.current.sizeW = w;
      camRef.current.sizeH = h;
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    return () => ro.disconnect();
  }, [height]);

  // Main 60fps canvas render loop
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    let rafId = 0;

    const renderFrame = (ts: number) => {
      rafId = window.requestAnimationFrame(renderFrame);
      if (document.hidden) return;

      const cam = camRef.current;
      const w = cam.sizeW;
      const h = cam.sizeH;
      const dpr = canvas.width / Math.max(1, w);

      // Gentle orbit drift when auto-spin is active and user isn't dragging or hovering a sphere
      if (autoSpinRef.current && !cam.dragging && !cam.hoverId) {
        cam.targetYaw += 0.0022;
      }

      // Smooth damped interpolation
      cam.yaw += (cam.targetYaw - cam.yaw) * 0.14;
      cam.pitch += (cam.targetPitch - cam.pitch) * 0.14;
      cam.zoom += (cam.targetZoom - cam.zoom) * 0.16;

      const dark = isDarkRef.current;
      const nodes = worldNodesRef.current;
      const stageFilter = activeStageRef.current;
      const selId = selectedNodeIdRef.current;

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      // Background canvas fill (flat, clean, zero aurora/purple)
      ctx.fillStyle = dark ? "#0f131d" : "#f7f8fa";
      ctx.fillRect(0, 0, w, h);

      // Projection helper
      const cosY = Math.cos(cam.yaw);
      const sinY = Math.sin(cam.yaw);
      const cosP = Math.cos(cam.pitch);
      const sinP = Math.sin(cam.pitch);
      const camDist = 5.35;
      const fovScale = Math.min(w * 0.62, h * 1.48) * cam.zoom;
      const cx = w * 0.5;
      const cy = h * 0.62;

      const project = (x: number, y: number, z: number) => {
        // Shift Y downward slightly so floor sits near lower-middle and tall towers stay in frame
        const y0 = y - 0.42;
        const rx = x * cosY - z * sinY;
        const rz0 = x * sinY + z * cosY;
        const ry = y0 * cosP - rz0 * sinP;
        const rz = y0 * sinP + rz0 * cosP;
        const denom = Math.max(1.2, camDist - rz);
        const s = fovScale / denom;
        return {
          x: cx + rx * s,
          y: cy - ry * s,
          depth: rz,
          scale: s / (fovScale / camDist),
        };
      };

      // 1. Floor heat band (front Z > 0.25 = fail/loop hotspot zone)
      const pFL = project(-1.62, 0, 1.08);
      const pFR = project(1.62, 0, 1.08);
      const pML = project(-1.62, 0, 0.22);
      const pMR = project(1.62, 0, 0.22);
      ctx.beginPath();
      ctx.moveTo(pML.x, pML.y);
      ctx.lineTo(pMR.x, pMR.y);
      ctx.lineTo(pFR.x, pFR.y);
      ctx.lineTo(pFL.x, pFL.y);
      ctx.closePath();
      ctx.fillStyle = dark ? "rgba(220, 38, 38, 0.08)" : "rgba(220, 38, 38, 0.055)";
      ctx.fill();

      // Floor base plane subtle tint
      const pBL = project(-1.62, 0, -1.08);
      const pBR = project(1.62, 0, -1.08);
      ctx.beginPath();
      ctx.moveTo(pBL.x, pBL.y);
      ctx.lineTo(pBR.x, pBR.y);
      ctx.lineTo(pFR.x, pFR.y);
      ctx.lineTo(pFL.x, pFL.y);
      ctx.closePath();
      ctx.fillStyle = dark ? "rgba(20, 24, 36, 0.55)" : "rgba(255, 255, 255, 0.72)";
      ctx.fill();
      ctx.strokeStyle = dark ? "#2a3146" : "#d8dde6";
      ctx.lineWidth = 1;
      ctx.stroke();

      // 2. Floor Grid lines (7 assembly-line X lanes + 5 Z heat slices)
      for (let i = 0; i <= 6; i++) {
        const gx = (i / 6 - 0.5) * 2.86;
        const a = project(gx, 0, -1.08);
        const b = project(gx, 0, 1.08);
        const stId = ASSEMBLY_STAGE_ORDER[i]!.id;
        const isStageActive = stageFilter === stId;
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = isStageActive
          ? dark
            ? "rgba(240, 90, 31, 0.7)"
            : "rgba(217, 72, 15, 0.65)"
          : dark
            ? "rgba(52, 59, 82, 0.58)"
            : "rgba(203, 213, 225, 0.8)";
        ctx.lineWidth = isStageActive ? 1.5 : 0.85;
        ctx.stroke();
      }

      for (let j = 0; j <= 4; j++) {
        const gz = (j / 4 - 0.5) * 2.16;
        const a = project(-1.62, 0, gz);
        const b = project(1.62, 0, gz);
        ctx.beginPath();
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle =
          j === 4
            ? dark
              ? "rgba(239, 68, 68, 0.45)"
              : "rgba(220, 38, 38, 0.35)"
            : dark
              ? "rgba(36, 41, 58, 0.7)"
              : "rgba(225, 228, 235, 0.9)";
        ctx.lineWidth = j === 4 ? 1.2 : 0.75;
        ctx.stroke();
      }

      // 3. Directional assembly-line spine across the floor center
      const spineStart = project(-1.43, 0.01, 0);
      const spineEnd = project(1.43, 0.01, 0);
      ctx.beginPath();
      ctx.moveTo(spineStart.x, spineStart.y);
      ctx.lineTo(spineEnd.x, spineEnd.y);
      ctx.strokeStyle = dark ? "rgba(140, 150, 174, 0.35)" : "rgba(88, 94, 108, 0.3)";
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1.1;
      ctx.stroke();
      ctx.setLineDash([]);

      // 4. Vertical Y Latency axis pillar at back-left corner
      const yBase = project(-1.62, 0, -1.08);
      const yTop = project(-1.62, 1.38, -1.08);
      ctx.beginPath();
      ctx.moveTo(yBase.x, yBase.y);
      ctx.lineTo(yTop.x, yTop.y);
      ctx.strokeStyle = dark ? "#475569" : "#94a3b8";
      ctx.lineWidth = 1.15;
      ctx.stroke();

      // Axis ticks & titles (cleanly placed without colliding with stage labels)
      ctx.font = "600 9px Inter, Segoe UI, system-ui, sans-serif";
      ctx.fillStyle = dark ? "#8c96ae" : "#585e6c";
      ctx.textAlign = "left";
      ctx.fillText("Latency", yTop.x + 5, Math.max(18, yTop.y + 3));

      // Stage labels along front edge (clickable, collision-guarded so zero text overlaps)
      const stageHits: ProjectedStageHit[] = [];
      ctx.font = "600 8.5px Inter, Segoe UI, system-ui, sans-serif";
      ctx.textAlign = "center";
      const drawnLabelXs: number[] = [];
      for (let i = 0; i < ASSEMBLY_STAGE_ORDER.length; i++) {
        const st = ASSEMBLY_STAGE_ORDER[i]!;
        const gx = (i / 6 - 0.5) * 2.86;
        const p = project(gx, 0, 1.32);
        stageHits.push({ stage: st.id, x: p.x, y: p.y });
        const shortWord =
          st.id === "context_read"
            ? "Read"
            : st.id === "reasoning"
              ? "Think"
              : st.id === "doc_drift"
                ? "Drift"
                : st.id === "edit_patch"
                  ? "Edit"
                  : st.id === "build_shell"
                    ? "Shell"
                    : st.id === "wait_poll"
                      ? "Wait"
                      : "Retry";
        const minGap = expanded ? 34 : 26;
        const overlaps = drawnLabelXs.some((prevX) => Math.abs(prevX - p.x) < minGap);
        if (overlaps && stageFilter !== st.id) continue;
        drawnLabelXs.push(p.x);
        const active = stageFilter === st.id;
        ctx.fillStyle = active ? (dark ? "#ff8552" : "#d9480f") : dark ? "#94a3b8" : "#475569";
        ctx.fillText(shortWord, clamp(p.x, 18, w - 18), Math.min(h - 4, p.y + 4));
      }
      stageHitsRef.current = stageHits;

      // 5. Project all hotspot nodes and depth-sort (painter's algorithm: back-to-front)
      const visibleNodes = expanded ? nodes : nodes.filter((wn) => wn.rank < 20);
      const projected: ProjectedNode[] = visibleNodes.map((wn) => {
        const pt = project(wn.wx, wn.wy, wn.wz);
        const fl = project(wn.wx, 0, wn.wz);
        const sr = clamp(wn.baseR * pt.scale * (expanded ? 0.84 : 0.54), 3.2, expanded ? 14 : 9.5);
        return {
          world: wn,
          sx: pt.x,
          sy: pt.y,
          floorX: fl.x,
          floorY: fl.y,
          sr,
          depth: pt.depth,
          scale: pt.scale,
        };
      });

      projected.sort((a, b) => a.depth - b.depth);
      projectedRef.current = projected;

      const pulsePhase = (ts % 2200) / 2200;

      // 6. Draw stems, floor footprints, halo rings, and shaded 3D spheres
      for (const p of projected) {
        const { node } = p.world;
        const dimmed = Boolean(stageFilter && node.stage !== stageFilter);
        const isHover = cam.hoverId === node.id;
        const isSel = selId === node.id;
        const alpha = dimmed ? 0.18 : 1.0;
        const colors = getSphereColors(node.severity, dark);

        ctx.save();
        ctx.globalAlpha = alpha;

        // Vertical drop stem to floor grid
        ctx.beginPath();
        ctx.moveTo(p.floorX, p.floorY);
        ctx.lineTo(p.sx, p.sy);
        ctx.strokeStyle = isHover || isSel ? (dark ? "#f1f5f9" : "#14161a") : colors.stem;
        ctx.lineWidth = isHover || isSel ? 1.6 : 1.05;
        ctx.stroke();

        // Floor contact dot & subtle ellipse
        ctx.beginPath();
        ctx.ellipse(
          p.floorX,
          p.floorY,
          Math.max(2.5, p.sr * 0.45),
          Math.max(1.3, p.sr * 0.2),
          0,
          0,
          Math.PI * 2,
        );
        ctx.fillStyle = `${colors.ring}0.35)`;
        ctx.fill();

        // Animated pulsing halo ring on "hot" hotspots (only when not dimmed)
        if (node.severity === "hot" && !dimmed) {
          const haloR = p.sr + 3 + pulsePhase * (p.sr * 1.15);
          const haloOp = (1 - pulsePhase) * 0.58;
          ctx.beginPath();
          ctx.arc(p.sx, p.sy, haloR, 0, Math.PI * 2);
          ctx.strokeStyle = `${colors.ring}${haloOp.toFixed(3)})`;
          ctx.lineWidth = 1.5;
          ctx.stroke();

          // Subtle floor ripple
          ctx.beginPath();
          ctx.ellipse(
            p.floorX,
            p.floorY,
            p.sr * (0.5 + pulsePhase * 0.9),
            p.sr * (0.22 + pulsePhase * 0.36),
            0,
            0,
            Math.PI * 2,
          );
          ctx.strokeStyle = `${colors.ring}${(haloOp * 0.65).toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.stroke();
        }

        // Radial specular 3D sphere shading
        const grad = ctx.createRadialGradient(
          p.sx - p.sr * 0.32,
          p.sy - p.sr * 0.34,
          p.sr * 0.1,
          p.sx,
          p.sy,
          p.sr,
        );
        grad.addColorStop(0, colors.hi);
        grad.addColorStop(0.5, colors.mid);
        grad.addColorStop(1, colors.rim);

        ctx.beginPath();
        ctx.arc(p.sx, p.sy, p.sr, 0, Math.PI * 2);
        ctx.fillStyle = grad;
        ctx.fill();

        // Crisp rim stroke
        ctx.lineWidth = isHover || isSel ? 2.1 : 0.85;
        ctx.strokeStyle =
          isHover || isSel
            ? dark
              ? "#ffffff"
              : "#0f172a"
            : dark
              ? "rgba(255,255,255,0.22)"
              : "rgba(15,23,42,0.16)";
        ctx.stroke();

        ctx.restore();
      }

      // 7. Crisp non-overlapping labels (top 2 in compact view, top 6 in expanded, plus hovered/selected)
      const labelLimit = expanded ? 6 : 2;
      const labeledBoxes: Array<{ x: number; y: number; w: number; h: number }> = [];
      const labelCandidates = [...projected]
        .filter((p) => {
          const dimmed = Boolean(stageFilter && p.world.node.stage !== stageFilter);
          if (dimmed) return false;
          return (
            p.world.rank < labelLimit ||
            p.world.node.id === cam.hoverId ||
            p.world.node.id === selId
          );
        })
        .sort((a, b) => {
          const aPri =
            a.world.node.id === cam.hoverId ? -2 : a.world.node.id === selId ? -1 : a.world.rank;
          const bPri =
            b.world.node.id === cam.hoverId ? -2 : b.world.node.id === selId ? -1 : b.world.rank;
          return aPri - bPri;
        });

      ctx.font = "600 10px Inter, Segoe UI, system-ui, sans-serif";
      for (const p of labelCandidates) {
        const { node } = p.world;
        const shortName = node.label.length > 18 ? `${node.label.slice(0, 17)}…` : node.label;
        const tag = `${shortName} · ${fmtMs(node.totalMs)}`;
        const tw = ctx.measureText(tag).width + 10;
        const th = 16;
        const lx = clamp(p.sx - tw / 2, 6, w - tw - 6);
        const ly = clamp(p.sy - p.sr - th - 5, 6, h - th - 6);

        const collides =
          node.id !== cam.hoverId &&
          labeledBoxes.some(
            (b) =>
              lx < b.x + b.w + 3 && lx + tw + 3 > b.x && ly < b.y + b.h + 2 && ly + th + 2 > b.y,
          );
        if (collides) continue;
        labeledBoxes.push({ x: lx, y: ly, w: tw, h: th });

        drawRoundedRect(ctx, lx, ly, tw, th, 4);
        ctx.fillStyle = dark ? "rgba(20, 24, 36, 0.9)" : "rgba(255, 255, 255, 0.92)";
        ctx.fill();
        ctx.strokeStyle =
          node.severity === "hot"
            ? dark
              ? "rgba(248,113,113,0.55)"
              : "rgba(220,38,38,0.45)"
            : dark
              ? "rgba(52,59,82,0.9)"
              : "rgba(203,213,225,0.95)";
        ctx.lineWidth = 0.9;
        ctx.stroke();

        ctx.fillStyle = dark ? "#f1f5f9" : "#14161a";
        ctx.textAlign = "left";
        ctx.fillText(tag, lx + 5, ly + 11.2);
      }

      // Empty state message if no telemetry yet
      if (projected.length === 0) {
        ctx.fillStyle = dark ? "#8c96ae" : "#585e6c";
        ctx.font = "500 12px Inter, Segoe UI, system-ui, sans-serif";
        ctx.textAlign = "center";
        ctx.fillText("No hotspot telemetry in this window yet", w / 2, h / 2);
      }

      ctx.restore();
    };

    rafId = window.requestAnimationFrame(renderFrame);
    return () => window.cancelAnimationFrame(rafId);
  }, [expanded]);

  const applyPreset = (id: CameraPresetId) => {
    setPreset(id);
    const p = CAMERA_PRESETS[id];
    camRef.current.targetYaw = p.yaw;
    camRef.current.targetPitch = p.pitch;
    camRef.current.targetZoom = p.zoom;
    if (id !== "orbit") setAutoSpin(false);
  };

  const resetCamera = () => {
    setPreset("orbit");
    camRef.current.targetYaw = CAMERA_PRESETS.orbit.yaw;
    camRef.current.targetPitch = CAMERA_PRESETS.orbit.pitch;
    camRef.current.targetZoom = CAMERA_PRESETS.orbit.zoom;
    setAutoSpin(true);
  };

  const adjustZoom = (delta: number) => {
    camRef.current.targetZoom = clamp(camRef.current.targetZoom + delta, 0.72, 1.85);
  };

  const hitTestNode = (x: number, y: number): ProjectedNode | null => {
    const arr = projectedRef.current;
    for (let i = arr.length - 1; i >= 0; i--) {
      const p = arr[i]!;
      const dx = x - p.sx;
      const dy = y - p.sy;
      const r = Math.max(p.sr + 5, 11);
      if (dx * dx + dy * dy <= r * r) return p;
    }
    return null;
  };

  const hitTestStage = (x: number, y: number): AssemblyStageId | null => {
    for (const s of stageHitsRef.current) {
      if (Math.abs(x - s.x) <= 24 && Math.abs(y - s.y) <= 11) return s.stage;
    }
    return null;
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    setCanvasFocused(true);
    camRef.current.dragging = true;
    camRef.current.movedDuringDrag = false;
    camRef.current.lastX = e.clientX;
    camRef.current.lastY = e.clientY;
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;

    if (camRef.current.dragging) {
      const dx = e.clientX - camRef.current.lastX;
      const dy = e.clientY - camRef.current.lastY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
        camRef.current.movedDuringDrag = true;
        setAutoSpin(false);
      }
      camRef.current.targetYaw += dx * 0.0085;
      camRef.current.targetPitch = clamp(camRef.current.targetPitch + dy * 0.007, 0.04, 1.42);
      camRef.current.lastX = e.clientX;
      camRef.current.lastY = e.clientY;
      return;
    }

    const hit = hitTestNode(x, y);
    if (hit) {
      camRef.current.hoverId = hit.world.node.id;
      setHovered({ node: hit.world.node, x: hit.sx, y: hit.sy });
      e.currentTarget.style.cursor = "pointer";
    } else {
      camRef.current.hoverId = null;
      if (hovered) setHovered(null);
      const stHit = hitTestStage(x, y);
      e.currentTarget.style.cursor = stHit ? "pointer" : "grab";
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const wasMoved = camRef.current.movedDuringDrag;
    camRef.current.dragging = false;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!wasMoved) {
      const rect = e.currentTarget.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const hit = hitTestNode(x, y);
      if (hit) {
        onSelectNode?.(hit.world.node);
        return;
      }
      const stHit = hitTestStage(x, y);
      if (stHit) {
        onSelectStage?.(activeStage === stHit ? "" : stHit);
      }
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    // Only intercept wheel when user has clicked/focused the 3D map or holds Ctrl/Meta so page scroll isn't trapped
    if (!canvasFocused && !e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.1 : -0.1;
    adjustZoom(delta);
  };

  const hotCount = effectiveNodes.filter((n) => n.severity === "hot").length;

  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between gap-1">
        <div className="inline-flex items-center gap-0.5 rounded-md bg-muted/60 p-0.5 text-[10px]">
          {(Object.keys(CAMERA_PRESETS) as CameraPresetId[]).map((id) => {
            const active = preset === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => applyPreset(id)}
                className={`rounded px-1.5 py-0.5 font-medium transition-colors ${
                  active
                    ? "bg-card text-foreground shadow-[0_1px_1px_rgba(0,0,0,0.08)]"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {CAMERA_PRESETS[id].label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1 text-[10px]">
          <button
            type="button"
            onClick={() => setAutoSpin((s) => !s)}
            className={`rounded border px-1.5 py-0.5 font-medium transition-colors ${
              autoSpin
                ? "border-orange-500/40 bg-orange-500/12 text-orange-700 dark:text-orange-300"
                : "border-border/80 bg-card text-muted-foreground hover:text-foreground"
            }`}
          >
            Spin
          </button>
          <button
            type="button"
            onClick={resetCamera}
            className="rounded border border-border/80 bg-card px-1.5 py-0.5 font-medium text-muted-foreground hover:text-foreground"
          >
            Reset
          </button>
        </div>
      </div>

      <div
        ref={containerRef}
        className="relative w-full overflow-hidden rounded-lg border border-border/80 select-none"
        style={{ height }}
        onMouseLeave={() => {
          camRef.current.hoverId = null;
          setHovered(null);
          setCanvasFocused(false);
        }}
      >
        <canvas
          ref={canvasRef}
          className="block touch-none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onWheel={handleWheel}
        />

        {/* Compact axis legend overlay */}
        <div className="pointer-events-none absolute top-1.5 left-2 flex flex-wrap items-center gap-2 text-[10px] text-muted-foreground">
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-red-500" />
            Hot ({hotCount})
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-amber-500" />
            Warn
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="size-1.5 rounded-full bg-blue-500" />
            Normal
          </span>
        </div>

        {/* Interactive Hover Tooltip */}
        {hovered ? (
          <div
            className="pointer-events-none absolute z-20 w-56 rounded-lg border border-border bg-card/95 px-2.5 py-2 text-[11px] text-foreground shadow-md backdrop-blur-xs"
            style={{
              left:
                hovered.x > camRef.current.sizeW * 0.56
                  ? Math.max(8, hovered.x - 236)
                  : Math.min(camRef.current.sizeW - 232, hovered.x + 14),
              top:
                hovered.y > height * 0.55
                  ? Math.max(8, hovered.y - 122)
                  : Math.min(height - 118, hovered.y + 10),
            }}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-semibold text-foreground">{hovered.node.label}</span>
              <span
                className={`shrink-0 rounded px-1 py-0.5 text-[9.5px] font-semibold ${
                  hovered.node.severity === "hot"
                    ? "bg-red-500/15 text-red-700 dark:text-red-300"
                    : hovered.node.severity === "warn"
                      ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                      : "bg-blue-500/15 text-blue-700 dark:text-blue-300"
                }`}
              >
                {hovered.node.stageLabel}
              </span>
            </div>
            <div className="mt-0.5 truncate text-[10.5px] text-muted-foreground">
              {hovered.node.project}
              {hovered.node.detail ? ` · ${hovered.node.detail}` : ""}
            </div>
            <div className="mt-1.5 grid grid-cols-3 gap-x-2 gap-y-1 border-t border-border/70 pt-1.5 text-[10px] tabular-nums">
              <div>
                <span className="text-muted-foreground">Calls: </span>
                <span className="font-semibold">{fmtCompact(hovered.node.calls)}</span>
              </div>
              <div>
                <span className="text-muted-foreground">Fail: </span>
                <span
                  className={
                    hovered.node.failPct >= 15 ? "font-semibold text-destructive" : "font-semibold"
                  }
                >
                  {hovered.node.failPct}%
                </span>
              </div>
              <div>
                <span className="text-muted-foreground">Loops: </span>
                <span className="font-semibold">{hovered.node.loops}x</span>
              </div>
              <div>
                <span className="text-muted-foreground">P95: </span>
                <span className="font-semibold">{fmtMs(hovered.node.p95Ms)}</span>
              </div>
              <div className="col-span-2">
                <span className="text-muted-foreground">Wasted: </span>
                <span className="font-semibold text-amber-600 dark:text-amber-400">
                  {fmtMs(hovered.node.wastedMs)} / {fmtMs(hovered.node.totalMs)}
                </span>
              </div>
            </div>
            {hovered.node.sampleThreadId && onInspectThread ? (
              <div className="mt-1 truncate text-[10px] text-orange-600 dark:text-orange-400">
                Click sphere to filter or inspect thread
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="flex items-center justify-between gap-2 text-[10.5px] text-muted-foreground">
        <span className="truncate">Drag to orbit 3D · Click sphere or floor stage to filter</span>
        <span className="shrink-0 tabular-nums">
          {effectiveNodes.length} hotspots · X:Stage · Y:Latency · Z:Fail Heat
        </span>
      </div>
    </div>
  );
}
