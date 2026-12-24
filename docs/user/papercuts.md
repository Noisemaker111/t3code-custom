# Papercuts

When a thread settles or is archived, or a long thread reaches a compaction or handoff, the
environment's **thread review** distills everything since its last review into one compact
high-signal digest: your prompts and corrections, failed commands or tool calls paired with what
recovered them, errors, Q&A, edited files, and the final reply. Each item is reviewed once. A small
native-precision local model sorts what it finds:

- **Memory** is saved with `memo note`.
- **Papercut** cards are friction a repository change would prevent: thin `--help`, a vague error, a
  broken setup step, a flaky test.
- **Stale Doc** cards name the doc or `--help` that misled the agent and what it must say.
- **Issue** cards are bugs or gaps bigger than a quick fix.

The same cause found again raises the card's count instead of adding another.

Open **Papercuts** in the sidebar; the number is the open cards.

- **Fix model** is the model of the threads that fix cards. Nothing launches until you choose one.
- **Fix & Update** starts a thread for one card. Tick several and use **Fix Selected** to start one
  thread each. A fix runs in a new worktree of the card's project; from a Windows or macOS machine it
  goes to a linked Linux environment that has the same repository.
- **Create Issue** files the card on the GitHub repository of the project's `origin` remote and keeps
  the link on the card. **Settings → Threads → Create issues automatically** does it for every new
  Issue card; it is off by default.
- A card becomes **Fixed** when its fix thread is settled, or when you press **Mark fixed** (the only
  way for a fix that runs in a linked environment). If the cause comes back, the card reopens.
- **Dismiss** keeps a card away even when its cause recurs.

## Recall before a turn

With **Semantic Memory** on, a turn starts with what the local model picks for it:

- **Notes** from the fleet memory (`memo`) that the task needs.
- **Earlier messages**, when your message points back ("didn't we already…", "remember…", "what
  happened with…"). It searches T3's own message history: other threads, and this thread's messages
  from before its last compaction (or older than its newest 30 when none is recorded). Each result
  names its thread. A plain request searches no history.
- **What already exists**, read from disk: scripts in each project's `tools/` folder, README
  sections, recent commit subjects and commands in `~/.local/bin`. New ones appear on their own.

A thread is not told the same thing twice until it compacts. Recall can miss: ask the agent to search
when you know something is there.

## The background model

Review and memory recall use tiny native-precision (FP32/F16, unquantized) local models on CPU,
never your coding providers or a cloud service. By default the server talks to
`http://127.0.0.1:8088/v1` (`POST /v1/memory/recall` for cached bi-encoder + cross-encoder recall
over notes, history and the projects, and `POST /v1/thread/review` for two-stage gatekeeper + native-F16
synthesis, plus `/v1/chat/completions` compatibility) without a key.

When the models are installed under `~/.local/share/t3-background-model` (override with
`T3_BACKGROUND_MODEL_DIR`), T3 Code auto-starts the server script shipped with that build on
`127.0.0.1:8088` and stops it on shutdown. A server left by another build is asked to stop and
replaced at startup. If it stops or hangs, T3 starts it again: at once when T3 started it, otherwise
on the first request that cannot reach it, waiting longer (up to a minute) while it keeps dying. A
turn whose recall failed says so in its prompt.

Every T3 host runs its own, so recall keeps working when another machine sleeps. Earlier messages and
existing tools come from that host's history and projects; notes are the shared fleet memory. The
release copies the PC's models to each Linux host and sets up `venv/` and `bin/` beside them.

You can also run it manually from a checkout; `--database` adds history and project recall:

```
python apps/server/scripts/background-model-server.py --database ~/.t3/userdata/statev2.sqlite
```

**Settings → Threads** has the **Background model endpoint** and the model name. Without a server
there, turns say recall failed and Papercuts shows the error.

Check a card against its source thread before fixing it, and check saved notes with `memo recall`.

A review the model could not finish retries for about 20 minutes, then waits for the next settle,
compaction or server start. Seams reached while the server is stopped are not reviewed.
