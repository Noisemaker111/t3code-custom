import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { ArrowUpRight, Check, Copy, X } from "lucide-react";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { HubBadge, HubButton } from "./ui";
import { hubPost, type ProjectSourceAudit } from "./hubApi";

export type PromptMode = "analytics" | "logging";

export interface PromptFeatureOption {
  id: string;
  label: string;
  detail: string;
  matchRe: RegExp;
  promptSteps: string[];
}

const ANALYTICS_FEATURES: readonly PromptFeatureOption[] = [
  {
    id: "databuddy_sdk",
    label: "Databuddy SDK / Script (pageviews, sessions, bounce rate)",
    detail: "Lightweight Databuddy client tracking with website ID from env config",
    matchRe: /databuddy|pageview|session|bounce/i,
    promptSteps: [
      "Install or wire the Databuddy SDK/script using an environment-configured website ID (`DATABUDDY_WEBSITE_ID` / public env var) so pageviews, sessions, and bounce rate report cleanly.",
      "Load the script asynchronously/deferred in the root layout so initial render and TTFB are untouched.",
    ],
  },
  {
    id: "conversion_funnels",
    label: "Conversion Funnels & CTA Click Events",
    detail: "Typed event helper for primary CTAs, form submits, signups, and funnel steps",
    matchRe: /funnel|conversion|cta|click event|custom event/i,
    promptSteps: [
      "Add a tiny typed `trackEvent(name, props)` wrapper for primary CTA clicks, form submissions, and key funnel transitions.",
      "Keep event names snake_case and bounded to non-sensitive metadata (page path, variant, CTA id).",
    ],
  },
  {
    id: "error_capture",
    label: "Client + Server Error Capture",
    detail: "Unhandled exception + API error reporting without blocking user flows",
    matchRe: /error capture|error track|exception|onerror|unhandled/i,
    promptSteps: [
      "Capture uncaught browser errors (`window.onerror`, `unhandledrejection`) and unexpected server 5xx exceptions with route and build version tags.",
      "Deduplicate/rate-limit client error beacons so a bad loop never floods the endpoint.",
    ],
  },
  {
    id: "web_vitals",
    label: "Core Web Vitals (LCP, INP, CLS)",
    detail: "Report real-user LCP, INP, and CLS via sendBeacon on visibility change",
    matchRe: /web vitals|vitals|lcp|inp|cls/i,
    promptSteps: [
      "Collect Core Web Vitals (`LCP`, `INP`, `CLS`, `TTFB`) using `web-vitals` or PerformanceObserver and flush via `navigator.sendBeacon()` on `visibilitychange`.",
    ],
  },
  {
    id: "cf_web_analytics",
    label: "Cloudflare Web Analytics Beacon (zero-cookie fallback)",
    detail:
      "Cookie-free edge beacon fallback so baseline traffic still counts if scripts are blocked",
    matchRe: /cloudflare web analytics|cf beacon|beacon\.min\.js|zero-cookie/i,
    promptSteps: [
      "Wire the Cloudflare Web Analytics beacon (or confirm automatic zone beacon injection) as a zero-cookie fallback when third-party analytics are blocked.",
    ],
  },
  {
    id: "first_party_proxy",
    label: "Zero-PII / Adblock-Safe First-Party Proxy",
    detail: "Same-origin relay route with strict PII stripping and tiny payload cap",
    matchRe: /first-party|proxy|adblock|zero-pii|pii/i,
    promptSteps: [
      "Expose a lightweight same-origin proxy route (e.g. `/api/collect` or Worker route) to relay analytics payloads without third-party cookies.",
      "Strip IP addresses, auth headers, emails, and query tokens before forwarding; never log or store PII.",
    ],
  },
];

const LOGGING_FEATURES: readonly PromptFeatureOption[] = [
  {
    id: "structured_json",
    label: "Structured JSON Logger (requestId, route, status, durationMs)",
    detail: "Single-line JSON logs with level, ts, requestId, route, status, and durationMs",
    matchRe: /structured|json log|requestid|pino|consola/i,
    promptSteps: [
      "Add a minimal structured JSON logger (`{ ts, level, requestId, route, method, status, durationMs, error? }`) emitting single-line JSON to stdout/console.",
      "Propagate `requestId` from `cf-ray` / `x-request-id` (or `crypto.randomUUID()`) across request middleware and response headers.",
    ],
  },
  {
    id: "cf_observability",
    label: "Cloudflare Workers Observability + Tail Sampling",
    detail:
      "Enable Wrangler observability with head_sampling_rate so 2xx stays cheap and 5xx always logs",
    matchRe: /observability|wrangler|tail sampling|logpush|invocation_logs/i,
    promptSteps: [
      "Enable Cloudflare Workers Observability in `wrangler.toml` / `wrangler.jsonc` (`observability.enabled = true`, `head_sampling_rate` set conservatively, e.g. `0.1` for 2xx while logging 100% of 4xx/5xx and slow requests).",
    ],
  },
  {
    id: "non_blocking_sink",
    label: "Non-Blocking ctx.waitUntil() / Buffered Sink (zero p99 hit)",
    detail: "Flush remote log batches asynchronously via ctx.waitUntil() or bounded ring buffer",
    matchRe: /waituntil|non-blocking|nonblocking|buffered|async sink/i,
    promptSteps: [
      "Ensure all external log/alert delivery runs inside `ctx.waitUntil()` (Workers) or a non-blocking buffered flush with a tight timeout so request latency p99 is unaffected.",
      "Swallow sink transport failures gracefully so telemetry outages never break responses.",
    ],
  },
  {
    id: "error_alert_hooks",
    label: "Error & 5xx Alert Hooks (4thwall issues.ts compatible)",
    detail: "Fingerprint 5xx/unhandled failures with repo, route, and cause for fleet issue intake",
    matchRe: /alert|5xx|issues\.ts|4thwall|fingerprint|sentry/i,
    promptSteps: [
      "Emit structured 5xx and unhandled-error alert payloads compatible with 4thwall `issues.ts` (`repo`, `kind`, `where`, `why`, `fp`, `requestId`) with per-fingerprint throttling.",
    ],
  },
  {
    id: "zero_do_write_guard",
    label: "Zero-DO-Write Guard (never log into Durable Objects)",
    detail:
      "Keep Durable Objects / SQLite strictly off per-request log writes to protect daily caps",
    matchRe: /durable object|do-write|do write|zero-do|storage cap/i,
    promptSteps: [
      "Enforce a strict Zero-DO-Write guard: never write request logs, debug counters, or high-frequency telemetry rows into Durable Object storage or per-request SQLite tables.",
      "Keep all per-request observability on stdout/Workers Observability or sampled async sinks to protect Cloudflare DO row-write caps.",
    ],
  },
  {
    id: "health_endpoint",
    label: "Health Endpoint (/api/health with version + dependency checks)",
    detail:
      "Fast unauthenticated /api/health returning status, version/commit, and dependency readiness",
    matchRe: /\/api\/health|health endpoint|healthcheck|health check/i,
    promptSteps: [
      "Add or standardize `GET /api/health` returning `{ ok, service, version, uptimeMs, checkedAt, checks }` with fast bounded dependency probes (no heavy scans or writes).",
    ],
  },
];

function getFeatureCatalog(mode: PromptMode): readonly PromptFeatureOption[] {
  return mode === "analytics" ? ANALYTICS_FEATURES : LOGGING_FEATURES;
}

function classifyFeatureState(
  project: ProjectSourceAudit,
  mode: PromptMode,
  feat: PromptFeatureOption,
): "detected" | "missing" | "optional" {
  if (mode === "analytics") {
    const detectedPool = [
      ...project.analytics.detectedFeatures,
      ...project.analytics.evidence,
      project.analytics.provider !== "none" ? project.analytics.provider : "",
      project.analytics.databuddyWebsiteId ? "databuddy" : "",
    ].join(" | ");
    const missingPool = project.analytics.missingFeatures.join(" | ");

    const explicitlyMissing = missingPool.length > 0 && feat.matchRe.test(missingPool);
    const explicitlyDetected =
      (feat.id === "databuddy_sdk" &&
        (project.analytics.provider === "databuddy" ||
          Boolean(project.analytics.databuddyWebsiteId))) ||
      (detectedPool.length > 0 && feat.matchRe.test(detectedPool));

    if (explicitlyDetected && !explicitlyMissing) return "detected";
    if (explicitlyMissing) return "missing";
    return "optional";
  }

  const detectedPool = [
    ...project.logging.detectedTools,
    ...project.logging.evidence,
    project.logging.level === "structured" ? "structured json" : "",
    project.logging.cloudflareObservability ? "cloudflare observability" : "",
    project.logging.nonBlocking ? "non-blocking waitUntil" : "",
  ].join(" | ");
  const missingPool = project.logging.missingFeatures.join(" | ");

  const explicitlyMissing = missingPool.length > 0 && feat.matchRe.test(missingPool);
  const explicitlyDetected =
    (feat.id === "structured_json" && project.logging.level === "structured") ||
    (feat.id === "cf_observability" && project.logging.cloudflareObservability) ||
    (feat.id === "non_blocking_sink" && project.logging.nonBlocking) ||
    (detectedPool.length > 0 && feat.matchRe.test(detectedPool));

  if (explicitlyDetected && !explicitlyMissing) return "detected";
  if (explicitlyMissing) return "missing";
  return "optional";
}

function getDefaultSelectedFeatures(project: ProjectSourceAudit, mode: PromptMode): string[] {
  const catalog = getFeatureCatalog(mode);
  const states = catalog.map((f) => ({ id: f.id, state: classifyFeatureState(project, mode, f) }));
  const missing = states.filter((s) => s.state === "missing").map((s) => s.id);
  if (missing.length > 0) return missing;

  const undetected = states.filter((s) => s.state !== "detected").map((s) => s.id);
  if (undetected.length > 0) {
    // Pick practical defaults for the project kind if backend didn't specify explicit missingFeatures
    if (mode === "analytics") {
      return undetected.filter((id) =>
        ["databuddy_sdk", "conversion_funnels", "error_capture", "web_vitals"].includes(id),
      ).length > 0
        ? undetected.filter((id) =>
            ["databuddy_sdk", "conversion_funnels", "error_capture", "web_vitals"].includes(id),
          )
        : undetected;
    }
    return undetected.filter((id) =>
      project.workerNames.length > 0 || project.kind === "worker"
        ? true
        : id !== "cf_observability" && id !== "zero_do_write_guard",
    );
  }
  return [];
}

export function buildProjectPrompt(
  project: ProjectSourceAudit,
  mode: PromptMode,
  selectedIds?: string[],
): string {
  const catalog = getFeatureCatalog(mode);
  const ids = selectedIds ?? getDefaultSelectedFeatures(project, mode);
  const selected = catalog.filter((f) => ids.includes(f.id));
  const domainsText =
    project.domains.length > 0 ? project.domains.join(", ") : "None (local / non-web)";
  const workersText =
    project.workerNames.length > 0 ? project.workerNames.join(", ") : "None detected";
  const detectedItems =
    mode === "analytics" ? project.analytics.detectedFeatures : project.logging.detectedTools;
  const evidenceItems =
    mode === "analytics" ? project.analytics.evidence : project.logging.evidence;

  const heading =
    mode === "analytics"
      ? `Add lightweight production analytics to ${project.title}`
      : `Add safe, non-blocking logging & telemetry to ${project.title}`;

  const lines: string[] = [
    heading,
    "",
    "Project context:",
    `- Project: ${project.title} (${project.kind})`,
    `- Workspace: ${project.workspaceRoot ?? "Locate this repo in ~/Projects"}`,
    `- Framework: ${project.framework}`,
    `- Domains: ${domainsText}`,
    `- Workers: ${workersText}`,
  ];

  if (mode === "analytics") {
    lines.push(
      `- Current analytics provider: ${project.analytics.provider}${
        project.analytics.databuddyWebsiteId
          ? ` (websiteId: ${project.analytics.databuddyWebsiteId})`
          : ""
      }`,
    );
  } else {
    lines.push(
      `- Current logging level: ${project.logging.level} | CF Observability: ${
        project.logging.cloudflareObservability ? "enabled" : "off"
      } | Non-blocking: ${project.logging.nonBlocking ? "yes" : "unverified"}`,
    );
    if (project.logging.safetyNote) {
      lines.push(`- Safety note: ${project.logging.safetyNote}`);
    }
  }

  if (detectedItems.length > 0) {
    lines.push(`- Already detected: ${detectedItems.join(", ")}`);
  }
  if (evidenceItems.length > 0) {
    lines.push(`- Existing evidence: ${evidenceItems.slice(0, 4).join("; ")}`);
  }

  lines.push("", "Features to implement (extend existing setup without duplicating):");
  if (selected.length === 0) {
    lines.push(
      "1. Audit existing instrumentation, verify coverage, and document env vars & verification steps.",
    );
  } else {
    selected.forEach((feat, idx) => {
      lines.push(`${idx + 1}. ${feat.label}`);
      for (const step of feat.promptSteps) {
        lines.push(`   - ${step}`);
      }
    });
  }

  lines.push("", "Strict zero-overhead guardrails:");
  if (mode === "analytics") {
    lines.push(
      "- Never block initial page render, navigation, or user input; defer scripts and send beacons asynchronously.",
      "- Zero PII: never capture emails, passwords, auth tokens, raw IPs, or free-text form contents.",
      "- Respect adblockers and offline clients cleanly — analytics failures must fail silently with zero console noise.",
      "- Keep bundle overhead minimal; do not add heavy third-party SDK suites.",
      "- Verify with project typecheck/build and a live smoke check confirming events/beacons fire cleanly.",
    );
  } else {
    lines.push(
      "- Zero latency regression: never await external log/alert network calls during request handling; use ctx.waitUntil() or a bounded async buffer.",
      "- Never write per-request logs or metrics into Durable Objects or transactional SQLite tables (protect Cloudflare DO daily write caps).",
      "- Sample routine 2xx traffic while always logging 4xx/5xx, slow requests, and startup/health failures.",
      "- Redact Authorization headers, cookies, API keys, and PII before serializing log records; cap serialized payload size.",
      "- Verify with project typecheck/build plus a real request check showing clean single-line JSON output and working /api/health.",
    );
  }

  return lines.join("\n");
}

export async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through to textarea fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function PromptCopyDrawer({
  project,
  mode,
  onClose,
}: {
  project: ProjectSourceAudit | null;
  mode: PromptMode;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  const primaryEnvId = usePrimaryEnvironmentId();
  const catalog = getFeatureCatalog(mode);

  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [copied, setCopied] = useState(false);
  const [launching, setLaunching] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!project) return;
    setSelectedIds(getDefaultSelectedFeatures(project, mode));
    setCopied(false);
    setLaunching(false);
    setActionMessage(null);
  }, [project, mode]);

  useEffect(() => {
    if (!project) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [project, onClose]);

  const featureStates = useMemo(() => {
    if (!project) return new Map<string, "detected" | "missing" | "optional">();
    const m = new Map<string, "detected" | "missing" | "optional">();
    for (const f of catalog) {
      m.set(f.id, classifyFeatureState(project, mode, f));
    }
    return m;
  }, [project, mode, catalog]);

  const promptText = useMemo(() => {
    if (!project) return "";
    return buildProjectPrompt(project, mode, selectedIds);
  }, [project, mode, selectedIds]);

  if (!project) return null;

  const toggleFeature = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    setCopied(false);
  };

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(promptText);
    if (ok) {
      setCopied(true);
      setActionMessage("Prompt copied to clipboard.");
      window.setTimeout(() => setCopied(false), 2000);
    } else {
      setActionMessage("Clipboard access blocked — select the prompt text manually.");
    }
  };

  const handleOpenNewThread = async () => {
    if (!project.projectId) {
      await handleCopy();
      setActionMessage("Copied prompt. Open this project in T3 and paste into a new thread.");
      return;
    }
    setLaunching(true);
    setActionMessage(null);
    try {
      const res = await hubPost<{ ok: boolean; threadId?: string; error?: string }>(
        "/api/threads/start",
        {
          projectId: project.projectId,
          message: promptText,
        },
      );
      if (res.ok && res.threadId && primaryEnvId) {
        setLaunching(false);
        onClose();
        void navigate({
          to: "/$environmentId/$threadId",
          params: { environmentId: primaryEnvId, threadId: res.threadId },
        });
        return;
      }
      if (res.ok) {
        setActionMessage(`Started thread in ${project.title}.`);
      } else {
        await copyTextToClipboard(promptText);
        setActionMessage(
          res.error
            ? `Could not launch thread (${res.error}). Prompt copied to clipboard instead.`
            : "Could not launch thread. Prompt copied to clipboard instead.",
        );
      }
    } catch {
      await copyTextToClipboard(promptText);
      setActionMessage(
        "Thread launcher unavailable. Prompt copied to clipboard — paste into a new T3 thread.",
      );
    }
    // React Compiler skips a component with try/finally, so each exit clears the flag.
    setLaunching(false);
  };

  const detectedBadges =
    mode === "analytics" ? project.analytics.detectedFeatures : project.logging.detectedTools;
  const evidenceList = mode === "analytics" ? project.analytics.evidence : project.logging.evidence;

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-black/40"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`${mode === "analytics" ? "Analytics" : "Safe Logging"} prompt builder for ${project.title}`}
    >
      <aside
        className="flex h-full w-full max-w-2xl flex-col border-l border-border bg-card shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="truncate text-[14px] font-semibold tracking-tight text-foreground">
                {mode === "analytics" ? "Analytics Setup Prompt" : "Safe Logging Setup Prompt"} —{" "}
                {project.title}
              </h3>
              <HubBadge tone="neutral">{project.framework}</HubBadge>
            </div>
            <p className="mt-0.5 truncate text-[11.5px] text-muted-foreground">
              {project.workspaceRoot ?? "Workspace path not linked"}
              {project.domains.length > 0 ? ` · ${project.domains.join(", ")}` : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close drawer"
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
          {/* Already detected state + evidence */}
          <div className="rounded-lg bg-muted/45 px-3 py-2.5 text-[12px]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-foreground">Already Detected</span>
              <div className="flex flex-wrap items-center gap-1.5">
                {mode === "analytics" ? (
                  <HubBadge tone={project.analytics.connected ? "info" : "warn"}>
                    {project.analytics.provider === "databuddy"
                      ? project.cloudflare.connected
                        ? "Databuddy + CF"
                        : "Databuddy"
                      : project.analytics.provider === "cloudflare"
                        ? "Cloudflare"
                        : project.analytics.provider === "posthog"
                          ? "PostHog"
                          : project.analytics.provider === "ga"
                            ? "Google Analytics"
                            : "Not wired"}
                  </HubBadge>
                ) : (
                  <>
                    <HubBadge
                      tone={
                        project.logging.level === "structured"
                          ? "ok"
                          : project.logging.level === "basic"
                            ? "warn"
                            : "err"
                      }
                    >
                      {project.logging.level === "structured"
                        ? "Structured"
                        : project.logging.level === "basic"
                          ? "Basic"
                          : "None"}
                    </HubBadge>
                    {project.logging.cloudflareObservability ? (
                      <HubBadge tone="ok">CF Observability</HubBadge>
                    ) : null}
                    {project.logging.nonBlocking ? (
                      <HubBadge tone="ok">Non-blocking</HubBadge>
                    ) : null}
                  </>
                )}
              </div>
            </div>

            {detectedBadges.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {detectedBadges.map((feat) => (
                  <HubBadge key={feat} tone="ok">
                    {feat}
                  </HubBadge>
                ))}
              </div>
            ) : (
              <p className="mt-1.5 text-[11.5px] text-muted-foreground">
                No {mode === "analytics" ? "analytics features" : "structured logging tools"}{" "}
                detected yet.
              </p>
            )}

            {evidenceList.length > 0 ? (
              <ul className="mt-2 space-y-0.5 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
                {evidenceList.slice(0, 4).map((ev, idx) => (
                  <li key={`${ev}-${idx}`} className="truncate font-mono" title={ev}>
                    {ev}
                  </li>
                ))}
              </ul>
            ) : null}

            {mode === "logging" && project.logging.safetyNote ? (
              <p className="mt-2 border-t border-border/60 pt-2 text-[11.5px] text-foreground">
                Safety note: {project.logging.safetyNote}
              </p>
            ) : null}
          </div>

          {/* Selectable features */}
          <div>
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h4 className="text-[12.5px] font-semibold text-foreground">
                  Features to Include ({selectedIds.length}/{catalog.length})
                </h4>
                <p className="text-[11px] text-muted-foreground">
                  Missing features are pre-checked automatically. Toggle any option to tailor the
                  prompt.
                </p>
              </div>
              <div className="flex items-center gap-2 text-[11px]">
                <button
                  type="button"
                  onClick={() => setSelectedIds(getDefaultSelectedFeatures(project, mode))}
                  className="font-medium text-muted-foreground hover:text-foreground"
                >
                  Missing only
                </button>
                <span className="text-border">·</span>
                <button
                  type="button"
                  onClick={() => setSelectedIds(catalog.map((f) => f.id))}
                  className="font-medium text-muted-foreground hover:text-foreground"
                >
                  All
                </button>
                <span className="text-border">·</span>
                <button
                  type="button"
                  onClick={() => setSelectedIds([])}
                  className="font-medium text-muted-foreground hover:text-foreground"
                >
                  Clear
                </button>
              </div>
            </div>

            <div className="divide-y divide-border/70 rounded-lg border border-border bg-background">
              {catalog.map((feat) => {
                const checked = selectedIds.includes(feat.id);
                const state = featureStates.get(feat.id) ?? "optional";
                return (
                  <label
                    key={feat.id}
                    className={`flex cursor-pointer items-start gap-2.5 px-3 py-2.5 transition-colors hover:bg-muted/35 ${
                      checked ? "bg-muted/20" : ""
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleFeature(feat.id)}
                      className="mt-0.5 size-3.5 shrink-0 accent-[#d9480f]"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[12px] font-medium text-foreground">
                          {feat.label}
                        </span>
                        {state === "detected" ? (
                          <HubBadge tone="ok">Installed</HubBadge>
                        ) : state === "missing" ? (
                          <HubBadge tone="warn">Missing</HubBadge>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">{feat.detail}</p>
                    </div>
                  </label>
                );
              })}
            </div>
          </div>

          {/* Live tailored prompt preview */}
          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <h4 className="text-[12.5px] font-semibold text-foreground">Live Prompt Preview</h4>
              <span className="text-[11px] tabular-nums text-muted-foreground">
                {promptText.split("\n").length} lines · {promptText.length} chars
              </span>
            </div>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-background p-3 font-mono text-[11px] leading-relaxed text-foreground">
              {promptText}
            </pre>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border bg-card px-4 py-3">
          <div className="min-w-0 flex-1 truncate text-[11.5px] text-muted-foreground">
            {actionMessage ??
              (project.projectId
                ? `Ready to copy or launch in ${project.title}.`
                : `Copy and paste into a new T3 thread for ${project.title}.`)}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <HubButton variant="primary" onClick={() => void handleCopy()}>
              {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copied ? "Copied" : "Copy Prompt"}
            </HubButton>
            <HubButton disabled={launching} onClick={() => void handleOpenNewThread()}>
              <ArrowUpRight className="size-3.5" />
              {launching
                ? "Opening…"
                : project.projectId
                  ? "Open in new T3 thread"
                  : "Copy for new thread"}
            </HubButton>
          </div>
        </div>
      </aside>
    </div>
  );
}
