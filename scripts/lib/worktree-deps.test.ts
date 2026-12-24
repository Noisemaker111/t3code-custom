// oxlint-disable effecttsgo/node-builtin-import -- the module under test runs before `vp i`.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { captureDeps, depsReady, lockfileImporters, restoreDeps } from "./worktree-deps.ts";

const LOCKFILE = `---
importers:

  .:
    packageManagerDependencies: {}

---
lockfileVersion: '9.0'

importers:

  .:
    dependencies: {}

  apps/web:
    dependencies: {}

packages:

  'native@file:apps/web/native':
    resolution: {directory: apps/web/native, type: directory}
`;

let temporary: string;
let store: string;
let cacheDir: string;

const write = (path: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};

const checkout = (name: string) => {
  const root = NodePath.join(temporary, name);
  write(NodePath.join(root, "pnpm-lock.yaml"), LOCKFILE);
  write(NodePath.join(root, "package.json"), "{}");
  write(NodePath.join(root, "apps/web/package.json"), "{}");
  write(NodePath.join(root, "apps/web/native/index.js"), "");
  write(NodePath.join(root, "packages/shared/index.js"), name);
  return root;
};

const link = (target: string, path: string) => {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.symlinkSync(target, path, "dir");
};

/** What a global-virtual-store install leaves in a worktree. */
const install = (root: string) => {
  const modules = NodePath.join(root, "node_modules");
  write(
    NodePath.join(modules, ".modules.yaml"),
    JSON.stringify({ virtualStoreDir: NodePath.relative(modules, NodePath.join(store, "links")) }),
  );
  write(
    NodePath.join(modules, ".pnpm-workspace-state-v1.json"),
    JSON.stringify({ lastValidatedTimestamp: 1, projects: { [root]: {} } }),
  );
  write(NodePath.join(modules, ".bin/tool"), `#!/bin/sh\nexec "${root}/packages/shared" "$@"\n`);
  link(NodePath.join(store, "links/react"), NodePath.join(root, "apps/web/node_modules/react"));
  link("../../../packages/shared", NodePath.join(root, "apps/web/node_modules/shared"));
  link(
    NodePath.join(store, "links/native@file+apps+web+native/node_modules/native"),
    NodePath.join(root, "apps/web/node_modules/native"),
  );
};

beforeEach(() => {
  temporary = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "worktree-deps-")),
  );
  store = NodePath.join(temporary, "store");
  cacheDir = NodePath.join(temporary, "cache");
  write(NodePath.join(store, "links/react/index.js"), "react");
  write(NodePath.join(store, "links/native@file+apps+web+native/node_modules/native/index.js"), "");
});

afterEach(() => {
  NodeFS.rmSync(temporary, { recursive: true, force: true });
});

describe("worktree deps", () => {
  it("reads importers from every document of the lockfile", () => {
    expect(lockfileImporters(LOCKFILE)).toEqual([".", "apps/web"]);
  });

  it("replays an install into another worktree with its own workspace packages", () => {
    const first = checkout("first");
    install(first);
    expect(captureDeps(first, { cacheDir })).toBe(true);

    const second = checkout("second");
    expect(restoreDeps(second, { cacheDir })).toBe(true);

    const web = NodePath.join(second, "apps/web/node_modules");
    expect(NodeFS.readFileSync(NodePath.join(web, "shared/index.js"), "utf8")).toBe("second");
    expect(NodeFS.realpathSync(NodePath.join(web, "react"))).toBe(
      NodePath.join(store, "links/react"),
    );
    expect(NodeFS.realpathSync(NodePath.join(web, "native"))).toBe(
      NodePath.join(second, "apps/web/native"),
    );
    expect(NodeFS.readFileSync(NodePath.join(second, "node_modules/.bin/tool"), "utf8")).toContain(
      `"${second}/packages/shared"`,
    );
    const state = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(second, "node_modules/.pnpm-workspace-state-v1.json"),
        "utf8",
      ),
    );
    expect(Object.keys(state.projects)).toEqual([second]);
    expect(depsReady(second, { cacheDir })).toBe(true);
  });

  it("leaves a changed lockfile, an existing install or a pruned store to pnpm", () => {
    const first = checkout("first");
    install(first);
    captureDeps(first, { cacheDir });
    expect(restoreDeps(first, { cacheDir })).toBe(false);

    const changed = checkout("changed");
    write(NodePath.join(changed, "apps/web/package.json"), '{"name":"changed"}');
    expect(restoreDeps(changed, { cacheDir })).toBe(false);
    expect(depsReady(changed, { cacheDir })).toBe(false);

    NodeFS.rmSync(NodePath.join(store, "links/react"), { recursive: true });
    expect(restoreDeps(checkout("pruned"), { cacheDir })).toBe(false);
  });

  it("does not replay at a different depth, where relative shim paths would miss", () => {
    const first = checkout("first");
    install(first);
    captureDeps(first, { cacheDir });

    expect(restoreDeps(checkout("deeper/second"), { cacheDir })).toBe(false);
  });

  it("makes Windows directory junctions with absolute targets", () => {
    const first = checkout("first");
    install(first);
    captureDeps(first, { cacheDir, platform: "win32" });
    const calls: Array<{ target: string; type: unknown }> = [];
    const fs = {
      ...NodeFS,
      symlinkSync: ((target, path, type) => {
        calls.push({ target: String(target), type });
        NodeFS.symlinkSync(target, path, type);
      }) as typeof NodeFS.symlinkSync,
    };

    expect(restoreDeps(checkout("second"), { cacheDir, platform: "win32", fs })).toBe(true);
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      expect(call.type).toBe("junction");
      expect(NodePath.isAbsolute(call.target)).toBe(true);
    }
  });

  it("unlinks a half-made replay without touching what the links point at", () => {
    const first = checkout("first");
    install(first);
    captureDeps(first, { cacheDir });
    const second = checkout("second");
    const fs = {
      ...NodeFS,
      writeFileSync: (() => {
        throw new Error("disk full");
      }) as typeof NodeFS.writeFileSync,
    };

    expect(restoreDeps(second, { cacheDir, fs })).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(second, "node_modules"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(second, "apps/web/node_modules"))).toBe(false);
    expect(NodeFS.readFileSync(NodePath.join(store, "links/react/index.js"), "utf8")).toBe("react");
  });
});
