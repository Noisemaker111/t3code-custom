#!/usr/bin/env python3
"""
Local native-precision background model server for T3 Code (default 127.0.0.1:8088).

Serves:
  - GET  /health
  - POST /v1/memory/recall      (cached FP32 bi-encoder + FP32 cross-encoder reranker over `memo` notes and,
                                 given --database, earlier thread messages and what the repos can do)
  - POST /v1/thread/review      (Stage 2A FP32 ModernBERT gatekeeper ~50ms + Stage 2B F16 LFM2.5-350M ~1.5-3s only on signal)
  - POST /v1/chat/completions   (OpenAI-compatible proxy to internal native-F16 llama-server)

Standing rulings enforced:
  - ZERO quantization anywhere (native FP32 ONNX + native F16 GGUF only).
  - Runs cleanly on CPU with bounded threads so it never starves interactive apps or games.
  - Zero cloud calls, zero API keys, zero paid quota.
"""
from __future__ import annotations

import argparse
import atexit
import hashlib
import json
import math
import os
import re
import signal
import subprocess
import sys
import threading
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# The vector sums here are tiny; a BLAS pool only spins against the model threads.
os.environ.setdefault("OPENBLAS_NUM_THREADS", "1")

import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

import recall_sources

DEFAULT_MODEL_DIR = Path.home() / ".local" / "share" / "t3-background-model"
REVIEW_PROMPT_PREFIX = (
    "Extract reusable engineering lessons from this finished coding thread as strict JSON "
    "with keys memories, papercuts, staleDocs, issues. Use [] whenever nothing genuinely applies.\n\n"
)

REVIEW_JSON_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["memories", "papercuts", "staleDocs", "issues"],
    "properties": {
        "memories": {
            "type": "array",
            "maxItems": 3,
            "items": {"type": "string", "maxLength": 250},
        },
        "papercuts": {
            "type": "array",
            "maxItems": 3,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "where", "problem", "fix"],
                "properties": {
                    "title": {"type": "string", "maxLength": 80},
                    "where": {"type": "string", "maxLength": 120},
                    "problem": {"type": "string", "maxLength": 300},
                    "fix": {"type": "string", "maxLength": 400},
                },
            },
        },
        "staleDocs": {
            "type": "array",
            "maxItems": 3,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "where", "problem", "fix"],
                "properties": {
                    "title": {"type": "string", "maxLength": 80},
                    "where": {"type": "string", "maxLength": 120},
                    "problem": {"type": "string", "maxLength": 300},
                    "fix": {"type": "string", "maxLength": 400},
                },
            },
        },
        "issues": {
            "type": "array",
            "maxItems": 3,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["title", "where", "problem", "fix"],
                "properties": {
                    "title": {"type": "string", "maxLength": 80},
                    "where": {"type": "string", "maxLength": 120},
                    "problem": {"type": "string", "maxLength": 300},
                    "fix": {"type": "string", "maxLength": 400},
                },
            },
        },
    },
}


def _make_ort_session(onnx_path: Path, threads: int) -> ort.InferenceSession:
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = threads
    opts.inter_op_num_threads = 1
    # Two searches run side by side; idle workers that spin would take the other one's cores.
    opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    return ort.InferenceSession(str(onnx_path), opts, providers=["CPUExecutionProvider"])


def _load_tokenizer(model_dir: Path, max_len: int) -> Tokenizer:
    tok = Tokenizer.from_file(str(model_dir / "tokenizer.json"))
    pad_id = 0
    pad_token = "[PAD]"
    cfg_path = model_dir / "tokenizer_config.json"
    if cfg_path.exists():
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        pt = cfg.get("pad_token")
        if isinstance(pt, dict):
            pt = pt.get("content")
        if isinstance(pt, str) and pt:
            pad_token = pt
            pid = tok.token_to_id(pt)
            if pid is not None:
                pad_id = pid
    tok.enable_padding(pad_id=pad_id, pad_token=pad_token)
    tok.enable_truncation(max_length=max_len)
    return tok


class RecallEngine:
    """Native-FP32 Bi-Encoder (with disk-cached memory embeddings) + Cross-Encoder Reranker."""

    def __init__(self, model_dir: Path, threads: int):
        cfg_path = model_dir / "recall_config.json"
        self.cfg = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.exists() else {}
        self.q_prefix: str = self.cfg.get("query_prefix", "query: ")
        self.d_prefix: str = self.cfg.get("passage_prefix", "passage: ")
        self.temperature: float = float(self.cfg.get("temperature", 1.0))
        self.fusion: dict[str, float] | None = self.cfg.get("fusion")
        self.use_reranker: bool = bool(self.cfg.get("use_reranker", True)) and (model_dir / "reranker" / "model.onnx").exists()
        self.threshold: float = float(self.cfg.get("threshold", 0.5))
        self.top_k: int = int(self.cfg.get("top_k_candidates", 12))
        self.max_recalled: int = int(self.cfg.get("max_recalled", 5))
        rr_part = f"+{self.cfg.get('reranker', 'reranker')}" if self.use_reranker else ""
        self.model_label = f"{self.cfg.get('bi_encoder', 'bi-encoder')}{rr_part}-fp32"

        bi_dir = model_dir / "bi_encoder"
        rr_dir = model_dir / "reranker"
        self.bi_tok = _load_tokenizer(bi_dir, max_len=256)
        self.bi_sess = _make_ort_session(bi_dir / "model.onnx", threads)
        self.bi_inputs = {i.name for i in self.bi_sess.get_inputs()}

        if self.use_reranker:
            self.rr_tok = _load_tokenizer(rr_dir, max_len=192)
            self.rr_sess = _make_ort_session(rr_dir / "model.onnx", threads)
            self.rr_inputs = {i.name for i in self.rr_sess.get_inputs()}
        else:
            self.rr_tok = None
            self.rr_sess = None
            self.rr_inputs = set()

        self.cache_path = model_dir / "embeddings_cache.npz"
        self.cache_meta_path = model_dir / "embeddings_cache.json"
        self._lock = threading.Lock()
        self._cache: dict[str, np.ndarray] = {}
        self._last_sig: tuple[tuple[int, int], ...] | None = None
        self._last_mat: np.ndarray | None = None
        self._load_cache()

    def _load_cache(self) -> None:
        if self.cache_path.exists() and self.cache_meta_path.exists():
            try:
                keys = json.loads(self.cache_meta_path.read_text(encoding="utf-8"))
                npz = np.load(str(self.cache_path))
                mat = npz["vectors"]
                if len(keys) == len(mat):
                    for k, v in zip(keys, mat):
                        self._cache[k] = v.astype(np.float32, copy=False)
            except Exception as exc:
                print(f"[recall] embedding cache reset: {exc}", file=sys.stderr, flush=True)

    def _save_cache(self) -> None:
        if not self._cache:
            return
        keys = list(self._cache.keys())
        mat = np.stack([self._cache[k] for k in keys], axis=0).astype(np.float32)
        tmp_meta = self.cache_meta_path.with_suffix(".json.tmp")
        tmp_npz = self.cache_path.with_suffix(".tmp.npz")
        tmp_meta.write_text(json.dumps(keys), encoding="utf-8")
        np.savez(str(tmp_npz), vectors=mat)
        os.replace(tmp_npz, self.cache_path)
        os.replace(tmp_meta, self.cache_meta_path)

    def _embed_batch(self, texts: list[str], prefix: str) -> np.ndarray:
        encs = self.bi_tok.encode_batch([prefix + t for t in texts])
        ids = np.array([e.ids for e in encs], dtype=np.int64)
        mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
        feeds: dict[str, Any] = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self.bi_inputs:
            feeds["token_type_ids"] = np.zeros_like(ids)
        out = self.bi_sess.run(None, feeds)[0].astype(np.float32)
        norms = np.linalg.norm(out, axis=-1, keepdims=True)
        return out / np.maximum(norms, 1e-9)

    def embed(self, texts: list[str], kind: str) -> np.ndarray:
        return self._embed_batch(texts, self.q_prefix if kind == "query" else self.d_prefix)

    def rerank(self, query: str, passages: list[str]) -> np.ndarray:
        """Cross-encoder logit per passage; all zero when no reranker is installed."""
        if not passages or not self.use_reranker or self.rr_tok is None or self.rr_sess is None:
            return np.zeros(len(passages), dtype=np.float64)
        encs = self.rr_tok.encode_batch([(query, p) for p in passages])
        ids = np.array([e.ids for e in encs], dtype=np.int64)
        mask = np.array([e.attention_mask for e in encs], dtype=np.int64)
        feeds: dict[str, Any] = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self.rr_inputs:
            feeds["token_type_ids"] = np.array([e.type_ids for e in encs], dtype=np.int64)
        return self.rr_sess.run(None, feeds)[0].reshape(-1).astype(np.float64)

    def _get_entry_vectors(self, entries: list[dict[str, Any]]) -> np.ndarray:
        sig = tuple((int(e["id"]), len(e["text"])) for e in entries)
        if sig == self._last_sig and self._last_mat is not None:
            return self._last_mat
        hashes = [hashlib.sha256(f"{self.d_prefix}{e['text']}".encode("utf-8")).hexdigest()[:24] for e in entries]
        missing_idx = [i for i, h in enumerate(hashes) if h not in self._cache]
        if missing_idx:
            missing_texts = [entries[i]["text"] for i in missing_idx]
            new_vecs = []
            for start in range(0, len(missing_texts), 32):
                new_vecs.append(self._embed_batch(missing_texts[start : start + 32], self.d_prefix))
            stacked = np.concatenate(new_vecs, axis=0)
            for idx, vec in zip(missing_idx, stacked):
                self._cache[hashes[idx]] = vec
            self._save_cache()
        mat = np.stack([self._cache[h] for h in hashes], axis=0)
        self._last_sig = sig
        self._last_mat = mat
        return mat

    def warm_log_file(self, log_path: Path) -> int:
        if not log_path.exists():
            return 0
        entry_re = re.compile(r"^#(\d+) \d{4}-\d\d-\d\d (.*)$")
        retires_re = re.compile(r"^retires((?:\s+#\d+)+):\s*(.*)$")
        entries = []
        for line in log_path.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = entry_re.match(line.rstrip())
            if not m:
                continue
            text = m.group(2)
            rm = retires_re.match(text)
            if rm:
                text = rm.group(2)
            entries.append({"id": int(m.group(1)), "text": text})
        if entries:
            with self._lock:
                self._get_entry_vectors(entries)
        return len(entries)

    def query(self, project: str, task: str) -> tuple[str, np.ndarray]:
        text = f"Project: {project}. Task: {task[:800]}"
        return text, self.embed([text], "query")[0]

    def recall(
        self,
        query: tuple[str, np.ndarray],
        entries: list[dict[str, Any]],
        max_results: int | None = None,
    ) -> dict[str, Any]:
        t0 = time.perf_counter()
        if not entries:
            return {"ids": [], "scores": [], "model": self.model_label, "millis": 0}
        limit = min(self.max_recalled, max_results or self.max_recalled)
        query_text, q_vec = query

        with self._lock:
            entry_vecs = self._get_entry_vectors(entries)

        sims = entry_vecs @ q_vec
        k = min(self.top_k, len(entries))
        top_idx = np.argsort(-sims)[:k]
        cand_entries = [entries[int(i)] for i in top_idx]

        cand_sims = np.array([float(sims[int(i)]) for i in top_idx], dtype=np.float64)
        top1_sim = float(cand_sims[0]) if len(cand_sims) > 0 else 0.0
        cand_gaps = cand_sims - top1_sim

        logits = self.rerank(query_text, [e["text"] for e in cand_entries])

        if self.fusion is not None:
            z = (
                float(self.fusion.get("w_sim", 0.0)) * cand_sims
                + float(self.fusion.get("w_gap", 0.0)) * cand_gaps
                + float(self.fusion.get("w_rr", 0.0)) * logits
                + float(self.fusion.get("bias", 0.0))
            )
            probs = 1.0 / (1.0 + np.exp(-np.clip(z, -30.0, 30.0)))
        else:
            probs = 1.0 / (1.0 + np.exp(-np.clip(logits / self.temperature, -30.0, 30.0)))

        ranked = sorted(
            [(int(e["id"]), float(p)) for e, p in zip(cand_entries, probs)],
            key=lambda x: -x[1],
        )
        picked = [(eid, round(p, 4)) for eid, p in ranked[:limit] if p >= self.threshold]
        millis = round((time.perf_counter() - t0) * 1000)
        return {
            "ids": [eid for eid, _ in picked],
            "scores": [{"id": eid, "score": p} for eid, p in picked],
            "model": self.model_label,
            "millis": millis,
        }


class GatekeeperEngine:
    """Stage 2A: Native-FP32 ModernBERT multi-label gatekeeper (~50ms CPU)."""

    def __init__(self, model_dir: Path, threads: int):
        gk_dir = model_dir / "gatekeeper"
        cal = json.loads((gk_dir / "calibration.json").read_text(encoding="utf-8"))
        self.categories: list[str] = cal["categories"]
        self.temperatures: list[float] = [float(x) for x in cal["temperatures"]]
        self.thresholds: list[float] = [float(x) for x in cal["thresholds"]]
        self.model_label = f"{cal.get('model', 'gatekeeper')}-fp32"
        self.tok = _load_tokenizer(gk_dir, max_len=1024)
        self.sess = _make_ort_session(gk_dir / "model.onnx", threads)
        self.inputs = {i.name for i in self.sess.get_inputs()}

    def score(self, digest: str) -> dict[str, Any]:
        t0 = time.perf_counter()
        enc = self.tok.encode(digest)
        ids = np.array([enc.ids], dtype=np.int64)
        mask = np.array([enc.attention_mask], dtype=np.int64)
        feeds: dict[str, Any] = {"input_ids": ids, "attention_mask": mask}
        if "token_type_ids" in self.inputs:
            feeds["token_type_ids"] = np.zeros_like(ids)
        logits = self.sess.run(None, feeds)[0].reshape(-1).astype(np.float64)
        probs = {}
        active = []
        any_active = None
        for i, cat in enumerate(self.categories):
            p = float(1.0 / (1.0 + math.exp(-max(-30.0, min(30.0, logits[i] / self.temperatures[i])))))
            probs[cat] = round(p, 4)
            if cat == "any_signal":
                any_active = p >= self.thresholds[i]
            elif p >= self.thresholds[i]:
                active.append(cat)
        should_synthesize = (any_active is True) or (any_active is None and len(active) > 0) or len(active) > 0
        return {
            "probs": probs,
            "active": active,
            "should_synthesize": should_synthesize,
            "millis": round((time.perf_counter() - t0) * 1000),
            "model": self.model_label,
        }


class LlamaBackend:
    """Manages internal native-F16 llama-server subprocess for Stage 2B synthesis & /v1/chat/completions."""

    def __init__(self, model_dir: Path, port: int, threads: int):
        self.model_dir = model_dir
        self.port = port
        self.threads = threads
        self.gguf = self._find_gguf()
        self.bin = self._find_binary()
        self.proc: subprocess.Popen[str] | None = None
        self.model_label = self.gguf.stem if self.gguf else "unavailable"
        self._lock = threading.Lock()
        atexit.register(self.stop)

    def _find_gguf(self) -> Path | None:
        for p in sorted(self.model_dir.glob("*-f16.gguf")):
            return p
        for p in sorted(self.model_dir.glob("*.gguf")):
            return p
        return None

    def _find_binary(self) -> Path | None:
        exe = "llama-server.exe" if os.name == "nt" else "llama-server"
        candidates = [
            self.model_dir / "bin" / exe,
            Path.home() / ".local" / "share" / "t3-local-models" / "bin" / exe,
            Path.home() / ".local" / "bin" / exe,
        ]
        for c in candidates:
            if c.exists():
                return c
        return None

    def ensure_started(self) -> None:
        with self._lock:
            if self.proc is not None and self.proc.poll() is None:
                return
            # One a killed predecessor left behind still holds the port and serves the same model.
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{self.port}/health", timeout=0.5):
                    return
            except OSError:
                pass
            if not self.gguf or not self.bin:
                raise RuntimeError(f"Native F16 GGUF or llama-server missing (gguf={self.gguf}, bin={self.bin})")
            cmd = [
                str(self.bin),
                "--model", str(self.gguf),
                "--host", "127.0.0.1",
                "--port", str(self.port),
                "--ctx-size", "2048",
                "--threads", str(self.threads),
                "--threads-batch", str(self.threads),
                "--parallel", "1",
                # Waiting threads that spin all but stall it on a busy machine.
                "--poll", "0",
            ]
            kwargs: dict[str, Any] = {
                "stdout": subprocess.DEVNULL,
                "stderr": subprocess.PIPE,
                "text": True,
                "encoding": "utf-8",
                "errors": "replace",
                "bufsize": 1,
            }
            if os.name == "nt":
                kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
            self.proc = subprocess.Popen(cmd, **kwargs)
            ready = threading.Event()
            recent_lines: list[str] = []

            def _watch_stderr(stream: Any) -> None:
                for line in stream:
                    text = line.strip()
                    if text:
                        recent_lines.append(text)
                        if len(recent_lines) > 20:
                            recent_lines.pop(0)
                    if "listening on http" in text or "server is listening on" in text or "HTTP server listening" in text:
                        ready.set()
                ready.set()

            threading.Thread(target=_watch_stderr, args=(self.proc.stderr,), daemon=True).start()
            if not ready.wait(timeout=45.0):
                self.stop()
                raise RuntimeError("llama-server did not emit listening event within 45s")
            if self.proc.poll() is not None:
                tail = " | ".join(recent_lines[-5:])
                raise RuntimeError(f"llama-server exited early ({self.proc.returncode}): {tail}")

    def stop(self) -> None:
        proc = self.proc
        self.proc = None
        if proc is not None and proc.poll() is None:
            try:
                proc.terminate()
                proc.wait(timeout=3.0)
            except Exception:
                try:
                    proc.kill()
                except Exception:
                    pass

    def chat_completions(self, payload: dict[str, Any], timeout: float = 90.0) -> dict[str, Any]:
        self.ensure_started()
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/v1/chat/completions",
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))


def _sanitize_card(c: Any) -> dict[str, str] | None:
    if not isinstance(c, dict):
        return None
    title = str(c.get("title", "")).strip()[:80]
    where = str(c.get("where", "")).strip()[:120]
    problem = str(c.get("problem", "")).strip()[:300]
    fix = str(c.get("fix", "")).strip()[:400]
    if not title or not problem:
        return None
    return {"title": title, "where": where, "problem": problem, "fix": fix}


def _sanitize_review(obj: Any) -> dict[str, Any]:
    if not isinstance(obj, dict):
        return {"memories": [], "papercuts": [], "staleDocs": [], "issues": []}
    return {
        "memories": [str(x).strip()[:250] for x in (obj.get("memories") or []) if isinstance(x, str) and len(x.strip()) >= 10][:3],
        "papercuts": [c for c in (_sanitize_card(x) for x in (obj.get("papercuts") or [])) if c][:3],
        "staleDocs": [c for c in (_sanitize_card(x) for x in (obj.get("staleDocs") or [])) if c][:3],
        "issues": [c for c in (_sanitize_card(x) for x in (obj.get("issues") or [])) if c][:3],
    }


def make_handler(
    recall_engine: RecallEngine,
    sources: recall_sources.Sources | None,
    gatekeeper: GatekeeperEngine | None,
    llama: LlamaBackend,
):
    # Notes and sources are searched side by side; each mostly waits on native code.
    beside = ThreadPoolExecutor(max_workers=4)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, fmt: str, *args: Any) -> None:
            return

        def _send_json(self, code: int, obj: Any) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _read_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            return json.loads(raw.decode("utf-8"))

        def do_GET(self) -> None:
            if self.path.rstrip("/") in ("/health", "/v1/health"):
                self._send_json(
                    200,
                    {
                        "ok": True,
                        # Which build's script this is, so another build replaces it.
                        "script": str(Path(__file__).resolve()),
                        "precision": "native-fp32-fp16",
                        "models": {
                            "recall": recall_engine.model_label,
                            "gatekeeper": gatekeeper.model_label if gatekeeper else None,
                            "synthesizer": llama.model_label,
                        },
                    },
                )
                return
            self._send_json(404, {"error": "not found"})

        def do_POST(self) -> None:
            path = self.path.split("?", 1)[0].rstrip("/")
            try:
                body = self._read_json()
                if path == "/shutdown":
                    self._send_json(200, {"ok": True})
                    llama.stop()
                    threading.Thread(target=self.server.shutdown, daemon=True).start()
                    return

                if path == "/v1/memory/recall":
                    t0 = time.perf_counter()
                    project = str(body.get("project", ""))
                    task = str(body.get("task", ""))
                    thread_id = str(body.get("threadId", ""))
                    query = recall_engine.query(project, task)
                    searching = (
                        beside.submit(sources.search, query[1], task, thread_id)
                        if sources is not None and thread_id
                        else None
                    )
                    res = recall_engine.recall(
                        query,
                        entries=list(body.get("entries") or []),
                        max_results=body.get("maxResults"),
                    )
                    if searching is not None:
                        res = {**res, **searching.result()}
                        res["millis"] = round((time.perf_counter() - t0) * 1000)
                    self._send_json(200, res)
                    return

                if path == "/v1/thread/review":
                    t0 = time.perf_counter()
                    digest = str(body.get("digest", "")).strip()
                    if not digest:
                        self._send_json(
                            200,
                            {
                                "memories": [],
                                "papercuts": [],
                                "staleDocs": [],
                                "issues": [],
                                "model": gatekeeper.model_label if gatekeeper else llama.model_label,
                                "millis": 0,
                            },
                        )
                        return

                    gk_info = None
                    if gatekeeper is not None:
                        gk_info = gatekeeper.score(digest)
                        if not gk_info.get("should_synthesize", True):
                            millis = round((time.perf_counter() - t0) * 1000)
                            self._send_json(
                                200,
                                {
                                    "memories": [],
                                    "papercuts": [],
                                    "staleDocs": [],
                                    "issues": [],
                                    "gatekeeper": gk_info,
                                    "model": gatekeeper.model_label,
                                    "millis": millis,
                                },
                            )
                            return

                    resp = llama.chat_completions(
                        {
                            "model": "local",
                            "messages": [{"role": "user", "content": REVIEW_PROMPT_PREFIX + digest}],
                            "temperature": 0.0,
                            "max_tokens": 384,
                            "chat_template_kwargs": {"enable_thinking": False},
                            "response_format": {
                                "type": "json_schema",
                                "json_schema": {"name": "review", "schema": REVIEW_JSON_SCHEMA},
                            },
                        }
                    )
                    content = resp["choices"][0]["message"].get("content") or "{}"
                    parsed = _sanitize_review(json.loads(content))

                    if gk_info is not None:
                        for i, cat in enumerate(gatekeeper.categories):
                            if cat in parsed and gk_info["probs"].get(cat, 1.0) < gatekeeper.thresholds[i] * 0.35:
                                parsed[cat] = []

                    millis = round((time.perf_counter() - t0) * 1000)
                    model_name = (
                        f"{gatekeeper.model_label}+{llama.model_label}"
                        if gatekeeper
                        else llama.model_label
                    )
                    self._send_json(
                        200,
                        {
                            **parsed,
                            "gatekeeper": gk_info,
                            "model": model_name,
                            "millis": millis,
                        },
                    )
                    return

                if path == "/v1/chat/completions":
                    resp = llama.chat_completions(body)
                    self._send_json(200, resp)
                    return

                self._send_json(404, {"error": f"unknown endpoint {path}"})
            except Exception as exc:
                self._send_json(500, {"error": str(exc)})

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="T3 Code local native-precision background model server")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=int(os.environ.get("T3_BACKGROUND_MODEL_PORT", "8088")))
    parser.add_argument("--llama-port", type=int, default=int(os.environ.get("T3_LLAMA_INTERNAL_PORT", "8089")))
    parser.add_argument("--model-dir", default=os.environ.get("T3_BACKGROUND_MODEL_DIR", str(DEFAULT_MODEL_DIR)))
    parser.add_argument("--threads", type=int, default=min(8, max(2, (os.cpu_count() or 4) // 2)))
    parser.add_argument(
        "--database",
        default=os.environ.get("T3_BACKGROUND_MODEL_DATABASE", ""),
        help="T3's statev2.sqlite, read only, for recall of earlier messages and the projects' tools",
    )
    parser.add_argument("--warm-llama", action="store_true", help="Pre-start native-F16 llama-server on boot")
    args = parser.parse_args()

    model_dir = Path(args.model_dir)
    if not (model_dir / "bi_encoder" / "model.onnx").exists():
        raise SystemExit(f"Missing recall models in {model_dir}. Run installation/download first.")

    t0 = time.perf_counter()
    recall_engine = RecallEngine(model_dir, threads=args.threads)
    warmed = recall_engine.warm_log_file(Path.home() / ".optmem" / "memory" / "LOG.txt")
    sources = (
        recall_sources.Sources(
            args.database, recall_engine.embed, recall_engine.rerank, model_dir, recall_engine.cfg
        )
        if args.database and Path(args.database).exists()
        else None
    )
    gatekeeper = (
        GatekeeperEngine(model_dir, threads=args.threads)
        if (model_dir / "gatekeeper" / "model.onnx").exists()
        else None
    )
    llama = LlamaBackend(model_dir, port=args.llama_port, threads=args.threads)
    if args.warm_llama and llama.gguf and llama.bin:
        llama.ensure_started()

    server = ThreadingHTTPServer((args.host, args.port), make_handler(recall_engine, sources, gatekeeper, llama))
    print(
        f"[t3-background-model] listening on http://{args.host}:{args.port} "
        f"(boot {(time.perf_counter()-t0)*1000:.0f}ms, cached {warmed} memories, "
        f"threads={args.threads}, recall={recall_engine.model_label}, "
        f"gatekeeper={gatekeeper.model_label if gatekeeper else 'none'}, "
        f"synth={llama.model_label})",
        flush=True,
    )

    def _shutdown(*_args: Any) -> None:
        llama.stop()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _shutdown)
    signal.signal(signal.SIGTERM, _shutdown)
    try:
        server.serve_forever()
    finally:
        llama.stop()


if __name__ == "__main__":
    main()
