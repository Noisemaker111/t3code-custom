// One limit, everything known about it.
import { Board, Figure, Panel } from "../telemetry/bits";
import { ago, count, stampOf, sum } from "../telemetry/format";
import { DataTable, Facts, Meter } from "../wall/parts";
import { amount, atZero, money, type Limit } from "./model";
import type { TokenSection } from "./types";

const percent = (v: number | null | undefined) =>
  v === null || v === undefined ? "–" : `${Math.round(v * 10) / 10}%`;
const when = (at: string | number | null | undefined) =>
  at ? stampOf(typeof at === "number" ? at : Date.parse(at)) : "–";

/** The plan pool names the history files use. */
const PROVIDER_OF: Record<string, string> = {
  claude: "claude",
  codex: "codex",
  "agy-gemini": "antigravity",
  "agy-3p": "antigravity",
  go: "opencode",
};

export function LimitDetail({
  limit,
  data,
  now,
}: {
  limit: Limit;
  data: TokenSection;
  now: number;
}) {
  const { pool, entry } = limit;
  const observed = pool ? data.rates.pools[pool.id] : undefined;
  const provider = pool ? PROVIDER_OF[pool.id] : undefined;
  const models = provider ? data.history.byModel.filter((m) => m.provider === provider) : [];
  const days = provider ? data.history.providers.filter((d) => d.provider === provider) : [];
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
        className="grid grid-cols-2 gap-x-4 gap-y-2 border-b border-border px-3 py-2 @xl:grid-cols-4 @6xl:grid-cols-8"
      >
        <Figure
          label="Used"
          value={limit.used === null ? "–" : `${Math.round(limit.used * 100)}%`}
          tone={limit.tone}
        />
        <Figure label="Left" value={limit.left} />
        {pool ? (
          <>
            <Figure
              label={`Burn an hour${pool.burnFrom ? ` (${pool.burnFrom})` : ""}`}
              value={percent(pool.burnPctPerH)}
            />
            <Figure label="At this pace" value={percent(pool.projectedPct)} />
            <Figure label="Spare at reset" value={percent(pool.sparePct)} />
            <Figure label="Runs out" value={when(pool.runsOutAt)} />
            <Figure label="Tokens, last hour" value={count(pool.tokens1h)} />
            <Figure label="Requests, last hour" value={count(pool.requests1h)} />
          </>
        ) : null}
        {entry ? (
          <>
            <Figure label="Total" value={amount(entry, entry.total)} />
            <Figure label="Spent" value={amount(entry, entry.used)} />
            <Figure label="A day" value={amount(entry, entry.burnPerDay)} />
            <Figure label="Runs out" value={entry.runOutLabel} />
            <Figure
              label="Read"
              value={entry.readAt ? `${ago(Date.parse(entry.readAt), now)} ago` : "never"}
            />
            <Figure
              label="Real money charged"
              value={money(entry.cashChargedUsd ?? 0)}
              tone={(entry.cashChargedUsd ?? 0) > 0 ? "err" : "ok"}
            />
          </>
        ) : null}
      </div>
      <Board>
        {pool ? (
          <Panel title="Windows">
            <DataTable
              signal="tokens.windows"
              rowKey={(w) => w.name}
              rows={pool.windows ?? []}
              columns={[
                { head: "Window", cell: (w) => w.name },
                { head: "Used", num: true, cell: (w) => percent(w.usedPct) },
                { head: "Resets", num: true, cell: (w) => when(w.resetsAt) },
              ]}
            />
            <Facts
              items={[
                ["State", pool.state],
                ["Binding window", pool.binding ?? "–"],
                ["Source", pool.source ?? "–"],
                ["Read", pool.readAt ? `${ago(pool.readAt, now)} ago` : "live"],
                ...(pool.note ? [["Note", pool.note] as const] : []),
              ]}
            />
          </Panel>
        ) : null}
        {entry ? (
          <Panel title="How it behaves">
            <Facts
              signal="tokens.entryFacts"
              items={[
                ["Kind", entry.kind],
                ["Comes back", entry.cadenceLabel],
                ["At zero", atZero(entry)],
                ["In use", entry.inUse ? "yes" : "no"],
                ["Usual day", amount(entry, entry.baselinePerDay)],
                [
                  "Day range",
                  entry.burnRange
                    ? `${amount(entry, entry.burnRange.low)} to ${amount(entry, entry.burnRange.high)}`
                    : "–",
                ],
                ["Source", entry.source],
                ["Official number", entry.threeGuards?.officialNumber ? "yes" : "no"],
                ["Early warning", entry.threeGuards?.earlyWarning ? "yes" : "no"],
                ["Hard stop", entry.threeGuards?.hardStop ? "yes" : "no"],
                ...(entry.threeGuards?.gaps.length
                  ? [["Gaps", entry.threeGuards.gaps.join(" · "), "warn"] as const]
                  : []),
                ...(entry.unknownWhy ? [["Unknown because", entry.unknownWhy] as const] : []),
                ...(entry.note ? [["Note", entry.note] as const] : []),
              ]}
            />
          </Panel>
        ) : null}
        {entry?.comingChanges?.length ? (
          <Panel title="Coming changes">
            <DataTable
              signal="tokens.changes"
              rowKey={(c) => c.label}
              rows={entry.comingChanges}
              columns={[
                { head: "Change", cell: (c) => c.label },
                { head: "A day", num: true, cell: (c) => money(c.usdPerDay) },
                { head: "Then runs out", num: true, cell: (c) => c.runOutLabel },
              ]}
            />
          </Panel>
        ) : null}
        {entry?.grants?.length ? (
          <Panel title="Grants">
            <DataTable
              signal="tokens.grants"
              rowKey={(g, i) => `${g.end}${i}`}
              rows={entry.grants}
              columns={[
                { head: "Grant", cell: (g) => g.name },
                { head: "Was", num: true, cell: (g) => money(g.originalUsd) },
                { head: "Left", num: true, cell: (g) => money(g.remainingUsd) },
                { head: "Ends", num: true, cell: (g) => (g.expired ? "expired" : g.end) },
              ]}
            />
          </Panel>
        ) : null}
        {observed ? (
          <Panel title="Observed limits" right={`${data.rates.days ?? "–"}d of requests`}>
            <DataTable
              rowKey={(w) => w.window}
              rows={Object.values(observed.windows)}
              columns={[
                { head: "Window", cell: (w) => w.window },
                { head: "Seen", num: true, cell: (w) => `${w.samples} (${w.confidence})` },
                {
                  head: "Tokens at 100%",
                  num: true,
                  cell: (w) => count(w.inferred100PctPromptTokens),
                },
                {
                  head: "Requests at 100%",
                  num: true,
                  cell: (w) => count(w.inferred100PctRequests),
                },
              ]}
            />
            <Facts
              items={[
                ["Requests", count(observed.burst.requests)],
                ["Limit hits", count(observed.burst.rateLimitHits)],
                ["Safe at once", count(observed.burst.recommendedSafeConcurrency)],
                ["Safe a minute", count(observed.burst.recommendedSafeRpm)],
                ["Models", observed.models.join(", ")],
                ...observed.notes.map((note) => ["Note", note] as const),
              ]}
            />
          </Panel>
        ) : null}
        {models.length ? (
          <Panel
            title="Models drawing on it"
            right={`${count(sum(days.map((d) => d.totalTokens)))} tokens, 30d`}
          >
            <DataTable
              rowKey={(m) => m.model}
              rows={models.toSorted((a, b) => b.totalTokens - a.totalTokens)}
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
