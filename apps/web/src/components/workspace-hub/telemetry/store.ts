// What this device remembers of the Telemetry page's data, so it opens with the last known values.
// IndexedDB, because a section can be bigger than localStorage will hold.

/** Kept data may not grow past this; the sections opened longest ago go first. */
export const KEPT_BYTES = 8_000_000;

export interface Kept {
  key: string;
  rev: string;
  value: unknown;
  checkedAt: number;
  usedAt: number;
  bytes: number;
}

const STORE = "sections";
/** Raise when a section changes shape: what an older page kept is then thrown away, not drawn. */
const SHAPE = 2;

let database: Promise<IDBDatabase | null> | undefined;

function open(): Promise<IDBDatabase | null> {
  database ??= new Promise((resolve) => {
    if (typeof indexedDB === "undefined") return resolve(null);
    const request = indexedDB.open("t3-telemetry", SHAPE);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE);
      db.createObjectStore(STORE, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return database;
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T | undefined>((resolve) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(undefined);
  });

const table = async (mode: IDBTransactionMode) =>
  (await open())?.transaction(STORE, mode).objectStore(STORE);

export async function recall(key: string): Promise<Kept | undefined> {
  const store = await table("readonly");
  return store ? ((await done(store.get(key))) as Kept | undefined) : undefined;
}

/** Which keys to drop so what stays fits, never the one named. */
export function overflow(
  kept: ReadonlyArray<Pick<Kept, "key" | "usedAt" | "bytes">>,
  keep: string,
  limit = KEPT_BYTES,
): string[] {
  let total = kept.reduce((sum, k) => sum + k.bytes, 0);
  const drop: string[] = [];
  for (const k of kept.toSorted((a, b) => a.usedAt - b.usedAt)) {
    if (total <= limit) break;
    if (k.key === keep) continue;
    drop.push(k.key);
    total -= k.bytes;
  }
  return drop;
}

export async function remember(record: Kept): Promise<void> {
  const store = await table("readwrite");
  if (!store) return;
  await done(store.put(record));
  const all = ((await done((await table("readonly"))!.getAll())) ?? []) as Kept[];
  const drop = overflow(all, record.key);
  if (!drop.length) return;
  const writer = (await table("readwrite"))!;
  for (const key of drop) writer.delete(key);
}
