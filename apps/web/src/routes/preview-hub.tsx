import { createFileRoute } from "@tanstack/react-router";
import {
  ActivityIcon,
  BarChart3Icon,
  DatabaseIcon,
  HomeIcon,
  PresentationIcon,
  SearchIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { AnalyticsPage } from "../components/workspace-hub/AnalyticsPage";
import { DashboardPulseStrip } from "../components/workspace-hub/DashboardPulseStrip";
import { TelemetryPage } from "../components/workspace-hub/TelemetryPage";
import { TokenControlPage } from "../components/workspace-hub/TokenControlPage";
import { WhiteboardPage } from "../components/workspace-hub/WhiteboardPage";
import { hubGet } from "../components/workspace-hub/hubApi";
import { SidebarProvider } from "../components/ui/sidebar";

type PreviewTab = "dashboard" | "telemetry" | "analytics" | "token-control" | "whiteboard";

export const Route = createFileRoute("/preview-hub")({
  validateSearch: (raw: Record<string, unknown>): { tab?: PreviewTab } => {
    const t = raw.tab;
    if (
      t === "dashboard" ||
      t === "telemetry" ||
      t === "analytics" ||
      t === "token-control" ||
      t === "whiteboard"
    ) {
      return { tab: t };
    }
    return {};
  },
  component: PreviewHubPage,
});

function PreviewHubPage() {
  const search = Route.useSearch();
  const [tab, setTab] = useState<PreviewTab>(search.tab ?? "telemetry");
  const [projects, setProjects] = useState<
    Array<{ id: string; title: string; runningCount: number; threadCount: number }>
  >([]);

  useEffect(() => {
    if (search.tab) setTab(search.tab);
  }, [search.tab]);

  useEffect(() => {
    void hubGet<{
      projects: Array<{ id: string; title: string; runningCount: number; threadCount: number }>;
    }>("/api/projects")
      .then((res) => setProjects((res.projects ?? []).filter((p) => p.title !== "No project")))
      .catch(() => {});
  }, []);

  const navItems: Array<{ id: PreviewTab; label: string; icon: typeof HomeIcon }> = [
    { id: "dashboard", label: "Dashboard", icon: HomeIcon },
    { id: "telemetry", label: "Telemetry", icon: ActivityIcon },
    { id: "analytics", label: "Analytics", icon: BarChart3Icon },
    { id: "token-control", label: "Token Control", icon: DatabaseIcon },
    { id: "whiteboard", label: "Whiteboard", icon: PresentationIcon },
  ];

  return (
    <SidebarProvider>
      <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
        <aside className="flex w-[240px] shrink-0 flex-col border-r border-border bg-[#f8f9fb] px-2.5 py-2.5 dark:bg-[#111520]">
          <div className="mb-2 flex items-center gap-2 px-1.5 py-1">
            <span className="text-sm font-bold tracking-tight">T3</span>
            <span className="text-sm font-medium text-muted-foreground">Code</span>
          </div>

          <div className="mb-2 flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs text-muted-foreground">
            <SearchIcon className="size-3.5" />
            <span>Search projects…</span>
          </div>

          <nav className="flex flex-col gap-0.5 border-b border-border/80 pb-2.5">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={`flex h-8 items-center gap-2.5 rounded-lg border px-2.5 text-[13px] font-medium transition-colors ${
                    active
                      ? "border-blue-300 bg-blue-50 text-blue-700 dark:border-blue-600/60 dark:bg-blue-950/50 dark:text-blue-300"
                      : "border-transparent text-muted-foreground hover:bg-muted/70 hover:text-foreground"
                  }`}
                >
                  <Icon className="size-4 shrink-0" />
                  <span className="truncate">{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="mt-2.5 mb-1 px-2 text-[11px] font-semibold text-muted-foreground">
            Projects
          </div>
          <div className="flex-1 space-y-0.5 overflow-y-auto">
            {projects.slice(0, 14).map((p) => (
              <div
                key={p.id}
                className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-[12.5px] hover:bg-muted/60"
              >
                <span className="truncate font-medium text-foreground">{p.title}</span>
                {p.runningCount > 0 ? (
                  <span className="shrink-0 text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                    Working {p.runningCount}
                  </span>
                ) : (
                  <span className="shrink-0 text-[11px] tabular-nums text-muted-foreground">
                    {p.threadCount}
                  </span>
                )}
              </div>
            ))}
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          {tab === "telemetry" ? (
            <TelemetryPage />
          ) : tab === "analytics" ? (
            <AnalyticsPage />
          ) : tab === "token-control" ? (
            <TokenControlPage />
          ) : tab === "whiteboard" ? (
            <WhiteboardPage />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center bg-background px-6">
              <div className="w-full max-w-2xl">
                <h1 className="text-center text-3xl font-medium tracking-tight text-foreground">
                  What should we build in <strong className="font-semibold">customize</strong>?
                </h1>
                <p className="mt-1.5 text-center text-sm text-muted-foreground">
                  or start without a project
                </p>
                <div className="mt-5 rounded-2xl border border-border bg-card p-4 shadow-xs">
                  <div className="min-h-20 text-sm text-muted-foreground">
                    Ask to build, debug, audit, or check anything…
                  </div>
                  <div className="mt-3 flex items-center justify-between text-xs text-muted-foreground">
                    <span>Current checkout · main · Full access</span>
                    <span className="inline-flex size-7 items-center justify-center rounded-full bg-foreground text-background">
                      ↑
                    </span>
                  </div>
                </div>
                <DashboardPulseStrip projectId={null} />
              </div>
            </div>
          )}
        </div>
      </div>
    </SidebarProvider>
  );
}
