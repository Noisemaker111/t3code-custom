// Turns the Token Control section into the list of everything with a limit, and what is wrong.
import { count, pct, stampOf, usd } from "../telemetry/format";
import type { Tone } from "../telemetry/model";
import type { Flag } from "../wall/parts";
import type { BudgetEntry, Pool, TokenSection } from "./types";

export interface Limit {
  key: string;
  name: string;
  group: string;
  tone: Tone;
  /** 0 to 1, null when nothing reports it. */
  used: number | null;
  left: string;
  when: string;
  pool?: Pool;
  entry?: BudgetEntry;
}

export const GROUPS = [
  ["pools", "Plan pools, live"],
  ["ai-plans", "AI plans"],
  ["api-credits", "API credits"],
  ["google", "Google Cloud"],
  ["compute", "Compute"],
  ["github", "GitHub"],
  ["cloudflare", "Cloudflare"],
  ["other", "Other"],
] as const;

export function amount(entry: BudgetEntry, value: number | null | undefined): string {
  if (value === null || value === undefined) return "–";
  if (entry.unit === "$") return `$${value.toFixed(2)}`;
  if (entry.unit === "$/mo") return `$${value}/mo`;
  if (entry.unit === "%") return `${Math.round(value * 10) / 10}%`;
  if (entry.unit === "units") return count(value);
  return `${count(value)} ${entry.unit}`;
}

const atZeroWords = {
  stops: "stops at zero",
  slows: "slows at zero",
  "charges-real-money": "charges money at zero",
  unknown: "unknown at zero",
} as const;
export const atZero = (entry: BudgetEntry) => atZeroWords[entry.atZero];

const poolTone = (used: number | null): Tone =>
  used === null ? "none" : used >= 0.9 ? "err" : used >= 0.75 ? "warn" : "ok";

function entryTone(entry: BudgetEntry): Tone {
  if ((entry.cashChargedUsd ?? 0) > 0) return "err";
  const used = entry.usedPct === null ? null : entry.usedPct / 100;
  if (used === null) return "none";
  if (!entry.inUse) return "ok";
  if (used >= 0.95) return "err";
  return used >= 0.75 || entry.stale ? "warn" : "ok";
}

export function limits(data: TokenSection): Limit[] {
  const pools: Limit[] = data.quotas.pools.map((pool) => {
    const used = pool.usedPct === null ? null : pool.usedPct / 100;
    return {
      key: `pool:${pool.id}`,
      name: pool.name,
      group: "pools",
      tone: pool.state === "ok" ? poolTone(used) : "err",
      used,
      left: used === null ? "–" : `${Math.round(Math.max(0, 1 - used) * 100)}% left`,
      when: pool.runsOutAt
        ? `runs out ${stampOf(pool.runsOutAt)}`
        : pool.resetsAt
          ? `resets ${stampOf(pool.resetsAt)}`
          : (pool.binding ?? ""),
      pool,
    };
  });
  const entries: Limit[] = data.budget.entries.map((entry) => ({
    key: `budget:${entry.id}`,
    name: entry.name,
    group: entry.group,
    tone: entryTone(entry),
    used: entry.usedPct === null ? null : entry.usedPct / 100,
    left:
      entry.remaining === null
        ? "not read"
        : `${amount(entry, entry.remaining)}${entry.unit === "%" ? " left" : ""}`,
    when: entry.runOutLabel === "unknown" ? (entry.unknownWhy ?? "") : entry.runOutLabel,
    entry,
  }));
  const credits: Limit[] = data.credits.flatMap((account) =>
    account.windows.map((window) => ({
      key: `credit:${account.id}:${window.id}`,
      name: account.label,
      group: "google",
      tone: poolTone(window.usedPercent / 100),
      used: window.usedPercent / 100,
      left: `${Math.round(100 - window.usedPercent)}% left`,
      when: window.label,
    })),
  );
  return [...pools, ...entries, ...credits].toSorted(
    (a, b) =>
      Number(b.entry?.inUse ?? true) - Number(a.entry?.inUse ?? true) ||
      (b.used ?? -1) - (a.used ?? -1),
  );
}

export function flags(
  data: TokenSection,
  list: ReadonlyArray<Limit>,
  open: (key: string) => void,
): Flag[] {
  const out: Flag[] = [];
  if (!data.quotas.ok)
    out.push({
      tone: "err",
      who: "Plan pools",
      text: `no live reading: ${data.quotas.error ?? "source failed"}`,
    });
  for (const limit of list) {
    if (limit.tone !== "err") continue;
    const cash = limit.entry?.cashChargedUsd ?? 0;
    out.push({
      tone: "err",
      who: limit.name,
      text:
        cash > 0 ? `$${cash.toFixed(2)} of real money charged` : `${limit.left} · ${limit.when}`,
      onSelect: () => open(limit.key),
    });
  }
  if (!data.budget.available)
    out.push({ tone: "warn", who: "Limits ledger", text: data.budget.error ?? "not built yet" });
  if (data.budget.missingOrBroken?.length)
    out.push({
      tone: "warn",
      who: "Limits ledger",
      text: `missing or broken: ${data.budget.missingOrBroken.join(", ")}`,
    });
  const stale = list.filter((l) => l.entry?.stale && l.entry.inUse);
  if (stale.length)
    out.push({
      tone: "warn",
      who: `${stale.length} readings`,
      text: `out of date: ${stale.map((l) => l.name).join(", ")}`,
    });
  const totals = data.insights?.totals;
  if (totals && totals.commands > 0 && totals.failedCommands / totals.commands >= 0.08)
    out.push({
      tone: "warn",
      who: "Commands",
      text: `${pct(totals.failedCommands / totals.commands)} fail (${count(totals.failedCommands)} of ${count(totals.commands)})`,
    });
  if (data.ettin && !data.ettin.health.ok)
    out.push({ tone: "err", who: "Ettin", text: data.ettin.health.error ?? "not answering" });
  const blocked = data.ettin?.tiers.tiers.filter((t) => t.limitStatus !== "ok") ?? [];
  if (blocked.length)
    out.push({
      tone: "warn",
      who: "Model tiers",
      text: blocked.map((t) => `${t.displayName} ${t.limitStatus}`).join(", "),
    });
  if (!data.rates.ok)
    out.push({ tone: "warn", who: "Rate limit map", text: data.rates.error ?? "not built" });
  return out;
}

/** The last `days` of the daily history. */
export function window(data: TokenSection, days: number) {
  const rows = data.history.byDay.slice(-days);
  const add = (key: "totalTokens" | "cachedTokens" | "inputTokens" | "outputTokens" | "costUsd") =>
    rows.reduce((total, row) => total + (row[key] ?? 0), 0);
  const cached = add("cachedTokens");
  const fresh = add("inputTokens");
  return {
    tokens: add("totalTokens"),
    cached,
    fresh,
    output: add("outputTokens"),
    cost: add("costUsd"),
    cacheHit: cached + fresh > 0 ? cached / (cached + fresh) : null,
  };
}

export const money = (value: number) => (value < 100 ? `$${value.toFixed(2)}` : usd(value));
