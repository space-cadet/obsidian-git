# T4: Changes Panel

*Last Updated: 2026-12-15 23:18:27 IST*

## Purpose

Show local file changes and provide the basic local commit workflow.

## Initial scope

- Changed-file list
- Stage and unstage
- Commit message
- Commit action

## UI mockups

- [`changes-multiselect-mockup-v1.png`](../assets/changes-multiselect-mockup-v1.png) is the preferred base layout for compact selection actions and multi-selection feedback.
- [`changes-multiselect-mockup-v2.png`](../assets/changes-multiselect-mockup-v2.png) adds the section filter/sort controls, section-specific `+`/`−` actions, and the expanded file overflow menu.

## KISS boundary

Start with a clear list and direct actions. Add selection modes, bulk actions,
review flows, or special recovery only when the basic workflow exposes a need.

## Completion evidence

The user can edit a vault file, see it in Changes, stage it, commit it, and see
the resulting clean state.

## Implemented state

- The Changes tab reads local status through an Obsidian `DataAdapter` bridge
  backed by `isomorphic-git`; a remote URL is not required.
- It renders changed files, individual Stage/Unstage controls, a commit message
  field, commit identity settings, and a Commit action.
- Its fixed bottom action bar exposes Pull, Push, and Fetch for the configured
  remote, keeping remote synchronization next to the Changes workflow.
- The approved mobile layout uses grouped staged and uncommitted sections,
  counts, collapsible headers, selection controls, and icon actions.
- Desktop Cmd/Ctrl-click, Shift-click ranges, mobile long-press dragging,
  per-section status filters/sorts, and file overflow actions are implemented.
- `src/ChangeSelection.ts` owns selected paths and per-section range anchors;
  `GitSyncView` handles gestures, visible folder selection, staging, and refresh
  reconciliation.
- `src/ChangeListState.ts` contains pure snapshot updates after staging and
  path-scoped refreshes; `GitSyncView` owns the current snapshot and async reads.
- Changed files render in a collapsible folder tree inside their Staged or
  Uncommitted Changes section. Folder selection adds or removes its descendant
  changed-file paths in the existing selection set; a mixed selection uses a
  partial checkbox. The tree is built after status filtering, so folder counts,
  checkbox state, and folder selection cover only currently visible matching
  files. Bulk selected actions likewise operate on the visible selection.
- The approved tree mockup is `../assets/changes-tree-mockup.png`.
- Stage and unstage refresh only the Changes content while preserving the
  panel shell, active control, commit-message focus, and scroll position. A
  later mobile check found that full repository refreshes still rebuilt the
  visible Changes state; those refreshes now update the existing shell in
  place and restore scroll after layout.
- Pull and Push are connected to the shared remote operation queue and emit
  Activity diagnostics while they run; Settings remains configuration-only.
- Force Pull and Force Push sit beside the normal Pull and Push actions. They
  use explicit confirmation, icon-only buttons, known-rendering arrow icons,
  and a muted red destructive color that remains visible without hover.
- Full vault-wide Changes scans are authoritative but manual: they run on
  initial/context refreshes or explicit Refresh. Successful known mutations
  reconcile local state, while uncertain states show “Changes need refreshing”.
- Successful integration-provider staging notifies open Git Sync views. Known
  paths update in memory without another status read; unknown paths use a
  path-scoped read, and queued notifications apply after an active full refresh.
- The local integration flow passed: untracked -> staged -> committed -> clean.
- A mobile `Buffer is not defined` failure was fixed with the browser Buffer
  polyfill recorded in commit `8a90e91`.

## Remaining evidence

The user verified the pushed Changes build, including staging behavior, working
Pull and Push toolbar actions, scroll preservation, and the in-place refresh
correction. Revert remains a planned refinement; selection, filtering, sorting,
overflow actions, and targeted reconciliation are implemented.

Deleted-file staging was fixed under T11: `stageFile` routes missing worktree
paths through `git.remove`, including individual and bulk Changes actions.

The folder-tree and integration-stage refresh implementations passed
`pnpm build` with host access. Installed desktop and mobile visual acceptance,
and live integration staging in Obsidian, remain open.

## 2026-11-28 Mobile controls and refresh

The compact mobile layout keeps repository actions above the file list and
provides direct Stage/Unstage shortcuts on file rows and folder groups. The
fixed bottom toolbar was removed to reclaim viewport space. Full refresh no
longer abandons work when Obsidian temporarily detaches the sidebar DOM; the
refresh generation still rejects stale repository results.

The user saw “Changes need refreshing” during the remote-cache flow. Its exact
trigger and relationship to repeated Remote history loads remain unresolved.
The current Android install was reloaded successfully, but this does not yet
record full Android workflow acceptance.

## 2026-11-28 Status scan performance and redesign

The initial Android scan was measured at 25.4 seconds, then 14.9 seconds, then 10.4 seconds in successive builds. The latest pass reused Obsidian-loaded file and folder metadata, shared Git tree reads, and pruned ignored paths before filesystem metadata checks. Requests fell from 3,326 to 353, and the scan still returned the same seven changes as an explicit refresh. An explicit refresh separately took 26.8 seconds. These are single-vault observations, not acceptance for larger repositories.

A focused redesign remains necessary. The current read waits for a full status walk, so it scales with repository contents. Plan a repository-scoped Changes state and scanning owner that reconciles saved state at startup, updates known paths after vault events and Git operations, and falls back to a full authoritative scan when state is uncertain. Keep the previous list visible while checking. Preserve staged/index distinctions, deleted and hidden files, ignore rules, changes made while Obsidian was closed, nested repository boundaries, and repository-switch generation checks. Add timing acceptance for startup, one-file edits, explicit refresh, and larger repositories before claiming the performance issue resolved.

## 2026-12-15 Request merging and discard

`RepositoryChangesStore` keeps one pending request. Merge rules: verify beats everything; full/open absorb the rest; two paths requests union their paths; a metadata request combined with a paths request becomes a paths request that also inspects the repository (`inspect: true`), so a new HEAD or branch is noticed and Changes is marked as requiring refresh. Discard changes (T4f) is offered from the file menu, folder menu and selection toolbar behind a confirmation; tracked files return to HEAD (working copy and index), untracked files go to the trash, staged additions are refused (use Unstage).
