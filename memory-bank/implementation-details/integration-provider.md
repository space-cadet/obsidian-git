# Integration Provider API

*Created: 2026-09-18*
*Last Updated: 2026-12-15 23:18:27 IST*

## Overview

`plugin.api.integrationProvider` exposes obsidian-git's capabilities to
peer plugins (first consumer: obsidian-ai) under the Integration
Provider API v1 contract. Tools are namespaced (`git.*`) and consumed
through obsidian-ai's provider registry.

## Capability Surface

| Capability | Risk | Notes |
|------------|------|-------|
| `git.repositories` | read | Registered vault repositories and selected repository |
| `git.status` | read | compact text status |
| `git.changed_files` | read | changed file list |
| `git.log` | read | commit history |
| `git.commit_changes` | read | files changed in a commit; accepts short hashes via `expandOid` |
| `git.diff` | read | staged, unstaged, or ref-range patch; optional path filter |
| `git.diff_stat` | read | displayed-hunk line counts per file |
| `git.stage` | write | explicit vault-relative paths only; missing paths stage as deletions (no stage-all) |
| `git.unstage` | write | explicit repository-relative paths; preserves working copies |
| `git.restore` | destructive | restore explicit files from the index after `confirmed: true`; preserves staged changes |
| `git.commit` | write | requires message; returns hash; author from Git Sync settings |
| `git.pull` | write | reuses the plugin's pull/auth path |
| `git.push` | write | reuses the plugin's push/auth path |

Read results are compact text. Missing-repo and missing-arg cases return
actionable errors, not throws.

## Architecture

- `src/integrationProvider.ts` — provider surface; registers the
  capabilities and formats results.
- `src/repository.ts` — `stageFile` routes missing paths to `git.remove`
  (T11); `readCommitChanges` resolves short hashes (T12); shared
  snapshot cache (T13) with invalidation on stage/unstage/restore/commit/pull/push
  (extended by T39b).
- Registration from `src/main.ts`; successful `git.stage` calls notify open Git Sync views with the affected paths.

## Changes View Refresh

Integration staging refreshes the open Changes panel automatically. Paths already in its cached Changes list update their staged state in memory, with no extra vault status read. Paths absent from the list use a path-scoped status read. Notifications queue behind an in-progress repository refresh and then reconcile against its result; if there is no cached Changes baseline, the view performs a Changes-only status scan without rereading commit history. With no open Git Sync view, staging does not trigger UI reads.

## Snapshot Cache Discipline

Read capabilities share one cached repository snapshot (T13). Every
mutation capability **must** invalidate it — a stale snapshot silently
serves wrong status/log data to the consumer. Current invalidation
points: stage, commit, pull, push.

## Evolution

- 2026-09-18 `a6f636b` (T12): read-only provider slice.
- 2026-09-18 `056c620` (T13): shared snapshot cache across reads.
- 2026-09-18 `2e4f1d9` (T39b): write tools (stage/commit/pull/push) +
  pull/push cache invalidation.

## Boundary

Credentials and auth never leave obsidian-git. The provider only wraps
operations the plugin already performs for its own UI; obsidian-ai's
auto-execute toggle is the approval gate on the consumer side.

## 2026-11-28 capability notes

The provider now registers 13 capabilities across repository listing, reads,
local writes, and remote sync. `git.diff` compares tracked worktree-to-index,
index-to-HEAD, or two refs; untracked files are excluded. Path filtering is
available, with a 200-file walk cap and explicit partial-output notice at the
requested character limit (1,000–50,000 characters). Diff hunks are a single
contiguous replacement block, so counts may be coarse for non-adjacent edits.

`git.unstage` accepts explicit repository-relative paths and preserves the
working copy. `git.restore` writes the index version to those paths, requires
`confirmed: true`, and preserves staged changes. Both use the provider's
repository context and refresh the open Changes view. Broader tools such as
show, blame, reflog, stash, clean, branch, fetch, remote, tag, and conflict
resolution are not implemented yet. Note snapshots, per-note history,
note-aware commits, folder-scoped actions, ignore defaults, rendered wiki-link
diffs, and pre-commit link checks also remain open product work.

## 2026-12-15 Refresh after write tools

`git.stage`, `git.unstage` and `git.restore` call `refreshIntegrationStage`, which reconciles the touched paths. `git.commit`, `git.pull` and `git.push` now call `refreshIntegrationRepository(repositoryPath, kind)`: commit and pull run a full refresh of that repository's Changes store, push refreshes only open remote-history views. A repository whose store was never opened is left alone, so an agent working in a closed repository does not trigger a scan. Discard-from-HEAD is not a provider capability.
