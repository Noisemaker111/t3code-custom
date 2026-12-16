import * as Effect from "effect/Effect";

const VCS_PROCESS_SPANS = new Set([
  "runGitCommand",
  "VcsProcess.spawn",
  "VcsProcess.runUnbounded",
  "VcsProcess.run",
]);

export const PROCESS_EXIT_CODE = "process.exit.code";

export const annotateProcessExitCode = (exitCode: number | null) =>
  exitCode === 0 ? Effect.void : Effect.annotateCurrentSpan(PROCESS_EXIT_CODE, exitCode);

export function processTraceThreshold(span: {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, unknown>;
}): bigint | undefined {
  const isVcsProcess =
    VCS_PROCESS_SPANS.has(span.name) ||
    (span.name === "processRunner.runProcessCore" &&
      span.attributes.get("process.command") === "git");
  if (!isVcsProcess) return undefined;
  // A caller may handle a nonzero subprocess exit as an Effect success.
  return span.attributes.has(PROCESS_EXIT_CODE) ? 0n : 500_000_000n;
}
