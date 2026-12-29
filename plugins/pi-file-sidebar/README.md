# pi-file-sidebar

A project file tree docked to the side of pi's TUI, for picking files into the prompt.

```bash
pi install /absolute/path/to/plugins/pi-file-sidebar
```

## Use

| Input | Effect |
|-------|--------|
| `alt+e` or `/files` | Open the sidebar, or move focus between it and the editor |
| `/files left`, `/files right` | Dock side (right by default) |
| `/files close` | Close it |

With the sidebar focused:

| Key | Effect |
|-----|--------|
| `↑` `↓` `j` `k`, `PageUp` `PageDown`, `g` `G` | Move |
| `→` `l`, `←` `h` | Expand a directory; collapse it or go to its parent |
| `Enter`, `Space` | On a file: add `@path` to the prompt, or remove it when it is already there. On a directory: expand or collapse |
| `/` | Filter all files by name; `Esc` leaves the filter |
| `.` | Show or hide dotfiles and git-ignored files |
| `r` | Reload |
| `Esc`, `Tab`, `alt+e` | Back to the editor; the sidebar stays visible |
| `q` | Close |

Picked files are marked `✓`. Files with uncommitted changes are marked `M`, `A`, `D` or `?`, and a directory that contains one is marked `•`. The tree reloads after each agent run. In fullscreen mode a click selects a row, a second click picks it, and the wheel scrolls.

## Limits

- The sidebar is an overlay: it covers the edge of the conversation instead of narrowing it.
- It is not drawn in terminals narrower than 70 columns.
- `alt+e` is fixed in `index.ts` (`SHORTCUT`).
