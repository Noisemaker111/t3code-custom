#!/usr/bin/env node
// Lint and type errors measured against a checked-in baseline of the older ones, per file
// and rule: a new error, or a file with more of one rule than recorded, fails. Fixing old
// errors fails too until `--update` shrinks the baseline, so the baseline never holds slack
// that a later error could hide in. It never grows.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const BASELINE = "scripts/check-baseline.json";

const LintReport = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      message: Schema.String,
      code: Schema.optional(Schema.String),
      severity: Schema.String,
      filename: Schema.String,
      labels: Schema.optional(
        Schema.Array(
          Schema.Struct({
            span: Schema.Struct({ line: Schema.Number, column: Schema.Number }),
          }),
        ),
      ),
    }),
  ),
});
const decodeReport = Schema.decodeUnknownEffect(Schema.fromJsonString(LintReport));

const Counts = Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.Number));
type Counts = typeof Counts.Type;
const decodeBaseline = Schema.decodeUnknownEffect(Schema.fromJsonString(Counts));

// Pretty-printed so the checked-in baseline diffs per file.
const formatCounts = (counts: Counts) => `${JSON.stringify(sortedCounts(counts), null, 2)}\n`;

const sortedCounts = (counts: Counts): Counts =>
  Object.fromEntries(
    Object.keys(counts)
      .toSorted()
      .flatMap((file) => {
        const rules = Object.entries(counts[file] ?? {})
          .filter(([, count]) => count > 0)
          .toSorted(([left], [right]) => left.localeCompare(right));
        return rules.length === 0 ? [] : [[file, Object.fromEntries(rules)]];
      }),
  );

export const checkRatchet = Effect.fn("checkRatchet")(function* (input: {
  readonly paths: ReadonlyArray<string>;
  readonly update: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url));
  const toRepoPath = (file: string) =>
    path.relative(root, path.resolve(root, file)).split(path.sep).join("/");

  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          "node",
          [
            path.join(root, "node_modules/@effect/tsgo/dist/effect-tsgo.cjs"),
            "vp",
            "lint",
            "--format",
            "json",
            "--no-error-on-unmatched-pattern",
            ...input.paths,
          ],
          { cwd: root, stderr: "inherit" },
        ),
      );
      const [stdout] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), handle.exitCode],
        { concurrency: 2 },
      );
      return stdout;
    }),
  );
  // Vite+ prints its own lines around Oxlint's report.
  const report = yield* decodeReport(
    output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1),
  );
  const errors = report.diagnostics.filter((diagnostic) => diagnostic.severity === "error");

  const current: Record<string, Record<string, number>> = {};
  for (const error of errors) {
    const file = toRepoPath(error.filename);
    const rule = error.code ?? "unknown";
    const rules = (current[file] ??= {});
    rules[rule] = (rules[rule] ?? 0) + 1;
  }

  const baselinePath = path.join(root, BASELINE);
  const recorded = yield* fs.exists(baselinePath);
  if (!recorded && input.update) {
    // Only the first recording takes the errors as they are.
    yield* fs.writeFileString(baselinePath, formatCounts(current));
    return yield* Console.log(`check: recorded ${errors.length} errors in ${BASELINE}.`);
  }
  const baseline = recorded ? yield* decodeBaseline(yield* fs.readFileString(baselinePath)) : {};
  // With paths, only those files were linted; every other entry stands as it is.
  const checked = (file: string) =>
    input.paths.length === 0 || input.paths.some((given) => toRepoPath(given) === file);
  const files = new Set([...Object.keys(current), ...Object.keys(baseline).filter(checked)]);

  const worse: Array<string> = [];
  const worseKeys = new Set<string>();
  const shrinkable: Array<string> = [];
  const next: Record<string, Record<string, number>> = { ...baseline };
  for (const file of files) {
    const now = current[file] ?? {};
    const before = baseline[file] ?? {};
    for (const rule of new Set([...Object.keys(now), ...Object.keys(before)])) {
      const count = now[rule] ?? 0;
      const allowed = before[rule] ?? 0;
      if (count > allowed) {
        worse.push(`${file}  ${rule}: ${count} (baseline ${allowed})`);
        worseKeys.add(`${file}\0${rule}`);
      } else if (count < allowed)
        shrinkable.push(`${file}  ${rule}: ${count} (baseline ${allowed})`);
    }
    next[file] = Object.fromEntries(
      Object.entries(before).map(([rule, allowed]) => [rule, Math.min(allowed, now[rule] ?? 0)]),
    );
  }

  if (worse.length > 0) {
    for (const error of errors) {
      const file = toRepoPath(error.filename);
      if (!worseKeys.has(`${file}\0${error.code ?? "unknown"}`)) continue;
      const span = error.labels?.[0]?.span;
      yield* Console.error(
        `${file}:${span?.line ?? 1}:${span?.column ?? 1}  ${error.code ?? ""}  ${error.message}`,
      );
    }
    yield* Console.error(
      `\ncheck: new lint or type errors beyond ${BASELINE} (fix them; the baseline never grows):\n  ${worse.join("\n  ")}`,
    );
  }
  if (input.update) {
    yield* fs.writeFileString(baselinePath, formatCounts(next));
    if (shrinkable.length > 0) yield* Console.log(`check: ${BASELINE} shrank by the fixed errors.`);
  } else if (shrinkable.length > 0) {
    yield* Console.error(
      `\ncheck: these files have fewer errors than ${BASELINE} records. Run \`node scripts/check-ratchet.ts --update\` and commit the smaller baseline:\n  ${shrinkable.join("\n  ")}`,
    );
  }
  const ok = worse.length === 0 && (input.update || shrinkable.length === 0);
  if (ok) yield* Console.log(`check: no lint or type errors beyond ${BASELINE}.`);
  yield* Effect.sync(() => (process.exitCode = ok ? 0 : 1));
});

const command = Command.make(
  "check-ratchet",
  {
    paths: Argument.String("path").pipe(
      Argument.withDescription("Files to lint. Default: the whole workspace."),
      Argument.variadic(),
    ),
    update: Flag.Boolean("update").pipe(
      Flag.withDescription(`Shrink ${BASELINE} to the errors left. It never grows.`),
      Flag.withDefault(false),
    ),
  },
  checkRatchet,
).pipe(Command.withDescription("Fail on lint and type errors beyond the recorded baseline."));

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
