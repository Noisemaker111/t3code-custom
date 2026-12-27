// oxlint-disable effecttsgo/node-builtin-import -- a plain content hash.
// A reader says which revision it holds and gets nothing, a patch from that revision, or the whole
// value. The last few revisions of each key are kept to patch from. The page's half is
// apps/web/src/components/workspace-hub/telemetry/patch.ts.
import * as NodeCrypto from "node:crypto";

/** `=` replace, `o` object edit, `~` shifted column edit, `a` list of records edit. */
export type Patch =
  | readonly ["=", unknown]
  | readonly ["o", Readonly<Record<string, Patch>>, ReadonlyArray<string>]
  | readonly ["~", number, number, ReadonlyArray<unknown>]
  | readonly ["a", ReadonlyArray<number> | null, Readonly<Record<string, Patch>>];

type Obj = Readonly<Record<string, unknown>>;

const isRecord = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
/** The fields that say which record this is, in whatever list it is in. */
const IDENTITY = [
  "project",
  "script",
  "zone",
  "host",
  "target",
  "name",
  "op",
  "source",
  "at",
  "start",
  "kind",
  "text",
  "label",
  "provider",
  "id",
  "model",
  "day",
  "date",
  "bucket",
  "threadId",
  "command",
  "family",
  "phrase",
  "domain",
];
const identity = (v: Obj) => JSON.stringify(IDENTITY.map((k) => v[k]));
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);

function diffColumn(a: ReadonlyArray<unknown>, b: ReadonlyArray<unknown>): Patch {
  // Hourly and daily columns slide as time passes, so look for the shift that leaves least to send.
  let best: { shift: number; edits: unknown[] } | null = null;
  for (let shift = 0; shift <= 6; shift++) {
    const edits: unknown[] = [];
    for (let i = 0; i < b.length; i++) if (!same(a[i + shift], b[i])) edits.push(i, b[i]);
    if (!best || edits.length < best.edits.length) best = { shift, edits };
    if (edits.length <= 4) break;
  }
  return best && best.edits.length < b.length ? ["~", best.shift, b.length, best.edits] : ["=", b];
}

function diffRecords(a: ReadonlyArray<Obj>, b: ReadonlyArray<Obj>): Patch {
  const at = new Map(a.map((v, i) => [identity(v), i]));
  if (at.size !== a.length) return ["=", b];
  const order = b.map((v) => at.get(identity(v)) ?? -1);
  const changes: Record<string, Patch> = {};
  for (const [i, value] of b.entries()) {
    const from = order[i]!;
    const patch: Patch | null = from < 0 ? ["=", value] : diff(a[from], value);
    if (patch) changes[i] = patch;
  }
  const unmoved = a.length === b.length && order.every((from, i) => from === i);
  return ["a", unmoved ? null : order, changes];
}

/** What turns `a` into `b`, or null when they are equal. */
function diff(a: unknown, b: unknown): Patch | null {
  if (a === b) return null;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (same(a, b)) return null;
    return a.every(isRecord) && b.every(isRecord) ? diffRecords(a, b) : diffColumn(a, b);
  }
  if (isRecord(a) && isRecord(b)) {
    const changes: Record<string, Patch> = {};
    for (const [key, value] of Object.entries(b)) {
      const patch: Patch | null = key in a ? diff(a[key], value) : ["=", value];
      if (patch) changes[key] = patch;
    }
    const removed = Object.keys(a).filter((key) => !(key in b));
    return Object.keys(changes).length || removed.length ? ["o", changes, removed] : null;
  }
  return ["=", b];
}

const KEPT = 4;

interface Revision {
  readonly rev: string;
  readonly text: string;
}

export class Revisions {
  readonly #kept = new Map<string, ReadonlyArray<Revision>>();

  /** The answer as JSON text, or null when the reader already holds this value. */
  answer(key: string, value: unknown, have: string | null): string | null {
    const text = JSON.stringify(value);
    const history = this.#kept.get(key) ?? [];
    let current = history[0];
    if (current?.text !== text) {
      const rev = NodeCrypto.createHash("sha256").update(text).digest("base64url").slice(0, 16);
      current = { rev, text };
      this.#kept.set(key, [current, ...history.filter((h) => h.rev !== rev)].slice(0, KEPT));
    }
    if (have === current.rev) return null;
    const from = history.find((h) => h.rev === have);
    if (!from) return `{"rev":"${current.rev}","full":${current.text}}`;
    const patch = diff(JSON.parse(from.text), JSON.parse(current.text)) ?? ["o", {}, []];
    return JSON.stringify({ rev: current.rev, from: have, patch });
  }
}
