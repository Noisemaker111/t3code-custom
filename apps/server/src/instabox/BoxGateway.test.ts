// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a real proxy between two real local servers.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeHttps from "node:https";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeTls from "node:tls";

import { HUB_KEY_FILE, openCodeKeyFiles, startBoxGateway } from "./BoxGateway.ts";

const REAL = "real-hub-key";
const noWatcher = () => Promise.reject(new Error("nothing is watched here"));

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
    watched: noWatcher,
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

NodeTest.test("the proxy says how to sign in to it", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  const gateway = await startBoxGateway({
    stateDir: NodePath.join(home, "gateway"),
    home,
    hubPort: 1,
    watched: noWatcher,
  });
  t.after(() => {
    gateway.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  const answer = await new Promise<NodeHttp.IncomingMessage>((resolve, reject) => {
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port: gateway.port,
      method: "CONNECT",
      path: "github.com:443",
    });
    request.on("connect", (response, socket) => {
      socket.destroy();
      resolve(response);
    });
    request.on("error", reject);
    request.end();
  });
  NodeAssert.equal(answer.statusCode, 407);
  NodeAssert.match(String(answer.headers["proxy-authenticate"]), /^Basic /);
});

NodeTest.test("a box reads the private files of its own projects, and only those", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  const folder = NodePath.join(home, "private-files/jon/game");
  NodeFS.mkdirSync(NodePath.join(folder, "art"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(folder, "art/a b.bin"), "0123456789");
  NodeFS.writeFileSync(NodePath.join(home, "secret"), "hidden");
  const gateway = await startBoxGateway({
    stateDir: NodePath.join(home, "gateway"),
    home,
    hubPort: 1,
    watched: noWatcher,
  });
  t.after(() => {
    gateway.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  gateway.allow("mine", { own: new Set(["jon/game"]), read: new Set() });
  gateway.allow("other", { own: new Set(["jon/else"]), read: new Set() });
  const passOf = (box: string) =>
    `Basic ${Buffer.from(`box:${gateway.secretFor(box)}`).toString("base64")}`;
  // Sent as written: fetch would tidy the dots away.
  const ask = (path: string, box: string | null, range?: string) =>
    new Promise<readonly [number | undefined, string]>((resolve, reject) => {
      const headers = {
        ...(range === undefined ? {} : { range }),
        ...(box === null ? {} : { authorization: passOf(box) }),
      };
      const to = { host: "127.0.0.1", port: gateway.port, path, headers };
      const request = NodeHttp.request(to, (answer) => {
        let text = "";
        answer.on("data", (part) => (text += String(part)));
        answer.on("end", () => resolve([answer.statusCode, text]));
      });
      request.on("error", reject);
      request.end();
    });
  const file = "/files/jon/game/art/a%20b.bin";
  NodeAssert.deepEqual(await ask(file, "mine"), [200, "0123456789"]);
  NodeAssert.deepEqual(await ask(file, "mine", "bytes=2-4"), [206, "234"]);
  NodeAssert.deepEqual(await ask(file, "mine", "bytes=-3"), [206, "789"]);
  NodeAssert.equal((await ask(file, "mine", "bytes=10-"))[0], 416);
  NodeAssert.match((await ask("/files/jon/game/art/", "mine"))[1], /href="a%20b\.bin"/);
  NodeAssert.equal((await ask(file, "other"))[0], 403);
  NodeAssert.equal((await ask(file, null))[0], 401);
  for (const way of ["../../../secret", "%2e%2e/%2e%2e/%2e%2e/secret", "..%2f..%2f..%2fsecret"]) {
    const [status, text] = await ask(`/files/jon/game/${way}`, "mine");
    NodeAssert.equal(status, 404, way);
    NodeAssert.ok(!text.includes("hidden"), way);
  }
});

NodeTest.test("key files are parsed again only once OpenCode's configuration changes", (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  t.after(() => NodeFS.rmSync(home, { recursive: true, force: true }));
  const config = NodePath.join(home, ".config/opencode/opencode.jsonc");
  NodeFS.mkdirSync(NodePath.dirname(config), { recursive: true });
  const pointAt = (host: string) =>
    NodeFS.writeFileSync(
      config,
      JSON.stringify({
        provider: { a: { options: { apiKey: "{file:~/a.txt}", baseURL: `https://${host}/v1` } } },
      }),
    );
  NodeAssert.equal(openCodeKeyFiles(home).size, 0);
  pointAt("one.example");
  const first = openCodeKeyFiles(home);
  NodeAssert.deepEqual([...(first.get("a.txt") ?? [])], ["one.example"]);
  NodeAssert.equal(openCodeKeyFiles(home), first);
  pointAt("another.example");
  NodeAssert.deepEqual([...(openCodeKeyFiles(home).get("a.txt") ?? [])], ["another.example"]);
});

const writeProviderHosts = (home: string, hosts: ReadonlyArray<string>) => {
  const config = NodePath.join(home, ".config/opencode/opencode.jsonc");
  NodeFS.mkdirSync(NodePath.dirname(config), { recursive: true });
  NodeFS.writeFileSync(
    config,
    JSON.stringify({
      provider: Object.fromEntries(
        hosts.map((host, index) => [
          `p${index}`,
          {
            options: {
              apiKey: "{file:~/site-key.txt}",
              baseURL: `https://${host}/v1`,
            },
          },
        ]),
      ),
    }),
  );
};

const connectBox = (port: number, host: string, secret: string) =>
  new Promise<{ readonly status: number; readonly socket?: NodeNet.Socket }>((resolve) => {
    let settled = false;
    const finish = (result: { readonly status: number; readonly socket?: NodeNet.Socket }) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const request = NodeHttp.request({
      host: "127.0.0.1",
      port,
      method: "CONNECT",
      path: `${host}:443`,
      headers: {
        "proxy-authorization": `Basic ${Buffer.from(`box:${secret}`).toString("base64")}`,
      },
    });
    request.setTimeout(5_000, () => {
      request.destroy();
      finish({ status: 0 });
    });
    request.on("connect", (response, socket) => {
      socket.on("error", () => {});
      finish({ status: response.statusCode ?? 0, socket });
    });
    request.on("response", (response) => {
      response.resume();
      finish({ status: response.statusCode ?? 0 });
    });
    request.on("error", () => finish({ status: 0 }));
    request.on("close", () => finish({ status: 0 }));
    request.end();
  });

const askOverTls = (socket: NodeNet.Socket, host: string, ca: string) =>
  new Promise<{ readonly status: number; readonly text: string; readonly san: string }>(
    (resolve, reject) => {
      const secure = NodeTls.connect({
        socket,
        servername: host,
        ca,
        ALPNProtocols: ["http/1.1"],
      });
      let received = "";
      secure.once("error", reject);
      secure.once("secureConnect", () => {
        const san = String(secure.getPeerCertificate().subjectaltname ?? "");
        secure.on("data", (part) => (received += String(part)));
        secure.on("end", () => {
          const split = received.indexOf("\r\n\r\n");
          const head = split < 0 ? received : received.slice(0, split);
          resolve({
            status: Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0),
            text: split < 0 ? "" : received.slice(split + 4),
            san,
          });
        });
        secure.write(`GET /probe HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
    },
  );

const makeUpstream = async () => {
  const seen: Array<string | undefined> = [];
  const server = NodeHttp.createServer((request, response) => {
    seen.push(request.headers.host);
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("upstream ok");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as NodeNet.AddressInfo).port;
  return {
    seen,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
    send: ((to: NodeHttps.RequestOptions, answered: (answer: NodeHttp.IncomingMessage) => void) =>
      NodeHttp.request(
        { ...to, host: "127.0.0.1", port },
        answered,
      )) as unknown as typeof NodeHttps.request,
  };
};

NodeTest.test("a failed renewal keeps retries open and preserves existing routes", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  NodeFS.writeFileSync(NodePath.join(home, "site-key.txt"), "real-site-key");
  writeProviderHosts(home, ["one.example"]);
  const upstream = await makeUpstream();
  const stateDir = NodePath.join(home, "gateway");
  const gateway = await startBoxGateway({
    stateDir,
    home,
    hubPort: 1,
    watched: noWatcher,
    send: upstream.send,
  });
  t.after(() => {
    gateway.close();
    upstream.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });

  const secret = gateway.secretFor("worker");
  const old = await connectBox(gateway.port, "one.example", secret);
  NodeAssert.equal(old.status, 200);
  const oldTls = await askOverTls(old.socket!, "one.example", gateway.certificate);
  NodeAssert.equal(oldTls.status, 200);
  NodeAssert.match(oldTls.san, /DNS:one\.example/);
  NodeAssert.doesNotMatch(oldTls.san, /DNS:two\.example/);

  writeProviderHosts(home, ["one.example", "two.example"]);
  NodeFS.renameSync(NodePath.join(stateDir, "ca.pem"), NodePath.join(stateDir, "ca.pem.away"));
  NodeFS.renameSync(NodePath.join(stateDir, "ca.key"), NodePath.join(stateDir, "ca.key.away"));
  const failed = await connectBox(gateway.port, "two.example", secret);
  NodeAssert.equal(failed.status, 0, "the renewal fails while its signing files are unavailable");
  NodeFS.renameSync(NodePath.join(stateDir, "ca.pem.away"), NodePath.join(stateDir, "ca.pem"));
  NodeFS.renameSync(NodePath.join(stateDir, "ca.key.away"), NodePath.join(stateDir, "ca.key"));

  const retried = await connectBox(gateway.port, "two.example", secret);
  NodeAssert.equal(retried.status, 200, "the next attempt renews the certificate");
  const newTls = await askOverTls(retried.socket!, "two.example", gateway.certificate);
  NodeAssert.equal(newTls.status, 200);
  NodeAssert.match(newTls.san, /DNS:two\.example/);
  NodeAssert.match(newTls.san, /DNS:one\.example/);
  NodeAssert.match(newTls.san, /DNS:github\.com/);

  const kept = await connectBox(gateway.port, "one.example", secret);
  NodeAssert.equal(kept.status, 200);
  const keptTls = await askOverTls(kept.socket!, "one.example", gateway.certificate);
  NodeAssert.equal(keptTls.status, 200);
  NodeAssert.match(keptTls.san, /DNS:one\.example/);
  NodeAssert.deepEqual(upstream.seen.slice(-2), ["two.example", "one.example"]);
  NodeAssert.equal((await connectBox(gateway.port, "three.example", secret)).status, 403);
});

NodeTest.test("a gateway whose state directory was lost starts with fresh trust", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  NodeFS.writeFileSync(NodePath.join(home, "site-key.txt"), "real-site-key");
  writeProviderHosts(home, ["one.example"]);
  const upstream = await makeUpstream();
  const stateDir = NodePath.join(home, "gateway");
  const options = { stateDir, home, hubPort: 1, watched: noWatcher, send: upstream.send };
  let gateway = await startBoxGateway(options);
  t.after(() => {
    gateway.close();
    upstream.close();
    NodeFS.rmSync(home, { recursive: true, force: true });
  });
  const oldTrust = gateway.certificate;
  const oldSecret = gateway.secretFor("worker");
  const oldPlaceholder = gateway.placeholder("worker", { file: "site-key.txt" });
  gateway.close();
  NodeFS.rmSync(stateDir, { recursive: true, force: true });

  gateway = await startBoxGateway(options);
  NodeAssert.notEqual(gateway.certificate, oldTrust);
  const secret = gateway.secretFor("worker");
  NodeAssert.notEqual(secret, oldSecret);
  NodeAssert.notEqual(gateway.placeholder("worker", { file: "site-key.txt" }), oldPlaceholder);
  NodeAssert.equal((await connectBox(gateway.port, "one.example", oldSecret)).status, 407);
  const fresh = await connectBox(gateway.port, "one.example", secret);
  NodeAssert.equal(fresh.status, 200);
  const tls = await askOverTls(fresh.socket!, "one.example", gateway.certificate);
  NodeAssert.equal(tls.status, 200);
  NodeAssert.match(tls.san, /DNS:one\.example/);
});
