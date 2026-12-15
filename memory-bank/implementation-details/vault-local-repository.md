# T3: Vault and Local Repository

*Last Updated: 2026-12-15 23:18:27 IST*

## Purpose

Connect the new plugin to the vault and expose the smallest useful local Git
state to the feature components.

## Initial scope

- Vault file access
- Repository discovery
- Explicit repository initialization
- Current branch and local status

## Implemented state

The plugin validates a vault-relative repository path, reads it through the
Obsidian vault adapter, and reports repository presence, branch, and HEAD
without writing files. The filesystem bridge filters missing entries from
adapter listings and reuses validated stats for the following Git calls,
avoiding transient `ENOENT`/`lstat` failures from stale mobile paths. Explicit
repository initialization remains pending.

## KISS boundary

Keep filesystem and Git access behind small interfaces. Do not add repository
repair, background polling, or broad health machinery before a real workflow
needs it.

## Completion evidence

The plugin can identify a local repository and report its basic state without
changing files during a read.

## Packed object status — 2026-11-28

Status reads previously failed when `HEAD` existed only in a packed object:
the adapter bridge's relevance filter hid `.git/objects/pack` entries from
Git's metadata walk. Metadata-directory listings now expose pack and index
files to Git while keeping `.git` excluded from working-tree paths. A regression
test deletes the loose object and confirms the packed `HEAD` still reads.

## 2026-12-15 Racy-clean entries, discard and index repair

- Fast status scan: an index entry is trusted by size and mtime only when its mtime is strictly older than the index file's own mtime; otherwise the file is hashed.
- `discardChanges` (`src/repository.ts`) validates every path first, then runs a forced checkout from HEAD for tracked files and `trashSystem` with a `trashLocal` fallback for untracked ones. Staged additions and `.git` paths are rejected.
- `src/IndexRepair.ts`: health states healthy, missing, empty, invalid (a repository with no commits and no index file is healthy). Rebuild refuses a healthy index or an existing `index.lock`, copies the old index to `.git/index.obsidian-git-backup-<ms>`, resets the index to HEAD (staged selections are lost, working files untouched) and restores the original on failure. Restore puts back the newest backup after saving the current index as `index.obsidian-git-pre-restore-<ms>`.
- isomorphic-git retries a failed file write once; failure-injection tests must fail every write except the rollback.
- Verified with an in-memory adapter only; installed-host and mobile behaviour unchecked.
