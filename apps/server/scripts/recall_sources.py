"""
The two recall sources beside `memo`, used by background-model-server.py:

  - history: earlier messages in T3's own database, found with its full-text index. This thread's
    messages that left the context, and every other indexed thread.
  - tools: what the owner's repos can already do, read from disk on demand (tools/, READMEs, git
    commits, ~/.local/bin). Nothing here is a hand-kept list.

Both are read-only. Each candidate is scored as features; recall_config.json holds the logistic
weights and threshold per source, so a weak match stays out.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import subprocess
import threading
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

Embed = Callable[[list[str], str], np.ndarray]
Rerank = Callable[[str, list[str]], np.ndarray]

# Logistic weights over (cosine, lexical, reranker logit, bias) and the score a candidate must reach.
# Fitted on half of a set of real references to past work and tools against code-chore negatives.
DEFAULT_SOURCE_FUSION: dict[str, dict[str, float]] = {
    "history": {"w_sim": 0.0, "w_lex": -0.6574, "w_rr": 0.4699, "bias": 0.9885, "threshold": 0.8135},
    "tools": {"w_sim": 1.688, "w_lex": 3.9402, "w_rr": 0.0, "bias": -4.4363, "threshold": 0.25},
}

_STOPWORDS = frozenset(
    """the and for that this with from you your are was were will would could should have has had
    not but all any can did does doing done how what why when where which who whom its it's into out
    our ours their them they his her she him about after again against already also because been
    before being below between both down during each few further here just more most other over same
    some such than then there these those through too under until very way we're we've ever get got
    make made need needs want take took tell told say said let lets one two now new use used using
    please thing things right still even much many may might must shall off own per yes sure okay
    didn't don't doesn't isn't wasn't can't won't we our i'm i've me my mine""".split()
)
_WORD = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.'-]*[A-Za-z0-9]|[A-Za-z0-9]")


# How someone points at work or a decision from before. History is searched only then: without it, a
# plain code chore matches old chatter about code.
_REFERS_BACK = re.compile(
    r"\b(did|didn'?t|have|haven'?t|had) (we|you|i)\b|\bwe(?:'ve)? (already|just|also|ever|did|built|made|trained|fixed|"
    r"decided|talked|discussed|said|agreed|landed|shipped|added|removed|wrote|rewrote|had|have)\b|\bwhat (did|was|happened|were)\b|"
    r"\bwhere did\b|\bhow far did\b|\byou (said|told|mentioned|did|built|made)\b|\b(remember|last time|earlier|yesterday|"
    r"last (night|week)|previously|before that|like before|same as before|already (built|did|done|have|fixed|made|exists?))\b|"
    r"\b(the|that) [\w-]+( [\w-]+)? (thing|we|you)\b",
    re.I,
)


def refers_back(task: str) -> bool:
    return _REFERS_BACK.search(task.replace("\u2019", "'")) is not None


def words(text: str) -> list[str]:
    seen: dict[str, None] = {}
    for raw in _WORD.findall(text):
        word = raw.lower()
        if len(word) >= 3 and word not in _STOPWORDS:
            seen.setdefault(word, None)
    return list(seen)


def _logistic(fusion: dict[str, float], sim: float, lex: float, rr: float) -> float:
    z = fusion["w_sim"] * sim + fusion["w_lex"] * lex + fusion["w_rr"] * rr + fusion["bias"]
    return 1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, z))))


class HistorySource:
    """Search over T3's own message index; the database is only ever opened read-only."""

    # Without a compaction on record, this many of a thread's newest messages count as still in context.
    CONTEXT_MESSAGES = 30
    TERMS = 7
    CANDIDATES = 60
    SCORED = 8
    RERANKED = 4

    def __init__(self, rerank: Rerank):
        self.rerank = rerank
        self._local = threading.local()
        self._df: dict[tuple[str, str], tuple[int, int]] = {}

    def _db(self, path: str) -> sqlite3.Connection:
        cache = getattr(self._local, "cache", None)
        if cache is None:
            cache = self._local.cache = {}
        if path not in cache:
            uri = Path(path).resolve().as_uri() + "?mode=ro"
            cache[path] = sqlite3.connect(uri, uri=True, timeout=0.05)
        return cache[path]

    def _rarity(self, db: sqlite3.Connection, path: str, term: str, total: int) -> float:
        """0 for a word every message has, 1 for one that names something."""
        cached = self._df.get((path, term))
        if cached is None or total - cached[1] > 500:
            count = db.execute(
                "SELECT count(*) FROM (SELECT rowid FROM orchestration_v2_message_search "
                "WHERE orchestration_v2_message_search MATCH ? LIMIT 2000)",
                (f'"{term}"',),
            ).fetchone()[0]
            cached = self._df[(path, term)] = (count, total)
        if cached[0] == 0:
            return 0.0
        return max(0.0, math.log(2000 / cached[0]) / math.log(2000))

    def context_start(self, db: sqlite3.Connection, thread_id: str) -> tuple[int, str]:
        """(compactions so far, time from which this thread's messages are still in context)."""
        rows = db.execute(
            "SELECT updated_at FROM orchestration_v2_projection_turn_items "
            "WHERE thread_id = ? AND type = 'compaction' AND status = 'completed' ORDER BY updated_at",
            (thread_id,),
        ).fetchall()
        if rows:
            return len(rows), rows[-1][0]
        row = db.execute(
            "SELECT created_at FROM orchestration_v2_projection_messages WHERE thread_id = ? "
            "ORDER BY created_at DESC LIMIT 1 OFFSET ?",
            (thread_id, self.CONTEXT_MESSAGES),
        ).fetchone()
        return 0, row[0] if row else ""

    def candidates(self, path: str, thread_id: str, task: str) -> tuple[int, list[dict[str, Any]]]:
        db = self._db(path)
        if not refers_back(task):
            return self.context_start(db, thread_id)[0], []
        total = db.execute("SELECT max(rowid) FROM orchestration_v2_projection_messages").fetchone()[0] or 0
        epoch, context_from = self.context_start(db, thread_id)
        # The trigram index cannot match words under three characters, which words() drops.
        rarity = {w: self._rarity(db, path, w, total) for w in words(task[:800])[:24]}
        terms = sorted((w for w in rarity if rarity[w] > 0), key=lambda w: -rarity[w])[: self.TERMS]
        if not terms:
            return epoch, []
        match = " OR ".join(f'"{t}"' for t in terms)
        ids = [
            r[0]
            for r in db.execute(
                "SELECT rowid FROM orchestration_v2_message_search "
                "WHERE orchestration_v2_message_search MATCH ? ORDER BY rank LIMIT ?",
                (match, self.CANDIDATES),
            )
        ]
        if not ids:
            return epoch, []
        rows = db.execute(
            "SELECT m.rowid, m.thread_id, m.role, m.created_at, "
            "substr(coalesce(m.search_text, json_extract(m.payload_json, '$.text')), 1, 6000), t.title "
            "FROM orchestration_v2_projection_messages m "
            "JOIN orchestration_v2_projection_threads t USING (thread_id) "
            f"WHERE m.rowid IN ({','.join('?' * len(ids))})",
            ids,
        ).fetchall()
        weight = sum(rarity[t] for t in terms) or 1.0
        asked = " ".join(task.lower().split())
        found: list[dict[str, Any]] = []
        for rowid, owner, role, created, text, title in rows:
            if not text or (owner == thread_id and (context_from == "" or created >= context_from)):
                continue
            flat = " ".join(text.split())
            lowered = flat.lower()
            # The task itself, or a copy of it forwarded to another thread, is not history.
            if asked and (asked[:160] in lowered or (len(lowered) > 40 and lowered in asked)):
                continue
            hits = [t for t in terms if t in lowered]
            if not hits:
                continue
            passage = _densest_window(flat, lowered, hits, rarity, 280)
            shown = f"{title} {passage}".lower()
            found.append(
                {
                    "rowid": rowid,
                    "threadId": owner,
                    "title": title,
                    "role": role,
                    "date": created[:10],
                    "text": passage,
                    # How much of what is distinctive in the task this one passage holds.
                    "lex": sum(rarity[t] for t in hits if t in shown) / weight * min(2.0, weight) / 2.0,
                }
            )
        order = {rowid: place for place, rowid in enumerate(ids)}
        found.sort(key=lambda c: (-c["lex"], order[c["rowid"]]))
        per_thread: dict[str, int] = {}
        kept = []
        for c in found:
            per_thread[c["threadId"]] = per_thread.get(c["threadId"], 0) + 1
            if per_thread[c["threadId"]] <= 2:
                kept.append(c)
            if len(kept) == self.SCORED:
                break
        return epoch, kept

    def score(self, task: str, found: list[dict[str, Any]]) -> None:
        # Only what the cross-encoder reads can be shown. Its cost grows with every token.
        found.sort(key=lambda c: -c["lex"])
        del found[self.RERANKED :]
        logits = self.rerank(task[:240], [c["text"] for c in found])
        for c, logit in zip(found, logits):
            c["sim"], c["rr"] = 0.0, float(logit)


def _densest_window(flat: str, lowered: str, hits: list[str], rarity: dict[str, float], size: int) -> str:
    if len(flat) <= size:
        return flat
    spots = []
    for term in hits:
        start = 0
        for _ in range(6):
            at = lowered.find(term, start)
            if at < 0:
                break
            spots.append(at)
            start = at + len(term)
    best_start, best_score = 0, -1.0
    for spot in spots:
        start = max(0, min(spot - size // 4, len(flat) - size))
        window = lowered[start : start + size]
        score = sum(rarity[t] for t in hits if t in window)
        if score > best_score:
            best_start, best_score = start, score
    start, end = best_start, best_start + size
    return ("…" if start else "") + flat[start:end] + ("…" if end < len(flat) else "")


_CODE_SUFFIXES = {".ts", ".mjs", ".js", ".py", ".sh", ".ps1"}
_SKIPPED_NAME = re.compile(r"\.(test|tear|fixture|perf|live\.test)\.|\.d\.[mc]?ts$|^_|^index\.")
_DULL_COMMIT = re.compile(r"^(style|chore|merge|revert|wip|fixup!|squash!|bump|release)\b|auto-format", re.I)


def _header_comment(path: Path) -> str:
    """The first comment block of a script, which is where these tools say what they do."""
    try:
        with path.open(encoding="utf-8", errors="ignore") as handle:
            head = handle.read(2500)
    except OSError:
        return ""
    lines: list[str] = []
    for line in head.splitlines():
        text = line.strip()
        if text.startswith("#!") or (not lines and text in ("", '"use strict";', "@echo off")):
            continue
        if not text.startswith(("//", "/*", "*", "#", '"""')):
            break
        text = text.strip('/*#" ').strip()
        if text:
            lines.append(text)
        if sum(len(x) for x in lines) > 260:
            break
    return " ".join(lines)[:300]


def _readme_items(root: Path, name: str) -> list[tuple[str, str]]:
    try:
        text = (root / "README.md").read_text(encoding="utf-8", errors="ignore")[:20_000]
    except OSError:
        return []
    items: list[tuple[str, str]] = []
    heading, body, fenced = "", [], False
    for line in text.splitlines() + ["## "]:
        if line.startswith("```"):
            fenced = not fenced
            continue
        if fenced:
            continue
        if line.startswith("#"):
            said = " ".join(body).strip()
            if said:
                items.append((f"{name} README: {heading or name}", said[:300]))
            heading, body = line.lstrip("# ").strip(), []
        elif line.strip() and not line.startswith(("![", "<", "|")) and len(" ".join(body)) < 300:
            body.append(line.strip("-*> ").strip())
    return items[:16]


class ToolSource:
    """What the projects on disk can already do. Re-read only for folders that changed."""

    COMMITS_PER_REPO = 120
    # A look costs a stat of every tool file, which a search should not have to share the CPU with each time.
    RESCAN_SECONDS = 30.0
    SCORED = 6

    def __init__(self, embed: Embed, cache_dir: Path | None, home: Path | None = None):
        self.embed = embed
        self.home = home or Path.home()
        self.cache_path = cache_dir / "tool_vectors.npz" if cache_dir else None
        self._lock = threading.Lock()
        self._vectors: dict[str, np.ndarray] = {}
        self._parts: dict[str, tuple[Any, list[dict[str, str]]]] = {}
        self._signature: tuple[Any, ...] = ()
        # Swapped as one, so a search never pairs items with another index's vectors.
        self._index: tuple[list[dict[str, str]], np.ndarray | None] = ([], None)
        self._refreshing = threading.Event()
        self._looked = -math.inf
        if self.cache_path and self.cache_path.exists():
            try:
                stored = np.load(str(self.cache_path))
                self._vectors = dict(zip(stored["keys"].tolist(), stored["vectors"]))
            except (OSError, ValueError, KeyError) as error:
                print(f"[recall] tool vector cache reset: {error}", flush=True)

    @staticmethod
    def _mtime(path: Path) -> int:
        try:
            return path.stat().st_mtime_ns
        except OSError:
            return 0

    def _scan_scripts(self, directory: Path, project: str) -> list[dict[str, str]]:
        items = []
        for entry in sorted(directory.iterdir()):
            if entry.is_dir():
                readme = entry / "README.md"
                if readme.exists():
                    said = " ".join(t for _, t in _readme_items(entry, entry.name)[:2])
                    items.append({"name": entry.name, "path": str(entry), "text": said[:300]})
            elif entry.suffix in _CODE_SUFFIXES and not _SKIPPED_NAME.search(entry.name):
                said = _header_comment(entry)
                if said:
                    items.append({"name": entry.stem, "path": str(entry), "text": said})
        return items

    def _scan_commits(self, root: Path, project: str) -> list[dict[str, str]]:
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            log = subprocess.run(
                ["git", "-C", str(root), "log", f"-{self.COMMITS_PER_REPO * 2}", "--no-merges",
                 "--date=short", "--pretty=%h%x09%ad%x09%s"],
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=20, creationflags=flags, check=True,
            ).stdout
        except (OSError, subprocess.SubprocessError):
            return []
        items = []
        for line in log.splitlines():
            sha, date, subject = (line.split("\t", 2) + ["", ""])[:3]
            if len(subject) < 20 or _DULL_COMMIT.search(subject):
                continue
            items.append({"name": "", "path": f"{project} commit {sha} ({date})", "text": subject[:240]})
            if len(items) == self.COMMITS_PER_REPO:
                break
        return items

    def _sources(self, roots: list[tuple[str, str]]) -> list[tuple[str, Any, Callable[[], list[dict[str, str]]]]]:
        """(key, change stamp, read) for everything that is indexed."""
        sources: list[tuple[str, Any, Callable[[], list[dict[str, str]]]]] = []
        for project, raw in roots:
            root = Path(raw)
            # A home folder or a scratch folder is not a repo with capabilities.
            if root == self.home or not root.is_dir():
                continue
            tools = root / "tools"
            if tools.is_dir():
                stamp = (self._mtime(tools), max((self._mtime(p) for p in tools.iterdir()), default=0))
                sources.append((f"tools:{root}", stamp, lambda t=tools, p=project: self._scan_scripts(t, p)))
            readme = root / "README.md"
            if readme.exists():
                sources.append(
                    (f"readme:{root}", self._mtime(readme), lambda r=root, p=project: [
                        {"name": "", "path": str(r / "README.md"), "text": f"{title}. {said}"[:340]}
                        for title, said in _readme_items(r, p)
                    ])
                )
            if (root / ".git").is_dir():
                # The reflog moves on every commit, pull and checkout.
                stamp = self._mtime(root / ".git" / "logs" / "HEAD")
                sources.append((f"git:{root}", stamp, lambda r=root, p=project: self._scan_commits(r, p)))
        bin_dir = self.home / ".local" / "bin"
        if bin_dir.is_dir():
            sources.append((f"bin:{bin_dir}", self._mtime(bin_dir), lambda: self._scan_bin(bin_dir)))
        return sources

    def _scan_bin(self, directory: Path) -> list[dict[str, str]]:
        """Installed commands. One with no text of its own is found only by its name."""
        items: dict[str, dict[str, str]] = {}
        for entry in sorted(directory.iterdir()):
            if ".old" in entry.name or ".bak" in entry.name or ".prev" in entry.name or not entry.is_file():
                continue
            name = entry.name.split(".")[0]
            said = _header_comment(entry) if entry.suffix not in (".exe", ".cmd") else ""
            items.setdefault(name, {"name": name, "path": str(entry), "text": said})
        return list(items.values())

    def refresh(self, roots: list[tuple[str, str]]) -> None:
        with self._lock:
            sources = self._sources(roots)
            signature = tuple((key, stamp) for key, stamp, _ in sources)
            if signature == self._signature:
                return
            for key, stamp, read in sources:
                if self._parts.get(key, (None,))[0] != stamp:
                    self._parts[key] = (stamp, read())
            items: list[dict[str, str]] = []
            named: dict[str, dict[str, str]] = {}
            for key, _, _ in sources:
                for item in self._parts[key][1]:
                    # An installed command and its source are one capability.
                    if item["name"]:
                        known = named.get(item["name"].lower())
                        if known is not None:
                            continue
                        named[item["name"].lower()] = item
                    items.append(item)
            keys = [
                hashlib.sha256(f"{i['name']}: {i['text']}".encode()).hexdigest()[:24] for i in items
            ]
            missing = [n for n, key in enumerate(keys) if key not in self._vectors]
            for start in range(0, len(missing), 32):
                batch = missing[start : start + 32]
                texts = [f"{items[n]['name']}: {items[n]['text']}" for n in batch]
                for n, vector in zip(batch, self.embed(texts, "passage")):
                    self._vectors[keys[n]] = vector
                # A first build takes a while; a server stopped part way keeps what it has done.
                if start % 320 == 288:
                    self._save()
            self._index = (items, np.stack([self._vectors[k] for k in keys]) if keys else None)
            self._signature = signature
            if missing:
                self._save(keep=set(keys))

    def _save(self, keep: set[str] | None = None) -> None:
        if not self.cache_path:
            return
        keys = sorted(keep or self._vectors)
        temporary = self.cache_path.with_suffix(".tmp.npz")
        np.savez(str(temporary), keys=np.array(keys), vectors=np.stack([self._vectors[k] for k in keys]))
        os.replace(temporary, self.cache_path)

    def refresh_soon(self, database: str) -> None:
        """Brings the index up to date off the request path; a search uses what is already there."""
        if self._refreshing.is_set() or time.monotonic() - self._looked < self.RESCAN_SECONDS:
            return
        self._looked = time.monotonic()
        self._refreshing.set()

        def run() -> None:
            try:
                self.refresh(project_roots(database))
            except (OSError, sqlite3.Error) as error:
                print(f"[recall] tool index not refreshed: {error}", flush=True)
            finally:
                self._refreshing.clear()

        threading.Thread(target=run, daemon=True).start()

    @property
    def size(self) -> int:
        return len(self._index[0])

    def candidates(self, task: str, query_vec: np.ndarray) -> list[dict[str, Any]]:
        items, matrix = self._index
        if matrix is None:
            return []
        lowered = task.lower()
        sims = matrix @ query_vec
        asked = set(words(task))
        picked: dict[int, float] = {}
        for index in np.argsort(-sims)[: self.SCORED * 3]:
            item = items[int(index)]
            if not item["text"]:
                continue
            shared = asked & set(words(f"{item['name']} {item['text']}"))
            picked[int(index)] = min(1.0, len(shared) / max(3.0, len(asked) * 0.6))
        named = set()
        for index, item in enumerate(items):
            name = item["name"].lower()
            # A name the task spells out. Short or single everyday words are too weak to count.
            if (
                len(name) >= 5
                and "-" in name
                and name in lowered
                and re.search(rf"(?<![\w-]){re.escape(name)}(?![\w])", lowered)
            ):
                named.add(index)
                picked.setdefault(index, 1.0)
        order = sorted(picked, key=lambda i: (i not in named, -(float(sims[i]) + picked[i])))[: self.SCORED]
        return [
            {**items[i], "sim": float(sims[i]), "lex": 1.0 if i in named else picked[i], "rr": 0.0, "named": i in named}
            for i in order
        ]


def select(found: list[dict[str, Any]], fusion: dict[str, float], limit: int) -> list[dict[str, Any]]:
    for c in found:
        c["score"] = 1.0 if c.get("named") else _logistic(fusion, c["sim"], c["lex"], c["rr"])
    ranked = sorted(found, key=lambda c: -c["score"])
    return [c for c in ranked if c["score"] >= fusion["threshold"]][:limit]


def project_roots(database: str) -> list[tuple[str, str]]:
    uri = Path(database).resolve().as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=0.05)
    try:
        return db.execute(
            "SELECT title, workspace_root FROM projection_projects "
            "WHERE deleted_at IS NULL AND archived_at IS NULL"
        ).fetchall()
    finally:
        db.close()


def source_fusion(config: dict[str, Any]) -> dict[str, dict[str, float]]:
    stored = config.get("sources") or {}
    return {name: {**default, **stored.get(name, {})} for name, default in DEFAULT_SOURCE_FUSION.items()}


class Sources:
    """Both sources behind one search, for a server that knows where T3's database is."""

    def __init__(self, database: str, embed: Embed, rerank: Rerank, model_dir: Path, config: dict[str, Any]):
        self.database = database
        self.embed = embed
        self.history = HistorySource(rerank)
        self.tools = ToolSource(embed, model_dir)
        self.fusion = source_fusion(config)
        self.tools.refresh_soon(database)

    def search(self, query_vec: np.ndarray, task: str, thread_id: str, limit: int = 3) -> dict[str, Any]:
        tools = select(self.tools.candidates(task, query_vec), self.fusion["tools"], limit)
        self.tools.refresh_soon(self.database)
        history: list[dict[str, Any]] = []
        try:
            _, found = self.history.candidates(self.database, thread_id, task)
            if found:
                self.history.score(task, found)
                history = select(found, self.fusion["history"], limit)
        except sqlite3.Error as error:
            print(f"[recall] history not searched: {error}", flush=True)
        return {
            "history": [
                {
                    "key": f"history:{c['rowid']}",
                    "threadId": c["threadId"],
                    "title": c["title"],
                    "role": c["role"],
                    "date": c["date"],
                    "text": c["text"],
                }
                for c in history
            ],
            "tools": [
                {"key": f"tool:{c['path']}:{c['text'][:40]}", "name": c["name"], "path": c["path"], "text": c["text"]}
                for c in tools
            ],
        }
