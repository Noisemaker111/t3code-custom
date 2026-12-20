import { useCallback, useEffect, useMemo, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  ExternalLinkIcon,
  InfoIcon,
  PenToolIcon,
  PlayIcon,
  RefreshCwIcon,
  SquareIcon,
  FolderSyncIcon,
} from "lucide-react";
import { isElectron } from "../../env";
import { useProjects } from "../../state/entities";
import { SidebarInset } from "../ui/sidebar";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { HubBadge, HubButton } from "./ui";
import { hubGet, hubPost } from "./hubApi";

interface QuiltProjectSummary {
  id: string;
  name: string;
  deviceType: string;
  kind?: string;
  screenCount?: number;
  updatedAt?: string;
  url: string;
}

interface DesignStatusResponse {
  fetchedAt: string;
  engine: "quilt";
  installed: boolean;
  built: boolean;
  installDir: string;
  homeDir: string;
  running: boolean;
  managedPid: number | null;
  url: string;
  previewUrl: string;
  mcpUrl: string;
  health?: {
    llm?: string;
    model?: string;
    database?: string;
    version?: string;
  };
  error?: string;
  projects: QuiltProjectSummary[];
}

const ALTERNATIVES = [
  {
    name: "Quilt (Active)",
    license: "Apache-2.0",
    why: "Single local process, zero login wall, embedded Postgres (PGlite), real multi-screen HTML canvas, clickable prototypes, design systems, and 57 MCP tools on loopback.",
    badge: "Embedded",
  },
  {
    name: "Doop",
    license: "AGPL-3.0",
    why: "Most popular open-source Paper.design alternative (2.8k★) with multiplayer cursors, HTML frames, and design memory — heavier SaaS stack with OAuth/auth walls.",
    badge: "Team/Self-host",
  },
  {
    name: "OP Studio",
    license: "MIT",
    why: "Native Rust vector + prototype + editable 3D GLB editor (7.7k★) with .op JSON files in git and built-in MCP. Great companion for native vector/3D work.",
    badge: "Desktop + 3D",
  },
  {
    name: "pen.dev",
    license: "Proprietary",
    why: "Closed-source polished editor (formerly pencil.dev), but Free plan caps agent/MCP designing at 5 days/month ($16/user/mo Pro for daily agent use).",
    badge: "5 free days/mo",
  },
];

export function DesignPage() {
  const t3Projects = useProjects();
  const [status, setStatus] = useState<DesignStatusResponse | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>("");
  const [starting, setStarting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [showAlternatives, setShowAlternatives] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [iframeKey, setIframeKey] = useState(0);

  const loadStatus = useCallback(async () => {
    try {
      const res = await hubGet<DesignStatusResponse>("/api/design/status", { force: true });
      setStatus(res);
      setError(res.error ?? null);
      if (res.running && res.projects.length > 0) {
        setSelectedProjectId((cur) => {
          if (cur && res.projects.some((p) => p.id === cur)) return cur;
          return res.projects[0]!.id;
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not reach customize hub");
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  const handleStart = async () => {
    setStarting(true);
    setError(null);
    try {
      const res = await hubPost<DesignStatusResponse>("/api/design/start", {});
      setStatus(res);
      if (res.error) setError(res.error);
      if (res.running && res.projects.length > 0 && !selectedProjectId) {
        setSelectedProjectId(res.projects[0]!.id);
      }
      setIframeKey((k) => k + 1);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start design server");
    } finally {
      setStarting(false);
    }
  };

  const handleStop = async () => {
    try {
      await hubPost("/api/design/stop", {});
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to stop design server");
    }
  };

  const handleSyncProjects = async () => {
    setSyncing(true);
    setError(null);
    try {
      const names = t3Projects
        .map((p) => p.title)
        .filter((n) => n && n.trim().length > 0);
      await hubPost("/api/design/sync-projects", { names });
      await loadStatus();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to sync projects");
    } finally {
      setSyncing(false);
    }
  };

  const handleCopyMcp = async () => {
    const mcpUrl = status?.mcpUrl ?? "http://127.0.0.1:3100/mcp";
    const snippet = `claude mcp add --transport http quilt ${mcpUrl}`;
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const unsyncedCount = useMemo(() => {
    if (!status?.running) return t3Projects.length;
    const existing = new Set(status.projects.map((p) => p.name.trim().toLowerCase()));
    return t3Projects.filter((p) => p.title && !existing.has(p.title.trim().toLowerCase())).length;
  }, [status, t3Projects]);

  const activeProject = useMemo(
    () => status?.projects.find((p) => p.id === selectedProjectId) ?? status?.projects[0] ?? null,
    [status, selectedProjectId],
  );

  const iframeSrc = activeProject
    ? activeProject.url
    : status?.url
      ? `${status.url}/`
      : "http://127.0.0.1:3100/";

  return (
    <SidebarInset className="flex h-dvh min-w-0 flex-col bg-background">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between gap-2 border-b border-border/70 px-3"
      >
        <div className="flex min-w-0 items-center gap-2">
          <PenToolIcon className="size-4 shrink-0 text-foreground" />
          <span className="text-[13.5px] font-semibold text-foreground">Design</span>
          <HubBadge tone={status?.running ? "ok" : starting ? "warn" : "neutral"}>
            {status?.running ? "Quilt live" : starting ? "Starting…" : "Stopped"}
          </HubBadge>

          {status?.running && status.projects.length > 0 ? (
            <select
              aria-label="Select design project"
              value={activeProject?.id ?? ""}
              onChange={(e) => {
                setSelectedProjectId(e.target.value);
              }}
              className="h-7 max-w-[220px] rounded-md border border-border bg-card px-2 text-[12px] text-foreground outline-none focus:border-foreground/40"
            >
              {status.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {status?.running ? (
            <>
              <HubButton
                onClick={() => void handleSyncProjects()}
                disabled={syncing}
                title="Create matching Quilt design boards for every T3 project"
              >
                <FolderSyncIcon className="mr-1 inline size-3.5" />
                {syncing
                  ? "Syncing…"
                  : unsyncedCount > 0
                    ? `Sync ${unsyncedCount} ${unsyncedCount === 1 ? "project" : "projects"}`
                    : "Synced"}
              </HubButton>
              <HubButton onClick={() => void handleCopyMcp()} title="Copy MCP connect command">
                {copiedMcp ? (
                  <>
                    <CheckIcon className="mr-1 inline size-3.5" />
                    Copied MCP
                  </>
                ) : (
                  <>
                    <CopyIcon className="mr-1 inline size-3.5" />
                    MCP
                  </>
                )}
              </HubButton>
              <HubButton
                onClick={() => setIframeKey((k) => k + 1)}
                title="Reload design canvas"
              >
                <RefreshCwIcon className="size-3.5" />
              </HubButton>
              <a
                href={iframeSrc}
                target="_blank"
                rel="noreferrer"
                title="Open Quilt in browser"
                className="inline-flex h-7 items-center gap-1 rounded-md border border-border bg-card px-2 text-[12px] font-medium text-foreground transition-colors hover:bg-muted"
              >
                <ExternalLinkIcon className="size-3.5" />
              </a>
              <HubButton onClick={() => void handleStop()} title="Stop local Quilt server">
                <SquareIcon className="size-3.5" />
              </HubButton>
            </>
          ) : (
            <HubButton onClick={() => void handleStart()} disabled={starting || !status?.built}>
              <PlayIcon className="mr-1 inline size-3.5" />
              {starting ? "Starting…" : "Start Quilt"}
            </HubButton>
          )}
          <HubButton
            onClick={() => setShowAlternatives((s) => !s)}
            title="Compare open-source Paper & pen.dev alternatives"
          >
            <InfoIcon className="size-3.5" />
          </HubButton>
        </div>
      </WorkspacePageHeader>

      {showAlternatives ? (
        <div className="border-b border-border/70 bg-muted/30 px-4 py-3">
          <div className="mb-2 flex items-center justify-between">
            <div className="text-[12.5px] font-semibold text-foreground">
              Open-source design canvas research (Paper.design / pen.dev alternatives)
            </div>
            <button
              type="button"
              onClick={() => setShowAlternatives(false)}
              className="text-[11.5px] text-muted-foreground hover:text-foreground"
            >
              Close
            </button>
          </div>
          <div className="grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-4">
            {ALTERNATIVES.map((alt) => (
              <div
                key={alt.name}
                className="rounded-lg border border-border/70 bg-card p-2.5 text-[12px]"
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <span className="font-semibold text-foreground">{alt.name}</span>
                  <HubBadge tone={alt.name.startsWith("Quilt") ? "ok" : "neutral"}>
                    {alt.badge}
                  </HubBadge>
                </div>
                <div className="mb-1 text-[10.5px] font-medium text-muted-foreground">
                  {alt.license}
                </div>
                <p className="text-[11.5px] leading-snug text-muted-foreground">{alt.why}</p>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="border-b border-destructive/30 bg-destructive/10 px-4 py-2 text-[12px] text-destructive">
          {error}
        </div>
      ) : null}

      {status?.running ? (
        <div className="relative min-h-0 flex-1 bg-background">
          <iframe
            key={`${iframeKey}:${iframeSrc}`}
            title="Quilt Design Canvas"
            src={iframeSrc}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"
            className="h-full w-full border-0 bg-background"
            allow="clipboard-read; clipboard-write"
          />
        </div>
      ) : (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-xl rounded-2xl border border-border bg-card p-6 shadow-xs">
            <div className="mb-3 flex items-center gap-3">
              <div className="flex size-10 items-center justify-center rounded-xl bg-primary/10 text-primary">
                <PenToolIcon className="size-5" />
              </div>
              <div>
                <h1 className="text-[17px] font-semibold text-foreground">
                  Quilt Design Canvas
                </h1>
                <p className="text-[12.5px] text-muted-foreground">
                  Open-source (Apache-2.0) local alternative to Paper.design &amp; pen.dev with
                  57 MCP tools and multi-screen HTML prototypes.
                </p>
              </div>
            </div>

            <div className="mb-4 rounded-lg border border-border/70 bg-muted/30 p-3 text-[12px] text-muted-foreground">
              <div className="mb-1 font-medium text-foreground">Hooked up to your projects</div>
              <p>
                Once running, click <strong>Sync projects</strong> to create a design workspace for
                all <strong>{t3Projects.length}</strong> T3 projects. Every agent (Claude Code,
                OpenCode, Codex) connects over loopback MCP at{" "}
                <code className="rounded bg-background px-1.5 py-0.5 font-mono text-[11px] text-foreground">
                  {status?.mcpUrl ?? "http://127.0.0.1:3100/mcp"}
                </code>{" "}
                with zero logins or monthly day caps.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <HubButton
                onClick={() => void handleStart()}
                disabled={starting || status === null || !status.built}
              >
                <PlayIcon className="mr-1.5 inline size-3.5" />
                {starting ? "Starting Quilt…" : "Start Design Canvas"}
              </HubButton>
              <HubButton onClick={() => void handleCopyMcp()}>
                {copiedMcp ? "Copied MCP command" : "Copy MCP command"}
              </HubButton>
              <HubButton onClick={() => void loadStatus()}>Recheck status</HubButton>
            </div>

            {status && !status.built ? (
              <p className="mt-3 text-[12px] text-amber-600 dark:text-amber-400">
                {status.installed
                  ? `Quilt is installed at ${status.installDir} and still needs to finish building.`
                  : `Quilt is not installed yet at ${status.installDir}.`}
              </p>
            ) : null}
          </div>
        </div>
      )}
    </SidebarInset>
  );
}
