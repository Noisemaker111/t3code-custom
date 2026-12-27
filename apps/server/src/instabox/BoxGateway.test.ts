// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- a real proxy between two real local servers.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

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

NodeTest.test("the proxy says how to sign in to it", async (t) => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "box-gateway-"));
  const gateway = await startBoxGateway({
    stateDir: NodePath.join(home, "gateway"),
    home,
    hubPort: 1,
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
