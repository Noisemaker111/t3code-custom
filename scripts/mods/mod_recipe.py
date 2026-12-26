"""Plan a mod in memory and validate it before publishing any fork edits."""

import difflib
import json
import os
import re
import subprocess
import tempfile
import time
from pathlib import Path

SEARCH = "apps/web/src/components/settings/settingsSearch.ts"
EN = "apps/web/src/i18n/translations/en.json"


def quote(text):
    return json.dumps(text, ensure_ascii=False)


def once(source, old, new):
    if not old or source.count(old) != 1:
        raise ValueError(f"Expected exactly one occurrence of {old!r}")
    return source.replace(old, new)


def stage(root, spec, cat, register, existing=False):
    key = spec["id"]
    if not re.fullmatch("[a-z][a-z0-9]*(-[a-z0-9]+)*", key):
        raise ValueError("Expected a kebab-case id")
    original, staged, cases = {}, {}, []

    def read(name):
        if name not in original:
            path = (root / name).resolve()
            if (
                not path.is_relative_to(root)
                or path != root / name
                or not path.is_file()
            ):
                raise ValueError(f"Invalid source path {name}")
            raw = original[name] = path.read_bytes()
            staged[name] = raw.decode("utf8").replace("\r\n", "\n")
        return staged[name]

    for i, change in enumerate(spec.get("changes", [])):
        name = change["file"]
        if (
            not re.fullmatch(r"apps/(web|server)/src/[\w./-]+\.tsx?", name)
            or ".." in name
        ):
            raise ValueError(name)
        source = read(name)
        anchor, match = change["before"], change["match"]
        if not anchor.strip() or source.index(anchor) > source.index(match):
            raise ValueError("Gate must precede the expression")
        var = (
            key.split("-")[0]
            + "".join(x.title() for x in key.split("-")[1:])
            + f"Enabled{i}"
        )
        if var in source:
            raise ValueError("Gate name collision")
        web = name.startswith("apps/web/")
        helper = "useJonLabEnabled" if web else "isJonLabEnabled"
        if not re.search(r"import\s*\{[^}]*\b" + helper + r"\b[^}]*\}", source):
            module = "~/hooks/useJonLabs" if web else "@t3tools/contracts"
            first = re.search(r"^import ", source, re.MULTILINE)
            if not first:
                raise ValueError("No import block")
            pos = first.start()
            source = (
                source[:pos]
                + f'import {{ {helper} }} from "{module}";\n'
                + source[pos:]
            )
        gate = (
            f'{helper}("{key}")' if web else f'{helper}({change["settings"]}, "{key}")'
        )
        old, new = change["from"], change["to"]
        if (
            old == new
            or not change["cases"]
            or not any(c["on"] != c["off"] for c in change["cases"])
        ):
            raise ValueError("A changed expression and behavior cases are required")
        expr = f"active ? ({new}) : ({old})"
        cases.append({"expression": expr, "examples": change["cases"]})
        indent = anchor[: len(anchor) - len(anchor.lstrip())]
        updated = once(source, anchor, f"{indent}const {var} = {gate};\n{anchor}")
        staged[name] = once(
            updated, match, once(match, old, "(" + expr.replace("active", var, 1) + ")")
        )

    if not existing and not cases:
        raise ValueError("No changes")
    title = spec["title"]
    terms = "jon labs custom fork " + spec.get("keywords", key.replace("-", " "))
    if any(c in title + terms for c in "{}\n\r"):
        raise ValueError("Use literal single-line search text")
    staged[cat] = register(
        read(cat), key, title, spec["on"], spec["off"], cases or existing
    )
    # Ahead of the first Labs row, whichever that is today.
    anchor = '  {\n    id: "jon-lab-'
    row = f"""  {{
    id: "jon-lab-{key}",
    title: msg({quote(title)}),
    to: "/settings/labs",
    scope: "environment-defaults",
    searchTerms: [msg({quote(terms)})],
  }},
"""
    if f'"jon-lab-{key}"' in read(SEARCH):
        raise ValueError("Duplicate settings row")
    if anchor not in read(SEARCH):
        raise ValueError("No Labs rows in Settings search")
    staged[SEARCH] = read(SEARCH).replace(anchor, row + anchor, 1)
    data = {
        "texts": [title, terms],
        "sources": staged,
        "catalog": staged[cat],
        "cases": cases,
        "id": key,
    }
    probe = Path(__file__).with_name("mod-probe.ts")
    result = subprocess.run(
        ["node", str(probe)],
        cwd=root,
        input=json.dumps(data).encode(),
        stdout=subprocess.PIPE,
        check=True,
    )
    report = json.loads(result.stdout)
    staged.update(report["sources"])
    catalog = json.loads(read(EN))
    additions = ""
    for k, v in report["entries"].items():
        if k in catalog and catalog[k] != v:
            raise ValueError("Message key collision")
        if k not in catalog:
            additions += f'  "{k}": {quote(v)},\n'
    if not staged[EN].startswith("{\n"):
        raise ValueError("Unexpected English catalog layout")
    staged[EN] = "{\n" + additions + staged[EN][2:]
    json.loads(staged[EN])
    output = {
        k: v.replace("\n", "\r\n" if b"\r\n" in original[k] else "\n").encode()
        for k, v in staged.items()
    }
    return original, output, report["assertions"]


def publish(root, before, after):
    changed = []

    def write(name, expected, content):
        path = root / name
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
            tmp = Path(f.name)
            f.write(content)
        try:
            if path.read_bytes() != expected:
                raise ValueError(f"Concurrent edit in {name}")
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)

    try:
        for name, content in after.items():
            if content != before[name]:
                write(name, before[name], content)
                changed.append(name)
    except BaseException:
        for name in reversed(changed):
            write(name, after[name], before[name])
        raise


def run(mod, spec, action, existing=False):
    started = time.perf_counter()
    before, after, count = stage(mod.FORK, spec, mod.CAT, mod.register, existing)
    if action == "plan":
        for name, content in after.items():
            print(
                "".join(
                    difflib.unified_diff(
                        before[name].decode().splitlines(True),
                        content.decode().splitlines(True),
                        name,
                        name,
                    )
                ),
                end="",
            )
    elif action != "probe":
        publish(mod.FORK, before, after)
    elapsed = round((time.perf_counter() - started) * 1000)
    print(
        f"{action} {len(after)} files, {count} behavior checks, {elapsed} ms",
        flush=True,
    )
    return elapsed
