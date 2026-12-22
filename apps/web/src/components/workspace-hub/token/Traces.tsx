// The last things agents did, filterable; a row opens its thread.
import { useState } from "react";

import { Input } from "../../ui/input";
import { Switch } from "../../ui/switch";
import { ms, stampOf } from "../telemetry/format";
import { Clamp, DataTable } from "../wall/parts";
import { HubSegmented } from "../ui";
import type { Run } from "./types";

type Kind = "all" | "command_execution" | "dynamic_tool" | "file_change" | "reasoning" | "error";

export const failed = (run: Run) =>
  run.status === "failed" || (run.exitCode !== null && run.exitCode !== 0);

export function Traces({ runs, onOpen }: { runs: Run[]; onOpen: (threadId: string) => void }) {
  const [kind, setKind] = useState<Kind>("all");
  const [issues, setIssues] = useState(false);
  const [search, setSearch] = useState("");
  const query = search.trim().toLowerCase();
  const shown = runs.filter(
    (r) =>
      (kind === "all" || (kind === "error" ? failed(r) : r.type === kind)) &&
      (!issues || r.outlierFlags.length > 0 || failed(r)) &&
      (!query ||
        `${r.input ?? ""} ${r.threadTitle} ${r.projectTitle} ${r.toolName ?? ""}`
          .toLowerCase()
          .includes(query)),
  );
  return (
    <section className="border-b border-border px-3 py-2">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
        <h3 className="text-xs font-semibold">Latest agent steps</h3>
        <div className="flex flex-wrap items-center gap-2">
          <Input
            size="sm"
            type="search"
            aria-label="Filter steps"
            placeholder="Filter thread, tool, command"
            className="w-52"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          <HubSegmented
            value={kind}
            onChange={setKind}
            options={[
              { value: "all", label: "All" },
              { value: "command_execution", label: "Commands" },
              { value: "dynamic_tool", label: "Tools" },
              { value: "file_change", label: "Files" },
              { value: "reasoning", label: "Thoughts" },
              { value: "error", label: "Errors" },
            ]}
          />
          <label className="flex cursor-pointer items-center gap-1.5 text-2xs text-muted-foreground">
            <Switch checked={issues} onCheckedChange={setIssues} />
            Issues only
          </label>
        </div>
      </div>
      <DataTable
        signal="tokens.traces"
        cap={14}
        rows={shown}
        rowKey={(r) => r.id}
        onRow={(r) => onOpen(r.threadId)}
        empty="No step matches."
        columns={[
          {
            head: "When",
            width: "w-28",
            cell: (r) => (r.startedAt ? stampOf(Date.parse(r.startedAt)) : "–"),
          },
          {
            head: "Project · thread",
            width: "w-1/4",
            cell: (r) => (
              <Clamp text={`${r.projectTitle} · ${r.threadTitle}`} />
            ),
          },
          {
            head: "What",
            cell: (r) => <Clamp mono text={r.input || r.toolName || r.type} />,
          },
          { head: "Took", num: true, cell: (r) => (r.durationMs > 0 ? ms(r.durationMs) : "–") },
          {
            head: "Result",
            num: true,
            tone: (r) => (failed(r) ? "err" : "none"),
            cell: (r) =>
              failed(r) ? `exit ${r.exitCode ?? "error"}` : (r.outlierFlags[0] ?? r.status),
          },
        ]}
      />
    </section>
  );
}
