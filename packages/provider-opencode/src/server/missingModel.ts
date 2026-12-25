// Fails a text generation whose model OpenCode no longer lists, before any server or session starts.
// OpenCode only answers `provider.no-route` after both, which a new thread's launch waits for.
import { type ModelSelection, type ServerProvider, TextGenerationError } from "@t3tools/contracts";
import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

/**
 * True only when `snapshot` proves the model is gone: a healthy list that names other models of the
 * same upstream provider, so that provider has loaded. Anything less may still be a partial list.
 */
export function isModelMissingFromList(
  snapshot: Pick<ServerProvider, "status" | "models">,
  model: string,
): boolean {
  if (snapshot.status !== "ready") return false;
  const separator = model.indexOf("/");
  if (separator <= 0) return false;
  const upstream = model.slice(0, separator + 1);
  return (
    !snapshot.models.some((listed) => listed.slug === model) &&
    snapshot.models.some((listed) => !listed.isCustom && listed.slug.startsWith(upstream))
  );
}

const PROJECT_CONFIG_FILES = ["opencode.json", "opencode.jsonc"];

/** A project's own config or plugins can add models that the machine-wide list lacks. */
export const projectMayAddModels = Effect.fn("OpenCode.projectMayAddModels")(function* (
  cwd: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let directory = path.resolve(cwd);
  while (true) {
    for (const folder of [directory, path.join(directory, ".opencode")]) {
      for (const name of PROJECT_CONFIG_FILES) {
        const file = path.join(folder, name);
        if (!(yield* fileSystem.exists(file))) continue;
        if (/provider|plugin/.test(yield* fileSystem.readFileString(file))) return true;
      }
    }
    for (const plugins of ["plugin", "plugins"]) {
      if (yield* fileSystem.exists(path.join(directory, ".opencode", plugins))) return true;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
});

/** `isMissing` must answer from what is already known, without starting a process or a request. */
export function rejectMissingModels(
  textGeneration: ProviderTextGeneration,
  isMissing: (model: string, cwd: string | undefined) => Effect.Effect<boolean>,
): ProviderTextGeneration {
  const guard =
    <I extends { readonly modelSelection: ModelSelection; readonly cwd?: string }, A>(
      operation: keyof ProviderTextGeneration,
      generate: (input: I) => Effect.Effect<A, TextGenerationError>,
    ) =>
    (input: I) =>
      isMissing(input.modelSelection.model, input.cwd).pipe(
        Effect.flatMap((missing) =>
          missing
            ? Effect.fail(
                new TextGenerationError({
                  operation,
                  detail: `The model '${input.modelSelection.model}' is not in OpenCode's model list. Choose another model in Settings.`,
                }),
              )
            : generate(input),
        ),
      );
  return {
    generateCommitMessage: guard("generateCommitMessage", textGeneration.generateCommitMessage),
    generatePrContent: guard("generatePrContent", textGeneration.generatePrContent),
    generateBranchName: guard("generateBranchName", textGeneration.generateBranchName),
    generateThreadTitle: guard("generateThreadTitle", textGeneration.generateThreadTitle),
    generateReviewGuide: guard("generateReviewGuide", textGeneration.generateReviewGuide),
    generateTranscriptionPostProcessing: guard(
      "generateTranscriptionPostProcessing",
      textGeneration.generateTranscriptionPostProcessing,
    ),
  };
}
