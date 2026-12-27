// oxlint-disable effecttsgo/node-builtin-import -- a store on a scratch folder.
// Run with `node --test apps/server/src/whiteboards/WhiteboardStore.test.ts`.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { WhiteboardStore } from "./WhiteboardStore.ts";

NodeTest.test("a save from an older copy is refused, and the first copy of the day is kept", () => {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "boards-"));
  const store = new WhiteboardStore(home);
  const first = store.save("main", { title: "Main", elements: [{ id: "a" }], revision: null })!;
  const second = store.save("main", { ...first, elements: [{ id: "a" }, { id: "b" }] })!;
  NodeAssert.equal(store.save("main", { ...first, elements: [] }), null);
  NodeAssert.equal(store.save("main", { ...first, revision: null }), null);
  NodeAssert.deepEqual(store.read("main"), second);
  NodeAssert.equal(store.list()[0]?.shapes, 2);
  const [kept] = NodeFS.readdirSync(NodePath.join(home, "customize-whiteboards", "history"));
  NodeAssert.match(
    NodeFS.readFileSync(NodePath.join(home, "customize-whiteboards", "history", kept!), "utf8"),
    /"shapeCount": 1/,
  );
  NodeAssert.equal(store.read("../main"), null);
  NodeAssert.throws(() => store.save("../x", { title: "", elements: [], revision: null }));
  NodeFS.rmSync(home, { recursive: true });
});
