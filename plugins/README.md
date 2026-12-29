# Plugins

## Third-party plugins

Vendored as squashed git subtrees. Each keeps its own license.

| Directory | Upstream | Branch |
|-----------|----------|--------|
| `pi-subagents` | https://github.com/nicobailon/pi-subagents | `main` |
| `pi-goal` | https://github.com/kky42/pi-goal | `main` |
| `pi-web-access` | https://github.com/nicobailon/pi-web-access | `main` |
| `pi-extensions-ogulcancelik` | https://github.com/ogulcancelik/pi-extensions | `main` |
| `pi-processes` | https://github.com/aliou/pi-processes | `main` |
| `pi-powerline-footer` | https://github.com/nicobailon/pi-powerline-footer | `main` |

`pi-extensions-ogulcancelik` is a collection; `pi-codex-compaction` lives under its `packages/`.

This directory is not an npm workspace of the root and is outside the root lint and type-check scope.

## Own plugins

| Directory | What it does |
|-----------|--------------|
| `pi-file-sidebar` | File tree docked to the side of the TUI, for picking files into the prompt |

## Pull upstream changes

Run from the repository root with a clean working tree:

```bash
git subtree pull --prefix=plugins/<directory> <upstream>.git main --squash
```

## Use a plugin from this checkout

```bash
cd plugins/<directory> && npm install --ignore-scripts
pi install /absolute/path/to/plugins/<directory>
```
