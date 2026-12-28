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
/** The same for PowerShell and cmd, which do not run the one above. */
const ghCommand = (real: string, settings: Readonly<Record<string, string>>) =>
  [
    "@setlocal",
    '@set "EVERY="',
    '@if "%~1 %~2"=="run watch" set "EVERY=--interval 3"',
    '@if "%~1 %~2"=="pr checks" echo %* | findstr /c:"--watch" >nul && set "EVERY=--interval 5"',
    ...Object.entries(settings).map(([name, value]) => `@set "${name}=${value}"`),
    `@"${real}" %* %EVERY%`,
    "",
  ].join("\r\n");

const REFUSED = ["run watch", "run view", "run list", "pr checks"];
/** `gh` where the gateway did not start: what the watcher would answer fails, saying why. */
const refusingProgram = (real: string, why: string) =>
  [
    "#!/bin/sh",
    `case "$1 $2" in ${REFUSED.map(quote).join("|")}) echo ${quote(why)} >&2; exit 1;; esac`,
    `exec ${quote(real)} "$@"`,
    "",
  ].join("\n");
const refusingCommand = (real: string, why: string) =>
  [
    ...REFUSED.map(
      (words) =>
        `@if "%~1 %~2"=="${words}" (echo ${why.replaceAll(/[&|<>^()%"]/g, " ")} 1>&2 & exit /b 1)`,
    ),
    `@"${real}" %*`,
    "",
  ].join("\r\n");

const findGh = (path: string, windows: boolean, not: string) =>
  path
    .split(windows ? ";" : ":")
    .filter((folder) => folder !== "" && NodePath.resolve(folder) !== NodePath.resolve(not))
    .map((folder) => NodePath.join(folder, windows ? "gh.exe" : "gh"))
    .find((file) => NodeFS.existsSync(file));

/**
 * Writes `gh` for agents on this machine into `folder`. False when it has none of its own. `through`
 * is the gateway, or why there is none.
 */
export function writeHostGh(input: {
  readonly folder: string;
  readonly path: string;
  readonly through: { readonly forHost: string; readonly certificate: string } | string;
  readonly windows: boolean;
}): boolean {
  const { windows, through } = input;
  const real = findGh(input.path, windows, input.folder);
  if (real === undefined) return false;
  NodeFS.mkdirSync(input.folder, { recursive: true, mode: 0o700 });
  const write = (sh: string, cmd: string) => {
    const program = NodePath.join(input.folder, "gh");
    NodeFS.writeFileSync(program, sh, { mode: 0o700 });
    if (windows) NodeFS.writeFileSync(`${program}.cmd`, cmd);
  };
  const posix = real.replaceAll("\\", "/");
  if (typeof through === "string") {
    write(refusingProgram(posix, through), refusingCommand(real, through));
    return true;
  }
  const roots = NodePath.join(input.folder, "roots.pem");
  NodeFS.writeFileSync(roots, [...NodeTls.rootCertificates, through.certificate].join("\n"));
  const settings = {
    HTTPS_PROXY: through.forHost,
    SSL_CERT_FILE: roots,
    // On Windows, Go reads SSL_CERT_FILE only when told to.
    ...(windows ? { GODEBUG: "x509sslcertoverrideplatform=1" } : {}),
  };
  write(ghProgram(posix, settings), ghCommand(real, settings));
  return true;
}
