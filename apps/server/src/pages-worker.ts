// oxlint-disable unicorn/require-post-message-target-origin -- a worker port, not a window.
// Reads T3's store for the pages, away from the thread that serves chats.
import * as NodeWorkerThreads from "node:worker_threads";

import type { StoreRequest } from "./pages/storeReader.ts";
import { readThreads, readWork } from "./pages/workStore.ts";

const { dbPath, days, usage, now, threads } = NodeWorkerThreads.workerData as StoreRequest;
NodeWorkerThreads.parentPort!.postMessage({
  work: readWork(dbPath, days, usage, now),
  threads: threads ? readThreads(dbPath) : [],
});
