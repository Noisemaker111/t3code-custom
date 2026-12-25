# Papercuts

Papercut cards name friction a repository change would prevent (**Papercut**), a doc or `--help` that
misled an agent (**Stale Doc**), or a bug bigger than a quick fix (**Issue**).

T3 Code no longer makes new cards: the small local model that reviewed settled threads was retired with
its memory recall. Existing cards stay, and can still be fixed, filed or dismissed. Agents now get saved
lessons from the harness hook, outside T3 Code (`tokens-and-context`, `harness/README.md#memory`).

Open **Papercuts** in the sidebar; the number is the open cards.

- **Fix model** is the model of the threads that fix cards. Nothing launches until you choose one.
- **Fix & Update** starts a thread for one card. Tick several and use **Fix Selected** to start one
  thread each. A fix runs in a new worktree of the card's project; from a Windows or macOS machine it
  goes to a linked Linux environment that has the same repository.
- **Create Issue** files the card on the GitHub repository of the project's `origin` remote and keeps
  the link on the card.
- A card becomes **Fixed** when its fix thread is settled, or when you press **Mark fixed** (the only
  way for a fix that runs in a linked environment).
- **Dismiss** hides a card.

Check a card against its source thread before fixing it.
