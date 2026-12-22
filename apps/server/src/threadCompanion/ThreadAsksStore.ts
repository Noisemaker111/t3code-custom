// oxlint-disable effecttsgo/node-builtin-import -- uses node:crypto for compact SQLite row IDs
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export type ThreadAskStatus = "open" | "resolved" | "dismissed";

export interface ThreadUnresolvedAsk {
  readonly askId: string;
  readonly threadId: string;
  readonly sourceMessageId: string | null;
  readonly sourceQuote: string;
  readonly fullSourceText: string;
  readonly status: ThreadAskStatus;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
  readonly resolvedNote: string | null;
}

const PEER_OR_SYSTEM_RE =
  /^\s*(?:\[T3 Code:|Delegated tasks?\s+\S+|The thread you launched,|Background command\s|Role:\s*(?:implementation|research|review|design|test|general)\.|Act as the [^\n]{1,60} sub-agent|You are a subagent|Hey,\s*(?:can you )?take a look at this brief|You're jumping in on the |<CONTEXT_SUMMARY>|\[SYSTEM_MESSAGE\])/i;

const PURE_ACK_OR_CHATTER_RE =
  /^\s*(?:ok(?:ay)?|k|yes|yeah|yep|yup|no|nope|nah|go|go ahead|do it|ship it|sounds good|looks good|lgtm|nice|cool|great|thanks|thank you|thx|keep going|continue|proceed|perfect|got it|bet|sure|alright)[.!\s]*$/i;

const ACTION_OR_FEATURE_RE =
  /\b(?:fix|build|add|remove|delete|drop|change|update|make|wire|move|clean|sweep|keep|prevent|stop|never|always|want|need|should|let'?s|please|check|test|verify|prove|rebuild|restart|ask|run|create|replace|rename|refactor|implement|show|hide|strip|split|merge|commit)\b/i;

/** Strip wrapper XML and pull user comments from <assistant_citations> so only genuine human words enter the asks store. */
export function extractHumanAskText(raw: string): string {
  const m = /<user_request>\s*([\s\S]*?)\s*<\/user_request>/i.exec(raw);
  let body = m ? (m[1] ?? "") : raw;
  const comments: string[] = [];
  const citMatch =
    /<assistant_citations>[\s\S]*?(\[[\s\S]*\])[\s\S]*?<\/assistant_citations>/i.exec(body);
  if (citMatch?.[1]) {
    try {
      const arr = JSON.parse(citMatch[1]) as Array<{ citation?: { comment?: string } }>;
      if (Array.isArray(arr)) {
        for (const item of arr) {
          const c = typeof item?.citation?.comment === "string" ? item.citation.comment.trim() : "";
          if (c) comments.push(c);
        }
      }
    } catch {
      // ignore malformed citation JSON
    }
  }
  body = body
    .replace(/<assistant_citations>[\s\S]*?<\/assistant_citations>/gi, "")
    .replace(/\[assistant-quote-\d+\]/gi, "")
    .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
    .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
    .replace(/<workspace_folders>[\s\S]*?<\/workspace_folders>/gi, "")
    .replace(/<context-hints[\s\S]*?<\/context-hints>/gi, "")
    .trim();
  return [body, ...comments].filter(Boolean).join("\n").trim();
}

/** True only when a message is genuinely authored by the human user (never peer agents, subagents, or system wakeups). */
export function isGenuineHumanAskMessage(text: string, createdBy?: string | null): boolean {
  if (createdBy && createdBy !== "user") return false;
  const clean = extractHumanAskText(text);
  if (!clean || clean.length < 10) return false;
  if (clean.startsWith("/")) return false;
  if (PEER_OR_SYSTEM_RE.test(clean)) return false;
  if (PURE_ACK_OR_CHATTER_RE.test(clean)) return false;
  return ACTION_OR_FEATURE_RE.test(clean);
}

/**
 * Extract individual asks from a human message while keeping every item tied to the full original passage.
 * Splits numbered/bulleted lists into distinct items; preserves prose whole so nothing gets silently dropped.
 */
export function splitHumanAsks(
  rawText: string,
): ReadonlyArray<{ readonly quote: string; readonly fullSourceText: string }> {
  const fullSourceText = extractHumanAskText(rawText);
  if (!isGenuineHumanAskMessage(fullSourceText, "user")) return [];

  const lines = fullSourceText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const listItems = lines
    .map((l) => /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(l)?.[1]?.trim() ?? null)
    .filter((x): x is string => Boolean(x && x.length >= 8 && ACTION_OR_FEATURE_RE.test(x)));

  if (listItems.length >= 2) {
    return listItems.map((quote) => ({ quote, fullSourceText }));
  }

  return [{ quote: fullSourceText, fullSourceText }];
}

const CREATE_ASKS_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS thread_unresolved_asks (
  ask_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  source_message_id TEXT,
  source_quote TEXT NOT NULL,
  full_source_text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_note TEXT
)`;

const CREATE_ASKS_INDEX_SQL = `
CREATE INDEX IF NOT EXISTS idx_thread_unresolved_asks_thread_status
ON thread_unresolved_asks (thread_id, status, created_at)
`;

const ensureThreadAsksSchema = Effect.fn("ThreadAsksStore.ensureSchema")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql.unsafe(CREATE_ASKS_TABLE_SQL);
  yield* sql.unsafe(CREATE_ASKS_INDEX_SQL);
});

function mapRow(row: Record<string, unknown>): ThreadUnresolvedAsk {
  return {
    askId: String(row.ask_id ?? ""),
    threadId: String(row.thread_id ?? ""),
    sourceMessageId: row.source_message_id == null ? null : String(row.source_message_id),
    sourceQuote: String(row.source_quote ?? ""),
    fullSourceText: String(row.full_source_text ?? ""),
    status: (row.status === "resolved" || row.status === "dismissed"
      ? row.status
      : "open") as ThreadAskStatus,
    createdAt: String(row.created_at ?? ""),
    resolvedAt: row.resolved_at == null ? null : String(row.resolved_at),
    resolvedNote: row.resolved_note == null ? null : String(row.resolved_note),
  };
}

export const listOpenThreadAsks = Effect.fn("ThreadAsksStore.listOpen")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  yield* ensureThreadAsksSchema(sql);
  const rows = yield* sql.unsafe<Record<string, unknown>>(
    `SELECT ask_id, thread_id, source_message_id, source_quote, full_source_text, status, created_at, resolved_at, resolved_note
     FROM thread_unresolved_asks
     WHERE thread_id = ? AND status = 'open'
     ORDER BY created_at ASC`,
    [threadId],
  );
  return rows.map(mapRow);
});

export const recordHumanAsks = Effect.fn("ThreadAsksStore.recordHumanAsks")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly text: string;
    readonly sourceMessageId?: string | null;
    readonly createdBy?: string | null;
    readonly nowIso?: string;
  },
) {
  yield* ensureThreadAsksSchema(sql);
  if (input.createdBy && input.createdBy !== "user") {
    return [] as ReadonlyArray<ThreadUnresolvedAsk>;
  }
  const items = splitHumanAsks(input.text);
  if (items.length === 0) return [] as ReadonlyArray<ThreadUnresolvedAsk>;

  const existing = yield* listOpenThreadAsks(sql, input.threadId);
  const existingQuotes = new Set(existing.map((e) => e.sourceQuote.trim().toLowerCase()));
  const createdAt = input.nowIso ?? DateTime.formatIso(yield* DateTime.now);
  const inserted: ThreadUnresolvedAsk[] = [];

  for (const item of items) {
    const norm = item.quote.trim().toLowerCase();
    if (existingQuotes.has(norm)) continue;
    existingQuotes.add(norm);
    const askId = `ask_${NodeCrypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    yield* sql.unsafe(
      `INSERT INTO thread_unresolved_asks
        (ask_id, thread_id, source_message_id, source_quote, full_source_text, status, created_at, resolved_at, resolved_note)
       VALUES (?, ?, ?, ?, ?, 'open', ?, NULL, NULL)`,
      [
        askId,
        input.threadId,
        input.sourceMessageId ?? null,
        item.quote,
        item.fullSourceText,
        createdAt,
      ],
    );
    inserted.push({
      askId,
      threadId: input.threadId,
      sourceMessageId: input.sourceMessageId ?? null,
      sourceQuote: item.quote,
      fullSourceText: item.fullSourceText,
      status: "open",
      createdAt,
      resolvedAt: null,
      resolvedNote: null,
    });
  }
  return inserted;
});

export const updateThreadAskStatus = Effect.fn("ThreadAsksStore.updateStatus")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly askId: string;
    readonly status: ThreadAskStatus;
    readonly resolvedNote?: string | null;
  },
) {
  yield* ensureThreadAsksSchema(sql);
  const resolvedAt = input.status === "open" ? null : DateTime.formatIso(yield* DateTime.now);
  yield* sql.unsafe(
    `UPDATE thread_unresolved_asks
     SET status = ?, resolved_at = ?, resolved_note = ?
     WHERE thread_id = ? AND ask_id = ?`,
    [input.status, resolvedAt, input.resolvedNote ?? null, input.threadId, input.askId],
  );
  return yield* listOpenThreadAsks(sql, input.threadId);
});

/** Render unresolved human asks for automatic carry-over on handoff, compaction, or restart. */
export function formatOpenAsksForHandoff(asks: ReadonlyArray<ThreadUnresolvedAsk>): string {
  if (asks.length === 0) return "";
  const lines = [
    "Unresolved user asks still open on this thread (preserve every item; do not silently drop any):",
  ];
  for (const ask of asks) {
    const clean = ask.sourceQuote.replace(/\s+/g, " ").trim();
    if (!clean) continue;
    lines.push(`- ${clean}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}
