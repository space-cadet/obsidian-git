# Changelog

## 2026-12-15

- Fixed the fast status scan trusting racily clean index entries; such entries are now content-verified. - T3, T4
- Added discard changes (tracked files back to HEAD, untracked files to trash) and Git index check, rebuild from HEAD and restore backup under Settings > Repository repair. - T3, T4
- Imported plugin data can no longer reference arbitrary SecretStorage keys, and imports list the remote URLs they set. - T16
- Integration commit, pull and push now refresh an open Changes list; the Changes store keeps metadata requests queued beside path requests; operations use live settings. - T4, T12, T39b, T16
- Expanded the automated suite to 146 passing tests. - T15
- Fixed the Commits tab staying empty after a refresh landed during a history read, and old-branch history showing after a branch switch. - T6
- A clone no longer resets the selected repository's Changes; untracked files no longer block branch create/switch; remote credentials are trimmed; a differing saved `origin` is reported in Activity. - T16
- Recorded the staged merge-pull plan (T16e). - T16

## 2026-11-29

- Added `ChangesSnapshotCache` for instant saved Changes preview hydration on `view-open` with background reconciliation and persisted `HEAD`-vs-index delta (`headDelta`). - T3, T4, T14
- Added `FastStatusScanner` with cached immutable `HEAD` trees, direct `.git/index` v2/v3 parsing, compiled `.gitignore` ancestor/`dir/*` pruning, and `loadedStats` shortcut with dotfile checks; reduced Android cold startup scan from `11.5s` to `2.4s`. - T3, T4, T10, T14
- Added top-docked collapsible commit composer, compact mobile buttons, active filter chip, `Select all` toggle, `Invert selection`, `FileDiffModal`, page-specific top `...` overflow menus (`Changes`, `Commits`, `Log`), and Log filter/copy/export/clear. - T1, T4, T5, T6, T8
- Expanded automated suite to 73 passing tests and installed on Android (`CPH2661`) via `adb`. - T10, T15

## 2026-11-28

- Tightened the mobile Git Sync header and Changes controls; added direct
  file/folder Stage/Unstage shortcuts and removed the unused bottom action bar. - T1, T4, T10, T16
- Added bounded persistent Local/Remote commit metadata caching, compact
  30-item history pages, and refresh-concurrency fixes. Remote history still
  reloads on each visit in the current device report. - T6, T10
- Added provider `git.diff`, `git.diff_stat`, `git.unstage`, and `git.restore`;
  reduced bulk Activity noise to one operation summary. - T5, T12, T39b
- Fixed status reads when `HEAD` exists only in a packed object; added cache,
  diff, and refresh regression tests. Local suite: 59 tests plus production
  build passed. - T3, T14, T15
- Installed plugin files directly into the Android vault plugin folder and
  reloaded the full Obsidian app. The updater's GitHub API request was rate
  limited; direct installation bypassed it. - T9, T10

## 2026-10-31

- Added a vault-scoped multi-repository registry with legacy migration,
  repository selection, folder initialization/opening, clone flow, and
  per-repository remote settings/credentials. - T16
- Scoped local Git state and integration targets by repository; serialized
  overlapping writes and blocked nested Git roots from parent mutations. - T16
- Added local branch list/create/switch and confirmed selected-file restore from
  the index. - T17
- Added 25 automated tests and made CI run the suite before build artifact
  checks. Desktop install/reload and UI smoke passed; full desktop workflow,
  mobile, and remote acceptance remain open. Settings now labels the vault root
  consistently with the sidebar. - T14, T15, T16, T17

## 2026-09-30

- Added a collapsible folder tree to Changes. Folder selection includes only
  matching files visible under the active status filter; bulk selected actions
  follow the visible selection. - T4
- Refresh open Changes views automatically after integration-provider staging;
  reconcile listed paths locally and query only unknown paths. - T4, T39b

## 2026-09-18

- Stage on deleted files now routes missing workdir paths to `git.remove`,
  fixing Stage/Stage-all/Stage-selected on Deleted rows. - T11
- Added `plugin.api.integrationProvider` (API v1): read-only git.status,
  changed_files, log, and commit_changes with short-hash resolution and
  actionable error cases. - T12
- Provider read capabilities now share a cached repository snapshot. - T13
- Added provider write tools: git.stage (explicit paths, deletions staged),
  git.commit (settings author, returns hash), git.pull, git.push; snapshot
  cache invalidates on pull/push. - T39b

## 2026-09-10

- Promoted the from-scratch rewrite to `main` and preserved the former main
  line as `main-before-kiss-restart`; removed the redundant delivery branch. - T10
- Published main development builds through Browse Builds. - T9
- Added confirmed Force Pull and Force Push actions with distinct muted-red
  icon controls. - T7, T8
- Added recursive nested Git error details and exact DataAdapter failure paths.
  - T7, T8
- Skipped and reported mobile-incompatible checkout paths so Pull and Force
  Pull can complete on mobile; user verification confirmed the behavior. - T7, T10

## 2026-09-07

- Added the latency investigation and tuning record with commit-level evidence,
  explicit refresh policy, verification limits, and a large-vault benchmark plan. - T4, T5, T6, T7, T10
- Added Changes multi-selection, per-section filtering/sorting, file overflow
  actions, and targeted mutation reconciliation. - T4
- Added plain-text Activity persistence, bounded compaction, selectable 100-message
  pages, phase timings, and removed noisy tab/Push scans. - T5
- Added lazy commit details and independent 100-commit Local/Remote pagination. - T6
- Added retained remote phase/result diagnostics and manual Changes refresh states. - T7, T8
- Recorded stale-path filtering and validated-stat reuse for mobile adapter reads. - T3, T4
- Recorded final build, diff, parity, and remaining large-vault/host acceptance gaps. - T10

## 2026-09-06

- Added the Git Sync sidebar shell, repository states, Activity tab, and
  sidebar Open Settings action. - T1, T2, T3, T5
- Added stable/development update discovery, build browsing, transactional
  installation, rollback, and branch development releases. - T9, INFRA
- Recorded local and GitHub build evidence; real-host install/reload checks
  remain open. - T10
- Added the local Changes workflow, including DataAdapter-backed status,
  stage/unstage, commit, and mobile Buffer support. - T4, T10
- Corrected rolling branch-build ordering and timestamp display to use release
  `updated_at`. - T9
- Added Settings auto-save and secure token visibility controls. - T2
- Added the target Changes layout and render-preserving staging updates. - T4
- Added persistent structured Log entries with full timestamps and severity. - T5
- Added the initial remote connection and credential foundation. - T7
- Recorded user verification of the pushed Changes and Log behavior. - T10
- Added versioned plugin-data export/import with optional Activity history. - T2
- Added Local/Remote Commits history and repository comparison states. - T6
- Added Fetch, Pull, Push, and Clone transport flows with queued diagnostics. - T7
- Moved Pull, Push, and Fetch to the Changes toolbar and removed duplicate
  Settings operation controls. - T4
- Fixed Pull author identity and Push request-body handling after user Log
  evidence; the user confirmed both toolbar actions now work. - T5, T7
- Added Git-style progress modals for Fetch, Pull, Push, and Clone with elapsed
  time, retained final state, remote messages, and Activity logging. - T5, T7, T8
- Added operation-specific no-op/ref-update results, commit/file counts, and
  warnings for uncommitted files excluded from Push. - T7, T8
- Added scrollable modal output, subdued progress animation, and in-place
  Changes refreshes that preserve mobile scroll position. - T4, T8

## 2026-09-05

- Started the clean component-based rebuild of Obsidian Git.
- Added the UI shell and Settings panel as the first implementation tasks.
- Archived the previous implementation records outside the fresh Memory Bank.

## 2026-11-29 14:32 IST — Scanner correctness and refresh rewrite

- User authorized scanner fixes, ADB installation, the refresh subsystem rewrite, and this Memory Bank closeout.
- Fixed all four reproduced ignore/discovery bugs. Added DirectoryMetadata to retain fresh native metadata with public fallback, reducing separate Android stat calls from 2,831 to two or three.
- Added RepositoryChangesStore; main.ts owns stores and events, and GitSyncView subscribes. Full/path/verification operations, request merging, stale-result rejection, background timing, metadata invalidation and partial-stage commit reconciliation now have focused tests.
- Final validation: 106 tests, TypeScript checking, production build and git diff --check pass.
- Final Android build installed and checksum verified. Startup 3.365 s; final warmed manual calls approximately 3.3 s each, with an earlier 4.8 s run; single-file refresh 0.66 s. Ten changed files, no error or lingering checking banner.
- Larger-repository scaling, closed-app/external-edit device scenarios, full multi-repository acceptance and iOS remain open. Commit-history extraction remains separate.
- Source and records remain uncommitted; no push or version bump. Preserve `.codex-attachments/` outside commit scope.
