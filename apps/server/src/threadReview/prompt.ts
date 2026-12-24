import * as Schema from "effect/Schema";

const short = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const found = Schema.Struct({
  title: short(80),
  where: short(120),
  problem: short(300),
  fix: short(400),
});
const cards = Schema.Array(found).check(Schema.isMaxLength(3));

// Small enough for a model of a few hundred million parameters to fill in.
export const ReviewOutput = Schema.Struct({
  memories: Schema.Array(short(250)).check(Schema.isMaxLength(3)),
  papercuts: cards,
  staleDocs: cards,
  issues: cards,
});
export type ReviewOutput = typeof ReviewOutput.Type;

export const buildReviewPrompt = (
  project: string,
  transcript: string,
) => `Extract lessons from a coding agent log of project "${project}" as JSON. Use only facts in the log. Use [] when there is nothing.
memories: facts a later session needs (gotchas, workarounds, decisions). Write "rule: ..." only for a standing rule a USER line states.
papercuts: tool, script or test friction to fix in the repo.
staleDocs: docs or --help that were wrong or missing; "where" is the file or command.
issues: product bugs still unfixed.

LOG:
${transcript}`;

export const cardSlug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);

const RULE_WORDS = /\b(rule|always|never|from now on|every time|don'?t ever|do not ever)\b/i;
const squash = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/** A model may not invent a standing rule: the rule must be in the person's own words. */
export const statedByUser = (quote: string, humanText: string) =>
  squash(quote).split(" ").length >= 3 &&
  RULE_WORDS.test(quote) &&
  squash(humanText).includes(squash(quote));
