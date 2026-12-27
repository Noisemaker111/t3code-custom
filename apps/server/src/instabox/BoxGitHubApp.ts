// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- signs for the gateway, outside Effect.
/**
 * A box's GraphQL requests go to GitHub as a GitHub App, with a token for its thread's own repositories
 * only, because a GraphQL request does not name its repository and so only GitHub can hold it to some.
 * The App's key stays on this server. There is no other way in: without the App, GraphQL is refused.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { fromLenientJson } from "@t3tools/shared/schemaJson";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** One request to api.github.com. */
export type GitHubCall = (
  method: "GET" | "POST",
  path: string,
  authorization: string,
  body?: unknown,
) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;

const APP_FILE = ".secrets/github-app.json";
const KEY_FILE = ".secrets/github-app.pem";
/** A token is replaced this long before GitHub ends it. */
const EARLY_MS = 300_000;
const INSTALLED_KEPT_MS = 600_000;

const Id = Schema.Union([Schema.Number, Schema.String]);
const decodeApp = Schema.decodeOption(
  fromLenientJson(Schema.Struct({ appId: Id, installationId: Id, slug: Schema.String })),
);

/** The token for a box whose own repositories are `own`, or why there is none. */
export function gitHubAppTokens(home: string, call: GitHubCall) {
  const installed = new Map<string, { readonly at: number; readonly found: Promise<boolean> }>();
  const tokens = new Map<string, { expires: number; readonly token: Promise<string> }>();

  const read = (name: string) => {
    try {
      return NodeFS.readFileSync(NodePath.join(home, name), "utf8");
    } catch {
      throw new Error(`~/${name} is missing on the server`);
    }
  };
  const load = () => {
    const app = Option.getOrUndefined(decodeApp(read(APP_FILE)));
    if (app === undefined) throw new Error(`~/${APP_FILE} lacks appId, installationId or slug`);
    const pem = read(KEY_FILE);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    /** Proves to GitHub that this server is the App, for a few minutes. */
    const jwt = () => {
      const now = Math.floor(Date.now() / 1000);
      // Started a minute ago, since GitHub refuses one from a clock ahead of its own.
      const claims = { iat: now - 60, exp: now + 540, iss: String(app.appId) };
      const signed = `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}`;
      try {
        const signature = NodeCrypto.sign("sha256", Buffer.from(signed), pem);
        return `Bearer ${signed}.${signature.toString("base64url")}`;
      } catch {
        throw new Error(`~/${KEY_FILE} is not a usable private key`);
      }
    };
    return { installation: String(app.installationId), slug: app.slug, jwt };
  };
  type App = ReturnType<typeof load>;

  const failed = (what: string, status: number, body: Record<string, unknown>) =>
    new Error(`GitHub would not ${what}: ${status} ${String(body.message ?? "")}`.trim());

  const isInstalled = (app: App, repository: string): Promise<boolean> => {
    const key = `${app.installation}:${repository}`;
    const kept = installed.get(key);
    if (kept !== undefined && Date.now() - kept.at < INSTALLED_KEPT_MS) return kept.found;
    const found = call("GET", `/repos/${repository}/installation`, app.jwt()).then(
      ({ status, body }) => {
        if (status === 200) return String(body.id) === app.installation;
        // Not installed there, or a remote that still has a repository's old name.
        if (status === 404 || status === 301) return false;
        throw failed(`say whether the App is on ${repository}`, status, body);
      },
    );
    installed.set(key, { at: Date.now(), found });
    found.catch(() => installed.delete(key));
    return found;
  };

  const mint = async (app: App, names: ReadonlyArray<string>) => {
    const path = `/app/installations/${app.installation}/access_tokens`;
    const { status, body } = await call("POST", path, app.jwt(), { repositories: names });
    const expires = Date.parse(String(body.expires_at));
    if (status !== 201 || typeof body.token !== "string" || !(expires > Date.now())) {
      // One of them may have left the installation since it was last asked about.
      installed.clear();
      throw failed("make a token", status, body);
    }
    return { token: body.token, expires };
  };

  return async (own: ReadonlySet<string>): Promise<string> => {
    if (own.size === 0) throw new Error("this thread has no GitHub repository of its own yet");
    const app = load();
    const repositories = [...own].toSorted();
    const found = await Promise.all(repositories.map((one) => isInstalled(app, one)));
    const names = repositories.filter((_, at) => found[at]).map((one) => one.split("/")[1]!);
    // GitHub takes an empty list to mean every repository of the installation.
    if (names.length === 0) {
      throw new Error(
        `the GitHub App ${app.slug} is not installed on ${repositories.join(" or ")}`,
      );
    }
    const key = `${app.installation}:${names.join(",")}`;
    const kept = tokens.get(key);
    if (kept !== undefined && Date.now() < kept.expires - EARLY_MS) return kept.token;
    const minted = mint(app, names);
    const entry = { expires: Number.POSITIVE_INFINITY, token: minted.then(({ token }) => token) };
    tokens.set(key, entry);
    minted.then(
      ({ expires }) => (entry.expires = expires),
      () => tokens.delete(key),
    );
    return entry.token;
  };
}
