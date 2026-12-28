# t3code-custom

Jon's fork of T3 Code (Node server, web, desktop, mobile) on branch `feat/workspace-tabs`.

- Check: `vp run check:changed` or `vp run check <paths>` (`vp` lives in `~/.local/share/vite-plus/bin`). Never run plain `vp lint`.
- No Vitest, Playwright or smoke suites, and don't add `*.test.ts` or `*.browser.test.*` files: Vitest refuses to start. Guard behaviour with a type, a lint rule, an explicit runtime error or a small `node --test` file.
- Land: a pull request into `feat/workspace-tabs` (`gh pr create --fill`). Then `gh pr merge --squash --auto`: it merges when the required check passes. Its checks run every `node --test` file and the lint and types of what you changed.
- Worktree `node_modules` link into a shared tree (`~/.cache/t3-worktree-deps`). Before `pnpm add`/`remove` there, run `pnpm install`: it switches that worktree to a private copy.
- Don't touch `~/.t3/userdata`, never set `VITE_HTTP_URL`/`VITE_WS_URL`, never `pkill -f`.

## Release, themes, mods

- Release only when Jon asks: `pnpm t3:release` (`scripts/t3_release.py`) has GitHub build trunk (`server-build.yml`) and puts the same bytes, server and web page together, on every host in `tokens-and-context/harness/hosts.json` one at a time, dev-box last; each host must prove its turns resumed before the next, and if one fails all go back. A game running under the T3 account postpones that host; run it again to finish. `--stage` boots the build on every host and gives it one real InstaBox to serve ([thread boxes](docs/operations/06_thread-boxes.md)), without switching anything; `pnpm t3:check` shows what each host runs and verifies its files.
- Themes: edit `themes/<id>.css`, `pnpm theme sync <id> --stage`, `pnpm theme preview <id> --both`; apply with `t3_theme_set` when asked. Roles and selectors: `docs/t3-theming.md`.
- New fork features get a switch in `JON_LAB_FEATURES` (`docs/t3-mods.md`).
- One watcher asks GitHub about runs, checks and pull requests (`apps/server/src/github/`), with the GitHub App's own limit; every chat's `gh` is answered by it, on the server, in boxes and on linked machines. Read through its `read`, never with a poller of your own.
- Checks page (`/checks`), the `t3_checks` tool and `node scripts/checks.ts` show every check run and score of every project from one store, `<T3 home>/checks/checks.sqlite`. How a log becomes parts is only in `packages/shared/src/checkRuns.ts`: teach it a new test runner there, and add a line of its output to `apps/server/src/checks/CheckStore.test.ts`.
- T3 is slow or busy: ask `t3_server_profile`. It profiles the running server and gives its processor use, by thread, the functions behind the main one and the real event save times.
- Dashboard, Token Control and Telemetry read `/api/pages/*` (`apps/server/src/pages/`): the server's own store, provider limits, usage scan, and the telemetry loop's files. The sidebar's **Upgrade T3** button runs the same release as `pnpm t3:release`, in a systemd unit on the server (`apps/server/src/selfUpgrade/`). The Compute and Design tabs still come from the Hub on Jon's PC, in `~/Projects/customize`.

## The PC app

"T3 Code" on Jon's PC is `scripts/server-window`: one window onto dev-box's T3 (`http://127.0.0.1:3776`, the "vps T3 tunnel" task), with no T3 of its own. The only T3s are the servers'. Install or update the window, with it closed, by `node scripts/server-window/install.mjs`; `--to <folder>` builds it elsewhere.

## Landed is not live

Editing, building or landing here changes nothing that is running: every T3 runs the last release.

- `apps/web`, `apps/server` and server packages (for example `packages/provider-acp`) reach Jon by a release. Agent turns live inside the server process, so there is no in-place or zero-downtime reload.
- To try web changes first, run `vp run dev:web`.
- After a restart, interrupted threads continue by themselves (setting **Continue threads after restarts**, on by default).
- To answer "is my fix live?": compare the revision `pnpm t3:check` prints with `git log`.
