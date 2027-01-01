# T3 Code UI & Theme Customization Reference

Verified directly against T3 Code Nightly (`C:\Users\Jk101\AppData\Local\Programs\t3code\resources\server.asar`) and `t3_theme_read`.

## Repo themes

A theme is `themes/<id>.json` (colors), with optional `<id>.css` and a background image (`<id>.jpg`, `.png` or `.webp`). Git is where they are kept.

```bash
pnpm theme new spring --from new-years-eve --name "Spring"   # copy one and edit it
pnpm theme use spring                                        # publish all, switch to this one
pnpm theme export spring                                     # keep edits made in the app
```

`use` and `export` act on dev-box from Jon's PC and on the local T3 elsewhere; `--host <ssh>` or `--local` overrides. No release or restart is needed. Published themes are also listed in **Settings → Appearance** and the theme picker (`Ctrl+Alt+A`).

A theme can bring a living backdrop with `:root.dark { --theme-scene: midnight-city; }`. The scenes are in `apps/web/src/components/theme-scene/`; unlike colors and CSS, a new or changed scene needs a release.

## 1. MCP Tools

### `t3_theme_read`

- Params: `{ themeId?: string }`
- Returns: `{ current, builtIn, published, theme?, themesDir, guide }`
- Built-in theme IDs: `t3-code` (stock), `t3-chat`, `grove`, `ocean`, `ember`, `iris`.
- Live themes directory: `C:\Users\Jk101\.t3\userdata\themes`.

### `t3_theme_set`

- Params:
  ```json
  {
    "themeId": "voltage",
    "appearance": "dark",
    "theme": {
      "version": 1,
      "name": "Voltage",
      "appearance": "dark",
      "canvas": "#0d0f16",
      "accent": "#f05a1f",
      "colors": { "...": "..." },
      "variants": {
        "light": { "...": "..." },
        "dark": { "...": "..." }
      },
      "css": "/* optional, max 100,000 chars */"
    }
  }
  ```
- Behavior:
  - With `theme`: publishes `<themeId>.json` (updating if `themeId` already exists) and switches this server's web app and this machine's desktop app immediately.
  - Without `theme`: switches to a built-in or already-published `themeId`.
  - `appearance`: `"light" | "dark" | "system"`.
  - `canvas` and `accent` (hex) auto-derive a full palette; `colors` overrides single roles (hex or `oklch(...)` both work); `variants.light` / `variants.dark` override roles for the opposite appearance so one theme supports both modes seamlessly.

### `t3_project_update`

- Customize sidebar organization for any project by `projectId`:
  - `projectIcon`: `{ kind: "lucide", name: "<icon>", color: "gray|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose" }` or `{ kind: "emoji", emoji: "..." }` or `{ kind: "monogram", text: "..." }`
  - `faviconPath`: absolute path to custom favicon image
  - `scripts`: quick-run buttons in project/thread UI (`play|test|lint|configure|build|debug`, optional `runOnWorktreeCreate`, `runOnSettle`, `stopOnSettle`, `previewUrl`)
  - `trackedFolders`: extra folders pinned in the Files sidebar (up to 128)
  - `pinned`, `archived`, `defaultThreadEnvMode` (`"local" | "worktree"`)

## 2. All 61 Color Roles

| Group             | Roles                                                                                                                                                                                                                 |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Base & Chrome     | `canvas`, `chrome`, `surface`, `surfaceRaised`, `surfaceOverlay`, `border`, `input`, `focus`                                                                                                                          |
| Toolbar           | `toolbar`, `toolbarForeground`, `toolbarBorder`, `toolbarControl`, `toolbarControlForeground`, `toolbarControlHover`                                                                                                  |
| Text & Neutrals   | `text`, `textMuted`, `secondary`, `secondaryForeground`, `muted`, `mutedForeground`, `placeholder`, `secondaryLabel`, `iconMuted`                                                                                     |
| Accent & Status   | `accent`, `accentForeground`, `accentSurface`, `accentSurfaceForeground`, `error`, `errorForeground`, `errorSurface`, `warning`, `warningForeground`, `warningSurface`, `update`, `updateForeground`, `updateSurface` |
| Messages & Code   | `messageSurface`, `messageForeground`, `messageAction`, `messageActionForeground`, `messageActionHover`, `codeBackground`, `codeForeground`                                                                           |
| Search Highlights | `searchMatchBackground`, `searchMatchForeground`, `searchMatchActiveBackground`, `searchMatchActiveForeground`                                                                                                        |
| Sidebar           | `sidebar`, `sidebarForeground`, `sidebarMutedForeground`, `sidebarControlSurface`, `sidebarRowHover`, `sidebarRowActive`, `sidebarRowSelected`, `sidebarBorder`                                                       |
| Terminal          | `terminalBackground`, `terminalForeground`, `terminalCursor`, `terminalSelection`, `terminalScrollbar`, `terminalScrollbarHover`                                                                                      |

## 3. All 29 Stable CSS Selectors

| Area           | Selector                                                                 | Targets                                                                               |
| -------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| Sidebar        | `[data-slot="sidebar"]`                                                  | App sidebar container                                                                 |
| Sidebar        | `[data-slot="sidebar-inner"]`                                            | Sidebar surface                                                                       |
| Sidebar        | `[data-thread-item]`                                                     | Sidebar thread row                                                                    |
| Sidebar        | `[data-slot="project-monogram"]`                                         | Letter monogram icon (`svg` holds the tile)                                           |
| Chat           | `[data-chat-header]`                                                     | Chat header bar                                                                       |
| Chat           | `[data-workspace-area="conversation"]`                                   | Chat area behind messages                                                             |
| Chat           | `.messages-timeline-scroll`                                              | Chat message scroller                                                                 |
| Chat           | `[data-timeline-row-kind]`                                               | Timeline row (`="message"` or `="work"`)                                              |
| Chat           | `[data-message-role="user"]`                                             | User message row                                                                      |
| Chat           | `[data-user-message-bubble]`                                             | User message bubble                                                                   |
| Chat           | `[data-message-role="assistant"]`                                        | Assistant message row                                                                 |
| Chat           | `.chat-markdown`                                                         | Assistant markdown body                                                               |
| Chat           | `.chat-markdown-codeblock`                                               | Code blocks in chat                                                                   |
| Composer       | `[data-chat-composer-form]`                                              | Composer form                                                                         |
| Composer       | `[data-slot="composer-host"]`                                            | Composer card                                                                         |
| Composer       | `.composer-tiptap`                                                       | Composer text input                                                                   |
| Panels         | `[data-thread-details-card]`                                             | Thread details card                                                                   |
| Panels         | `[data-thread-terminal-drawer]`                                          | Terminal drawer                                                                       |
| Panels         | `[data-settings-page-scroll]`                                            | Settings page                                                                         |
| Controls       | `[data-slot="button"]`                                                   | Buttons                                                                               |
| Controls       | `[data-slot="input"]`                                                    | Text inputs                                                                           |
| Controls       | `[data-slot="switch"]`                                                   | Toggle switches                                                                       |
| Controls       | `[data-slot="select-trigger"]`                                           | Select triggers                                                                       |
| Overlays       | `[data-slot="dialog-popup"]`                                             | Dialog modals                                                                         |
| Overlays       | `[data-slot="popover-popup"]`                                            | Popovers                                                                              |
| Overlays       | `[data-slot="menu-popup"]`                                               | Context / dropdown menus                                                              |
| Overlays       | `[data-slot="tooltip-popup"]`                                            | Tooltips                                                                              |
| Scrollbars     | `[data-slot="scroll-area-scrollbar"]`, `[data-slot="scroll-area-thumb"]` | Overlay scrollbars                                                                    |
| Native & Icons | `::-webkit-scrollbar`, `::-webkit-scrollbar-thumb`, `svg.lucide`         | Native scrollbars; Lucide icons (`stroke-width`, `stroke-linecap`, `stroke-linejoin`) |

## 4. CSS Sanitizer & Background Images

- `css` applies **after** T3's built-in styles. Scope per appearance with `.dark` and `:root:not(.dark)`.
- App rules can have higher specificity; add `!important` only where a rule has no effect.
- **Max CSS length:** `100,000` characters.
- **Blocked patterns:** `@import`, `image-set(...)`, `src(...)`, and any `url(...)` whose target does not start with `data:` or `#`.
- **Background images:** copy a `.jpg`, `.png`, or `.webp` (up to `16 MB`) to `C:\Users\Jk101\.t3\userdata\themes\<themeId>.<ext>`. Reference it in CSS with `var(--theme-background-image)`, e.g.:
  ```css
  [data-workspace-area="conversation"] {
    background: var(--theme-background-image) center / cover no-repeat;
  }
  ```
  Delete the image file to remove the background.
- **Non-CSS internals:** terminal text, file tree, and diff viewer internals ignore custom CSS — style them via the 61 color roles.
- **In-app Theme Editor Panel:** T3 also ships a live Theme Editor (`data-theme-editor-panel`) with color pickers and an element inspector (`data-theme-inspector-match`) for visual tweaking alongside chat prompts.

## 5. Jon's Current Client Display Settings (`~/.t3/userdata/client-settings.json`, read-only snapshot)

- `chatWidth`: `"comfortable"`, `htmlPreviewWidth`: `"chat"`
- `fontSizeInterface`: `16`, `fontSizePrompt`: `14`, `fontSizeCode`: `13`, `fontSizeTerminal`: `12`
- `fontFamilySans` / `fontFamilyCode` / `fontFamilyComposer` / `fontFamilyTerminal`: unset (defaults)
- `appearanceContrast`: `100`, `glassOpacity`: `80`, `panelAnimationDurationMs`: `0`
- `boringSidebarEnabled`: `false`, `sidebarWorkingShelfEnabled`: `true`, `sidebarProjectGroupingMode`: `"repository"`, `sidebarProjectSortOrder`: `"updated_at"`
- `toolCallVisibility`: `"showAll"`, `sideThreadOpenTarget`: `"panel"`
