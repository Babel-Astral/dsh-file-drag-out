# dsh-file-drag-out

[中文](README.zh.md) | English

Press and hold a file inside DSH, then **drag it into another app** (QQ, WorkBuddy, Explorer, the
desktop, …) — just like dragging a file in Explorer.

## Why this is needed

The desktop app already has the whole capability wired up — nobody just hooked a caller to it:

| Layer | What already exists |
|---|---|
| Main process | `ipcMain.handle('dsh-desktop:file-drag-{prepare,start,release,cancel}')` → `webContents.startDrag({file, icon})` |
| preload | `window.dshDesktop.fileDrag.{prepare, start, cancel, release}` |
| Host | `resolveDragResource(address)` — only accepts `dsh-resource://file/session/<sessionId>/<relative path>` |
| front end | **no caller at all** |

So dragging out is not missing — only a "person to press the button" is. This plugin is that
person: it adds exactly two things — a Host route that translates a path into a session address,
and a set of press/drag event listeners.

## How to use

1. **Hold** the mouse on a file for about 0.3 s (a file in the sidebar "Files" tree, or a file card
   in the conversation). The cursor becomes a grab cursor and the file icon is prepared in the
   background.
2. Keep holding and move — the system drag takes over. Drop it on QQ / WorkBuddy / Explorer.

Esc, or releasing without moving, is an ordinary click — nothing is dragged.

## Scope

- **Desktop app only.** Open the UI in a browser at `http://127.0.0.1:<port>` and there is no
  preload, no `window.dshDesktop`; the plugin silently installs no listeners (no click stealing,
  no errors).
- What you drag out is the **real file on disk** (the original in the workspace), not a copy.
- One file per drag. Multi-file batch dragging needs main-process support; this plugin doesn't do it.

## Structure

```
index.js    Host half: GET /dsh-file-drag-out/resolve?path=&sessionId=
            → find the owning workspace root → relative path → dsh-resource address + MIME
            GET /dsh-file-drag-out/status → for self-checks, lists detected workspace roots
client.js   Browser half: hold → resolve address → fileDrag.prepare → start once moved
            (also registers a zero-size header component to place the current sessionId in the DOM)
```

Path sources, in priority order: the sidebar file tree's `data-files-path` (file rows only) → the
artifact card's `title` (absolute path built from cwd) → the review panel's `data-review-file` →
walk up to any ancestor with a path-bearing `title`.

## Known limits

- On Windows, during `startDrag` Electron itself cannot be the drop target
  ([electron#7118](https://github.com/electron/electron/issues/7118)), so dragging back into DSH's
  own composer does not go this way — that is handled by the official input channel, unrelated here.
- If the file name contains `:` `?` `*` and the like, the main process's filename validation will
  treat it as a mismatch and the drag fails quietly (it will not drag the wrong file).

## Self-test

```bat
set ELECTRON_RUN_AS_NODE=1
"E:\deepseek\DeepSeek Harness.exe" selftest.mjs
```

## License

MIT
