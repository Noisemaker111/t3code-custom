import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  makeLocalFileTracer,
  makeTraceSink,
  type TraceRecord,
} from "@t3tools/shared/observability";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Tracer from "effect/Tracer";

import { PROCESS_EXIT_CODE, processTraceThreshold } from "./ProcessTraceSampling.ts";

it.effect("samples routine Git and VCS spans only in the local trace file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vcs-trace-" });
    const cases = [
      { name: "runGitCommand" },
      { name: "VcsProcess.spawn" },
      { name: "VcsProcess.runUnbounded" },
      { name: "VcsProcess.run" },
      { name: "processRunner.runProcessCore", command: "git" },
      { name: "processRunner.runProcessCore", command: "node", keep: true },
      { name: "runGitCommand", duration: 500_000_000n, keep: true },
      { name: "VcsProcess.run", failed: true, keep: true },
      { name: "VcsProcess.spawn", exitCode: 1, keep: true },
      { name: "VcsProcess.spawn", event: true, keep: true },
      { name: "VcsProcess.run", sample: true, keep: true },
    ];
    for (const sampleRoutineSpans of [false, true]) {
      const options = {
        filePath: path.join(dir, `${sampleRoutineSpans}.trace.ndjson`),
        maxBytes: 1024 * 1024,
        maxFiles: 1,
        batchWindowMs: 1_000,
      };
      const sink = yield* makeTraceSink(options);
      const delegates: Tracer.NativeSpan[] = [];
      const tracer = yield* makeLocalFileTracer({
        ...options,
        sink,
        sampleRoutineSpans,
        routineSpanThreshold: processTraceThreshold,
        delegate: Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            span._spanId =
              (delegates.length + 1).toString(16).padStart(14, "0") +
              (cases[delegates.length]?.sample ? "00" : "01");
            delegates.push(span);
            return span;
          },
        }),
      });
      for (const test of cases) {
        const span = yield* Effect.makeSpan(test.name).pipe(Effect.withTracer(tracer));
        if (test.command) span.attribute("process.command", test.command);
        if (test.exitCode) span.attribute(PROCESS_EXIT_CODE, test.exitCode);
        if (test.event) span.event("diagnostic", span.status.startTime);
        span.end(
          span.status.startTime + (test.duration ?? 50_000_000n),
          test.failed ? Exit.fail("git failed") : Exit.void,
        );
      }
      yield* sink.close();
      const records = (yield* fs.readFileString(options.filePath))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as TraceRecord);
      expect(records.map((record) => record.spanId)).toEqual(
        delegates.flatMap((span, index) =>
          !sampleRoutineSpans || cases[index]?.keep ? [span.spanId] : [],
        ),
      );
      expect(delegates.every((span) => span.status._tag === "Ended")).toBe(true);
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);
