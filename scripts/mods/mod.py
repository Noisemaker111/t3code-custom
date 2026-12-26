"""Local T3 mod discovery, registration and focused verification."""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
FORK = Path(os.environ.get("T3_DIR") or Path(__file__).resolve().parents[2]).resolve()
CAT = "packages/contracts/src/jonLabs.ts"
GATE = r'(?:useJonLabEnabled\(|isJonLabEnabled\([^;]*?,\s*|<JonLabPageGate\s+featureId=)["\x27]([a-z0-9-]+)["\x27]'


def git(*args, empty=False):
    p = subprocess.run(
        ["git", *args], cwd=FORK, stdout=subprocess.PIPE, check=False
    )
    if p.returncode and not (empty and p.returncode == 1):
        p.check_returncode()
    return p.stdout.decode("utf8", "replace")


def catalog(source):
    literals = source.split("Schema.Literals([", 1)[1].split("])", 1)[0]
    ids = re.findall(r'"([a-z0-9-]+)"', literals)
    entries = re.findall(r'\bid: "([^"]+)"', source)
    if not ids or sorted(ids) != sorted(entries) or len(set(ids)) != len(ids):
        raise ValueError("Catalog and schema disagree or contain duplicates")
    return ids


def gates(ids):
    paths = git(
        "grep",
        "--untracked",
        "-lE",
        "-e",
        "|".join(ids),
        "--",
        "apps/*/src/*.ts",
        "apps/*/src/*.tsx",
        ":(exclude)*.test.*",
        empty=True,
    )
    found = {key: [] for key in ids}
    for path in paths.splitlines():
        source = (FORK / path).read_text(encoding="utf8")
        for match in re.finditer(GATE, source):
            key = match[1]
            prefix = source[source.rfind("\n", 0, match.start()) + 1 : match.start()]
            if key in found and not prefix.lstrip().startswith(("//", "/*", "*")):
                line = source.count("\n", 0, match.start()) + 1
                found[key].append(f"{path}:{line}")
    return found


def register(source, key, title, on, off, locations):
    if (
        key in catalog(source)
        or not locations
        or not all(x.strip() for x in (title, on, off))
    ):
        raise ValueError("Need a new id, a matching gate and nonempty descriptions")
    fields = {
        "id": key,
        "title": title,
        "description": on,
        "offDescription": off,
        "defaultEnabled": False,
    }
    block = "".join(
        f"    {k}: {json.dumps(v, ensure_ascii=False)},\n" for k, v in fields.items()
    )
    result = source.replace("\n]);", f'\n  "{key}",\n]);', 1)
    result = result.replace("\n];", "\n  {\n" + block + "  },\n];", 1)
    if key not in catalog(result):
        raise ValueError("Unexpected catalog layout")
    return result


def verify(keys):
    paths = sorted(
        set(
            git(
                "diff", "--name-only", "--diff-filter=ACMR", "HEAD", "--", "apps", "packages"
            ).splitlines()
            + git(
                "ls-files", "--others", "--exclude-standard", "--", "apps", "packages"
            ).splitlines()
        )
    )
    paths = [p for p in paths if p.endswith((".ts", ".tsx"))]
    if keys:
        if not set(keys) <= set(catalog((FORK / CAT).read_text(encoding="utf8"))):
            raise ValueError("Unknown lab id")
        gated = [loc.rsplit(":", 1)[0] for group in gates(keys).values() for loc in group]
        paths = sorted(set(paths + gated))
    if not paths:
        raise ValueError("No uncommitted TypeScript changes")
    subprocess.run(["bun", "run", "vp", "run", "check", *paths], cwd=FORK, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "action",
        choices=[
            "map",
            "find",
            "plan",
            "probe",
            "make",
            "finish",
            "register",
            "verify",
        ],
    )
    parser.add_argument("args", nargs="*")
    args = parser.parse_args()
    if args.action in ("plan", "probe", "make"):
        import mod_recipe

        if len(args.args) != 1:
            parser.error("Expected one trusted mod JSON path")
        mod_recipe.run(
            sys.modules[__name__],
            json.loads(Path(args.args[0]).read_bytes()),
            args.action,
        )
        return
    if args.action == "verify":
        return verify(args.args)
    if args.action == "find":
        term = " ".join(args.args).casefold()
        records = git(
            "log", "upstream/main..HEAD", "--format=%x1e%s", "--name-only"
        ).split("\x1e")
        matches = [r.strip() for r in records if r.strip() and term in r.casefold()]
        if not matches:
            raise ValueError("No matching commits")
        print("\n\n".join(matches))
        return
    path = FORK / CAT
    raw = path.read_bytes()
    source = raw.decode().replace("\r\n", "\n")
    ids = catalog(source)
    if args.action in ("finish", "register"):
        if len(args.args) != 4 or not re.fullmatch(
            "[a-z][a-z0-9]*(-[a-z0-9]+)*", args.args[0]
        ):
            parser.error('register kebab-id "Title" "When on" "When off"')
        key = args.args[0]
        import mod_recipe

        if not gates([key])[key]:
            raise ValueError("No literal gate found")
        spec = dict(zip(("id", "title", "on", "off"), args.args))
        mod_recipe.run(sys.modules[__name__], spec, "register", existing=True)
        if args.action == "finish":
            verify([key])
        return
    found = gates(ids)
    for key, locations in found.items():
        print(key, *locations, sep="\n  ")
    if not all(found.values()):
        raise ValueError("Missing literal gate or unsupported gate syntax")


if __name__ == "__main__":
    main()
