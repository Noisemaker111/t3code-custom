// Every plan's allowance as its provider last reported it, with the pace it is being used at.
import type {
  ServerProvider,
  ServerProviderUsageLimits,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import type { PlanLimit } from "@t3tools/shared/pageSections";

const HOUR = 3_600_000;
const tenth = (value: number) => Math.round(value * 10) / 10;

function whyNone(limits: ServerProviderUsageLimits): string {
  if (limits.needsUsageAccess) return "T3 has not been allowed to read this sign-in's usage.";
  if (!limits.unavailable) return "The provider reported no limits.";
  return (
    limits.unavailable.message ??
    (limits.unavailable.reason === "unsupported"
      ? "This sign-in does not report its limits to T3."
      : "The provider did not answer.")
  );
}

const NOT_READ = {
  windows: [],
  binding: null,
  usedPct: null,
  resetsAt: null,
  burnPctPerH: null,
  projectedPct: null,
  runsOutAt: null,
  readAt: null,
  problem: "T3 has not read this plan's limits yet.",
};

function planLimit(
  plan: Pick<PlanLimit, "id" | "name" | "provider">,
  limits: ServerProviderUsageLimits | undefined,
): PlanLimit {
  if (!limits) return { ...plan, ...NOT_READ };
  const readAt = Date.parse(limits.checkedAt);
  const binding = limits.windows.toSorted((a, b) => b.usedPercent - a.usedPercent)[0];
  const resetsAt = binding?.resetsAt ? Date.parse(binding.resetsAt) : null;
  const length = (binding?.windowDurationMins ?? 0) * 60_000;
  // How far into its window the reading was taken; unknown without both ends of the window.
  const elapsed = resetsAt !== null && length > 0 ? readAt - (resetsAt - length) : 0;
  const perHour = binding && elapsed >= HOUR / 4 ? binding.usedPercent / (elapsed / HOUR) : null;
  const projected = perHour === null ? null : perHour * (length / HOUR);
  const runsOut = binding && perHour && projected !== null && projected > 100;
  return {
    ...plan,
    windows: limits.windows.map((w) => ({
      name: w.label,
      usedPct: tenth(w.usedPercent),
      resetsAt: w.resetsAt ? Date.parse(w.resetsAt) : null,
    })),
    binding: binding?.label ?? null,
    usedPct: binding ? tenth(binding.usedPercent) : null,
    resetsAt,
    burnPctPerH: perHour === null ? null : tenth(perHour),
    projectedPct: projected === null ? null : Math.round(projected),
    runsOutAt: runsOut ? Math.round(readAt + ((100 - binding.usedPercent) / perHour) * HOUR) : null,
    readAt,
    problem: binding ? null : whyNone(limits),
  };
}

export function planLimits(
  providers: ReadonlyArray<ServerProvider>,
  sources: ReadonlyArray<UsageLimitSourceSnapshot>,
): ReadonlyArray<PlanLimit> {
  const own = providers.flatMap((p) =>
    p.enabled
      ? [
          planLimit(
            { id: p.instanceId, name: p.displayName ?? p.instanceId, provider: p.driver },
            p.usageLimits,
          ),
        ]
      : [],
  );
  const pooled = sources.flatMap((source) => [
    ...source.accounts.map((account) =>
      planLimit(
        {
          id: `${source.id}:${account.id}`,
          name: [account.driver, account.plan, source.label].filter(Boolean).join(" · "),
          provider: account.driver,
        },
        account.usageLimits,
      ),
    ),
    ...(source.quotaAccounts ?? []).map((account) =>
      planLimit(
        { id: `${source.id}:${account.id}`, name: account.label, provider: source.label },
        { checkedAt: source.checkedAt, windows: account.windows },
      ),
    ),
  ]);
  return [...own, ...pooled].toSorted((a, b) => (b.usedPct ?? -1) - (a.usedPct ?? -1));
}
