import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { BLOOD_PROGRAMS, SERVER_ONLY, SETTINGS } from "../apps/server/src/instabox/boxHome.ts";
import { findLogins, loginHashes } from "./box-image-scan.mjs";

const put = (root, files) => {
  for (const [rel, text] of Object.entries(files)) {
    const file = NodePath.join(root, rel);
    NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
    NodeFS.writeFileSync(file, text);
  }
};

NodeTest.it("finds this server's logins in an image by name and by value", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-scan-"));
  const [home, image] = [NodePath.join(dir, "home"), NodePath.join(dir, "image")];
  const made = (name) => [name, ...Array.from({ length: 10 }, (_, i) => `${i}x`)].join("");
  const [hub, old, refresh] = ["hub", "old", "refresh"].map(made);
  put(home, {
    "cliproxyapi/access-key.txt": `${hub}\n`,
    "cliproxyapi/config.yaml": `api-keys:\n  - ${old}\n`,
    ".codex/auth.json": JSON.stringify({ tokens: { refresh } }),
  });
  put(image, {
    ".claude/settings.json": '{"helper":"read ~/cliproxyapi/access-key.txt"}',
    ".codex/config.toml": `version = "${made("other")}"`,
  });
  const found = () =>
    findLogins([image], loginHashes(home)).map((path) =>
      path.slice(image.length + 1).replaceAll("\\", "/"),
    );
  NodeAssert.deepEqual(found(), []);
  put(image, {
    "a.sh": `curl -H 'Authorization: Bearer ${hub}'`,
    "b.json": JSON.stringify({ x: old }),
    "node_modules/p/c.js": `const t='${refresh}'`,
    "other/access-key.txt": "something",
  });
  NodeAssert.deepEqual(found().toSorted(), [
    "a.sh (by value)",
    "b.json (by value)",
    "node_modules/p/c.js (by value)",
    "other/access-key.txt (by name)",
  ]);
  NodeFS.rmSync(dir, { recursive: true });
});

NodeTest.it("lists no login among the settings an image carries", () => {
  const login = /key|token|secret|credential|auth|cliproxy|\.ssh/i;
  NodeAssert.deepEqual(
    SETTINGS.filter((rel) => login.test(rel)),
    [],
  );
  NodeAssert.ok(SERVER_ONLY.includes(".config/opencode/service.json"));
});

NodeTest.it("packages every part of the Blood installation together", () => {
  NodeAssert.deepEqual(BLOOD_PROGRAMS, [
    ".blood/bin",
    ".blood/default",
    ".blood/prof",
    ".blood/toolchains",
  ]);
});
