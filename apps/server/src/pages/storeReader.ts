import * as NodeWorkerThreads from "node:worker_threads";

import type { DashboardThread, UsageModel, WorkReport } from "@t3tools/shared/pageSections";

export interface StoreRequest {
  readonly dbPath: string;
  readonly days: number;
  /** What each model used, to put a price beside how it did. */
  readonly usage: ReadonlyArray<UsageModel>;
  readonly now: number;
  readonly threads: boolean;
}

export interface StoreAnswer {
  readonly work: WorkReport;
  readonly threads: ReadonlyArray<DashboardThread>;
}

/** Reads thousands of agent steps in a thread of its own, so no chat waits for it. */
export function readStore(request: StoreRequest): Promise<StoreAnswer> {
  const entry = import.meta.url.endsWith(".ts") ? "../pages-worker.ts" : "./pages-worker.mjs";
  return new Promise((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(new URL(entry, import.meta.url), {
      name: "pages",
      workerData: request,
    });
    worker.once("message", (answer: StoreAnswer) => resolve(answer));
    worker.once("error", reject);
    worker.once("exit", (code) => reject(new Error(`The store reader ended with ${code}.`)));
  });
}
