# t3code-custom

Jon's fork of T3 Code (Node server, web, desktop, mobile) on branch `feat/workspace-tabs`. Releases run from `~/Projects/customize` (`bun run t3:release`).

- Check: `vp run check:changed` or `vp run check <paths>` (`vp` lives in `~/.local/share/vite-plus/bin`). Never run plain `vp lint`.
- No Vitest, Playwright or smoke suites, and don't add `*.test.ts` or `*.browser.test.*` files: Vitest refuses to start. Guard behaviour with a type, a lint rule, an explicit runtime error or a small `node --test` file.
- Land: `door` (on `feat/workspace-tabs`).
- Worktree `node_modules` link into a shared tree (`~/.cache/t3-worktree-deps`). Before `pnpm add`/`remove` there, run `pnpm install`: it switches that worktree to a private copy.
- Don't touch `~/.t3/userdata`, never set `VITE_HTTP_URL`/`VITE_WS_URL`, never `pkill -f`.

## Landed is not live

The PC app runs a frozen copy: web UI and server both load from the newest folder under `%LOCALAPPDATA%\CustomT3\releases`. Editing, building or landing here changes nothing that is running.

- **`apps/web`** hot-reloads only when the window is pointed at it: **View → Use Custom Frontend…** with the URL from `vp run dev:web`. A build folder also reloads, but the launcher moves `apps/web/dist` back to the release at the next start. To keep it, use the sidebar's **Upgrade frontend** button (`~/Projects/customize/tools/t3_frontend.py`): it copies a `compute` build into the running release, and refuses when `packages/contracts` changed.
- **`apps/server`, `apps/desktop`, server packages** (for example `packages/provider-acp`) need a release, then a relaunch. Agent turns live inside the server process, so there is no in-place or zero-downtime reload.
- Desktop's **View → Reload Custom Backend** restarts only the server, once no run is active. It watches a Custom Backend folder; a pinned release folder never changes, so it does not pick up new commits.
- After a restart, interrupted threads continue by themselves (setting **Continue threads after restarts**, on by default).
- Memory recall needs the model server on each host: T3 runs and restarts it, and `bun run t3:release` gives the Linux hosts the PC's models. To start one by hand, never as a child of an agent session: it dies with the session.
- dev-box runs its own copy. `bun run t3:release` restarts it, and refuses while any run there is active.
- To answer "is my fix live?": compare `revision.txt` (server and desktop) and `frontend-revision.txt` (web, after that button) in the release the server runs from with `git log`.
