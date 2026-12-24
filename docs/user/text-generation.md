# Text generation models

T3 Code uses an LLM for lightweight background text tasks: thread titles, branch names, commit messages, PR titles/descriptions, and voice transcript cleanup. Configure the default in **Settings → Threads → Text generation model** (overridable separately in **Settings → Source control & issues** and **Settings → Voice**).

By default, a coding agent handles these tasks by starting a session per request. Adding a dedicated **text generator** API is usually much faster and cheaper.

## Add a text generator

Open **Settings → Providers → Text generators → Add generator** (stored per environment; API keys support [Secrets](./secrets.md)):

- **OpenAI** or **Anthropic**: Enter an API key.
- **OpenRouter**: Enter an OpenRouter API key to use any model it serves.
- **Custom (OpenAI-compatible)**: Enter a base URL (e.g. Ollama at `http://localhost:11434/v1` or LM Studio—`localhost` resolves on the environment's server).

Click **Test** beside a model picker to verify the key works, or **Show models** to refresh the catalog. Disabling or removing a generator falls back to the environment's default text generation model.

## Memory

The server reads and writes its `memo` notes (`~/.optmem/memory`, or `MEMORY_DIR`) with a local
[background model](./papercuts.md#the-background-model), not a text generator:

- **Before a turn**, it gets the project, the message and the live notes, and picks up to five the agent needs. Each note reaches a thread once. After 8 seconds the turn starts without them.
- **In thread review**, it saves reusable findings with `memo note`. It writes a standing rule only when your own words state one.

It is on by default. Turn it off in **Settings → Threads → Memory**. If the model or `memo` is unavailable, the server log says so.

## Limitations

- **Review guides** always require a coding agent (Codex or Claude), not a text generator—choose one under **Settings → Source control & issues → Review guide model**.
- A [managed policy](./managed-policy.md) that restricts providers also disables text generators.
