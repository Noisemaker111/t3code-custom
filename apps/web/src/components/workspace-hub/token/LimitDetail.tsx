// One plan limit, everything known about it.
import type { TokenSection } from "@t3tools/shared/pageSections";

import { Board, Figure, Panel } from "../telemetry/bits";
import { ago, count, stampOf, sum } from "../telemetry/format";
import { DataTable, Facts, Meter } from "../wall/parts";
import { money, type Limit } from "./model";

const percent = (v: number | null) => (v === null ? "–" : `${Math.round(v * 10) / 10}%`);
const when = (at: number | null) => (at ? stampOf(at) : "–");

/** What the token history calls a provider. */
const PROVIDER_OF: Record<string, string> = { claudeAgent: "claude" };

export function LimitDetail({
  limit,
  data,
  now,
}: {
  limit: Limit;
  data: TokenSection;
  now: number;
}) {
  const { plan } = limit;
  const provider = PROVIDER_OF[plan.provider] ?? plan.provider;
  const models = data.history.byModel.filter((m) => m.provider === provider);
  const days = data.history.providers.filter((d) => d.provider === provider);
  return (
    <div className="@container">
      <div className="flex flex-wrap items-baseline gap-x-2 px-3 pt-2">
        <h2 className="text-base font-semibold tracking-tight">{limit.name}</h2>
        <span className="text-2xs text-muted-foreground">{limit.when}</span>
      </div>
      <Meter ratio={limit.used} tone={limit.tone} className="mx-3 mt-1" />
      <div
        data-signal="tokens.limitFigures"
        data-filled="true"
        className="grid grid-cols-2 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-4 @6xl:grid-cols-6"
      >
        <Figure label="Used" value={percent(plan.usedPct)} tone={limit.tone} />
        <Figure label="Left" value={limit.left} />
        <Figure label="Used an hour, on average" value={percent(plan.burnPctPerH)} />
        <Figure label="At reset, at this pace" value={percent(plan.projectedPct)} />
        <Figure label="Resets" value={when(plan.resetsAt)} />
        <Figure label="Runs out" value={when(plan.runsOutAt)} />
      </div>
      <Board>
        <Panel title="Windows">
          <DataTable
            signal="tokens.windows"
            rowKey={(w) => w.name}
            rows={plan.windows}
            empty={plan.problem ?? "None reported."}
            columns={[
              { head: "Window", cell: (w) => w.name },
              { head: "Used", num: true, cell: (w) => percent(w.usedPct) },
              { head: "Resets", num: true, cell: (w) => when(w.resetsAt) },
            ]}
          />
          <Facts
            items={[
              ["Fullest window", plan.binding ?? "–"],
              ["Read", plan.readAt ? `${ago(plan.readAt, now)} ago` : "never"],
            ]}
          />
        </Panel>
        {models.length ? (
          <Panel
            title="Models drawing on it"
            right={`${count(sum(days.map((d) => d.totalTokens)))} tokens, 30d`}
          >
            <DataTable
              rowKey={(m) => m.model}
              rows={models}
              columns={[
                { head: "Model", cell: (m) => m.model },
                { head: "Tokens", num: true, cell: (m) => count(m.totalTokens) },
                { head: "List price", num: true, cell: (m) => money(m.costUsd) },
              ]}
            />
          </Panel>
        ) : null}
      </Board>
    </div>
  );
}
