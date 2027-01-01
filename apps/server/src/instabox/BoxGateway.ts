// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- a proxy that ends TLS itself, which Effect's server does not offer.
/**
 * A box holds placeholders, never keys. Its git, gh and OpenCode go through this loopback proxy, which
 * swaps a placeholder for the real key, only for boxes it was issued to and only for that key's sites.
 * What `gh` asks about runs, checks and pull requests is answered here by the watcher (GitHubWatcher.ts),
 * for boxes and for the agents on this machine itself, which use nothing else of it.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";

import { fromLenientJson } from "@t3tools/shared/schemaJson";
import {
  type GitHubAnswer,
  type GitHubRead,
  isWatched,
  pullRequestAnswers,
} from "../github/GitHubWatcher.ts";
import { serveBoxFile } from "./BoxFiles.ts";
import { type BoxRepositories, gitHubAccess } from "./BoxGitHub.ts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The sign-in hub's address on this server and its key, which opens every subscription. */
export const HUB_PORT = 8317;
export const HUB_KEY_FILE = "cliproxyapi/access-key.txt";
const HUB = "hub";
/** The machine this server runs on, beside the boxes. */
const HOST = "host";
const GITHUB_HOSTS = ["github.com", "api.github.com", "uploads.github.com", "gist.github.com"];
const decodeLenient = Schema.decodeOption(fromLenientJson(Schema.Unknown));

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {};
const readJson = (file: string): Json => {
  try {
    return record(Option.getOrUndefined(decodeLenient(NodeFS.readFileSync(file, "utf8"))));
  } catch {
    return {};
  }
};
const hostOf = (url: unknown): ReadonlyArray<string> => {
  const parsed = typeof url === "string" ? URL.parse(url) : null;
  return parsed === null || parsed.protocol !== "https:" ? [] : [parsed.hostname];
};

const versionOf = (file: string) => {
  const stat = NodeFS.statSync(file, { throwIfNoEntry: false });
  return stat === undefined ? "none" : `${stat.mtimeMs}:${stat.size}:${stat.ino}`;
};
const keyFilesRead = new Map<
  string,
  { readonly version: string; readonly files: ReadonlyMap<string, ReadonlySet<string>> }
>();

/**
 * Each key file OpenCode's configuration points at, and the sites that key is for. Every connection a
 * box opens asks this, and the catalog is megabytes, so both are read again only once one changes.
 */
export function openCodeKeyFiles(home: string): ReadonlyMap<string, ReadonlySet<string>> {
  const configFile = NodePath.join(home, ".config/opencode/opencode.jsonc");
  const catalogFile = NodePath.join(home, ".cache/opencode/models.json");
  const version = `${versionOf(configFile)} ${versionOf(catalogFile)}`;
  const before = keyFilesRead.get(home);
  if (before?.version === version) return before.files;
  const files = readKeyFiles(configFile, catalogFile);
  keyFilesRead.set(home, { version, files });
  return files;
}

function readKeyFiles(
  configFile: string,
  catalogFile: string,
): ReadonlyMap<string, ReadonlySet<string>> {
  const config = readJson(configFile);
  const catalog = readJson(catalogFile);
  const files = new Map<string, Set<string>>();
  for (const [section, settingsKey] of [
    ["provider", "options"],
    ["providers", "settings"],
  ] as const) {
    for (const [name, value] of Object.entries(record(config[section]))) {
      const settings = record(record(value)[settingsKey]);
      const file = /^\{file:~\/(.+)\}$/.exec(String(settings.apiKey ?? ""))?.[1];
      if (file === undefined) continue;
      const known = record(catalog[name]);
      const hosts = [
        ...hostOf(settings.baseURL),
        ...hostOf(known.api),
        ...Object.values(record(known.models)).flatMap((model) =>
          hostOf(record(record(model).provider).api),
        ),
        ...(name === "anthropic" ? ["api.anthropic.com"] : []),
      ];
      // A key used only on this server's loopback, such as the sign-in hub's, is not a site key.
      if (hosts.length === 0) continue;
      files.set(file, new Set([...(files.get(file) ?? []), ...hosts]));
    }
  }
  return files;
}

const idOf = (file: string) =>
  NodeCrypto.createHash("sha256").update(file).digest("hex").slice(0, 12);

export type BoxWatchRequest =
  | {
      readonly kind: "run";
      readonly threadId: string;
      readonly repository: string;
      readonly runId: string;
    }
  | {
      readonly kind: "workflow";
      readonly threadId: string;
      readonly repository: string;
      readonly workflow: string;
      readonly ref?: string | undefined;
    };

export interface BoxWatchResponse {
  readonly status: number;
  readonly body: string;
}

export interface BoxGateway {
  readonly port: number;
  /** Where a box's connection to one of this server's loopback ports ends. */
  readonly target: (port: number) => number;
  /** The authority that signs what the proxy presents; boxes trust it for these programs only. */
  readonly certificate: string;
  readonly secretFor: (machineId: string) => string;
  /** The proxy's address for `gh` on this machine, which keeps its own sign-in. */
  readonly forHost: string;
  readonly placeholder: (machineId: string, key: "github" | { readonly file: string }) => string;
  /** A deleted box's placeholders open nothing any more. */
  readonly revoke: (machineId: string) => void;
  /** The repositories a box may use this server's GitHub sign-in for; none until it is told. */
  readonly allow: (machineId: string, repositories: BoxRepositories) => void;
  /** What to do when something in a box opens a project that is only here. A failure says why. */
  readonly onProject: (open: (machineId: string, root: string) => Promise<void>) => void;
  /** Registers an asynchronous GitHub run or workflow watch for a thread. */
  readonly onWatch: (watch: (request: BoxWatchRequest) => Promise<BoxWatchResponse>) => void;
  /** Resolves a box machineId to its owning threadId for passive workflow-dispatch watching. */
  readonly onThreadForMachine: (resolve: (machineId: string) => string | undefined) => void;
  /** Resolves host-authorized cross-project git repositories (`owner/name`, lowercase) for a box machineId. */
  readonly onCrossProjectGit: (
    resolve: (machineId: string) => Promise<ReadonlySet<string>>,
  ) => void;
  readonly close: () => void;
}

/** Boxes keep this address in their setup, so it stays the same across restarts when it can. */
async function listenOn(server: NodeHttp.Server, portFile: string): Promise<number> {
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve((server.address() as NodeNet.AddressInfo).port);
      });
    });
  const before = NodeFS.existsSync(portFile) ? Number(NodeFS.readFileSync(portFile, "utf8")) : 0;
  const port = await listen(before).catch(() => listen(0));
  NodeFS.writeFileSync(portFile, String(port));
  return port;
}

/** Git for Windows brings one that is not on the PATH, though its `git` is. */
const opensslProgram = (path: string) =>
  path
    .split(";")
    .filter((folder) => NodeFS.existsSync(NodePath.join(folder, "git.exe")))
    .flatMap((folder) =>
      ["mingw64", "usr"].map((part) => NodePath.join(folder, "..", part, "bin", "openssl.exe")),
    )
    .find((file) => NodeFS.existsSync(file)) ?? "openssl";

const isPublic = (address: string) =>
  !/^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|::1$|::$|f[cd]|fe80|::ffff:)/i.test(
    address,
  );

export async function startBoxGateway(input: {
  readonly stateDir: string;
  readonly home: string;
  /** The sign-in hub's port on this server. */
  readonly hubPort: number;
  /** Runs, checks and pull requests, from the one place that asks GitHub about them. */
  readonly watched: GitHubRead;
  readonly windows?: boolean;
  /** This machine's PATH, where Windows has to look for a program itself. */
  readonly path?: string;
  /** How other requests to sites leave this machine. */
  readonly send?: typeof NodeHttps.request;
}): Promise<BoxGateway> {
  const { stateDir, home, watched, send = NodeHttps.request } = input;
  NodeFS.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const file = (name: string) => NodePath.join(stateDir, name);
  const openssl = (...args: ReadonlyArray<string>) =>
    NodeChildProcess.execFileSync(
      input.windows ? opensslProgram(input.path ?? "") : "openssl",
      args,
      {
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  if (!NodeFS.existsSync(file("secret"))) {
    NodeFS.writeFileSync(file("secret"), NodeCrypto.randomBytes(32), { mode: 0o600 });
  }
  const master = NodeFS.readFileSync(file("secret"));
  const secretFor = (machineId: string) =>
    NodeCrypto.createHmac("sha256", master).update(machineId).digest("hex");
  /** The box each secret belongs to. */
  const issued = new Map<string, string>();
  const repositories = new Map<string, BoxRepositories>();
  let openProject: (machineId: string, root: string) => Promise<void> = async () => {
    throw new Error("the server is still starting; try again");
  };
  let watchHandler: ((request: BoxWatchRequest) => Promise<BoxWatchResponse>) | null = null;
  let threadForMachine: (machineId: string) => string | undefined = () => undefined;
  let crossProjectGit: ((machineId: string) => Promise<ReadonlySet<string>>) | null = null;

  if (!NodeFS.existsSync(file("ca.pem"))) {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "3650",
      "-subj",
      "/CN=T3 box gateway",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      file("ca.key"),
      "-out",
      file("ca.pem"),
    );
    NodeFS.chmodSync(file("ca.key"), 0o600);
  }

  let keys = new Map<
    string,
    { readonly hosts: ReadonlySet<string>; readonly read: () => string }
  >();
  let github = { value: "", at: 0 };
  const githubToken = () => {
    if (Date.now() - github.at > 300_000) {
      const value = NodeChildProcess.execFileSync("gh", ["auth", "token"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: home },
      }).trim();
      github = { value, at: Date.now() };
    }
    return github.value;
  };
  const loadKeys = () => {
    keys = new Map([["github", { hosts: new Set(GITHUB_HOSTS), read: githubToken }]]);
    for (const [name, hosts] of openCodeKeyFiles(home)) {
      const read = () => NodeFS.readFileSync(NodePath.join(home, name), "utf8").trim();
      keys.set(idOf(name), { hosts, read });
    }
    const hubKey = () => NodeFS.readFileSync(NodePath.join(home, HUB_KEY_FILE), "utf8").trim();
    keys.set(idOf(HUB_KEY_FILE), { hosts: new Set([HUB]), read: hubKey });
  };
  loadKeys();
  const siteHosts = () =>
    [...new Set([...keys.values()].flatMap(({ hosts }) => [...hosts]))]
      .filter((host) => host !== HUB)
      .sort();

  const certificate = (hosts: ReadonlyArray<string>) => {
    openssl(
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-days",
      "397",
      "-subj",
      "/CN=T3 box gateway site",
      "-CA",
      file("ca.pem"),
      "-CAkey",
      file("ca.key"),
      "-addext",
      `subjectAltName=${hosts.map((host) => `DNS:${host}`).join(",")}`,
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-keyout",
      file("site.key"),
      "-out",
      file("site.pem"),
    );
    NodeFS.chmodSync(file("site.key"), 0o600);
    return {
      key: NodeFS.readFileSync(file("site.key")),
      cert: NodeFS.readFileSync(file("site.pem")),
    };
  };

  const swap = (value: string, host: string): string => {
    const basic = /^Basic (.+)$/i.exec(value);
    if (basic) {
      const plain = Buffer.from(basic[1]!, "base64").toString("utf8");
      const swapped = swap(plain, host);
      return swapped === plain ? value : `Basic ${Buffer.from(swapped).toString("base64")}`;
    }
    return value.replace(/t3box_([0-9a-f]{64})_([a-z0-9]+)/g, (_, secret: string, id: string) => {
      const key = keys.get(id);
      if (!issued.has(secret) || key === undefined || !key.hosts.has(host)) {
        throw new Error("That key is not for this site");
      }
      return key.read();
    });
  };

  /** The password in a Basic header. */
  const secretIn = (header = "") => {
    const login = /^Basic (.+)$/i.exec(header)?.[1] ?? "";
    return Buffer.from(login, "base64").toString("utf8").split(":")[1] ?? "";
  };
  const swapAll = (from: NodeHttp.IncomingHttpHeaders, host: string) => {
    const headers: NodeHttp.OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(from)) {
      if (value === undefined) continue;
      headers[name] = Array.isArray(value)
        ? value.map((one) => swap(one, host))
        : swap(value, host);
    }
    return headers;
  };
  /** What GitHub says about a repository, by its name or number. Null when it shows none. */
  const looked = new Map<string, { readonly at: number; readonly found: Promise<Json | null> }>();
  const lookUp = (path: string): Promise<Json | null> => {
    const kept = looked.get(path);
    if (kept !== undefined && Date.now() - kept.at < 600_000) return kept.found;
    const found = new Promise<Json | null>((resolve, reject) => {
      const headers = { authorization: `Bearer ${githubToken()}`, "user-agent": "t3-box-gateway" };
      const request = NodeHttps.get({ host: "api.github.com", path, headers }, (answer) => {
        const parts: Array<Buffer> = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", reject);
        answer.on("end", () => {
          const body = decodeLenient(Buffer.concat(parts).toString("utf8"));
          resolve(answer.statusCode === 200 ? record(Option.getOrUndefined(body)) : null);
        });
      });
      request.on("error", reject);
    });
    looked.set(path, { at: Date.now(), found });
    found.catch(() => looked.delete(path));
    return found;
  };
  /** Throws why a request may not go to GitHub; otherwise says whether it goes signed in. */
  const signedInAtGitHub = async (
    request: { readonly host: string; readonly method: string; readonly url: string },
    machineId: string | undefined,
  ): Promise<boolean> => {
    const allowed = repositories.get(machineId ?? "");
    let answer = gitHubAccess(request, allowed);
    if (answer.as === "byNumber") {
      const name = (await lookUp(`/repositories/${answer.number}`))?.full_name;
      if (typeof name !== "string") throw new Error("GitHub knows no such repository");
      answer = gitHubAccess({ ...request, url: `/repos/${name}${answer.rest}` }, allowed);
    }
    if (
      answer.as === "refused" &&
      request.host === "github.com" &&
      machineId !== undefined &&
      crossProjectGit !== null
    ) {
      const git = await crossProjectGit(machineId);
      if (git.size > 0) {
        answer = gitHubAccess(request, {
          own: allowed?.own ?? new Set(),
          read: allowed?.read ?? new Set(),
          git,
        });
      }
    }
    if (answer.as === "refused") throw new Error(answer.reason);
    if (answer.as === "ifPublic") {
      if ((await lookUp(`/repos/${answer.repository}`))?.private === false) return true;
      throw new Error(`this thread's box may not read ${answer.repository}, or it does not exist`);
    }
    return answer.as === "signedIn";
  };

  const refusal = (response: NodeHttp.ServerResponse) => (status: number, text: string) => {
    response.writeHead(status, { "content-type": "text/plain" });
    response.end(`T3 box gateway: ${text}\n`);
  };
  const pass = (
    request: NodeHttp.IncomingMessage,
    response: NodeHttp.ServerResponse,
    open: (answered: (answer: NodeHttp.IncomingMessage) => void) => NodeHttp.ClientRequest,
  ) => {
    const upstream = open((answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.rawHeaders);
      answer.pipe(response);
      answer.on("error", () => response.destroy());
    });
    upstream.on("error", (cause) =>
      response.headersSent ? response.destroy() : refusal(response)(502, cause.message),
    );
    response.on("close", () => upstream.destroy());
    request.pipe(upstream);
  };

  /** Only a box's own pass opens the hub, not a real key that got into one. */
  const forHub = ({ headers: given }: NodeHttp.IncomingMessage) => {
    const headers = swapAll(given, HUB);
    if (!["authorization", "x-api-key"].some((name) => headers[name] !== given[name])) {
      throw new Error("This box's pass is missing");
    }
    return headers;
  };
  const hub = NodeHttp.createServer((request, response) => {
    let headers: NodeHttp.OutgoingHttpHeaders;
    try {
      headers = forHub(request);
    } catch (cause) {
      return refusal(response)(401, cause instanceof Error ? cause.message : String(cause));
    }
    const { method, url: path } = request;
    const to = { host: "127.0.0.1", port: input.hubPort, method, path, headers, agent: false };
    return pass(request, response, (answered) => NodeHttp.request(to, answered));
  });
  // Codex keeps one websocket for a whole chat.
  hub.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    let headers: NodeHttp.OutgoingHttpHeaders;
    try {
      headers = forHub(request);
    } catch {
      return void socket.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    }
    const lines = Object.entries(headers).flatMap(([name, value]) =>
      [value ?? []].flat().map((one) => `${name}: ${one}`),
    );
    const out = NodeNet.connect(input.hubPort, "127.0.0.1", () => {
      out.write(`GET ${request.url} HTTP/1.1\r\n${lines.join("\r\n")}\r\n\r\n`);
      out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("close", () => out.destroy());
    return undefined;
  });
  const hubPort = await new Promise<number>((resolve, reject) => {
    hub.once("error", reject);
    hub.listen(0, "127.0.0.1", () => resolve((hub.address() as NodeNet.AddressInfo).port));
  });

  /** When this machine last let a change through: what was read before it may be out of date. */
  let changedAt = 0;
  const within = () => Date.now() - changedAt;
  const pullRequests = pullRequestAnswers(watched);
  const give = (response: NodeHttp.ServerResponse, { status, headers, body }: GitHubAnswer) => {
    response.writeHead(status, { ...headers, "content-length": body.length });
    response.end(body);
  };
  /** Sends a request whose body was read here, and reads the whole answer. */
  const ask = (to: NodeHttps.RequestOptions, body: string) =>
    new Promise<GitHubAnswer>((resolve, reject) => {
      const request = send(to, (answer) => {
        const parts: Array<Buffer> = [];
        answer.on("data", (part: Buffer) => parts.push(part));
        answer.on("error", reject);
        answer.on("end", () => {
          const { "content-type": type = "application/json" } = answer.headers;
          resolve({
            status: answer.statusCode ?? 502,
            headers: { "content-type": type },
            body: Buffer.concat(parts),
          });
        });
      });
      request.on("error", reject);
      request.end(body);
    });

  /** `ofHost`: from an agent on this machine, whose requests carry a real sign-in and go as they are. */
  const answerSite =
    (ofHost: boolean) =>
    async (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
      const host = String(request.headers.host ?? "").replace(/:443$/, "");
      const refuse = refusal(response);
      if (!siteHosts().includes(host)) return refuse(403, `${host} is not one of its sites`);
      const { method = "GET", url: path = "/" } = request;
      // gh shows only what GitHub's own errors look like.
      const refuseGh = (status: number, message: string) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ message }));
      };
      let headers: NodeHttp.OutgoingHttpHeaders = { ...request.headers };
      let signedIn = ofHost;
      let boxMachineId: string | undefined;
      try {
        if (!ofHost) headers = swapAll(request.headers, host);
        if (
          GITHUB_HOSTS.includes(host) &&
          headers.authorization !== request.headers.authorization
        ) {
          const { authorization = "" } = request.headers;
          const shown = secretIn(authorization) || authorization;
          const secret = /t3box_([0-9a-f]{64})_/.exec(shown)?.[1] ?? "";
          boxMachineId = issued.get(secret);
          signedIn = await signedInAtGitHub({ host, method, url: path }, boxMachineId);
          if (!signedIn) delete headers.authorization;
        }
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        if (host !== "api.github.com") return refuse(403, reason);
        return refuseGh(403, `T3 box gateway: ${reason}`);
      }
      const to = { host, port: 443, method, path, headers };
      if (host === "api.github.com" && signedIn) {
        const dispatchMatch =
          method === "POST"
            ? /^\/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/actions\/workflows\/([^/?]+)\/dispatches(?:$|\?)/.exec(
                path,
              )
            : null;
        if (dispatchMatch !== null && !ofHost && boxMachineId !== undefined && watchHandler) {
          const threadId = threadForMachine(boxMachineId);
          if (threadId !== undefined) {
            const parts: Array<Buffer> = [];
            for await (const part of request) parts.push(part as Buffer);
            const body = Buffer.concat(parts).toString("utf8");
            delete headers["transfer-encoding"];
            delete headers["accept-encoding"];
            headers["content-length"] = Buffer.byteLength(body);
            try {
              const answer = await ask(to, body);
              changedAt = Date.now();
              if (answer.status >= 200 && answer.status < 300) {
                const parsed = record(Option.getOrUndefined(decodeLenient(body)));
                const ref = typeof parsed.ref === "string" ? parsed.ref : undefined;
                void watchHandler({
                  kind: "workflow",
                  threadId,
                  repository: dispatchMatch[1]!.toLowerCase(),
                  workflow: decodeURIComponent(dispatchMatch[2]!),
                  ref,
                }).catch(() => {});
              }
              return give(response, answer);
            } catch (cause) {
              return refuseGh(502, cause instanceof Error ? cause.message : String(cause));
            }
          }
        }
        try {
          if (isWatched(method, path)) {
            return give(response, await watched(path, request.headers.accept, within()));
          }
          if (method === "POST" && path === "/graphql") {
            const parts: Array<Buffer> = [];
            for await (const part of request) parts.push(part as Buffer);
            const body = Buffer.concat(parts).toString("utf8");
            // Read whole here, so it goes on whole, and its answer must come back readable.
            delete headers["transfer-encoding"];
            delete headers["accept-encoding"];
            headers["content-length"] = Buffer.byteLength(body);
            const kept = await pullRequests(body, within(), () => ask(to, body));
            if (kept !== null) return give(response, kept);
            const answer = await ask(to, body);
            if (/^\s*mutation\b/.test(String((JSON.parse(body) as Json).query))) {
              changedAt = Date.now();
            }
            return give(response, answer);
          }
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : String(cause);
          return refuseGh(
            503,
            `T3's GitHub watcher cannot answer: ${reason}. Nothing was asked of GitHub instead, so asking in a loop will not help; go on with other work and try once later`,
          );
        }
      }
      if (method !== "GET" && method !== "HEAD") {
        response.on("finish", () => (changedAt = Date.now()));
      }
      return pass(request, response, (answered) => send(to, answered));
    };
  const initialHosts = siteHosts();
  const initial = certificate(initialHosts);
  const secure = { ...initial, ALPNProtocols: ["http/1.1"] };
  const sites = NodeHttps.createServer(secure, answerSite(false));
  const hostSites = NodeHttps.createServer(secure, answerSite(true));
  hostSites.on("tlsClientError", () => {});
  sites.on("tlsClientError", () => {});
  /** What both TLS servers are serving now; changes only after both accept a renewal. */
  let served = initialHosts.join(",");
  let current = initial;

  const proxy = NodeHttp.createServer(async (request, response) => {
    const refuse = refusal(response);
    const files = request.url?.startsWith("/files/") === true;
    const isWatch = request.method === "POST" && request.url === "/watch";
    if (!files && !isWatch && (request.method !== "POST" || request.url !== "/project")) {
      return refuse(405, "HTTPS only");
    }
    const machineId = issued.get(secretIn(request.headers.authorization));
    if (machineId === undefined) {
      response.setHeader("www-authenticate", 'Basic realm="T3 box gateway"');
      return refuse(401, "this box's pass is missing");
    }
    if (files) return serveBoxFile(home, repositories.get(machineId), request, response);
    if (isWatch) {
      if (watchHandler === null) return refuse(503, "workflow watcher is not ready");
      let raw = "";
      for await (const part of request) raw += String(part);
      const parsed = record(Option.getOrUndefined(decodeLenient(raw)));
      const kind = parsed.kind;
      const threadId = typeof parsed.threadId === "string" ? parsed.threadId.trim() : "";
      const repository =
        typeof parsed.repository === "string" ? parsed.repository.trim().toLowerCase() : "";
      if (threadId === "" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository)) {
        return refuse(400, "invalid watch request");
      }
      if (machineId !== HOST) {
        try {
          await signedInAtGitHub(
            { host: "api.github.com", method: "GET", url: `/repos/${repository}/actions/runs` },
            machineId,
          );
        } catch (cause) {
          return refuse(403, cause instanceof Error ? cause.message : String(cause));
        }
      }
      let watchReq: BoxWatchRequest;
      if (kind === "run") {
        const runId = typeof parsed.runId === "string" ? parsed.runId.trim() : "";
        if (!/^\d+$/.test(runId)) return refuse(400, "invalid runId");
        watchReq = { kind: "run", threadId, repository, runId };
      } else if (kind === "workflow") {
        const workflow = typeof parsed.workflow === "string" ? parsed.workflow.trim() : "";
        const ref =
          typeof parsed.ref === "string" && parsed.ref.trim() !== ""
            ? parsed.ref.trim()
            : undefined;
        if (workflow === "") return refuse(400, "invalid workflow");
        watchReq = { kind: "workflow", threadId, repository, workflow, ref };
      } else {
        return refuse(400, "unknown watch kind");
      }
      return watchHandler(watchReq).then(
        (result) => {
          response.writeHead(result.status, { "content-type": "text/plain" });
          response.end(result.body);
        },
        (cause) => {
          response.writeHead(500, { "content-type": "text/plain" });
          response.end(cause instanceof Error ? cause.message : String(cause));
        },
      );
    }
    let root = "";
    for await (const part of request) root += String(part);
    return openProject(machineId, root).then(
      () => void response.end(),
      (cause) => {
        response.writeHead(500, { "content-type": "text/plain" });
        response.end(cause instanceof Error ? cause.message : String(cause));
      },
    );
  });
  const onConnect = async (
    request: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ) => {
    socket.on("error", () => socket.destroy());
    const refuse = (status: string) => socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
    // Git and curl send a proxy's password only once it says how. Blood hands git the address alone.
    const secret = secretIn(request.headers["proxy-authorization"]);
    if (!issued.has(secret))
      return refuse(
        '407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="T3 box gateway"' +
          "\r\nContent-Length: 0\r\nConnection: close",
      );
    const [host = "", target] = String(request.url).split(":");
    if (target !== "443") return refuse("403 Forbidden");
    loadKeys();
    const ofHost = issued.get(secret) === HOST;
    const hosts = siteHosts();
    if (ofHost ? host === "api.github.com" : hosts.includes(host)) {
      if (hosts.join(",") !== served) {
        const renewed = certificate(hosts);
        try {
          for (const server of [sites, hostSites]) server.setSecureContext(renewed);
        } catch (cause) {
          for (const server of [sites, hostSites]) {
            try {
              server.setSecureContext(current);
            } catch {}
          }
          throw cause;
        }
        current = renewed;
        served = hosts.join(",");
      }
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      if (head.length > 0) socket.unshift(head);
      (ofHost ? hostSites : sites).emit("connection", socket);
      return undefined;
    }
    // Anywhere else passes through untouched, but never into this server's own network.
    const address = await NodeDnsPromises.lookup(host).catch(() => null);
    if (address === null || !isPublic(address.address)) return refuse("403 Forbidden");
    const out = NodeNet.connect(443, address.address, () => {
      socket.write("HTTP/1.1 200 OK\r\n\r\n");
      out.write(head);
      out.pipe(socket);
      socket.pipe(out);
    });
    out.on("error", () => socket.destroy());
    socket.on("close", () => out.destroy());
    return undefined;
  };
  proxy.on("connect", (request, socket, head) => {
    onConnect(request, socket, head).catch(() => socket.destroy());
  });
  const port = await listenOn(proxy, file("port"));
  issued.set(secretFor(HOST), HOST);
  return {
    port,
    target: (wanted) => (wanted === input.hubPort ? hubPort : wanted),
    certificate: NodeFS.readFileSync(file("ca.pem"), "utf8"),
    forHost: `http://${HOST}:${secretFor(HOST)}@127.0.0.1:${port}`,
    secretFor: (machineId) => {
      const secret = secretFor(machineId);
      issued.set(secret, machineId);
      return secret;
    },
    placeholder: (machineId, key) => {
      const secret = secretFor(machineId);
      issued.set(secret, machineId);
      return `t3box_${secret}_${key === "github" ? "github" : idOf(key.file)}`;
    },
    allow: (machineId, allowed) => void repositories.set(machineId, allowed),
    onProject: (open) => {
      openProject = open;
    },
    onWatch: (watch) => {
      watchHandler = watch;
    },
    onThreadForMachine: (resolve) => {
      threadForMachine = resolve;
    },
    onCrossProjectGit: (resolve) => {
      crossProjectGit = resolve;
    },
    revoke: (machineId) => {
      issued.delete(secretFor(machineId));
      repositories.delete(machineId);
    },
    close: () => {
      hub.close();
      hub.closeAllConnections();
      proxy.close();
      sites.close();
      hostSites.close();
      proxy.closeAllConnections();
      sites.closeAllConnections();
      hostSites.closeAllConnections();
    },
  };
}
