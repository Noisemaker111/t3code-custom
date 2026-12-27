// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a real proxy between two real local servers.
import * as NodeAssert from "node:assert/strict";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTls from "node:tls";

import * as DateTime from "effect/DateTime";

import { HUB_KEY_FILE, startBoxGateway } from "./BoxGateway.ts";

const REAL = "real-hub-key";

NodeTest.test("a box reaches the hub with its own pass only, until it is deleted", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  NodeFS.mkdirSync(NodePath.join(home, NodePath.dirname(HUB_KEY_FILE)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(home, HUB_KEY_FILE), `${REAL}\n`);
  const seen: Array<string> = [];
  const note = ({ headers }: NodeHttp.IncomingMessage) =>
    seen.push(String(headers.authorization ?? headers["x-api-key"]));
  const hub = NodeHttp.createServer((request, response) => {
    note(request);
    request.pipe(response);
  });
  hub.on("upgrade", (request, socket) => {
    note(request);
    socket.end("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n");
  });
  await new Promise<void>((resolve) => hub.listen(0, "127.0.0.1", resolve));
  const hubPort = (hub.address() as NodeNet.AddressInfo).port;
  const gateway = await startBoxGateway({
    stateDir: NodePath.join(home, "gateway"),
    home,
    hubPort,
  });
  t.after(() => {
    gateway.close();
    hub.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  const port = gateway.target(hubPort);
  NodeAssert.notEqual(port, hubPort);
  NodeAssert.equal(gateway.target(3773), 3773);

  const url = `http://127.0.0.1:${port}/v1/x`;
  const ask = async (headers: Record<string, string>) => {
    const answer = await fetch(url, { method: "POST", body: "hello", headers });
    return [answer.status, await answer.text()] as const;
  };
  const upgrade = (authorization: string) =>
    new Promise<number | undefined>((resolve, reject) => {
      const headers = { authorization, connection: "Upgrade", upgrade: "x" };
      const request = NodeHttp.request(url, { headers });
      request.on("upgrade", (answer, socket) => {
        socket.destroy();
        resolve(answer.statusCode);
      });
      request.on("response", (answer) => resolve(answer.statusCode));
      request.on("error", reject);
      request.end();
    });

  const pass = gateway.placeholder("one", { file: HUB_KEY_FILE });
  NodeAssert.ok(!pass.includes(REAL));
  NodeAssert.deepEqual(await ask({ authorization: `Bearer ${pass}` }), [200, "hello"]);
  NodeAssert.deepEqual(await ask({ "x-api-key": pass }), [200, "hello"]);
  NodeAssert.equal(await upgrade(`Bearer ${pass}`), 101);
  const reached = [`Bearer ${REAL}`, REAL, `Bearer ${REAL}`];
  NodeAssert.deepEqual(seen, reached);

  const other = gateway.placeholder("two", { file: HUB_KEY_FILE });
  gateway.revoke("one");
  NodeAssert.equal((await ask({ authorization: `Bearer ${pass}` }))[0], 401);
  NodeAssert.equal((await ask({ authorization: `Bearer ${REAL}` }))[0], 401);
  NodeAssert.equal((await ask({ "x-api-key": gateway.placeholder("two", "github") }))[0], 401);
  NodeAssert.equal(await upgrade(`Bearer ${REAL}`), 401);
  NodeAssert.deepEqual(seen, reached);
  NodeAssert.equal((await ask({ authorization: `Bearer ${other}` }))[0], 200);
});

NodeTest.test(
  "GraphQL goes out as the GitHub App, for the box's own repositories only, or not at all",
  { skip: !NodeFS.existsSync("/bin/sh") && "stands a shell script in for gh" },
  async (t) => {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-graphql-"));
    NodeFS.writeFileSync(NodePath.join(home, "gh"), "#!/bin/sh\necho full-sign-in\n", {
      mode: 0o755,
    });
    const before = process.env.PATH;
    process.env.PATH = `${home}:${before}`;

    const keys = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const installed = new Set(["/repos/me/mine", "/repos/me/two"]);
    const asked: Array<ReadonlyArray<string>> = [];
    const sent: Array<string> = [];
    let lasts = 3_600_000;
    const github = NodeHttp.createServer(async (request, response) => {
      const { url = "", headers } = request;
      let body = "";
      for await (const part of request) body += String(part);
      const answer = (status: number, value: unknown) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(value));
      };
      const signedByApp = () => {
        const [head, claims, signature] = String(headers.authorization).slice(7).split(".");
        return NodeCrypto.verify(
          "sha256",
          Buffer.from(`${head}.${claims}`),
          keys.publicKey,
          Buffer.from(signature ?? "", "base64url"),
        );
      };
      if (url.endsWith("/installation")) {
        if (!signedByApp()) return answer(401, {});
        return installed.has(url.slice(0, -13)) ? answer(200, { id: 7 }) : answer(404, {});
      }
      if (url === "/app/installations/7/access_tokens") {
        if (!signedByApp()) return answer(401, {});
        asked.push((JSON.parse(body) as { repositories: Array<string> }).repositories);
        const expires_at = DateTime.formatIso(
          DateTime.add(DateTime.nowUnsafe(), { milliseconds: lasts }),
        );
        return answer(201, { token: `limited-${asked.length}`, expires_at });
      }
      sent.push(`${url} ${headers.authorization}`);
      return answer(200, {});
    });
    await new Promise<void>((resolve) => github.listen(0, "127.0.0.1", resolve));
    const to = (github.address() as NodeNet.AddressInfo).port;
    const send = ((options: NodeHttp.RequestOptions, answered: () => void) =>
      NodeHttp.request(
        { ...options, host: "127.0.0.1", port: to },
        answered,
      )) as typeof NodeHttps.request;
    const gateway = await startBoxGateway({
      stateDir: NodePath.join(home, "gateway"),
      home,
      hubPort: 1,
      send,
    });
    t.after(() => {
      process.env.PATH = before;
      gateway.close();
      github.close();
      github.closeAllConnections();
      NodeFS.rmSync(home, { recursive: true, force: true });
    });

    const pass = gateway.placeholder("one", "github");
    const login = `Basic ${Buffer.from(`box:${gateway.secretFor("one")}`).toString("base64")}`;
    /** As gh in a box does it: through the proxy, with the placeholder for a sign-in. */
    const ask = async (path: string) => {
      const socket = await new Promise<NodeNet.Socket>((resolve, reject) => {
        const tunnel = NodeHttp.request({
          host: "127.0.0.1",
          port: gateway.port,
          method: "CONNECT",
          path: "api.github.com:443",
          headers: { "proxy-authorization": login },
        });
        tunnel.on("connect", (_, open) => resolve(open as NodeNet.Socket));
        tunnel.on("error", reject);
        tunnel.end();
      });
      const secure = NodeTls.connect({
        socket,
        servername: "api.github.com",
        ca: gateway.certificate,
      });
      return new Promise<string>((resolve, reject) => {
        const request = NodeHttp.request(
          {
            createConnection: () => secure,
            method: "POST",
            path,
            headers: { host: "api.github.com", authorization: `token ${pass}` },
          },
          (answer) => {
            let body = "";
            answer.on("data", (part) => (body += String(part)));
            answer.on("end", () => {
              secure.destroy();
              resolve(`${answer.statusCode} ${body}`);
            });
          },
        );
        request.on("error", reject);
        request.end("{}");
      });
    };
    const own = (...names: Array<string>) =>
      gateway.allow("one", { own: new Set(names), read: new Set(["me/library"]) });

    own("me/mine", "up/stream");
    NodeAssert.match(
      await ask("/graphql"),
      /^403 .*GraphQL is refused: .*github-app\.json is missing/,
    );
    NodeAssert.deepEqual(sent, [], "never with the full sign-in instead");

    NodeFS.mkdirSync(NodePath.join(home, ".secrets"));
    NodeFS.writeFileSync(
      NodePath.join(home, ".secrets/github-app.json"),
      JSON.stringify({ appId: 3, installationId: 7, slug: "boxes" }),
    );
    NodeFS.writeFileSync(
      NodePath.join(home, ".secrets/github-app.pem"),
      keys.privateKey.export({ type: "pkcs8", format: "pem" }),
    );
    // A remote the App is not on is left out, and the rest still works.
    NodeAssert.match(await ask("/graphql"), /^200 /);
    NodeAssert.match(await ask("/graphql"), /^200 /);
    NodeAssert.deepEqual(asked, [["mine"]]);
    own("me/mine", "me/two", "up/stream");
    lasts = 200_000;
    NodeAssert.match(await ask("/graphql"), /^200 /);
    // That one is about to end, so the next request gets another.
    lasts = 3_600_000;
    NodeAssert.match(await ask("/graphql"), /^200 /);
    NodeAssert.deepEqual(asked.slice(1), [
      ["mine", "two"],
      ["mine", "two"],
    ]);
    NodeAssert.deepEqual(
      sent,
      [1, 1, 2, 3].map((n) => `/graphql Bearer limited-${n}`),
    );

    // An empty list would open every repository of the installation.
    own("up/stream");
    NodeAssert.match(await ask("/graphql"), /^403 .*not installed on up\/stream/);
    own();
    NodeAssert.match(await ask("/graphql"), /^403 /);
    NodeAssert.equal(asked.length, 3);
  },
);
