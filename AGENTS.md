# t3code-custom

Jon's fork of T3 Code (Node server, web, desktop, mobile) on branch `feat/workspace-tabs`.

- Check: `vp run check:changed` or `vp run check <paths>` (`vp` lives in `~/.local/share/vite-plus/bin`). Never run plain `vp lint`.
- No Vitest, Playwright or smoke suites, and don't add `*.test.ts` or `*.browser.test.*` files: Vitest refuses to start. Guard behaviour with a type, a lint rule, an explicit runtime error or a small `node --test` file.
- Land: a pull request into `feat/workspace-tabs` (`gh pr create --fill`). When `gh pr checks` is green, `gh pr merge --squash`; never `--auto`, which merges unchecked here. Its checks run every `node --test` file and the lint and types of what you changed.
- Worktree `node_modules` link into a shared tree (`~/.cache/t3-worktree-deps`). Before `pnpm add`/`remove` there, run `pnpm install`: it switches that worktree to a private copy.
- Don't touch `~/.t3/userdata`, never set `VITE_HTTP_URL`/`VITE_WS_URL`, never `pkill -f`.

## Release, themes, mods

- Release only when Jon asks: `pnpm t3:release` (`scripts/t3_release.py`) has GitHub build trunk (`server-build.yml`) and puts the same bytes on every host in `tokens-and-context/harness/hosts.json` one at a time, dev-box last; each host must prove its turns resumed before the next, and if one fails all go back. A game running under the T3 account postpones that host; run it again to finish. `--stage` boots the build on every host without switching anything.
- The open PC window comes last: the release ends with "backend has not reloaded" until T3 is relaunched (`scripts/t3-relaunch.ps1 -ResumeRelease`, run outside T3; the sidebar Backend button does both). Never hand-edit `~/.t3/userdata/settings.json`: it restarts providers and kills active turns.
- Themes: edit `themes/<id>.css`, `pnpm theme sync <id> --stage`, `pnpm theme preview <id> --both`; apply with `t3_theme_set` when asked. Roles and selectors: `docs/t3-theming.md`.
- New fork features get a switch in `JON_LAB_FEATURES` (`docs/t3-mods.md`).
- Checks page (`/checks`), the `t3_checks` tool and `node scripts/checks.ts` show every check run and score of every project from one store, `<T3 home>/checks/checks.sqlite`. How a log becomes parts is only in `packages/shared/src/checkRuns.ts`: teach it a new test runner there, and add a line of its output to `apps/server/src/checks/CheckStore.test.ts`.
- The sidebar upgrade buttons and custom-tab data come from the Hub, which is still in `~/Projects/customize`.

## The PC app

"T3 Code" on Jon's PC is `scripts/server-window`: one window onto dev-box's T3, with no server of its own. Install or update it with `node scripts/server-window/install.mjs --swap`. The PC's own T3 is "Old PC chats" in the Start menu; the release scripts update that one and must never bring back a second app named T3.

## Landed is not live

The PC app runs a frozen copy: web UI and server both load from the newest folder under `%LOCALAPPDATA%\CustomT3\releases`. Editing, building or landing here changes nothing that is running.

- **`apps/web`** hot-reloads only when the window is pointed at it: **View → Use Custom Frontend…** with the URL from `vp run dev:web`. A build folder also reloads, but the launcher moves `apps/web/dist` back to the release at the next start. To keep it, use the sidebar's **Upgrade frontend** button (`scripts/t3_frontend.py`): it copies a `compute` build into the running release, and refuses when `packages/contracts` changed.
- **`apps/server`, `apps/desktop`, server packages** (for example `packages/provider-acp`) need a release, then a relaunch. Agent turns live inside the server process, so there is no in-place or zero-downtime reload.
- Desktop's **View → Reload Custom Backend** restarts only the server, once no run is active. It watches a Custom Backend folder; a pinned release folder never changes, so it does not pick up new commits.
- After a restart, interrupted threads continue by themselves (setting **Continue threads after restarts**, on by default).
- dev-box runs its own copy, which `pnpm t3:release` restarts.
- To answer "is my fix live?": compare `revision.txt` (server and desktop) and `frontend-revision.txt` (web, after that button) in the release the server runs from with `git log`.
