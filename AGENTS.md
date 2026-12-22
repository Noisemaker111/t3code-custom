# t3code-custom

Jon's fork of T3 Code (Node server, web, desktop, mobile) on branch `feat/workspace-tabs`. Releases run from `~/Projects/customize` (`bun run t3:release`).

- Check: `vp run check <paths>` and `vp test run <files>` (`vp` lives in `~/.local/share/vite-plus/bin`). Never run `vp run -r test` or plain `vp lint`.
- Land: `door` (on `feat/workspace-tabs`).
- Don't touch `~/.t3/userdata`, never set `VITE_HTTP_URL`/`VITE_WS_URL`, never `pkill -f`.
