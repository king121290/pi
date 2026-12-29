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

## Layout

In fullscreen mode, which is pi's default, the sidebar is a real column: the conversation, the editor and the footer narrow to make room, and get the full width back when it closes.

In regular mode (`--tui-mode regular` or `"tuiMode": "regular"`) the terminal owns the scrollback and pi cannot be split, so the sidebar is drawn as an overlay over the edge of the conversation.

The column is mounted by wrapping pi's layout root in an `HStack` through pi-tui's `setLayoutRoot()`. pi-tui has no getter for the current root, so the plugin reads the `layoutRoot` field behind it. If a pi update renames that field, the sidebar falls back to the overlay.

## Limits

- It is hidden in terminals narrower than 70 columns.
- The column width is set when the sidebar opens (28% of the terminal, between 30 and 46 columns); reopen it after a large resize.
- `alt+e` is fixed in `index.ts` (`SHORTCUT`).
