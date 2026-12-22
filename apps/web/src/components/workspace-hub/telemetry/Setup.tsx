// What still has to be wired: which projects lack analytics or structured logs, the prompt that
// gets an agent to add them, the Databuddy key, and a raw export of everything on the page.
import { CheckIcon, CopyIcon, SlidersHorizontalIcon } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import {
  fmtCompact,
  hubGet,
  hubPeek,
  hubPost,
  type DatabuddySummary,
  type ProjectSourceAudit,
  type ProjectsAuditResponse,
} from "../hubApi";
import {
  buildProjectPrompt,
  copyTextToClipboard,
  PromptCopyDrawer,
  type PromptMode,
} from "../PromptCopyDrawer";
import type { Fleet } from "./model";

const AUDIT = "/api/projects/audit";
const DATABUDDY = "/api/analytics/databuddy?days=7";

const needs = (p: ProjectSourceAudit) =>
  !p.analytics.connected ||
  p.analytics.missingFeatures.length > 0 ||
  p.logging.level !== "structured" ||
  p.logging.missingFeatures.length > 0;

export function Setup({ fleet }: { fleet: Fleet | null }) {
  const [audit, setAudit] = useState(() => hubPeek<ProjectsAuditResponse>(AUDIT));
  const [databuddy, setDatabuddy] = useState(() => hubPeek<DatabuddySummary>(DATABUDDY));
  const [key, setKey] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [drawer, setDrawer] = useState<{ project: ProjectSourceAudit; mode: PromptMode } | null>(
    null,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the local workspace hub once on opening the tab.
  useEffect(() => {
    let active = true;
    void hubGet<ProjectsAuditResponse>(AUDIT)
      .then((v) => active && setAudit(v))
      .catch(() => {});
    void hubGet<DatabuddySummary>(DATABUDDY)
      .then((v) => active && setDatabuddy(v))
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!key.trim()) return;
    await hubPost("/api/config/databuddy", { apiKey: key.trim() });
    setKey("");
    setDatabuddy(await hubGet<DatabuddySummary>(DATABUDDY, { force: true }));
  };

  const copy = async (project: ProjectSourceAudit, mode: PromptMode) => {
    if (await copyTextToClipboard(buildProjectPrompt(project, mode))) {
      setCopied(`${project.slug}:${mode}`);
    }
  };

  const exportAll = () => {
    const blob = new Blob(
      [
        JSON.stringify(
          { report: fleet?.rows.map((r) => r.report), series: fleet?.series, audit },
          null,
          2,
        ),
      ],
      { type: "application/json" },
    );
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `telemetry-${new Date().toISOString().slice(0, 10)}.json`;
    link.click();
    URL.revokeObjectURL(link.href);
  };

  const promptButtons = (p: ProjectSourceAudit, mode: PromptMode) => (
    <span className="inline-flex gap-1">
      <Button size="xs" variant="outline" onClick={() => void copy(p, mode)}>
        {copied === `${p.slug}:${mode}` ? <CheckIcon /> : <CopyIcon />}
        {mode === "analytics" ? "Analytics" : "Logging"}
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={`Choose ${mode} features for ${p.title}`}
        onClick={() => setDrawer({ project: p, mode })}
      >
        <SlidersHorizontalIcon />
      </Button>
    </span>
  );

  const projects = (audit?.projects ?? []).toSorted((a, b) => Number(needs(b)) - Number(needs(a)));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2">
        <p className="text-xs">
          {audit
            ? `${audit.summary.analyticsConnected} of ${audit.summary.totalProjects} projects have analytics, ${audit.summary.structuredLoggingCount} have structured logs`
            : "Checking each project for analytics and logs…"}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <form onSubmit={(e) => void save(e)} className="flex items-center gap-1.5">
            <span className="text-2xs text-muted-foreground">
              Databuddy {databuddy?.configured ? "connected" : "needs a key"}
            </span>
            <Input
              type="password"
              size="sm"
              value={key}
              onChange={(e) => setKey(e.target.value)}
              aria-label="Databuddy API key"
              placeholder="API key"
              className="w-44"
            />
            <Button size="xs" type="submit" variant="outline">
              Save
            </Button>
          </form>
          <Button size="xs" variant="outline" onClick={exportAll}>
            Export everything
          </Button>
        </div>
      </div>
      {databuddy?.configured ? (
        <ul className="flex flex-wrap gap-x-4 py-1 text-2xs">
          {databuddy.metrics.map((m) => (
            <li key={m.websiteId}>
              <span className="font-semibold">{m.domain}</span>{" "}
              {m.ok
                ? `${fmtCompact(m.visitors)} visitors, ${fmtCompact(m.pageviews)} page views, ${fmtCompact(m.sessions)} sessions`
                : m.error}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="text-2xs">
        {projects.map((p) => (
          <li
            key={p.slug}
            className="grid grid-cols-1 items-center gap-x-3 gap-y-1 border-b border-border py-1.5 md:grid-cols-[12rem_minmax(0,1fr)_minmax(0,1fr)_auto]"
          >
            <span className="truncate text-xs font-semibold">{p.title}</span>
            <span
              className={cn("truncate", p.analytics.missingFeatures.length && "text-(--warn-text)")}
            >
              {p.analytics.connected ? p.analytics.provider : "no analytics"}
              {p.analytics.missingFeatures.length
                ? ` · missing ${p.analytics.missingFeatures.join(", ")}`
                : ""}
            </span>
            <span
              className={cn("truncate", p.logging.level !== "structured" && "text-(--warn-text)")}
            >
              {p.logging.level} logs
              {p.logging.cloudflareObservability ? " · Cloudflare logs on" : ""}
              {p.logging.missingFeatures.length
                ? ` · missing ${p.logging.missingFeatures.join(", ")}`
                : ""}
            </span>
            <span className="flex gap-2">
              {promptButtons(p, "analytics")}
              {promptButtons(p, "logging")}
            </span>
          </li>
        ))}
      </ul>
      <PromptCopyDrawer
        project={drawer?.project ?? null}
        mode={drawer?.mode ?? "analytics"}
        onClose={() => setDrawer(null)}
      />
    </div>
  );
}
