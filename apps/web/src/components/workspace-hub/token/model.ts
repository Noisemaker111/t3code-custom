// Turns the Token Control section into the list of plan limits, and what is wrong.
import type { PlanLimit, TokenSection } from "@t3tools/shared/pageSections";

import { count, pct, stampOf, usd } from "../telemetry/format";
import type { Tone } from "../telemetry/model";
import type { Flag } from "../wall/parts";

export interface Limit {
  key: string;
  name: string;
  tone: Tone;
  /** 0 to 1, null when nothing reports it. */
  used: number | null;
  left: string;
  when: string;
  plan: PlanLimit;
}

const toneOf = (used: number | null): Tone =>
  used === null ? "none" : used >= 0.9 ? "err" : used >= 0.75 ? "warn" : "ok";

export const limits = (data: TokenSection): Limit[] =>
  data.limits.map((plan) => {
    const used = plan.usedPct === null ? null : plan.usedPct / 100;
    return {
      key: plan.id,
      name: plan.name,
      tone: toneOf(used),
      used,
      left: used === null ? "not reported" : `${Math.round(Math.max(0, 1 - used) * 100)}% left`,
      when: plan.runsOutAt
        ? `runs out ${stampOf(plan.runsOutAt)}`
        : plan.resetsAt
          ? `resets ${stampOf(plan.resetsAt)}`
          : (plan.problem ?? plan.binding ?? ""),
      plan,
    };
  });

export function flags(
  data: TokenSection,
  list: ReadonlyArray<Limit>,
  open: (key: string) => void,
): Flag[] {
  const out: Flag[] = list
    .filter((limit) => limit.tone === "err")
    .map((limit) => ({
      tone: "err",
      who: limit.name,
      text: `${limit.left} · ${limit.when}`,
      onSelect: () => open(limit.key),
    }));
  if (data.history.problem)
    out.push({ tone: "warn", who: "Token history", text: data.history.problem });
  const { totals } = data.work;
  if (totals.commands > 0 && totals.failedCommands / totals.commands >= 0.08)
    out.push({
      tone: "warn",
      who: "Commands",
      text: `${pct(totals.failedCommands / totals.commands)} fail (${count(totals.failedCommands)} of ${count(totals.commands)})`,
    });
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
