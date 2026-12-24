# Papercuts

When a thread settles or is archived, or a long thread reaches a compaction or handoff, the
environment's **thread review** reads everything since its last review: your prompts, the agent's
thoughts and replies, commands, tool calls and errors. Long outputs are shortened; no step is
skipped. Each item is reviewed once. A small local model sorts what it finds:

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

## The background model

Review and memory recall use a small local model, never your coding providers or a cloud service. The
server calls an OpenAI-compatible endpoint, `http://127.0.0.1:8088/v1` by default, without a key, and
asks it to enforce the reply's JSON shape. T3 Code does not install or start it. For example:

```
llama-server -m <model>.gguf --host 127.0.0.1 --port 8088 -c 8192 --jinja
```

Use an unquantized (F16 or BF16) model. **Settings → Threads** has the **Background model endpoint**
and the model name. Without a server there, recall adds nothing and Papercuts shows the error.

Models under 1B parameters often misread a log, so check a card against its source thread before
fixing it, and check saved notes with `memo recall`. Recall offers the model only the 16 notes that
share the most words with the task.

A review the model could not finish retries for about 20 minutes, then waits for the next settle,
compaction or server start. Seams reached while the server is stopped are not reviewed.
