// oxlint-disable effecttsgo/node-builtin-import -- reads a host-only authorization file from T3 state.
/**
 * Explicit host-side authorization allowing designated threads (for example, the HQ thread) to
 * fetch and push over git to other registered, owner-matched T3 projects.
 *
 * `<T3 state>/cross-project-git.json` is host-only, read on each lookup for immediate activation
 * and revocation, and default-off when missing, unreadable, invalid, or expired.
 */
import * as NodeFS from "node:fs";

import type { RepositoryIdentity } from "@t3tools/contracts";

export const CROSS_PROJECT_GIT_FILE = "cross-project-git.json";

export interface CrossProjectGitGrant {
  readonly threadId: string;
  /** Lowercased GitHub owner logins whose registered T3 projects this thread may fetch/push over git. */
  readonly owners: ReadonlySet<string>;
  /** Optional ISO expiry timestamp; once reached, the grant no longer applies. */
  readonly untilMs: number | undefined;
}

export interface CrossProjectGitPolicy {
  readonly grants: ReadonlyArray<CrossProjectGitGrant>;
}

const GITHUB_OWNER_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38})$/;
const GITHUB_CANONICAL_KEY_PATTERN =
  /^github\.com\/([a-z0-9](?:[a-z0-9-]{0,38}))\/([a-z0-9_.-]+)$/i;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Parses a strict host-side cross-project git policy object. Invalid input fails closed to null. */
export function parseCrossProjectGitPolicy(value: unknown): CrossProjectGitPolicy | null {
  if (!isRecord(value) || !Array.isArray(value.grants)) return null;
  const grants: Array<CrossProjectGitGrant> = [];
  for (const entry of value.grants) {
    if (!isRecord(entry)) return null;
    if (typeof entry.threadId !== "string") return null;
    const threadId = entry.threadId.trim();
    if (threadId.length === 0 || threadId !== entry.threadId) return null;
    if (!Array.isArray(entry.owners) || entry.owners.length === 0) return null;
    const owners = new Set<string>();
    for (const rawOwner of entry.owners) {
      if (typeof rawOwner !== "string") return null;
      const owner = rawOwner.trim().toLowerCase();
      if (!GITHUB_OWNER_PATTERN.test(owner)) return null;
      owners.add(owner);
    }
    let untilMs: number | undefined;
    if (entry.until !== undefined) {
      if (typeof entry.until !== "string") return null;
      const parsed = Date.parse(entry.until);
      if (!Number.isFinite(parsed)) return null;
      untilMs = parsed;
    }
    grants.push({ threadId, owners, untilMs });
  }
  return { grants };
}

/** Reads `<T3 state>/cross-project-git.json`. Missing, unreadable, or malformed files fail closed. */
export function readCrossProjectGitPolicy(file: string): CrossProjectGitPolicy | null {
  try {
    return parseCrossProjectGitPolicy(JSON.parse(NodeFS.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** Extracts normalized `owner/name` (lowercase) from a canonical GitHub `RepositoryIdentity`. */
export function gitHubRepositoryFromIdentity(
  identity: Pick<RepositoryIdentity, "canonicalKey" | "provider"> | null | undefined,
): { readonly owner: string; readonly repository: string } | null {
  if (identity === null || identity === undefined) return null;
  if (identity.provider !== undefined && identity.provider !== "github") return null;
  const match = GITHUB_CANONICAL_KEY_PATTERN.exec(identity.canonicalKey.trim());
  if (match === null) return null;
  const owner = match[1]!.toLowerCase();
  const name = match[2]!.replace(/\.git$/i, "").toLowerCase();
  if (name.length === 0 || name === "." || name === "..") return null;
  return { owner, repository: `${owner}/${name}` };
}

/** Returns lowercased owner names authorized for `threadId` at `nowMs`, or an empty set. */
export function activeOwnersForThread(
  policy: CrossProjectGitPolicy | null,
  threadId: string | undefined,
  nowMs: number,
): ReadonlySet<string> {
  if (policy === null || threadId === undefined || threadId.length === 0) return new Set();
  const owners = new Set<string>();
  for (const grant of policy.grants) {
    if (grant.threadId !== threadId) continue;
    if (grant.untilMs !== undefined && nowMs >= grant.untilMs) continue;
    for (const owner of grant.owners) owners.add(owner);
  }
  return owners;
}

export interface CrossProjectGitProject {
  readonly workspaceRoot: string;
  readonly archivedAt: string | null;
  readonly deletedAt?: string | null;
}

/**
 * Resolves the canonical registered GitHub repositories (`owner/name` in lowercase) that the
 * trusted host `threadId` may fetch and push over git under `policy`.
 */
export async function resolveCrossProjectGitRepositories(input: {
  readonly policy: CrossProjectGitPolicy | null;
  readonly threadId: string | undefined;
  readonly nowMs: number;
  readonly isThreadActive: (threadId: string) => Promise<boolean>;
  readonly listProjects: () => Promise<ReadonlyArray<CrossProjectGitProject>>;
  readonly resolveRepository: (
    workspaceRoot: string,
  ) => Promise<Pick<RepositoryIdentity, "canonicalKey" | "provider"> | null>;
}): Promise<ReadonlySet<string>> {
  const { policy, threadId, nowMs } = input;
  const owners = activeOwnersForThread(policy, threadId, nowMs);
  if (owners.size === 0 || threadId === undefined) return new Set();
  if (!(await input.isThreadActive(threadId))) return new Set();
  const projects = await input.listProjects();
  const allowed = new Set<string>();
  for (const project of projects) {
    if (project.deletedAt !== undefined && project.deletedAt !== null) continue;
    if (project.archivedAt !== null) continue;
    const identity = await input.resolveRepository(project.workspaceRoot);
    const parsed = gitHubRepositoryFromIdentity(identity);
    if (parsed !== null && owners.has(parsed.owner)) {
      allowed.add(parsed.repository);
    }
  }
  return allowed;
}
