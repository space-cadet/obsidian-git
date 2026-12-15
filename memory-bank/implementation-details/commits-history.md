# T6: Commits and History

*Last Updated: 2026-09-07 05:29:49 IST*

## Purpose

Show existing local and fetched remote commit history, including when the
repository has no configured or reachable remote.

## Implemented state

- The local repository bridge reads 100 commit summaries per page through
  `isomorphic-git` `log` without eagerly calculating changed-file metadata.
- The Commits tab renders a Local/Remote source switch using the same visual
  language as the reference layout.
- Local commits show the first-line message, abbreviated hash, author, relative
  time, and a `LOCAL` badge in a vertical timeline.
- Selecting a commit expands its full message, author, timestamp, full hash,
  and lazy-loaded changed files with Added/Modified/Deleted markers.
- An empty repository reports `No local commits yet.` instead of treating the
  expected no-commit state as an error.
- Remote history reads the fetched `refs/remotes/origin/<branch>` tracking ref
  and uses the same timeline and expanded details as Local history.
- Remote commits use an `ORIGIN` badge; an unfetched branch has an explicit
  state prompting the user to Fetch.
- The repository context header reports the comparison state when fetched
  local and remote history is available.
- Local and remote sources have independent pagination and “Load more commits”
  controls. Expanded commit details load changed files lazily and cache them.

## KISS boundary

History is read-only and paginated at 30 commits per source. A bounded
persistent cache stores commit metadata and requested changed-file lists, but
not note contents or full patches. Branch trees remain out of scope.

## Verification

- Production TypeScript/bundle build passed.
- `git diff --check` passed.
- The local history API returned three commits and changed-file counts from the
  current repository without using its configured remote.
- The user verified that the local Commits display works in the pushed build.
- The user verified that the Remote commits display works in the pushed build.
- Installed-host verification of the complete history workflow remains a
  separate platform record.

## 2026-11-28 Persistent history cache and mobile layout

Commit summaries and changed-file lists are persisted as bounded metadata in
Obsidian local storage; note contents and full patches are not cached. The cache
keeps at most 12 history windows, 24 ref previews, and 100 detail lists within
a 1 MB budget. It validates stored commit identifiers and file records before
use. The page size is now 30, and the compact Local/Remote selector stays below
the Commits heading.

The user still sees Remote history load again on each visit. A cached preview
can appear before ref validation, but the repeated load behavior remains open
and should not be described as fixed. Keep the “Changes need refreshing” state
separate from history-only refreshes unless the working tree is actually stale.
