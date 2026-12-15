import { useEffect, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import {
  fmtCompact,
  fmtDetroit,
  hubGet,
  type CloudflareSitesResponse,
  type InsightsReport,
  type QuotasResponse,
  type SpendResponse,
} from "./hubApi";

export function DashboardPulseStrip({ projectId }: { projectId: string | null }) {
  const navigate = useNavigate();
  const [sites, setSites] = useState<CloudflareSitesResponse | null>(null);
  const [spend, setSpend] = useState<SpendResponse | null>(null);
  const [quotas, setQuotas] = useState<QuotasResponse | null>(null);
  const [insights, setInsights] = useState<InsightsReport | null>(null);
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const qs = projectId ? `&projectId=${encodeURIComponent(projectId)}` : "";
    let failedCount = 0;
    const onErr = () => {
      failedCount++;
      if (!cancelled && failedCount >= 4) setOffline(true);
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
    void hubGet<InsightsReport>(`/api/tokens/insights?days=3${qs}`)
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
  }, [projectId]);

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
  const topLead = insights?.leads?.[0];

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
          {sites ? `${fmtCompact(sites.totals.uniques)} uniques · ${sites.sites.length} domains` : "Loading Cloudflare"}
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
        <span className="text-base font-semibold tabular-nums text-foreground">
          {topPool ? `${Math.round(topPool.usedPct ?? 0)}%` : "…"}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {topPool ? `${topPool.name} · ${fmtDetroit(topPool.resetsAt, false)}` : "Loading quotas"}
        </span>
      </button>

      <button
        type="button"
        onClick={() => void navigate({ to: "/token-control" })}
        className="flex flex-col gap-0.5 rounded-xl border border-border bg-card px-3 py-2.5 text-left transition-colors hover:border-foreground/25"
      >
        <span className="text-[11px] font-medium text-muted-foreground">Top outlier (3d)</span>
        <span className="text-base font-semibold tabular-nums text-foreground">
          {insights ? `${insights.totals.failedCommands} fails` : "…"}
        </span>
        <span className="truncate text-[11px] text-muted-foreground">
          {topLead ? topLead.title : "Scanning thoughts & tools"}
        </span>
      </button>
    </div>
  );
}
