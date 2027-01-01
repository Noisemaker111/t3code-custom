// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- `node scripts/queue-comments.ts` runs this file with no packages installed.
/**
 * This server's own sign-in at GitHub: an App with a request limit apart from the account's. Its key is
 * in `~/.secrets` on the server and goes nowhere else. Tokens can only read, and last an hour.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const APP_FILE = ".secrets/github-app.json";
const KEY_FILE = ".secrets/github-app.pem";
/** A token is replaced this long before GitHub ends it. */
const EARLY_MS = 300_000;
/** All the watcher reads. GitHub refuses a token that asks for more than the App was given. */
const PERMISSIONS = {
  actions: "read",
  checks: "read",
  metadata: "read",
  pull_requests: "read",
  statuses: "read",
};

export const hasGitHubApp = (home: string) =>
  [APP_FILE, KEY_FILE].every((name) => NodeFS.existsSync(NodePath.join(home, name)));

/** Gives the App's token for every repository it is on, or fails with why there is none. */
export function gitHubAppToken(home: string, send: typeof fetch = fetch): () => Promise<string> {
  const read = (name: string) => {
    try {
      return NodeFS.readFileSync(NodePath.join(home, name), "utf8");
    } catch {
      throw new Error(`~/${name} is missing on the server`);
    }
  };
  const mint = async () => {
    const app = JSON.parse(read(APP_FILE)) as { appId?: unknown; installationId?: unknown };
    if (!app.appId || !app.installationId) {
      throw new Error(`~/${APP_FILE} lacks appId or installationId`);
    }
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    // Started a minute ago, since GitHub refuses one from a clock ahead of its own.
    const claims = { iat: now - 60, exp: now + 540, iss: String(app.appId) };
    const signed = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
    let signature: string;
    try {
      signature = NodeCrypto.sign("sha256", Buffer.from(signed), read(KEY_FILE)).toString(
        "base64url",
      );
    } catch {
      throw new Error(`~/${KEY_FILE} is not a usable private key`);
    }
    const answer = await send(
      `https://api.github.com/app/installations/${String(app.installationId)}/access_tokens`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${signed}.${signature}`,
          accept: "application/vnd.github+json",
          "user-agent": "t3-github-watcher",
        },
        body: JSON.stringify({ permissions: PERMISSIONS }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    const body = (await answer.json()) as { token?: string; expires_at?: string; message?: string };
    const expires = Date.parse(body.expires_at ?? "");
    if (answer.status !== 201 || !body.token || !(expires > Date.now())) {
      throw new Error(
        `GitHub would not make the App a token: ${answer.status} ${body.message ?? ""}`,
      );
    }
    return { token: body.token, expires };
  };
  let kept: Promise<{ token: string; expires: number }> | null = null;
  return async () => {
    if (kept !== null && Date.now() > (await kept).expires - EARLY_MS) kept = null;
    kept ??= mint();
    kept.catch(() => (kept = null));
    return (await kept).token;
  };
}
