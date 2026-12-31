// Builds and runs a tiny program that uses Blood's standard library. `blood --version` answers from
// the binary alone, so only a real compile proves the std-store beside it or in its matching toolchain
// is there too. Run with HOME and PATH already pointing at the installation.
export const BLOOD_STDLIB_SMOKE = String.raw`
smoke=$(mktemp -d)
cache=$(mktemp -d)
trap 'rm -rf "$smoke" "$cache"' EXIT
cat >"$smoke/package.blood" <<'EOF'
Package {
    name: "box_blood_smoke"
    entry: "box_blood_smoke.main"
}
EOF
cat >"$smoke/main.blood" <<'EOF'
namespace box_blood_smoke

pub fn main() -> u8 needs { std.sys.Stdio } fails { std.sys.IoError } {
    std.sys.Stdio.write_out("ok\n")?
    0u8
}
EOF
if ! (cd "$smoke" && XDG_CACHE_HOME="$cache" blood build -o "$smoke/smoke") >"$smoke/build.log" 2>&1; then
  cat "$smoke/build.log" >&2
  exit 1
fi
if [ "$("$smoke/smoke")" != "ok" ]; then
  echo "Blood standard-library smoke program did not print ok" >&2
  exit 1
fi
echo "blood-stdlib-ok"
`;
