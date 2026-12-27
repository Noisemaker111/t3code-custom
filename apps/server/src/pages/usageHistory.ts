// T3's own usage scan as the pages draw it: 30 days in total and by provider, and the models used in
// the range asked for.
import type { UsageSummary } from "@t3tools/contracts";
import type { UsageDay, UsageHistory } from "@t3tools/shared/pageSections";

type Counts = { -readonly [K in keyof Omit<UsageDay, "day">]: number };

const nothing = (): Counts => ({
  totalTokens: 0,
  inputTokens: 0,
  cachedTokens: 0,
  outputTokens: 0,
  reasoningTokens: 0,
  costUsd: 0,
});

function countsOf<T extends object>(into: Map<string, T & Counts>, key: string, names: T): Counts {
  const known = into.get(key);
  if (known) return known;
  const fresh = { ...names, ...nothing() };
  into.set(key, fresh);
  return fresh;
}

export function usageHistory(
  summary: UsageSummary,
  days: ReadonlyArray<string>,
  range: number,
): UsageHistory {
  const byDay = new Map(days.map((day) => [day, { day, ...nothing() }]));
  const byModel = new Map<string, { provider: string; model: string } & Counts>();
  const providers = new Map<string, { day: string; provider: string } & Counts>();
  const from = days.at(-range) ?? days[0] ?? "";
  for (const { day, provider, model, totals, costUsd } of summary.buckets) {
    const input = totals.uncachedInputTokens + totals.cacheCreationTokens;
    for (const counts of [
      countsOf<{ day: string }>(byDay, day, { day }),
      countsOf(providers, `${day} ${provider}`, { day, provider }),
      ...(day >= from ? [countsOf(byModel, `${provider} ${model}`, { provider, model })] : []),
    ]) {
      counts.totalTokens += input + totals.cachedInputTokens + totals.outputTokens;
      counts.inputTokens += input;
      counts.cachedTokens += totals.cachedInputTokens;
      counts.outputTokens += totals.outputTokens;
      counts.reasoningTokens += totals.reasoningTokens;
      counts.costUsd += costUsd;
    }
  }
  const names = (list: ReadonlyArray<string>) => [...new Set(list)].join(", ");
  const partly = summary.sources.filter((s) => s.status === "failed" || s.status === "partial");
  const asking = summary.accessRequests ?? [];
  const problems = [
    ...(partly.length
      ? [`Not fully read: ${names(partly.map((s) => s.fingerprint.provider))}.`]
      : []),
    ...(asking.length
      ? [`Waiting for you to allow usage reading: ${names(asking.map((a) => a.provider))}.`]
      : []),
  ];
  return {
    byDay: [...byDay.values()].toSorted((a, b) => a.day.localeCompare(b.day)),
    byModel: [...byModel.values()].toSorted((a, b) => b.totalTokens - a.totalTokens),
    providers: [...providers.values()].map((p) => ({
      day: p.day,
      provider: p.provider,
      totalTokens: p.totalTokens,
      costUsd: p.costUsd,
    })),
    problem: problems.join(" ") || null,
  };
}
