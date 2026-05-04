# filechanges (pi extension)

Tracks files changed (modified/created) by **pi** via the built-in `edit` and `write` tools.

## Features

- Persistent tracking across reloads (baselines stored on disk, not in session)
- Status line + widget listing changed files with diff stats
- `/filechanges` overlay to inspect diffs, accept/decline per-file or all-at-once
- `/filechanges-accept` to accept all changes (keep files, clear log)
- `/filechanges-decline` to revert all changes (restore originals / delete created files)
- Search/filter in the overlay
- Binary file detection — skipped gracefully
- Per-file accept and decline from the overlay

## Usage

1. Reload pi: `/reload`
2. Make changes through pi (using `edit`/`write`)
3. Run:
   - `/filechanges` to inspect, accept/decline per-file or all
   - `/filechanges-accept` to accept all (clear log)
   - `/filechanges-decline` to decline all (revert files)

### Non-interactive usage

If `ctx.hasUI` is false (print/json mode), accept/decline require explicit confirmation:

- `/filechanges-accept force`
- `/filechanges-decline force`

## Notes

- Only tracks changes performed through `edit` and `write` tools.
- Baselines (original file contents) are stored in `{tmpdir}/pi-filechanges/{hash}/{sessionId}/` (e.g. `/tmp/pi-filechanges/a1b2c3d4e5f6g7h8/sid-xyz/`) — scoped per project and session, out of git entirely, auto-cleaned on OS reboot. Concurrent pi sessions on the same project are fully isolated.
- Binary files (detected by null bytes in first 8KB) are skipped.
