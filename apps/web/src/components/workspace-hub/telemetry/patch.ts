// Applies the hub's patches (customize telemetry-page.ts). Untouched parts keep their identity, so
// only the charts whose numbers moved draw again.
export type Patch =
  | ["=", unknown]
  | ["o", Record<string, Patch>, string[]]
  | ["~", number, number, unknown[]]
  | ["a", number[] | null, Record<string, Patch>];

export function applyPatch(value: unknown, patch: Patch): unknown {
  if (patch[0] === "=") return patch[1];
  if (patch[0] === "~") {
    const [, shift, length, edits] = patch;
    const before = value as unknown[];
    const out = Array.from({ length }, (_, i) => before[i + shift]);
    for (let j = 0; j < edits.length; j += 2) out[edits[j] as number] = edits[j + 1];
    return out;
  }
  if (patch[0] === "a") {
    const [, order, changes] = patch;
    const before = value as unknown[];
    const out = order ? order.map((from) => before[from]) : [...before];
    for (const [i, change] of Object.entries(changes))
      out[Number(i)] = applyPatch(out[Number(i)], change);
    return out;
  }
  const before = value as Record<string, unknown>;
  const out = { ...before };
  for (const [key, change] of Object.entries(patch[1])) out[key] = applyPatch(before[key], change);
  for (const key of patch[2]) delete out[key];
  return out;
}
