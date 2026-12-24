# Papercuts

Each environment watches its own agent turns. When one hits a failed command, a tool error, a hook
block or repeated retries, a small model reads just those failures and writes up to three cards:
what happened, why, and a prompt that fixes the root cause. A clean turn costs nothing. The same
cause hit again raises the card's count instead of adding another.

Open **Papercuts** in the sidebar; the number is the open cards.

- **Fix model** is the model of the threads that fix cards. Nothing launches until you choose one.
- **Watcher** is the model that reads failures. By default it is your
  [text generation model](./text-generation.md).
- **Fix & Update** starts a thread for one card. Tick several and use **Fix Selected** to start one
  thread each. A fix runs in a new worktree of the card's project; from a Windows or macOS machine it
  goes to a linked Linux environment that has the same repository.
- A card becomes **Fixed** when its fix thread is settled, or when you press **Mark fixed** (the only
  way for a fix that runs in a linked environment). If the cause comes back, the card reopens.
- **Dismiss** keeps a card away even when its cause recurs.

Turns that finish while the server is stopping are not read.
