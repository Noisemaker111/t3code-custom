// oxlint-disable effecttsgo/node-builtin-import -- lists folders and writes the box's setup as text.
/**
 * A thread may work in a folder that holds many projects. Its box shows every one of them, but a project
 * only comes over when something in the box first opens it: that open waits, and fails if it cannot come.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** The checkouts right inside a folder, and one level further where that is not a checkout itself. */
export function projectsIn(folder: string): ReadonlyArray<string> {
  if (!NodeFS.existsSync(folder)) return [];
  const isCheckout = (path: string) => NodeFS.existsSync(NodePath.join(path, ".git"));
  if (isCheckout(folder)) return [];
  const inside = (path: string) =>
    NodeFS.readdirSync(path, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? [NodePath.join(path, entry.name)] : [],
    );
  const children = inside(folder);
  return [...children, ...children.filter((path) => !isCheckout(path)).flatMap(inside)].filter(
    isCheckout,
  );
}

/**
 * Runs a command where a folder of projects is only what has come over, so that this server's own work in
 * the box never opens a project, and can fill one while an open of it waits.
 */
export const PLAIN_VIEW = `#!/bin/sh
dir=$(dirname "$(dirname "$0")")
[ -s "$dir/projects" ] || exec "$@"
exec sudo -n unshare -m --propagation private sh -c '
  while IFS= read -r folder; do
    # After a restart nothing is mounted over the folder either.
    mountpoint -q "$1/plain$folder" || continue
    mount --bind "$1/plain$folder" "$folder" || exit 1
  done < "$1/projects"
  shift; exec "$@"' plain "$dir" setpriv --reuid "$(id -u)" --regid "$(id -g)" --init-groups \\
  env HOME="$HOME" PATH="$PATH" "$@"
`;

/**
 * Makes every project of a folder open on first use. Run again, it adds the ones that are new. A project
 * that has not come over is a folder nobody may read, so without its mount it fails and never looks empty.
 */
export function showProjects(
  control: string,
  folder: string,
  projects: ReadonlyArray<string>,
): string {
  const plain = `${control}/plain${folder}`;
  const fetcher = [
    "[Unit]",
    "StartLimitIntervalSec=0",
    "[Service]",
    "Type=oneshot",
    `User=$(id -un)`,
    `Environment="HOME=$HOME" "PATH=$PATH"`,
    "TimeoutStartSec=30min",
    `ExecStart=$(command -v node) ${control}/helper.mjs open %f`,
  ].join("\n");
  return `set -e
folder=${quote(folder)}; plain=${quote(plain)}; units=/run/systemd/system
mkdir -p "$folder" "$plain"
if ! mountpoint -q "$plain"; then
  sudo -n mount --bind "$folder" "$plain"
  sudo -n mount --make-private "$plain"
fi
sudo -n mkdir -p "$units"
sudo -n tee "$units/t3-project@.service" >/dev/null <<UNIT
${fetcher}
UNIT
new=""
while IFS= read -r project; do
  name=$(systemd-escape -p "$folder/$project")
  [ -e "$units/$name.automount" ] && continue
  mkdir -p "$plain/$project"
  state=$(printf %s "$folder/$project" | sed -E 's/[^A-Za-z0-9]+/-/g')
  [ -e ${quote(`${control}/checkouts`)}"/$state/base.json" ] || chmod 000 "$plain/$project"
  printf '[Unit]\\nStartLimitIntervalSec=0\\n[Automount]\\nWhere=%s\\n' "$folder/$project" |
    sudo -n tee "$units/$name.automount" >/dev/null
  printf '[Unit]\\nStartLimitIntervalSec=0\\nRequires=t3-project@%s.service\\nAfter=t3-project@%s.service\\n[Mount]\\nWhat=%s\\nWhere=%s\\nType=none\\nOptions=bind\\n' \\
    "$name" "$name" "$plain/$project" "$folder/$project" | sudo -n tee "$units/$name.mount" >/dev/null
  new="$new $name.automount"
done <<'PROJECTS'
${projects.map((path) => NodePath.relative(folder, path)).join("\n")}
PROJECTS
grep -qxF "$folder" ${quote(`${control}/projects`)} 2>/dev/null || echo "$folder" >> ${quote(`${control}/projects`)}
[ -z "$new" ] || { sudo -n systemctl daemon-reload; sudo -n systemctl start $new; }
`;
}
