// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console, t3code/namespace-node-imports -- a small command line helper, not an Effect program.
/** Compile staged files without loading app entrypoints. Run trusted local expression cases. */
import { realpathSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import assert from "node:assert/strict";
import { text } from "node:stream/consumers";

const { texts, sources, cases, id, catalog } = JSON.parse(await text(process.stdin));
const gt = createRequire(
  realpathSync(join(process.cwd(), "apps/web/node_modules/gt/package.json")),
);
const { hashSource } = gt("generaltranslation/id");
const hash = (source: string) => hashSource({ source, dataFormat: "MESSAGE_TREE" });
assert.equal(hash("Swipe to sidebar"), "264fc2949528f40b");
const { format } = createRequire(
  createRequire(join(process.cwd(), "package.json")).resolve("vite-plus"),
)("oxfmt");
for (const [path, code] of Object.entries(sources)) {
  const formatted = await format(path, code as string);
  assert.equal(formatted.errors.length, 0);
  sources[path] = formatted.code;
}
const contracts = createRequire(join(process.cwd(), "packages/contracts/package.json"));
// Load the proposed catalog with the fork's actual schema dependency.
const js = stripTypeScriptTypes(
  catalog.replace('import * as Schema from "effect/Schema";', "").replace(/^export /gm, ""),
);
const enabled = new Function("Schema", js + "\nreturn isJonLabEnabled;")(
  contracts("effect/Schema"),
);
let assertions = 0;
for (const { expression, examples } of cases) {
  for (const { input, on, off } of examples) {
    const evaluate = new Function(
      "active",
      ...Object.keys(input),
      '"use strict"; return (' + expression + ");",
    );
    for (const state of [undefined, false, true]) {
      const actual = enabled(state === undefined ? {} : { [id]: state }, id);
      assert.equal(actual, state === true);
      assert.deepEqual(
        evaluate(actual, ...Object.values(structuredClone(input))),
        state ? on : off,
      );
      assertions++;
    }
  }
}
console.log(
  JSON.stringify({
    sources,
    entries: Object.fromEntries(texts.map((t: string) => [hash(t), t])),
    assertions,
  }),
);
