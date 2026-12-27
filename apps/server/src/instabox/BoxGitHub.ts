/**
 * What a box may do on GitHub with this server's sign-in: anything in its thread's own repositories, and
 * reads of those its project names. For everything else GitHub sees no sign-in, so only public things open.
 * GraphQL names no repository in its address, so it goes as a GitHub App limited to the own ones.
 */
import { runProcess } from "./BoxSync.ts";

export interface BoxRepositories {
  /** `owner/name` in small letters. */
  readonly own: ReadonlySet<string>;
  readonly read: ReadonlySet<string>;
}

export type GitHubAnswer =
  | { readonly as: "signedIn" }
  | { readonly as: "anonymous" }
  | { readonly as: "app" }
  | { readonly as: "ifPublic"; readonly repository: string }
  | { readonly as: "byNumber"; readonly number: string; readonly rest: string }
  | { readonly as: "refused"; readonly reason: string };

const NAME = "([A-Za-z0-9_.-]+)";
const GIT = new RegExp(
  `^/${NAME}/${NAME}/(info/refs|git-upload-pack|git-receive-pack|info/lfs/.*)$`,
);
const REST = new RegExp(`^/repos/${NAME}/${NAME}(?:/.*)?$`);
const NUMBERED = /^\/repositories\/(\d+)(\/.*)?$/;
/** Say who is signed in and how much of the limit is left, and nothing about any repository. */
const ABOUT_SIGN_IN = new Set(["/", "/user", "/rate_limit", "/meta"]);

/** Asked only about requests that show the box's sign-in; without one, GitHub decides alone. */
export function gitHubAccess(
  request: { readonly host: string; readonly method: string; readonly url: string },
  allowed: BoxRepositories | undefined,
): GitHubAnswer {
  const { host, method } = request;
  const url = new URL(request.url, `https://${host}`);
  const path = url.pathname;
  const reads = method === "GET" || method === "HEAD";
  const refused = (what: string): GitHubAnswer => ({
    as: "refused",
    reason: `this thread's box may not ${what}. It may change ${[...(allowed?.own ?? [])].join(" and ") || "no repository"}`,
  });
  // "//graphql" reads here as the site's root, and goes to GitHub as it was written.
  if (!/^\/(?![/\\])/.test(request.url)) return refused("use that address");
  // GitHub may decode a path once more than its reader here.
  if (/(^|[/\\])\.\.?([/\\]|$)/.test(path.replaceAll(/%2f/gi, "/").replaceAll(/%5c/gi, "\\"))) {
    return refused("use that address");
  }
  const nameOf = (owner: string, name: string) =>
    `${owner}/${name.replace(/\.git$/, "")}`.toLowerCase();

  if (host === "github.com") {
    const match = GIT.exec(path);
    if (match === null) return reads ? { as: "anonymous" } : refused("send that to GitHub");
    const repository = nameOf(match[1]!, match[2]!);
    if (allowed?.own.has(repository)) return { as: "signedIn" };
    const service = match[3] === "info/refs" ? url.searchParams.get("service") : match[3];
    if (service === "git-receive-pack") return refused(`push to ${repository}`);
    if (service !== "git-upload-pack") return { as: "anonymous" };
    // Git only shows a sign-in once GitHub has said that the repository is not public.
    return allowed?.read.has(repository) ? { as: "signedIn" } : refused(`read ${repository}`);
  }
  if (host === "gist.github.com") return reads ? { as: "anonymous" } : refused("change a gist");

  if (host === "api.github.com" && path === "/graphql") return { as: "app" };
  const numbered = NUMBERED.exec(path);
  if (numbered !== null) {
    return { as: "byNumber", number: numbered[1]!, rest: `${numbered[2] ?? ""}${url.search}` };
  }
  const match = REST.exec(path);
  if (match === null) {
    if (!reads) return refused("change that on GitHub");
    return ABOUT_SIGN_IN.has(path) ? { as: "signedIn" } : { as: "anonymous" };
  }
  const repository = nameOf(match[1]!, match[2]!);
  if (allowed?.own.has(repository)) return { as: "signedIn" };
  if (!reads) return refused(`change ${repository}`);
  if (allowed?.read.has(repository)) return { as: "signedIn" };
  // Signed in, since GitHub gives this server's address only 60 anonymous answers an hour.
  return { as: "ifPublic", repository };
}

const ADDRESS = /github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/gi;
const namesIn = (text: string) =>
  [...text.matchAll(ADDRESS)].map((match) =>
    `${match[1]}/${match[2]!.replace(/\.git$/i, "")}`.toLowerCase(),
  );
/** Files in which a project says what it builds from. */
const MANIFESTS = ["Cargo.toml", "package.blood", "workspace.blood", "package.json", ".gitmodules"];

/**
 * A checkout's own repositories are its remotes on this server. The ones it may read are those that its
 * build files name on GitHub's default branch, so an agent cannot add one by editing a file.
 */
export async function repositoriesOf(root: string): Promise<BoxRepositories> {
  const git = (...args: ReadonlyArray<string>) =>
    runProcess("git", ["-C", root, ...args]).then(
      (out) => out.toString("utf8"),
      () => "",
    );
  const files = MANIFESTS.flatMap((name) => [`:(top)${name}`, `:(top)**/${name}`]);
  const [madeInBox, remotes, named] = await Promise.all([
    git("config", "--get", "t3.madeinbox"),
    git("config", "--get-regexp", String.raw`^remote\..*\.(push)?url$`),
    git(
      "grep",
      "-hoiE",
      "github\\.com[/:][a-z0-9_.-]+/[a-z0-9_.-]+",
      "origin/HEAD",
      "--",
      ...files,
    ),
  ]);
  // The agent chose the remotes and refs of a checkout it made, so they give its box nothing.
  if (madeInBox !== "") return { own: new Set(), read: new Set() };
  return { own: new Set(namesIn(remotes)), read: new Set(namesIn(named)) };
}
