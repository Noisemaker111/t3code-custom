/**
 * Which exchanges nobody typed: another thread or a notice starts a run and the agent answers.
 * A thread view shows each as one dimmed line, so a person's own messages and their answers stay
 * close together.
 */

/** Who put a user message in the thread. Unknown authorship counts as a person. */
export function isTypedByPerson(message: {
  readonly createdBy?: string | undefined;
  readonly creationSource?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
}): boolean {
  if (message.createdBy === "agent" || message.createdBy === "system") return false;
  // Digests posted on a person's behalf arrive from the server, not from a composer.
  return message.creationSource !== "server" && message.scheduledTaskId === undefined;
}

/** One timeline entry, reduced to what decides whether its run can be shown as one line. */
export interface QuietExchangeEntry {
  readonly id: string;
  readonly runId: string | null;
  /**
   * `typed`: a person wrote or answered here. `incoming`: a message or notice nobody typed.
   * `reply`: assistant text. `hold`: something that must stay on screen. `work`: anything else.
   */
  readonly kind: "typed" | "incoming" | "reply" | "hold" | "work";
  readonly text?: string | undefined;
}

export interface QuietExchange {
  readonly runId: string;
  /** Where the line sits: the exchange's first entry. */
  readonly anchorEntryId: string;
  /** First readable line of the run's last reply. */
  readonly line: string;
  /** Replies written before that one, shown when opened. */
  readonly earlierReplies: number;
  readonly entryIds: ReadonlyArray<string>;
}

export function replyFirstLine(text: string): string {
  for (const raw of text.split("\n")) {
    const line = raw
      .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+\.\s+)/, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\*\*|__|`/g, "")
      .trim();
    if (/[\p{L}\p{N}]/u.test(line)) return line.slice(0, 200);
  }
  return "";
}

const endsInQuestion = (text: string) => /\?[\s*_`)"']*$/.test(text);

/** Exchanges keyed by every entry they cover. `entries` are in timeline order. */
export function selectQuietExchanges(
  entries: ReadonlyArray<QuietExchangeEntry>,
  options: {
    /** Runs that are still answering, failed or were stopped. */
    readonly keepRunIds: ReadonlySet<string>;
    /** Runs shown as part of another, such as a subagent's wake. */
    readonly runAliases?: ReadonlyMap<string, string>;
  },
): ReadonlyMap<string, QuietExchange> {
  const runs = new Map<string, QuietExchangeEntry[]>();
  for (const entry of entries) {
    if (entry.runId === null) continue;
    const runId = options.runAliases?.get(entry.runId) ?? entry.runId;
    const members = runs.get(runId);
    if (members) members.push(entry);
    else runs.set(runId, [entry]);
  }
  const lastTyped = entries.findLast((entry) => entry.kind === "typed");
  const positions = new Map(entries.map((entry, index) => [entry.id, index]));
  const lastTypedAt = lastTyped === undefined ? -1 : positions.get(lastTyped.id)!;

  const byEntryId = new Map<string, QuietExchange>();
  // A typed message no reply followed yet (a restart, a requeue) is answered by the next run.
  let answerOwed = false;
  for (const [runId, members] of runs) {
    const replies = members.filter(
      (entry) => entry.kind === "reply" && replyFirstLine(entry.text ?? "") !== "",
    );
    const typedAt = members.findLastIndex((entry) => entry.kind === "typed");
    const carriesAnswer = answerOwed && replies.length > 0;
    if (typedAt >= 0) {
      answerOwed = !members.slice(typedAt + 1).some((entry) => entry.kind === "reply");
      continue;
    }
    if (carriesAnswer) {
      answerOwed = false;
      continue;
    }
    const reply = replies.at(-1);
    if (
      reply === undefined ||
      // Without its opening message loaded, who started the run is unknown.
      members[0]!.kind !== "incoming" ||
      options.keepRunIds.has(runId) ||
      members.some((entry) => entry.kind === "hold") ||
      // A question stays open until a person types again.
      (endsInQuestion(reply.text ?? "") && positions.get(reply.id)! > lastTypedAt)
    ) {
      continue;
    }
    const exchange: QuietExchange = {
      runId,
      anchorEntryId: members[0]!.id,
      line: replyFirstLine(reply.text ?? ""),
      earlierReplies: replies.length - 1,
      entryIds: members.map((entry) => entry.id),
    };
    for (const entry of members) byEntryId.set(entry.id, exchange);
  }
  return byEntryId;
}
