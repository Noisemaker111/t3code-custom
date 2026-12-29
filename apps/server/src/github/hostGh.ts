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
export const ghProgram = (real: string, settings: Readonly<Record<string, string>>) => {
  const proxy = settings.HTTPS_PROXY ?? "";
  const exportLine = `export ${Object.entries(settings)
    .map(([name, value]) => `${name}=${quote(value)}`)
    .join(" ")}`;
  return [
    "#!/bin/sh",
    exportLine,
    "_t3_repo() {",
    "  _r=$(git remote get-url origin 2>/dev/null || true)",
    '  printf %s "$_r" | sed -nE "s#^(https?://[^/]+/|git@[^:]+:)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+)(\\.git)?/?\\$#\\2#p"',
    "}",
    'case "$1 $2" in',
    '"run watch"|"workflow run")',
    '  if [ -n "${T3CODE_THREAD_ID:-}" ] && [ "${T3CODE_GH_SYNC:-0}" != "1" ] && [ -n "${HTTPS_PROXY:-}" ] && command -v curl >/dev/null 2>&1; then',
    '    case "$1 $2" in',
    '    "run watch")',
    '      _repo=""; _run=""; _ex=0; _prev=""',
    '      for _a in "$@"; do',
    '        if [ "$_prev" = "-R" ] || [ "$_prev" = "--repo" ]; then _repo="$_a"; _prev=""; continue; fi',
    '        case "$_a" in',
    '          -R|--repo) _prev="$_a";;',
    '          --repo=*) _repo="${_a#--repo=}";;',
    "          --exit-status) _ex=1;;",
    "          https://github.com/*/actions/runs/*)",
    '            _u="${_a#https://github.com/}"',
    '            _repo="${_u%%/actions/runs/*}"',
    '            _run="${_u##*/actions/runs/}"; _run="${_run%%/*}"; _run="${_run%%\\?*}";;',
    '          [0-9]*) case "$_a" in *[!0-9]*) ;; *) [ -n "$_run" ] || _run="$_a";; esac;;',
    "        esac",
    "      done",
    '      [ -n "$_repo" ] || _repo=$(_t3_repo)',
    '      if [ -n "$_repo" ] && [ -n "$_run" ]; then',
    `        _res=$(curl -sS --noproxy '*' -m 10 -w '\\n%{http_code}' -X POST -H 'content-type: application/json' -d "{\\"kind\\":\\"run\\",\\"threadId\\":\\"$T3CODE_THREAD_ID\\",\\"repository\\":\\"$_repo\\",\\"runId\\":\\"$_run\\"}" ${quote(`${proxy}/watch`)} 2>/dev/null || true)`,
    '        _code=$(printf %s "$_res" | tail -n 1)',
    "        _body=$(printf %s \"$_res\" | sed '$d')",
    '        case "$_code" in',
    '          202|200) printf "%s\\n" "$_body"; exit 0;;',
    '          201) printf "%s\\n" "$_body"; [ "$_ex" = "1" ] && exit 1 || exit 0;;',
    "        esac",
    "      fi",
    "      ;;",
    '    "workflow run")',
    `      ${quote(real)} "$@"`,
    "      _rc=$?",
    '      if [ "$_rc" -eq 0 ]; then',
    '        _repo=""; _wf=""; _ref=""; _prev=""; _i=0',
    '        for _a in "$@"; do',
    "          _i=$((_i + 1)); [ $_i -le 2 ] && continue",
    '          if [ "$_prev" = "-R" ] || [ "$_prev" = "--repo" ]; then _repo="$_a"; _prev=""; continue; fi',
    '          if [ "$_prev" = "-r" ] || [ "$_prev" = "--ref" ]; then _ref="$_a"; _prev=""; continue; fi',
    '          if [ "$_prev" = "-f" ] || [ "$_prev" = "-F" ] || [ "$_prev" = "--field" ] || [ "$_prev" = "--raw-field" ]; then _prev=""; continue; fi',
    '          case "$_a" in',
    '            -R|--repo|-r|--ref|-f|-F|--field|--raw-field) _prev="$_a";;',
    '            --repo=*) _repo="${_a#--repo=}";;',
    '            --ref=*) _ref="${_a#--ref=}";;',
    "            -*) ;;",
    '            *) [ -n "$_wf" ] || _wf="$_a";;',
    "          esac",
    "        done",
    '        [ -n "$_repo" ] || _repo=$(_t3_repo)',
    '        if [ -n "$_repo" ] && [ -n "$_wf" ]; then',
    '          _ref_json=""',
    '          [ -n "$_ref" ] && _ref_json=",\\"ref\\":\\"$_ref\\""',
    `          if curl -fsS --noproxy '*' -m 5 -X POST -H 'content-type: application/json' -d "{\\"kind\\":\\"workflow\\",\\"threadId\\":\\"$T3CODE_THREAD_ID\\",\\"repository\\":\\"$_repo\\",\\"workflow\\":\\"$_wf\\"$_ref_json}" ${quote(`${proxy}/watch`)} >/dev/null 2>&1; then`,
    '            printf "T3 is watching workflow %s in %s asynchronously and will wake this thread when it finishes; do not sleep or run gh run watch.\\n" "$_wf" "$_repo" >&2',
    "          fi",
    "        fi",
    "      fi",
    '      exit "$_rc"',
    "      ;;",
    "    esac",
    '  elif [ "$1 $2" = "run watch" ] && [ -z "${T3CODE_THREAD_ID:-}" ]; then',
    '    set -- "$@" --interval 3',
    "  fi",
    "  ;;",
    '"pr checks")',
    '  if [ -z "${T3CODE_THREAD_ID:-}" ]; then',
    '    case " $* " in *" --watch "*) set -- "$@" --interval 5;; esac',
    "  fi",
    "  ;;",
    "esac",
    `exec ${quote(real)} "$@"`,
    "",
  ].join("\n");
};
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
