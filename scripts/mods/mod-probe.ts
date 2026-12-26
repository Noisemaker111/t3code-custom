/** Compile staged files without loading app entrypoints. Run trusted local expression cases. */
import { createRequire } from "node:module";
import { join } from "node:path";
import assert from "node:assert/strict";

const { texts, sources, cases, id, catalog } = await Bun.stdin.json();
const web = createRequire(join(process.cwd(), "apps/web/package.json"));
const gt = createRequire(web.resolve("gt/package.json"));
const { hashSource } = gt("generaltranslation/id");
const hash = (source: string) => hashSource({ source, dataFormat: "MESSAGE_TREE" });
assert.equal(hash("Swipe to sidebar"), "264fc2949528f40b");
const { format } = createRequire(
  createRequire(join(process.cwd(), "package.json")).resolve("vite-plus"),
)("oxfmt");
for (const [path, code] of Object.entries(sources)) {
  const loader = path.endsWith(".tsx") ? "tsx" : "ts";
  const formatted = await format(path, code as string);
  assert.equal(formatted.errors.length, 0);
  sources[path] = formatted.code;
  new Bun.Transpiler({ loader }).transformSync(code as string);
}
const contracts = createRequire(join(process.cwd(), "packages/contracts/package.json"));
const transpiler = new Bun.Transpiler({ loader: "ts" });
// Load the proposed catalog with the fork's actual schema dependency.
const js = transpiler.transformSync(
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
