/**
 * Keeps box time inside the credit the plan includes. InstaBox counts about an hour late, so time
 * since its last count is added from this server's own record of which boxes ran.
 */
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";

import { InstaBoxApiError, type InstaBoxClient, type InstaBoxUsage } from "./InstaBoxClient.ts";

/** 4 vCPU at $0.004 and 8 GiB at $0.00225 an hour, as the usage report charges them. */
const BOX_USD_PER_HOUR = 0.034;
const HOUR = 3_600_000;
/** Stops this early, for what neither count has seen yet. */
const RESERVE_USD = 0.25;
/** Boxes started only to be quick may not use the last part of the credit, or of the free starts. */
const EXTRAS_KEEP = 0.3;
const REPORT_AGE = 5 * 60_000;
const BOX_DISK_GIB = 20;
/** Disk past what the plan includes, which is charged for paused boxes too. */
const DISK_USD_PER_GIB_HOUR = 0.0001;
const DISK_RUN = "disk past the plan";

export interface BoxRun {
  readonly machineId: string;
  readonly from: number;
  readonly to: number | null;
  /** What it costs when that is not a box's own price. */
  readonly usdPerHour?: number | undefined;
}

/** `needed` for a thread that waits for it; `extra` for one started ahead. */
export type StartReason = "needed" | "extra";

export function spentSince(runs: ReadonlyArray<BoxRun>, counted: number, now: number): number {
  return runs.reduce((sum, run) => {
    const time = Math.max(0, (run.to ?? now) - Math.max(run.from, counted));
    return sum + (time / HOUR) * (run.usdPerHour ?? BOX_USD_PER_HOUR);
  }, 0);
}

export function makeBoxBudget(options: {
  readonly client: Pick<InstaBoxClient, "usage" | "owns" | "ownRoom">;
  /** Dollars allowed past the included credit. */
  readonly extraUsd: number;
  /** Epoch milliseconds after which the extra dollars no longer count; without it they come back every month. */
  readonly extraUntil?: number | undefined;
  readonly runs: Array<BoxRun>;
  readonly persist: () => void;
}) {
  const { client, extraUsd, extraUntil = Infinity, runs, persist } = options;
  const ownRoom = client.ownRoom ?? Effect.succeed(false);
  let report: { readonly usage: InstaBoxUsage; readonly at: number } | undefined;

  const read = Effect.fn("BoxBudget.read")(function* (maxAge: number) {
    const now = yield* Clock.currentTimeMillis;
    if (report !== undefined && now - report.at < maxAge) return report.usage;
    const usage = yield* client.usage().pipe(
      // The last report plus this server's own count is still right; with no report, nothing is known.
      Effect.catch((error) => (report === undefined ? Effect.fail(error) : Effect.succeed(null))),
    );
    if (usage === null) return report!.usage;
    report = { usage, at: now };
    const kept = runs.filter((run) => run.to === null || run.to > usage.countedUntil);
    runs.splice(0, runs.length, ...kept);
    const pastGiB = Math.max(0, usage.allocatedDiskGiB - usage.includedDiskGiB);
    const usdPerHour = pastGiB * DISK_USD_PER_GIB_HOUR;
    const disk = runs.findIndex((run) => run.machineId === DISK_RUN && run.to === null);
    if ((runs[disk]?.usdPerHour ?? 0) !== usdPerHour) {
      if (disk !== -1) runs[disk] = { ...runs[disk]!, to: now };
      if (pastGiB > 0) runs.push({ machineId: DISK_RUN, from: now, to: null, usdPerHour });
      persist();
    }
    return usage;
  });

  const left = Effect.fn("BoxBudget.left")(function* (usage: InstaBoxUsage) {
    const now = yield* Clock.currentTimeMillis;
    const limit = usage.includedUsd + (now < extraUntil ? extraUsd : 0);
    return { limit, usd: limit - usage.costUsd - spentSince(runs, usage.countedUntil, now) };
  });

  const refuse = (detail: string) =>
    new InstaBoxApiError({ status: 402, method: "POST", path: "/machines", detail });

  return {
    /** Fails, with what to do about it, when starting a box would cost money that is not included. */
    allowStart: Effect.fn("BoxBudget.allowStart")(function* (
      reason: StartReason,
      machineId?: string,
    ) {
      if (machineId === undefined ? yield* ownRoom : client.owns?.(machineId)) return;
      const usage = yield* read(REPORT_AGE);
      const { limit, usd } = yield* left(usage);
      const keep = reason === "extra" ? Math.max(RESERVE_USD, limit * EXTRAS_KEEP) : RESERVE_USD;
      if (usd <= keep) {
        return yield* refuse(
          `this month's box credit is used up ($${usd.toFixed(2)} of $${limit.toFixed(2)} left). Boxes start again when it renews, or raise T3CODE_INSTABOX_EXTRA_USD to allow extra spend`,
        );
      }
      if (usage.startsLeftShare <= (reason === "extra" ? EXTRAS_KEEP : 0.01)) {
        return yield* refuse("the plan's included box starts are used up for now; try again later");
      }
    }),
    /** How many boxes have to go before one more fits in the disk the plan includes. */
    boxesOver: Effect.gen(function* () {
      if (yield* ownRoom) return 0;
      const usage = yield* read(0);
      return Math.ceil(
        (usage.allocatedDiskGiB + BOX_DISK_GIB - usage.includedDiskGiB) / BOX_DISK_GIB,
      );
    }),
    /** Whether money was approved past the plan's credit, and some of it is left. */
    extraLeft: Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (!(extraUsd > 0 && now < extraUntil)) return false;
      return (yield* left(yield* read(REPORT_AGE))).usd > RESERVE_USD;
    }),
    /** Nothing may keep running: the credit is about to end. */
    exhausted: read(REPORT_AGE).pipe(
      Effect.flatMap(left),
      Effect.map(({ usd }) => usd <= RESERVE_USD),
    ),
    started: (machineId: string) =>
      Effect.map(Clock.currentTimeMillis, (from) => {
        if (client.owns?.(machineId)) return;
        if (runs.some((run) => run.machineId === machineId && run.to === null)) return;
        runs.push({ machineId, from, to: null });
        persist();
      }),
    stopped: (machineId: string) =>
      Effect.map(Clock.currentTimeMillis, (to) => {
        const at = runs.findIndex((run) => run.machineId === machineId && run.to === null);
        if (at === -1) return;
        runs[at] = { ...runs[at]!, to };
        persist();
      }),
  };
}
