// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-fetch -- one plain exchange, tested with two real servers.
/**
 * How a linked machine's T3, such as the one on the PC, reads from the server's watcher. The server
 * holds the App and the link, so it opens a stream to the machine; what the machine wants to read comes
 * down that stream, and each answer is posted back. The machine needs no key and no way in.
 */
import * as NodeCrypto from "node:crypto";

import type { GitHubAnswer, GitHubRead } from "./GitHubWatcher.ts";

export const GITHUB_LINK_ROUTE = "/api/links/github";
/** A server that restarts is back within this. */
const PATIENCE_MS = 60_000;
/** The stream carries a line at least this often, so a dead one is noticed. */
const BEAT_MS = 15_000;

interface Wanted {
  readonly id: string;
  readonly path: string;
  readonly accept?: string | undefined;
  readonly within?: number | undefined;
}
export type LinkAnswer = { readonly id: string } & (
  | { readonly error: string }
  | { readonly status: number; readonly headers: Record<string, string>; readonly body: string }
);

/** The machine's side: `read` for its gateway, `connect` and `answer` for its two routes. */
export function linkedReads() {
  let line: ((text: string) => void) | null = null;
  const waiting = new Map<
    string,
    { readonly text: string; readonly done: (answer: LinkAnswer) => void }
  >();
  const read: GitHubRead = (path, accept, within) =>
    new Promise<GitHubAnswer>((resolve, reject) => {
      const id = NodeCrypto.randomUUID();
      const text = `${JSON.stringify({ id, path, accept, within } satisfies Wanted)}\n`;
      const end = () => {
        clearTimeout(timer);
        waiting.delete(id);
      };
      const timer = setTimeout(() => {
        end();
        reject(
          new Error(
            line === null
              ? "T3 on the server is not connected to this machine"
              : "T3 on the server did not answer",
          ),
        );
      }, PATIENCE_MS);
      waiting.set(id, {
        text,
        done: (answer) => {
          end();
          if ("error" in answer) return reject(new Error(answer.error));
          const body = Buffer.from(answer.body, "base64");
          return resolve({ status: answer.status, headers: answer.headers, body });
        },
      });
      line?.(text);
    });
  return {
    read,
    /** A server's stream has opened. Questions still unanswered go to it. Returns what ends it. */
    connect: (write: (text: string) => void) => {
      line = write;
      for (const { text } of waiting.values()) write(text);
      const beat = setInterval(() => write("\n"), BEAT_MS);
      return () => {
        clearInterval(beat);
        if (line === write) line = null;
      };
    },
    answer: (answer: LinkAnswer) => waiting.get(answer.id)?.done(answer),
  };
}

/** The server's side: answers one machine until its stream ends or falls silent. */
export async function answerLinked(
  peer: { readonly url: string; readonly token: string },
  read: GitHubRead,
  stop: AbortSignal,
): Promise<void> {
  const address = `${peer.url}${GITHUB_LINK_ROUTE}`;
  const headers = { authorization: `Bearer ${peer.token}` };
  const silent = new AbortController();
  const signal = AbortSignal.any([stop, silent.signal]);
  const reply = async ({ id, path, accept, within }: Wanted) => {
    const answer = await read(path, accept, within).then(
      ({ status, headers: given, body }): LinkAnswer => ({
        id,
        status,
        headers: { ...given },
        body: body.toString("base64"),
      }),
      (cause: unknown): LinkAnswer => ({
        id,
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );
    await fetch(address, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(answer),
      redirect: "error",
      signal,
    });
  };
  const response = await fetch(address, { headers, redirect: "error", signal });
  if (!response.ok || response.body === null) {
    throw new Error(`the linked machine answered ${response.status}`);
  }
  let timer = setTimeout(() => silent.abort(), BEAT_MS * 3);
  try {
    let text = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      clearTimeout(timer);
      timer = setTimeout(() => silent.abort(), BEAT_MS * 3);
      const lines = (text + chunk).split("\n");
      text = lines.pop() ?? "";
      // The machine asks again on the next stream for what did not reach it.
      for (const line of lines) if (line) void reply(JSON.parse(line) as Wanted).catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
}
