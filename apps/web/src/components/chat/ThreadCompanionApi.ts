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

export interface ThreadPromptRouteResult {
  readonly route: "side_lane" | "main_chat";
  readonly reason?: string;
  readonly card?: QuickAnswerCard;
  readonly cards?: ReadonlyArray<QuickAnswerCard>;
}

/** Format a quick-answer card cleanly when promoted into the main builder chat. */
export function buildPromotedQuickAnswerPrompt(card: QuickAnswerCard): string {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- prompt text sent to the coding agent in English
  return `Follow-up from a quick check ("${card.question}"):\n${card.answer}\n\nPlease take a look and handle this in the main chat.`;
}

interface CompanionRequest {
  readonly searchParams?: Record<string, string>;
  readonly init?: RequestInit;
}

/** Asks one of this T3 server's own routes, signed in the way this window is. */
export async function companionRequest(
  pathname: string,
  options: CompanionRequest = {},
): Promise<Response> {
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

  return fetch(url, {
    ...init,
    headers,
    credentials,
    cache: "no-store",
  });
}

/** The same, for a route that answers with JSON. */
export async function companionFetch<T>(
  pathname: string,
  options: CompanionRequest = {},
): Promise<T> {
  const res = await companionRequest(pathname, options);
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

/**
 * Ask the server to route a normal prompt with live thread context.
 * Fails open to main_chat on timeout, HTTP error, or any backend failure.
 */
export async function routeThreadPrompt(
  threadId: string,
  prompt: string,
): Promise<ThreadPromptRouteResult> {
  if (!threadId || !prompt.trim()) return { route: "main_chat" };
  try {
    const data = await companionFetch<ThreadPromptRouteResult>(
      "/api/thread-companion/route-prompt",
      {
        init: {
          method: "POST",
          body: JSON.stringify({ threadId, prompt }),
          signal: AbortSignal.timeout(4500),
        },
      },
    );
    if (data?.route === "side_lane" || data?.route === "main_chat") return data;
    return { route: "main_chat" };
  } catch {
    return { route: "main_chat" };
  }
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
