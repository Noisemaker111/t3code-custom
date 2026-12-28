// oxlint-disable effecttsgo/node-builtin-import -- writes the small program agents find as `gh`.
/**
 * The `gh` that agents run: the real one, with its requests to api.github.com going through T3's gateway,
 * which answers what it asks about runs, checks and pull requests from the watcher. Asking the gateway
 * costs GitHub nothing, so a watch looks every few seconds whatever interval it was given.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTls from "node:tls";

const quote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

/** `real` is the program itself, `settings` the variables it needs. */
export const ghProgram = (real: string, settings: Readonly<Record<string, string>>) =>
  [
    "#!/bin/sh",
    'case "$1 $2" in',
    '"run watch") set -- "$@" --interval 3;;',
    '"pr checks") case " $* " in *" --watch "*) set -- "$@" --interval 5;; esac;;',
    "esac",
    `export ${Object.entries(settings)
      .map(([name, value]) => `${name}=${quote(value)}`)
      .join(" ")}`,
    `exec ${quote(real)} "$@"`,
    "",
  ].join("\n");

const findGh = (path: string, windows: boolean, not: string) =>
  path
    .split(windows ? ";" : ":")
    .filter((folder) => folder !== "" && NodePath.resolve(folder) !== NodePath.resolve(not))
    .map((folder) => NodePath.join(folder, windows ? "gh.exe" : "gh"))
    .find((file) => NodeFS.existsSync(file));

/** Writes `gh` for agents on this machine into `folder`. False when it has none of its own. */
export function writeHostGh(input: {
  readonly folder: string;
  readonly path: string;
  readonly proxy: string;
  readonly certificate: string;
  readonly windows: boolean;
}): boolean {
  const { windows } = input;
  const real = findGh(input.path, windows, input.folder);
  if (real === undefined) return false;
  NodeFS.mkdirSync(input.folder, { recursive: true, mode: 0o700 });
  const roots = NodePath.join(input.folder, "roots.pem");
  NodeFS.writeFileSync(roots, [...NodeTls.rootCertificates, input.certificate].join("\n"));
  const settings = {
    HTTPS_PROXY: input.proxy,
    SSL_CERT_FILE: roots,
    // On Windows, Go reads SSL_CERT_FILE only when told to.
    ...(windows ? { GODEBUG: "x509sslcertoverrideplatform=1" } : {}),
  };
  const program = NodePath.join(input.folder, "gh");
  NodeFS.writeFileSync(program, ghProgram(real.replaceAll("\\", "/"), settings), { mode: 0o700 });
  if (windows) {
    // PowerShell and cmd do not run the one above.
    const lines = Object.entries(settings).map(([name, value]) => `@set "${name}=${value}"`);
    NodeFS.writeFileSync(
      `${program}.cmd`,
      ["@setlocal", ...lines, `@"${real}" %*`, ""].join("\r\n"),
    );
  }
  return true;
}
