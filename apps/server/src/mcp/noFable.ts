import { isJonLabEnabled, type ServerProvider } from "@t3tools/contracts";

/** Jon's rule: agents never start Claude Fable, whatever provider the caller runs on. */
export const isFableModel = (slug: string) => slug.toLowerCase().includes("fable");

export const noFableEnabled = (enabled: Readonly<Record<string, boolean>> | null | undefined) =>
  isJonLabEnabled(enabled, "no-fable-agents");

export const fableRefusal = (model: string) =>
  `Model ${model} is Claude Fable, which agents may not start. Name another model (orchestrator_capabilities lists them) or omit the model to inherit the caller's or project's default.`;

/** The catalog an agent may pick from: every provider with its Fable models left out. */
export const withoutFable = (providers: ReadonlyArray<ServerProvider>) =>
  providers.map((provider) =>
    provider.models.some((model) => isFableModel(model.slug))
      ? { ...provider, models: provider.models.filter((model) => !isFableModel(model.slug)) }
      : provider,
  );

/** What a Fable model inherited from a caller becomes: Opus on that instance, else its first other model. */
export function fableReplacement(provider: ServerProvider | undefined): string | undefined {
  const models = (provider?.models ?? [])
    .map((model) => model.slug)
    .filter((slug) => !isFableModel(slug));
  return models.find((slug) => slug.toLowerCase().includes("opus")) ?? models[0];
}
