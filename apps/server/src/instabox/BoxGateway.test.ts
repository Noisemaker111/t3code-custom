// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a real proxy between two real local servers.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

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
