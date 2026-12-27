// Shared typed API client, formatters (Detroit 12h), and pure SVG charts for T3 Workspace Hub tabs

const DEFAULT_HUB_API_URL = "http://127.0.0.1:3775";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The server route in jonHubProxy.ts. */
const HUB_PROXY_PATH = "/api/hub";

/**
 * The hub runs on the machine that runs T3. A browser on that machine asks it directly; a phone or
 * any other browser asks the T3 server it loaded from, which passes the read on.
 */
export function getHubApiBase(): string {
  try {
    const saved = localStorage.getItem("t3code:hub-api-url");
    if (saved && saved.trim()) return saved.trim().replace(/\/+$/, "");
  } catch {
    // ignore
  }
  return isHubProxied() ? `${window.location.origin}${HUB_PROXY_PATH}` : DEFAULT_HUB_API_URL;
}

/** True when this browser reaches the hub only through the T3 server, which passes reads and nothing else. */
export function isHubProxied(): boolean {
  if (typeof window === "undefined" || window.desktopBridge) return false;
  const { protocol, hostname } = window.location;
  return protocol.startsWith("http") && !LOOPBACK.has(hostname);
}

/** The T3 server authenticates a proxied read with the session this page already has. */
export const hubRequestInit = (): RequestInit => (isHubProxied() ? { credentials: "include" } : {});

const inFlightReq = new Map<string, Promise<unknown>>();

export async function hubGet<T>(
  path: string,
  opts?: { force?: boolean; revalidate?: boolean },
): Promise<T> {
  const force = Boolean(opts?.force);
  if (!force) {
    const pending = inFlightReq.get(path) as Promise<T> | undefined;
    if (pending) return pending;
  }
  const url = `${getHubApiBase()}${path}`;
  const req = fetch(url, {
    cache: opts?.revalidate ? "no-cache" : "no-store",
    ...hubRequestInit(),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
      const data = (await res.json()) as T;
      return data;
    })
    .finally(() => {
      inFlightReq.delete(path);
    });
  inFlightReq.set(path, req);
  return req;
}

export async function hubPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${getHubApiBase()}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
  return res.json() as Promise<T>;
}

export async function hubPut<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${getHubApiBase()}${path}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Hub API ${res.status} on ${path}`);
  return res.json() as Promise<T>;
}
