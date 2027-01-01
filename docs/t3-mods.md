# Building a T3 mod

Run from the checkout you are changing, with its dependencies installed (Python 3, Bun). Recipe expressions execute as JavaScript, so only use trusted recipes.

## Existing web and server expressions

Start with `pnpm mod plan scripts/mods/example.json` to rehearse the included example without applying anything. It hides the text under a switched-off Labs feature and reverses the theme list returned by the server's read operation.

For a new mod, adapt [the example](../scripts/mods/example.json) with a unique id, user-facing descriptions, changes and behavior cases. Each change targets a single expression in an existing TypeScript file. Use exact, unique LF text for these fields.

- `before` is the line where the generated flag belongs. For React, choose an unconditional position in the component before early returns. For server code, provide a `settings` expression that reads the current Labs flags.
- `match` is the surrounding code. `from` is the expression inside it. `to` runs when enabled. Use a single expression with no side effects. Avoid hooks inside either branch. The helper generates the hook or settings check separately.
- `cases` supply JSON inputs and expected outputs for both states. At least one case must distinguish the states. The fast check runs the expressions outside the module with only the supplied variables and JavaScript globals. It exercises default, disabled and enabled against the proposed catalog. Use integrated tests for behavior that depends on app state.

Run `pnpm mod plan mods/my-change.json` to see the formatted diff. `probe` runs the same checks without diff output. `pnpm mod make mods/my-change.json` runs them and writes the production files, restoring its own writes if a file changes meanwhile. Then run `pnpm mod verify` and review the diff. Neither switches Labs or deploys.

## Larger features

Use `pnpm mod map` and `pnpm mod find <keyword>` to identify related surfaces. Implement the feature and its literal gate directly, then run `pnpm mod finish my-feature "Title" "What enabling does" "What disabling does"`. This adds the default-off catalog and schema entry, Settings search and English message keys, then checks the changed files. Fix failures in place and rerun `pnpm mod verify`. For additional locales follow the translation workflow. Visual changes still need a before/after in the real client.
