// oxlint-disable effecttsgo/global-timers -- promise HTTP client run via Effect.promise with a hard fail-open timeout.
const DEFAULT_ETTIN_BASE_URL = "http://127.0.0.1:47842";
const DEFAULT_INJECT_TIMEOUT_MS = 80;
const CAPTURE_TIMEOUT_MS = 1500;
const MIN_CAPTURE_TEXT_LENGTH = 12;
const MIN_INJECT_PROMPT_LENGTH = 16;
const MAX_INJECT_PROMPT_CHARS = 1200;
const MAX_DEDUP_THREADS = 500;

const injectedRulingsByThread = new Map<string, Set<string>>();

interface CaptureJonRulingInput {
  readonly text: string;
  readonly sentByPerson: boolean;
  readonly project?: string | undefined;
  readonly sourceId?: string | undefined;
  readonly ettinUrl?: string | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

interface FetchTurnMemoryRulingsInput {
  readonly prompt: string;
  readonly project?: string | undefined;
  readonly threadId: string;
  readonly harness: string;
  readonly isCompaction: boolean;
  readonly ettinUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly fetchFn?: typeof fetch | undefined;
}

function resolveEttinBaseUrl(explicit?: string): string {
  const fromEnv =
    typeof process !== "undefined" && typeof process.env?.ETTIN_URL === "string"
      ? process.env.ETTIN_URL
      : "";
  return (explicit?.trim() || fromEnv.trim() || DEFAULT_ETTIN_BASE_URL).replace(/\/+$/, "");
}

function memoryRulingsDisabled(): boolean {
  return process.env.ETTIN_MEMORY_RULINGS_OFF === "1";
}

function isTestEnvironment(): boolean {
  return process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
}

function recordInjectedRulings(threadId: string, ids: ReadonlyArray<string>): void {
  const validIds = ids.filter((id) => id.length > 0);
  if (validIds.length === 0) return;
  let seen = injectedRulingsByThread.get(threadId);
  if (seen !== undefined) {
    // Refresh insertion order so eviction drops the least-recently-used thread.
    injectedRulingsByThread.delete(threadId);
  } else {
    if (injectedRulingsByThread.size >= MAX_DEDUP_THREADS) {
      const oldestKey = injectedRulingsByThread.keys().next().value;
      if (oldestKey !== undefined) {
        injectedRulingsByThread.delete(oldestKey);
      }
    }
    seen = new Set<string>();
  }
  for (const id of validIds) {
    seen.add(id);
  }
  injectedRulingsByThread.set(threadId, seen);
}

export function clearThreadRulingsDedup(threadId: string): void {
  injectedRulingsByThread.delete(threadId);
}

export function captureJonRulingFireAndForget(input: CaptureJonRulingInput): void {
  if (!input.sentByPerson) return;
  if (input.text.trim().length < MIN_CAPTURE_TEXT_LENGTH) return;
  if (memoryRulingsDisabled()) return;
  if (input.fetchFn === undefined && isTestEnvironment()) return;
  const fetchImpl = input.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return;
  try {
    void Promise.resolve(
      fetchImpl(`${resolveEttinBaseUrl(input.ettinUrl)}/rulings/capture`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: input.text,
          sentByPerson: true,
          ...(input.project === undefined ? {} : { project: input.project }),
          ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
        }),
        redirect: "error",
        signal: AbortSignal.timeout(CAPTURE_TIMEOUT_MS),
      }),
    ).catch(() => undefined);
  } catch {
    // Fire-and-forget capture must never throw or block turn start.
  }
}

export async function fetchTurnMemoryRulings(input: FetchTurnMemoryRulingsInput): Promise<string> {
  if (input.isCompaction) {
    clearThreadRulingsDedup(input.threadId);
    return "";
  }
  if (memoryRulingsDisabled()) return "";
  if (input.fetchFn === undefined && isTestEnvironment()) return "";
  const trimmedPrompt = input.prompt.trim();
  if (trimmedPrompt.length < MIN_INJECT_PROMPT_LENGTH) return "";
  const fetchImpl = input.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") return "";

  const seenForThread = injectedRulingsByThread.get(input.threadId);
  const timeoutMs = input.timeoutMs ?? DEFAULT_INJECT_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve(null);
    }, timeoutMs);
  });

  try {
    const response = await Promise.race([
      fetchImpl(`${resolveEttinBaseUrl(input.ettinUrl)}/inject`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: trimmedPrompt.slice(0, MAX_INJECT_PROMPT_CHARS),
          mode: "rulings_only",
          timing: "turn_start",
          harness: input.harness,
          ...(input.project === undefined ? {} : { project: input.project }),
          threadId: input.threadId,
          alreadyInjected: seenForThread === undefined ? [] : [...seenForThread],
        }),
        redirect: "error",
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    if (response === null || !response.ok) return "";
    const data = await Promise.race([response.json(), timeoutPromise]);
    if (data === null || typeof data !== "object") return "";
    const payload = data as {
      readonly rulingsBlock?: unknown;
      readonly rulings?: unknown;
    };
    if (typeof payload.rulingsBlock !== "string") return "";
    const block = payload.rulingsBlock.trim();
    if (block === "") return "";
    const ids = Array.isArray(payload.rulings)
      ? payload.rulings.flatMap((entry) =>
          typeof entry === "object" &&
          entry !== null &&
          typeof (entry as { readonly id?: unknown }).id === "string"
            ? [(entry as { readonly id: string }).id]
            : [],
        )
      : [];
    recordInjectedRulings(input.threadId, ids);
    return block;
  } catch {
    return "";
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
