// oxlint-disable effecttsgo/node-builtin-import -- focused policy and file-reading tests for cross-project git access.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { SourceControlProviderKind } from "@t3tools/contracts";

import {
  activeOwnersForThread,
  gitHubRepositoryFromIdentity,
  parseCrossProjectGitPolicy,
  readCrossProjectGitPolicy,
  resolveCrossProjectGitRepositories,
} from "./CrossProjectGit.ts";

const NOW = Date.parse("2027-01-01T12:00:00Z");

NodeTest.test("parseCrossProjectGitPolicy fails closed on malformed or untrusted entries", () => {
  const valid = parseCrossProjectGitPolicy({
    grants: [
      {
        threadId: "thread-hq",
        owners: ["OwnerOne"],
        until: "2027-02-01T00:00:00Z",
      },
    ],
  });
  NodeAssert.ok(valid !== null);
  NodeAssert.deepEqual([...valid.grants[0]!.owners], ["ownerone"]);

  const invalidCases: ReadonlyArray<unknown> = [
    null,
    {},
    { grants: "nope" },
    { grants: [{ threadId: "", owners: ["ownerone"] }] },
    { grants: [{ threadId: " thread-hq", owners: ["ownerone"] }] },
    { grants: [{ threadId: "thread-hq", owners: [] }] },
    { grants: [{ threadId: "thread-hq", owners: ["owner/repo"] }] },
    { grants: [{ threadId: "thread-hq", owners: ["*"] }] },
    { grants: [{ threadId: "thread-hq", owners: ["ownerone"], until: "not-a-date" }] },
  ];
  for (const input of invalidCases) {
    NodeAssert.equal(parseCrossProjectGitPolicy(input), null);
  }
});

NodeTest.test("readCrossProjectGitPolicy is default-off and reflects live revocations", (t) => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cross-project-git-"));
  t.after(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  const file = NodePath.join(dir, "cross-project-git.json");

  NodeAssert.equal(readCrossProjectGitPolicy(file), null);

  NodeFS.writeFileSync(file, "{invalid json");
  NodeAssert.equal(readCrossProjectGitPolicy(file), null);

  NodeFS.writeFileSync(
    file,
    JSON.stringify({
      grants: [
        {
          threadId: "thread-hq",
          owners: ["OwnerOne"],
          until: "2027-01-02T00:00:00Z",
        },
      ],
    }),
  );
  NodeAssert.deepEqual(
    [...activeOwnersForThread(readCrossProjectGitPolicy(file), "thread-hq", NOW)],
    ["ownerone"],
  );
  NodeAssert.deepEqual(
    [...activeOwnersForThread(readCrossProjectGitPolicy(file), "thread-worker", NOW)],
    [],
  );

  // Expiry disables access without removing the file.
  NodeAssert.deepEqual(
    [
      ...activeOwnersForThread(
        readCrossProjectGitPolicy(file),
        "thread-hq",
        Date.parse("2027-01-02T00:00:00Z"),
      ),
    ],
    [],
  );

  // Removing the file revokes immediately.
  NodeFS.rmSync(file);
  NodeAssert.equal(readCrossProjectGitPolicy(file), null);
});

NodeTest.test("gitHubRepositoryFromIdentity accepts only canonical GitHub identities", () => {
  const github = SourceControlProviderKind.make("github");
  const gitlab = SourceControlProviderKind.make("gitlab");
  NodeAssert.deepEqual(
    gitHubRepositoryFromIdentity({
      canonicalKey: "github.com/OwnerOne/OpenARK.git",
      provider: github,
    }),
    { owner: "ownerone", repository: "ownerone/openark" },
  );
  NodeAssert.equal(
    gitHubRepositoryFromIdentity({
      canonicalKey: "gitlab.com/OwnerOne/OpenARK",
      provider: gitlab,
    }),
    null,
  );
  NodeAssert.equal(
    gitHubRepositoryFromIdentity({
      canonicalKey: "github.com/OwnerOne/..",
      provider: github,
    }),
    null,
  );
  NodeAssert.equal(
    gitHubRepositoryFromIdentity({
      canonicalKey: "github.com/OwnerOne/OpenARK/extra",
      provider: github,
    }),
    null,
  );
});

NodeTest.test(
  "resolveCrossProjectGitRepositories grants only active registered owner-matched projects",
  async () => {
    const policy = parseCrossProjectGitPolicy({
      grants: [{ threadId: "thread-hq", owners: ["OwnerOne"] }],
    });
    const projects = [
      { workspaceRoot: "/projects/hq", archivedAt: null, deletedAt: null },
      { workspaceRoot: "/projects/openark", archivedAt: null, deletedAt: null },
      { workspaceRoot: "/projects/other-owner", archivedAt: null, deletedAt: null },
      { workspaceRoot: "/projects/archived", archivedAt: "2027-01-01T00:00:00Z", deletedAt: null },
      { workspaceRoot: "/projects/deleted", archivedAt: null, deletedAt: "2027-01-01T00:00:00Z" },
      { workspaceRoot: "/projects/no-remote", archivedAt: null, deletedAt: null },
    ];
    const github = SourceControlProviderKind.make("github");
    const identities = new Map([
      ["/projects/hq", { canonicalKey: "github.com/OwnerOne/hq", provider: github }],
      ["/projects/openark", { canonicalKey: "github.com/OwnerOne/OpenARK", provider: github }],
      [
        "/projects/other-owner",
        { canonicalKey: "github.com/OtherOwner/OpenARK", provider: github },
      ],
      ["/projects/archived", { canonicalKey: "github.com/OwnerOne/archived", provider: github }],
      ["/projects/deleted", { canonicalKey: "github.com/OwnerOne/deleted", provider: github }],
    ]);

    const resolve = (threadId: string | undefined, active = true) =>
      resolveCrossProjectGitRepositories({
        policy,
        threadId,
        nowMs: NOW,
        isThreadActive: async () => active,
        listProjects: async () => projects,
        resolveRepository: async (root) => identities.get(root) ?? null,
      });

    NodeAssert.deepEqual([...(await resolve("thread-hq"))].toSorted(), [
      "ownerone/hq",
      "ownerone/openark",
    ]);
    // Worker thread gets nothing.
    NodeAssert.deepEqual([...(await resolve("thread-worker"))], []);
    // Missing/unassigned thread gets nothing.
    NodeAssert.deepEqual([...(await resolve(undefined))], []);
    // Archived/inactive thread gets nothing even if policy still lists it.
    NodeAssert.deepEqual([...(await resolve("thread-hq", false))], []);
  },
);
