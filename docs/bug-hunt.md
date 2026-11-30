# Bug hunt: findings and fixes

A read-through of the live code paths (Files, desktop, trash, archives,
snapshot import, NetBSD disk handling, Preview), with each claim checked
against the code or the real ZenFS library where possible.

Limit: no real browser was available in this sandbox (no Chromium, and the
Playwright download host is not on the allowed list), so nothing here was run
in a browser. The UI smoke test is jsdom-based. Each fix is covered by a Node
test that runs the real module against in-memory ZenFS.

## Ranked findings

### 1. Rename silently overwrote an existing file (fixed, live data loss)

- **Where:** `src/apps/files.ts` (Files → Rename), `src/core/desktop.ts` (desktop icon → Rename), both via `vfs.renamePath`.
- **Evidence:** `vfs.renamePath` is `fs.promises.rename`, which replaces the destination without warning. Checked against `@zenfs/core`: renaming `a.txt` onto an existing `b.txt` left `b.txt` containing `AAA` and the original `b.txt` content was gone.
- **Who hits it:** anyone who renames a file to the name of another file in the same folder.
- **Fix:** new `src/core/entry-names.ts` → `renameEntry()`. A name collision with a file asks first (the same "Replace" confirmation the upload path already uses). A collision with a folder is refused and never asked about. Declining leaves both files untouched.
- **Confidence:** high (reproduced).

### 2. Rename accepted `/` and `..` in the new name (fixed)

- **Where:** same two call sites.
- **Evidence:** the Files Rename dialog passed the typed text straight into `join(cwd, name)`. Upload validated names (`src/apps/files.ts`, around the import loop) and rename did not.
- **Fix:** `entryNameProblem()` refuses empty, `.`, `..`, names containing `/` or `\`, and NUL, with a reason shown to the user.
- **Confidence:** high (code read; the test suite covers `../escape.txt`).

### 3. Trash restore overwrote a file now at the original path (fixed, live data loss)

- **Where:** `src/core/trash.ts` → `restore()`.
- **Evidence:** `restore` renamed the trashed item straight back to its original path. If you trash `notes.txt`, create a new `notes.txt`, then restore the old one, the new file was replaced with no warning.
- **Fix:** restore now uses `freeSiblingPath()`: `notes (2).txt` beside the new file. The original name is used when it is free, and the restore message reports the actual path.
- **Confidence:** high (logic; covered by the restore checks in `tools/test-entry-names.mjs`).

### 4. Archive extraction could not detect existing files (fixed, latent)

- **Where:** `src/core/archive-fs.ts` → local `exists()`.
- **Evidence:** the helper called `vfs.exists()` and then returned `true` unconditionally. `vfs.exists()` returns a boolean and does not throw, so the helper always said "exists". With `overwrite: false`, every entry was skipped.
- **Who hits it:** no current caller. All three callers (`files.ts`, `ps2-library.ts`, `viewer.ts`) pass `overwrite: true`, so this is a trap for future callers. Fixed for correctness.
- **Confidence:** high. The end-to-end test in `tools/test-entry-names.mjs` fails on the old code (`files=0`) and passes on the new code.

### 5. Preview reads whole video files into memory (trade-off, not fixed)

- **Where:** `public/preview/app.js` → `showVideo()`, changed in the Safari fix (PR #111).
- **Evidence:** video is now fetched in full and played from a blob URL. The service worker already buffers whole files, so peak memory for a large video is roughly double the file size during load. Before the change, the `@open` URL was used with no Range support, which made Safari fail to play at all.
- **Decision:** left as is. The alternative is Range-aware streaming from the service worker, which means changing the access path. That should be its own change with a real Safari test.
- **Confidence:** high that the cost exists; the size at which it bites is unmeasured.

## Latent or low, not fixed

- **`src/bridge/union-fs.ts` whiteouts:** `unlink`, `rmdir` and `rename` do not whiteout the base-layer copy when an upper copy also exists, so a deleted file can reappear, and `rename` leaves the old name visible. The file header says `createUnionFs` is retired and no shipped code constructs it, so there is no user impact today. Fix before anyone reuses it.
- **Service worker `ask()` (`public/app-sw.js`):** on timeout the `MessageChannel` port is not closed. A small leak per timed-out request. Low.
- **Trash index (`src/core/trash.ts`):** `moveToTrash` does read-modify-write on the index file. Two moves that finish close together can lose one index record. The item stays in the trash; only its "restore to" location is lost, and restore falls back to Home. Low.
- **`fs-apps.ts` reply fallback:** the `controller.postMessage(msg)` branch when there is no port is unreachable, because the service worker always sends a port. Harmless.

## Checked and ruled out

- **`JSON.parse` on user-writable files:** every call site in `src/` is inside a try/catch or has a fallback (`settings.ts`, `desktop.ts`, `fs-apps.ts`, `union-fs.ts`, `ps2-library.ts`, `launcher.ts`, `app-shortcuts.ts`, `filetypes.ts`, `desktop-apps.ts`).
- **Archive path traversal:** `safeRelative()` in `archive-fs.ts` rejects `..`, NUL, and empty parts, and the gzip fallback is safe.
- **Snapshot import:** it overwrites by design, and the Settings dialog says so before it runs. Paths outside the tree are refused.
- **Trash wiped at boot:** a documented rule. The "Move to Trash" dialog says the trash is emptied when Dragon86 is next opened.
- **NetBSD disk install:** the Store only offers Install when no disk is present (it shows Open and Uninstall otherwise), so a working image cannot be overwritten by a re-install. The failure path that removes a partial image only runs during install.
- **Guest 9P `rename`:** overwrites, as POSIX requires for Linux guests. Expected.

## Tests

- `tools/test-entry-names.mjs` (new, 28 checks, added to `tools/run-unit-tests.mjs`): name validation, collisions with files and folders, declined and confirmed replace, the `../` name, trash restore to a free name, and extraction without overwrite.
- `npm run build`, `npm run test:unit` (22 suites), `npm run test:ui`: all pass.
