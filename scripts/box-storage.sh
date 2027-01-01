#!/bin/bash
# Run on an idle box or in the image builder. The image saves both disks.
# Keep the tool paths identical for launchers, rsync and the login scan.
set -euo pipefail
tools="$HOME/.local/share/mise/installs"
store=/opt/t3-mise
backing=/data/home-t3/.local/share/mise/installs
mountpoint -q "$HOME"
if [ "${1:-}" = compact ]; then
  # Reflinks share identical bytes without coupling later in-place updates.
  for dir in "$HOME/.local/lib/node_modules" "$tools"; do
    if [ -d "$dir" ]; then
      probe=$(mktemp "$dir/.reflink-probe.XXXXXX")
      printf x > "$probe"
      if cp --reflink=always "$probe" "$probe.copy" 2>/dev/null; then
        rm -f -- "$probe" "$probe.copy"
        hardlink --reflink=always -X -s 16777216 "$dir"
      else
        rm -f -- "$probe" "$probe.copy"
        echo "Reflinks unavailable in $dir; leaving duplicate tools independent" >&2
      fi
    fi
  done
  df -h /data /opt
  test "$(df -B1 --output=avail /opt | tail -1)" -ge 4294967296
  exit 0
fi
mkdir -p "$tools"
if ! mountpoint -q "$tools"; then
  # The previous image has a plain directory on the workspace disk.
  test "$tools" -ef "$backing"
  test ! -L "$tools"
  test ! -e "$store"
  required=$(du -sB1 "$tools" | cut -f1)
  available=$(df -B1 --output=avail /opt | tail -1)
  if (( available < required + 4 * 1024 ** 3 )); then
    echo "Too little space on the root disk for the image tools" >&2
    exit 1
  fi
  sudo install -d -o "$(id -u)" -g "$(id -g)" "$store"
  rsync -aHX "$tools/" "$store/"
  unit=$(systemd-escape -p --suffix=mount "$tools")
  printf '[Unit]\nRequiresMountsFor=%s\n[Mount]\nWhat=%s\nWhere=%s\nType=none\nOptions=bind\n[Install]\nWantedBy=multi-user.target\n' "$HOME" "$store" "$tools" |
    sudo tee "/etc/systemd/system/$unit" >/dev/null
  sudo systemctl daemon-reload
  sudo systemctl enable --now "$unit"
fi
test "$tools" -ef "$store"
# A shared home mount also propagates the new mount into /data. A plain
# non-recursive bind of its parent exposes just the underlying image files.
view=$(mktemp -d)
sudo mount --bind "$(dirname "$tools")" "$view"
trap 'sudo umount "$view" && rmdir "$view"' EXIT
backing="$view/installs"
test ! "$tools" -ef "$backing"
if [ -z "$(find "$backing" ! -type d -print -quit)" ]; then
  exit 0
fi
# Only drop the old image copies once every file is visible at its normal path.
changes=$(rsync -aHXnic "$backing/" "$tools/")
if [ -n "$changes" ]; then
  echo "Tool copies differ, keeping the original image files" >&2
  exit 1
fi
rsync -aHXc --remove-source-files "$backing/" "$tools/"
