import { readDesktopPrimaryBearerToken } from "../../environments/primary/desktopAuth";
import { resolvePrimaryEnvironmentHttpUrl } from "../../environments/primary/target";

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

export interface QuickAnswerCard {
  readonly cardId: string;
  readonly threadId: string;
  readonly question: string;
  readonly answer: string;
  readonly model: string;
  readonly snapshotSummary: string;
  readonly createdAt: string;
  readonly promotedAt: string | null;
}

const QUICK_ASK_POSITIVE_RE =
  /^\s*(?:(?:hey\s+)?(?:still working|are (?:you|they|the workers?) (?:still )?(?:working|running|done)|did (?:the |all )?(?:workers?|sub-?agents?|builds?|tests?|it) (?:finish|pass|fail|land)|what'?s (?:running|left|still open|going on|the status|the progress|the eta|the update)|how'?s (?:it|that|the build) going|any updates?|what (?:was|is) that error|why did (?:that|it) fail|how long (?:left|until)|status\??|eta\??|progress\??|update\??|where (?:are we|do things stand))[\s?!.,]*)$/i;

const ACTION_OR_MUTATION_RE =
  /\b(?:fix|build|change|edit|delete|remove|drop|commit|push|merge|deploy|ship|restart|stop|cancel|kill|approve|go ahead|do it|implement|refactor|write|create|also|and then|keep going|instead)\b/i;

/**
 * Pure client mirror of the server's conservative quick-ask classifier.
 * Only auto-routes unmistakable status checks; never intercepts approvals, stops, or instructions.
 */
export function isUnambiguousQuickAsk(rawPrompt: string): boolean {
  const clean = rawPrompt.replace(/[\u2018\u2019]/g, "'").trim();
  if (!clean || clean.length > 180) return false;
  if (clean.startsWith("/")) return false;
  if (ACTION_OR_MUTATION_RE.test(clean)) return false;
  return QUICK_ASK_POSITIVE_RE.test(clean);
}

/** Format a quick-answer card cleanly when promoted into the main builder chat. */
export function buildPromotedQuickAnswerPrompt(card: QuickAnswerCard): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt text sent to the coding agent in English
  return `Follow-up from a quick check ("${card.question}"):\n${card.answer}\n\nPlease take a look and handle this in the main chat.`;
}

async function companionFetch<T>(
  pathname: string,
  options: { readonly searchParams?: Record<string, string>; readonly init?: RequestInit } = {},
): Promise<T> {
  const url = resolvePrimaryEnvironmentHttpUrl(pathname, options.searchParams);
  const init = options.init ?? {};
  const headers = new Headers(init.headers);
  if (init.body && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }

  let credentials: RequestCredentials = "include";
  if (typeof window !== "undefined" && window.desktopBridge !== undefined) {
    const token = await readDesktopPrimaryBearerToken().catch(() => null);
    if (token) {
      headers.set("authorization", `Bearer ${token}`);
      credentials = "omit";
    }
  }

  const res = await fetch(url, {
    ...init,
    headers,
    credentials,
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

export async function fetchOpenThreadAsks(
  threadId: string,
  signal?: AbortSignal,
): Promise<ReadonlyArray<ThreadUnresolvedAsk>> {
  const data = await companionFetch<{ readonly asks: ReadonlyArray<ThreadUnresolvedAsk> }>(
    "/api/thread-companion/asks",
    { searchParams: { threadId }, ...(signal ? { init: { signal } } : {}) },
  );
  return data.asks ?? [];
}

export async function recordThreadHumanAsks(
  threadId: string,
  text: string,
): Promise<ReadonlyArray<ThreadUnresolvedAsk>> {
  const data = await companionFetch<{
    readonly added: ReadonlyArray<ThreadUnresolvedAsk>;
    readonly asks: ReadonlyArray<ThreadUnresolvedAsk>;
  }>("/api/thread-companion/asks", {
    init: {
      method: "POST",
      body: JSON.stringify({ threadId, text, createdBy: "user" }),
    },
  });
  return data.asks ?? [];
}

export async function updateThreadAsk(
  threadId: string,
  askId: string,
  status: ThreadAskStatus,
  resolvedNote?: string,
): Promise<ReadonlyArray<ThreadUnresolvedAsk>> {
  const data = await companionFetch<{ readonly asks: ReadonlyArray<ThreadUnresolvedAsk> }>(
    "/api/thread-companion/asks",
    {
      init: {
        method: "PATCH",
        body: JSON.stringify({ threadId, askId, status, resolvedNote }),
      },
    },
  );
  return data.asks ?? [];
}

export async function fetchQuickAnswerCards(
  threadId: string,
  signal?: AbortSignal,
): Promise<ReadonlyArray<QuickAnswerCard>> {
  const data = await companionFetch<{ readonly cards: ReadonlyArray<QuickAnswerCard> }>(
    "/api/thread-companion/quick-ask",
    { searchParams: { threadId }, ...(signal ? { init: { signal } } : {}) },
  );
  return data.cards ?? [];
}

export async function askThreadQuickAnswer(
  threadId: string,
  question: string,
  priorCardId?: string | null,
): Promise<{ readonly card: QuickAnswerCard; readonly cards: ReadonlyArray<QuickAnswerCard> }> {
  return companionFetch("/api/thread-companion/quick-ask", {
    init: {
      method: "POST",
      body: JSON.stringify({
        threadId,
        question,
        ...(priorCardId ? { priorCardId } : {}),
      }),
    },
  });
}

export async function promoteThreadQuickAnswer(
  threadId: string,
  cardId: string,
): Promise<ReadonlyArray<QuickAnswerCard>> {
  const data = await companionFetch<{ readonly cards: ReadonlyArray<QuickAnswerCard> }>(
    "/api/thread-companion/quick-ask/promote",
    {
      init: {
        method: "POST",
        body: JSON.stringify({ threadId, cardId }),
      },
    },
  );
  return data.cards ?? [];
}

export async function dismissThreadQuickAnswer(
  threadId: string,
  cardId: string,
): Promise<ReadonlyArray<QuickAnswerCard>> {
  const data = await companionFetch<{ readonly cards: ReadonlyArray<QuickAnswerCard> }>(
    "/api/thread-companion/quick-ask",
    {
      searchParams: { threadId, cardId },
      init: { method: "DELETE" },
    },
  );
  return data.cards ?? [];
}
