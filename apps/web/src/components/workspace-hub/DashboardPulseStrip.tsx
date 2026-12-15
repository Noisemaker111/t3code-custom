import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  fmtCompact,
  fmtDetroit,
  fmtMs,
  hubGet,
  hubPeek,
  prefetchHubBootstrap,
  type AssemblyLineStage,
  type CloudflareSitesResponse,
  type HotspotNode3D,
  type InsightsReport,
  type QuotasResponse,
  type SpendResponse,
} from "./hubApi";

function pickTopHotspot(insights: InsightsReport | null): {
  headline: string;
  detail: string;
  tone: "default" | "warn" | "err";
} {
  if (!insights) {
    return { headline: "…", detail: "Scanning assembly line", tone: "default" };
  }

  const sevRank = (s: "ok" | "warn" | "hot") => (s === "hot" ? 2 : s === "warn" ? 1 : 0);

  const hotspots: HotspotNode3D[] = insights.hotspots3d ?? [];
  const topHotspot = [...hotspots].sort(
    (a, b) => sevRank(b.severity) - sevRank(a.severity) || b.wastedMs - a.wastedMs || b.calls - a.calls,
  )[0];

  if (topHotspot && (topHotspot.severity !== "ok" || topHotspot.wastedMs > 0)) {
    return {
      headline:
        topHotspot.wastedMs > 0
          ? `${fmtMs(topHotspot.wastedMs)} waste`
          : `${topHotspot.stageLabel}`,
      detail: `${topHotspot.project} · ${topHotspot.label}`,
      tone: topHotspot.severity === "hot" ? "err" : topHotspot.severity === "warn" ? "warn" : "default",
    };
  }

  const stages: AssemblyLineStage[] = insights.assemblyLine ?? [];
  const topStage = [...stages].sort(
    (a, b) => sevRank(b.severity) - sevRank(a.severity) || b.wastedMs - a.wastedMs || b.failPct - a.failPct,
  )[0];

  if (topStage && (topStage.severity !== "ok" || topStage.wastedMs > 0)) {
    return {
      headline:
        topStage.wastedMs > 0
          ? `${fmtMs(topStage.wastedMs)} · ${topStage.label}`
          : `${topStage.label} (${topStage.failPct}%)`,
      detail: topStage.topProject
        ? `${topStage.topProject}${topStage.topTool ? ` · ${topStage.topTool}` : ""}`
        : `${topStage.count} ops · ${topStage.failPct}% fail`,
      tone: topStage.severity === "hot" ? "err" : topStage.severity === "warn" ? "warn" : "default",
    };
  }

  const topLead = insights.leads?.[0];
  return {
    headline: `${insights.totals.failedCommands} fail${insights.totals.failedCommands === 1 ? "" : "s"}`,
    detail: topLead ? topLead.title : `${insights.threadsScanned} threads clear`,
    tone: insights.totals.failedCommands > 15 ? "warn" : "default",
  };
}

export function DashboardPulseStrip({ projectId }: { projectId: string | null }) {
  const navigate = useNavigate();
  const qs = projectId ? `&projectId=${encodeURIComponent(projectId)}` : "";
  const insightsPath = `/api/tokens/insights?days=3${qs}`;

  const [sites, setSites] = useState<CloudflareSitesResponse | null>(() =>
    hubPeek<CloudflareSitesResponse>("/api/telemetry/sites?days=7"),
  );
  const [spend, setSpend] = useState<SpendResponse | null>(() =>
    hubPeek<SpendResponse>("/api/telemetry/spend"),
  );
  const [quotas, setQuotas] = useState<QuotasResponse | null>(() =>
    hubPeek<QuotasResponse>("/api/tokens/quotas"),
  );
  const [insights, setInsights] = useState<InsightsReport | null>(
    () =>
      hubPeek<InsightsReport>(insightsPath) ??
      hubPeek<InsightsReport>("/api/tokens/insights?days=3"),
  );
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const cachedInsights =
      hubPeek<InsightsReport>(insightsPath) ??
      hubPeek<InsightsReport>("/api/tokens/insights?days=3");
    if (cachedInsights) setInsights(cachedInsights);

    const hasAnyCached = Boolean(
      hubPeek("/api/telemetry/sites?days=7") ||
        hubPeek("/api/telemetry/spend") ||
        hubPeek("/api/tokens/quotas") ||
        cachedInsights,
    );

    void prefetchHubBootstrap().then(() => {
      if (cancelled) return;
      const bSites = hubPeek<CloudflareSitesResponse>("/api/telemetry/sites?days=7");
      if (bSites) {
        setOffline(false);
        setSites((prev) => prev ?? bSites);
      }
      const bSpend = hubPeek<SpendResponse>("/api/telemetry/spend");
      if (bSpend) {
        setOffline(false);
        setSpend((prev) => prev ?? bSpend);
      }
      const bQuotas = hubPeek<QuotasResponse>("/api/tokens/quotas");
      if (bQuotas) {
        setOffline(false);
        setQuotas((prev) => prev ?? bQuotas);
      }
      const bInsights = hubPeek<InsightsReport>(insightsPath) ?? hubPeek<InsightsReport>("/api/tokens/insights?days=3");
      if (bInsights) {
        setOffline(false);
        setInsights((prev) => prev ?? bInsights);
      }
    });

    let failedCount = 0;
    const onErr = () => {
      failedCount++;
      if (!cancelled && failedCount >= 4 && !hasAnyCached) {
        setOffline(true);
      }
    };

    void hubGet<CloudflareSitesResponse>("/api/telemetry/sites?days=7")
      .then((d) => {
        if (!cancelled) {
          setOffline(false);
          setSites(d);
        }
      })
      .catch(onErr);
    void hubGet<SpendResponse>("/api/telemetry/spend")
      .then((d) => {
        if (!cancelled) {
          setOffline(false);
          setSpend(d);
        }
      })
      .catch(onErr);
    void hubGet<QuotasResponse>("/api/tokens/quotas")
      .then((d) => {
        if (!cancelled) {
          setOffline(false);
          setQuotas(d);
        }
      })
      .catch(onErr);
    void hubGet<InsightsReport>(insightsPath)
      .then((d) => {
        if (!cancelled) {
          setOffline(false);
          setInsights(d);
        }
      })
      .catch(onErr);

    return () => {
      cancelled = true;
    };
  }, [insightsPath]);

  if (offline) {
    return (
      <div className="mt-4 rounded-xl border border-border bg-card/80 px-3.5 py-2.5 text-xs text-muted-foreground">
        Local data service is not running on port 3775. Start it with{" "}
        <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">
          bun tools/hub.ts serve
        </code>{" "}
        in customize to populate Telemetry, Analytics, Token Control, and Whiteboard.
      </div>
    );
  }

  const anoms = spend?.data?.anomalies ?? [];
  const pools = (quotas?.data?.pools ?? []).filter((p) => typeof p.usedPct === "number");
  const topPool = [...pools].sort((a, b) => (b.usedPct ?? 0) - (a.usedPct ?? 0))[0];
  const topPoolPct = topPool ? Math.round(topPool.usedPct ?? 0) : null;
  const hotspot = pickTopHotspot(insights);

  return (
    <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
      <button
        type="button"
        onClick={() => void navigate({ to: "/analytics" })}
        className="flex flex-col gap-0.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25"
      >
        <span className="text-[11px] font-medium text-muted-foreground">All sites (7d)</span>
        <span className="text-base font-semibold tabular-nums text-foreground">
          {sites ? `${fmtCompact(sites.totals.pageViews)} views` : "…"}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {sites
            ? `${fmtCompact(sites.totals.uniques)} uniques · ${sites.sites.length} domains`
            : "Syncing Cloudflare"}
        </span>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/telemetry" })}
        className="flex flex-col gap-0.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25"
      >
        <span className="text-[11px] font-medium text-muted-foreground">Spend guardrails</span>
        <span
          className={`text-base font-semibold tabular-nums ${
            anoms.length > 0 ? "text-destructive" : "text-foreground"
          }`}
        >
          {spend ? (anoms.length > 0 ? `${anoms.length} alert${anoms.length === 1 ? "" : "s"}` : "Clear") : "…"}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {anoms[0]?.message ?? (spend ? "Within Cloudflare, GH, GCP caps" : "Checking spend")}
        </span>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/token-control" })}
        className="flex flex-col gap-0.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25"
      >
        <span className="text-[11px] font-medium text-muted-foreground">Highest plan pool</span>
        <span
          className={`text-base font-semibold tabular-nums ${
            topPoolPct !== null && topPoolPct >= 90
              ? "text-destructive"
              : topPoolPct !== null && topPoolPct >= 70
                ? "text-amber-600 dark:text-amber-400"
                : "text-foreground"
          }`}
        >
          {topPoolPct !== null ? `${topPoolPct}%` : "…"}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {topPool ? `${topPool.name} · ${fmtDetroit(topPool.resetsAt, false)}` : "Syncing quotas"}
        </span>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/token-control" })}
        className="flex flex-col gap-0.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25"
      >
        <span className="text-[11px] font-medium text-muted-foreground">Assembly hotspot (3d)</span>
        <span
          className={`truncate text-base font-semibold tabular-nums ${
            hotspot.tone === "err"
              ? "text-destructive"
              : hotspot.tone === "warn"
                ? "text-amber-600 dark:text-amber-400"
                : "text-foreground"
          }`}
        >
          {hotspot.headline}
        </span>
        <span className="truncate text-[11px] text-muted-foreground" title={hotspot.detail}>
          {hotspot.detail}
        </span>
      </button>
    </div>
  );
}
