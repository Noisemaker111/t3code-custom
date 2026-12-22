// The design canvas (Quilt, run by the hub) with every project's boards beside it; while it is
// stopped, everything known about it instead.
import { ExternalLinkIcon, FolderSyncIcon, PlayIcon, SquareIcon } from "lucide-react";
import { useState } from "react";

import { useProjects } from "../../state/entities";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { hubPost, isHubProxied } from "./hubApi";
import { Panel, Board } from "./telemetry/bits";
import { refresh } from "./telemetry/feed";
import { ago, stampOf } from "./telemetry/format";
import {
  DataTable,
  Facts,
  Flags,
  GroupHead,
  TextButton,
  type Column,
  type Flag,
} from "./wall/parts";
import { usePage } from "./wall/usePage";
import { WallPage } from "./wall/WallPage";
import { HubSegmented } from "./ui";

interface Board_ {
  id: string;
  name: string;
  deviceType: string;
  kind?: string;
  screenCount?: number;
  updatedAt?: string;
  url: string;
}

interface DesignSection {
  engine: string;
  installed: boolean;
  built: boolean;
  installDir: string;
  homeDir: string;
  running: boolean;
  managedPid: number | null;
  url: string;
  previewUrl: string;
  mcpUrl: string;
  health?: { llm?: string; model?: string; database?: string; version?: string };
  error?: string;
  projects: Board_[];
}

const ALTERNATIVES = [
  {
    name: "Quilt (in use)",
    license: "Apache-2.0",
    cost: "free",
    why: "One local process, no sign-in, built-in Postgres, multi-screen HTML canvas, clickable prototypes, design systems, 57 MCP tools.",
  },
  {
    name: "Doop",
    license: "AGPL-3.0",
    cost: "team or self-host",
    why: "Popular open-source Paper.design alternative with live cursors and design memory; heavier, with sign-in walls.",
  },
  {
    name: "OP Studio",
    license: "MIT",
    cost: "desktop",
    why: "Native vector, prototype and editable 3D editor with files in git and built-in MCP. Good companion for 3D work.",
  },
  {
    name: "pen.dev",
    license: "Proprietary",
    cost: "5 free days a month, then $16",
    why: "Polished closed editor; the free plan caps agent designing.",
  },
];

const DEFAULT_MCP = "http://127.0.0.1:3100/mcp";

const BOARD_COLUMNS: ReadonlyArray<Column<Board_>> = [
  { head: "Board", cell: (p) => p.name },
  { head: "For", num: true, cell: (p) => p.deviceType },
  { head: "Kind", num: true, cell: (p) => p.kind ?? "–" },
  { head: "Screens", num: true, cell: (p) => p.screenCount ?? 0 },
  {
    head: "Changed",
    num: true,
    cell: (p) => (p.updatedAt ? stampOf(Date.parse(p.updatedAt)) : "–"),
  },
];

const ALTERNATIVE_COLUMNS: ReadonlyArray<Column<(typeof ALTERNATIVES)[number]>> = [
  {
    head: "Tool",
    width: "sm:w-28",
    cell: (a) => <span className="font-semibold">{a.name}</span>,
  },
  { head: "License", width: "sm:w-24", cell: (a) => a.license },
  { head: "Cost", width: "sm:w-28", cell: (a) => a.cost },
  { head: "What it is", cell: (a) => a.why },
];

function useDesignActions() {
  const [busy, setBusy] = useState<"start" | "stop" | "sync" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const run = async (what: "start" | "stop" | "sync", path: string, body: unknown) => {
    setBusy(what);
    setProblem(null);
    try {
      const result = await hubPost<{ error?: string }>(path, body);
      if (result.error) setProblem(result.error);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "The design server did not answer");
    }
    refresh();
    setBusy(null);
  };
  return { busy, problem, run };
}

export function DesignPage() {
  const t3Projects = useProjects();
  const wide = useMediaQuery("lg");
  const { data, notices, checkedAt, now } = usePage<DesignSection>("/api/page/design");
  const { busy, problem, run } = useDesignActions();
  const [selected, setSelected] = useState<string | null>(null);
  const [view, setView] = useState<"canvas" | "details">("canvas");
  const [opened, setOpened] = useState(false);
  const [copied, setCopied] = useState(false);
  const [iframeKey, setIframeKey] = useState(0);
  const readOnly = isHubProxied();

  const boards = data?.projects ?? [];
  const active = boards.find((p) => p.id === selected) ?? boards[0] ?? null;
  const has = new Set(boards.map((p) => p.name.trim().toLowerCase()));
  const titles = t3Projects.map((p) => p.title).filter((t) => t?.trim());
  const missing = titles.filter((t) => !has.has(t.trim().toLowerCase()));
  const mcp = data?.mcpUrl ?? DEFAULT_MCP;
  const src = active?.url ?? (data?.url ? `${data.url}/` : "http://127.0.0.1:3100/");
  const canvas = Boolean(data?.running) && view === "canvas" && !readOnly;

  const copyMcp = async () => {
    if (
      await writeTextToClipboard(`claude mcp add --transport http quilt ${mcp}`).then(
        (ok) => ok,
        () => false,
      )
    )
      setCopied(true);
  };

  const flags: Flag[] = [];
  const failure = problem ?? data?.error;
  if (failure) flags.push({ tone: "err", who: "Design server", text: failure });
  if (data && !data.installed)
    flags.push({ tone: "warn", who: "Quilt", text: `not installed at ${data.installDir}` });
  else if (data && !data.built)
    flags.push({ tone: "warn", who: "Quilt", text: "installed, still needs building" });

  const showList = Boolean(data && (wide || data.running || boards.length > 0));
  const list = data ? (
    <div className="pb-4">
      <div className="flex h-8 items-center justify-between px-3 text-xs font-semibold">
        <span>Boards</span>
        <span className="text-2xs font-normal text-muted-foreground">
          {data.running
            ? `${boards.length} · ${missing.length} projects without one`
            : "server stopped"}
        </span>
      </div>
      <div
        data-signal="design.boards"
        data-filled={titles.length || boards.length ? "true" : "false"}
      >
        {boards.map((p) => (
          <button
            key={p.id}
            type="button"
            aria-current={active?.id === p.id}
            onClick={() => {
              setSelected(p.id);
              setView("canvas");
              setOpened(true);
            }}
            className={cn(
              "grid w-full cursor-pointer grid-cols-[minmax(0,1fr)_auto] gap-x-2 px-3 py-0.5 text-left text-2xs hover:bg-muted",
              active?.id === p.id && "bg-accent",
            )}
          >
            <span className="truncate font-medium">{p.name}</span>
            <span className="text-muted-foreground">
              {p.screenCount ?? 0} screens · {p.deviceType}
              {p.updatedAt ? ` · ${ago(Date.parse(p.updatedAt), now)}` : ""}
            </span>
          </button>
        ))}
        <GroupHead>
          {data.running ? "Projects without a board" : "T3 projects"} ·{" "}
          {(data.running ? missing : titles).length}
        </GroupHead>
        {(data.running ? missing : titles).map((title) => (
          <div key={title} className="truncate px-3 py-0.5 text-2xs text-muted-foreground">
            {title}
          </div>
        ))}
      </div>
    </div>
  ) : undefined;

  return (
    <WallPage
      page="design"
      title="Design"
      nav={
        data?.running && !readOnly ? (
          <HubSegmented
            value={view}
            onChange={(v) => {
              setView(v);
              setOpened(true);
            }}
            options={[
              { value: "canvas", label: "Canvas" },
              { value: "details", label: "Details" },
            ]}
          />
        ) : undefined
      }
      controls={
        data && !readOnly ? (
          data.running ? (
            <>
              <Button
                size="xs"
                variant="outline"
                disabled={busy !== null || !missing.length}
                title="Make a board for every T3 project"
                onClick={() => void run("sync", "/api/design/sync-projects", { names: titles })}
              >
                <FolderSyncIcon />
                <span className="max-sm:sr-only">
                  {busy === "sync"
                    ? "Syncing"
                    : missing.length
                      ? `Sync ${missing.length}`
                      : "Synced"}
                </span>
              </Button>
              <Button
                size="icon-xs"
                variant="outline"
                aria-label="Open in the browser"
                render={<a href={src} target="_blank" rel="noreferrer" />}
              >
                <ExternalLinkIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="outline"
                aria-label="Stop the design server"
                disabled={busy !== null}
                onClick={() => void run("stop", "/api/design/stop", {})}
              >
                <SquareIcon />
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              disabled={busy !== null || !data.built}
              onClick={() => void run("start", "/api/design/start", {})}
            >
              <PlayIcon />
              {busy === "start" ? "Starting" : "Start canvas"}
            </Button>
          )
        ) : undefined
      }
      onRefresh={() => {
        refresh();
        setIframeKey((k) => k + 1);
      }}
      notices={notices}
      list={showList ? list : undefined}
      opened={opened}
      onBack={() => setOpened(false)}
      footer={data ? <span>checked {ago(checkedAt, now)} ago</span> : undefined}
    >
      {!data ? (
        <p className="p-6 text-sm text-muted-foreground">Asking the design server…</p>
      ) : canvas ? (
        <iframe
          key={`${iframeKey}:${src}`}
          title="Quilt design canvas"
          src={src}
          // oxlint-disable-next-line react/iframe-missing-sandbox -- Quilt runs on its own origin (127.0.0.1:3100), uses localStorage, and its API rejects Origin: null from an opaque sandbox
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads allow-modals"
          allow="clipboard-read; clipboard-write"
          className="h-full w-full border-0 bg-background"
        />
      ) : (
        <div className="@container">
          <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2">
            <h2 className="text-base font-semibold tracking-tight">Quilt design canvas</h2>
            <span
              className={cn("text-2xs", data.running ? "text-foreground" : "text-muted-foreground")}
            >
              {data.running ? "running" : busy === "start" ? "starting" : "stopped"}
              {readOnly ? " · the canvas opens on the PC only" : ""}
            </span>
          </div>
          <Flags flags={flags} />
          <Board>
            <Panel title="Server">
              <Facts
                signal="design.server"
                items={[
                  ["State", data.running ? "running" : "stopped"],
                  ["Installed", data.installed ? "yes" : "no", data.installed ? "ok" : "warn"],
                  ["Built", data.built ? "yes" : "no", data.built ? "ok" : "warn"],
                  ["Process", data.managedPid ? String(data.managedPid) : "none started from here"],
                  ["Canvas", data.url],
                  ["Previews", data.previewUrl],
                  ["Code", data.installDir],
                  ["Data", data.homeDir],
                  ["Version", data.health?.version ?? "–"],
                  ["Database", data.health?.database ?? "–"],
                  ["Model", data.health?.model ?? "–"],
                  ["Model link", data.health?.llm ?? "–"],
                ]}
              />
            </Panel>
            <Panel
              title="Connect an agent"
              right={
                <TextButton onClick={() => void copyMcp()}>
                  {copied ? "Copied" : "Copy command"}
                </TextButton>
              }
            >
              <Facts
                signal="design.mcp"
                items={[
                  ["MCP address", mcp],
                  ["Command", `claude mcp add --transport http quilt ${mcp}`],
                  ["Sign-in", "none, this computer only"],
                ]}
              />
            </Panel>
            <Panel title="Boards" right={`${boards.length} of ${titles.length} projects`}>
              <DataTable
                signal="design.table"
                rows={boards}
                rowKey={(p) => p.id}
                empty={
                  data.running
                    ? "No boards yet. Sync makes one per project."
                    : "Boards are listed while the server runs."
                }
                columns={BOARD_COLUMNS}
              />
            </Panel>
            {!showList && titles.length ? (
              <Panel title="T3 projects" right={`${titles.length}`}>
                <ul className="flex flex-col gap-0.5 text-2xs text-muted-foreground">
                  {titles.map((title) => (
                    <li key={title} className="truncate">
                      {title}
                    </li>
                  ))}
                </ul>
              </Panel>
            ) : null}
          </Board>
          <Panel title="Other canvases looked at" className="border-b border-border">
            <DataTable
              signal="design.alternatives"
              rows={ALTERNATIVES}
              rowKey={(a) => a.name}
              columns={ALTERNATIVE_COLUMNS}
            />
          </Panel>
        </div>
      )}
    </WallPage>
  );
}
