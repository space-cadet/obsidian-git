# Active Context

*Last Updated: 2026-12-15 23:34:14 IST*

## 2026-12-15 23:18 IST — Branch review, fixes and PR preparation

- `codex/main-ts-modularity` (20 commits ahead of `main`, 0 behind) was reviewed end to end. Added: racy-clean scan fix (T3), discard changes (T4f), index check/rebuild/restore (T3), and fixes for four verified review findings (imported credential references, stale Changes after integration commit/pull/push, lost metadata requests in the Changes store, stale operation settings). 134 tests, type check and build pass.
- Codex's two P2 findings on PR #2 (history read never retried after a refresh; stale history after a branch switch) are fixed and tested (T6). The four earlier review nits were verified, all real, and are now fixed with tests (T16); `origin` is reported, not rewritten.
- Not verified anywhere: installed Obsidian, Android beyond the single earlier vault, iOS, network remote operations, the new discard and Repository repair UI. Four review nits remain open (see T16).
- Merge-pull: staged plan in T16 (clean merge that aborts on conflict first). `GitSyncView.ts` extraction deferred to a change after this merges.
- Next: push, open the PR (user requested both), smoke-test the new UI on desktop, then T16e stage 1.

## 2026-11-29 14:32 IST — Scanner correctness and refresh rewrite

- User authorized scanner fixes, ADB installation, the refresh subsystem rewrite, and this Memory Bank closeout.
- Fixed all four reproduced ignore/discovery bugs. Added DirectoryMetadata to retain fresh native metadata with public fallback, reducing separate Android stat calls from 2,831 to two or three.
- Added RepositoryChangesStore; main.ts owns stores and events, and GitSyncView subscribes. Full/path/verification operations, request merging, stale-result rejection, background timing, metadata invalidation and partial-stage commit reconciliation now have focused tests.
- Final validation: 106 tests, TypeScript checking, production build and git diff --check pass.
- Final Android build installed and checksum verified. Startup 3.365 s; final warmed manual calls approximately 3.3 s each, with an earlier 4.8 s run; single-file refresh 0.66 s. Ten changed files, no error or lingering checking banner.
- Larger-repository scaling, closed-app/external-edit device scenarios, full multi-repository acceptance and iOS remain open. Commit-history extraction remains separate.
- Source and records remain uncommitted; no push or version bump. Preserve `.codex-attachments/` outside commit scope.

## Current Focus — 2026-11-29

- **T1/T3/T4/T5/T6/T8/T10/T14/T15** — Added `ChangesSnapshotCache` (immediate saved preview on `view-open` + persisted `HEAD`-vs-index delta) and `FastStatusScanner` (cached `HEAD` tree, direct `.git/index` v2/v3 parser, compiled `.gitignore` with ancestor/`dir/*` pruning, and `loadedStats` shortcut with dotfile checks). Android cold startup scan in `typora-notes` dropped from `11.5s` (`205` directory lists, `229` boundary checks) to `2.4s` (`1` directory list, `4` boundary checks). Added collapsible top commit composer, compact mobile buttons, page-specific top `...` overflow menus (`Changes`, `Commits`, `Log`), `Select all` toggle, `Invert selection`, `FileDiffModal`, and Log export/clear. All 73 tests and production build pass; installed on Android (`CPH2661`) via `adb`.

## Current Focus — 2026-11-28

- **T4/T3/T10/T14/T15** — Changes scanning remains too slow on Android even after optimizations: 10.4 seconds for initial view open and about 26.8 seconds for explicit refresh in the current vault. A focused repository-scoped state/reconciliation rewrite is the next performance task; larger-repository acceptance is still open. Latest synthetic/local test run reported 66 passing.

- **T4/T6/T10/T16** — Mobile Changes and Commits layouts are compact, with a
  one-line repository header, visible row staging shortcuts, and no fixed
  bottom action bar. Android installation and full-app reload were recorded;
  full multi-repository acceptance is still open.
- **T6** — Commit history has a bounded persistent metadata cache and 30-item
  pages. The user still sees Remote history reload on every visit; this remains
  the immediate unresolved issue.
- **T12/T39b** — The provider now includes diff, diffstat, unstage, and confirmed
  restore tools. The larger requested tool and note-aware workflow list remains
  incomplete.
- **T3/T5/T14/T15** — Packed-object status handling, operation-level Log
  summaries, two focused helper modules, and added regression coverage landed.
- **T9** — GitHub's unauthenticated API rate limit blocked updater discovery on
  device; direct plugin-folder installation bypassed the updater.
- **T17** — Branch/tag and restore-from-commit items remain open as before.

## Prior Focus — 2026-10-31

- T16/T17 multi-repository source work, T14 modularity, and T15 test coverage
  remain active. Existing repository, clone, branch, index-restore, mutation
  coordination, and migration work is recorded below.

## Current State

On 2026-11-28, mobile Changes/Commits controls were tightened, a persistent
history metadata cache was added, and full refresh handling was fixed for a
temporarily detached mobile sidebar. The page size is 30. The user still reports
Remote history loading again on every visit; the cache has not resolved that
behavior. The “Changes need refreshing” prompt seen during the remote-cache flow
also needs its trigger clarified. `pnpm test` passed 59 tests with the production
build. The build was installed into the Android vault plugin folder and the
full Obsidian app reloaded; this was not full multi-repository acceptance.

The integration provider now exposes `git.diff`, `git.diff_stat`, `git.unstage`,
and `git.restore`, alongside repository listing and existing capabilities.
Automatic note snapshots, per-note history, note-aware commit messages,
folder-scoped actions, ignore defaults, rendered wiki-link diffs, pre-commit
link checks, and the remaining Git tools are still unimplemented.

The source now contains multi-selection, filtering/sorting, file overflow
actions, targeted Changes reconciliation, paginated Activity and commit
history, retained remote progress/results, and a manual full-refresh policy.
Changes refreshes defer local and remote commit history until the Commits tab
is opened; the full Changes scan remains the main measured latency cost.
Activity is persisted as bounded plain text in `activity.log`; commit details
load lazily, and Pull/Clone expose an explicit Changes-needs-refresh state.
The filesystem bridge filters stale adapter paths and reuses validated stats.
The Changes panel now renders filtered changes as nested folders and files;
folder selection and selected staging actions cover only currently visible
files. The user approved the tree mockup saved at
`memory-bank/assets/changes-tree-mockup.png`. `pnpm build` passed for the tree
and integration-stage refresh updates; installed desktop/mobile and live
Obsidian acceptance remain open. Provider staging updates known paths locally
and reads only unknown paths by path, avoiding a new full Changes scan.
The rewrite is published from `main`. On 2026-09-18 the provider delivery
landed: `plugin.api.integrationProvider` exposes git.status/changed_files/
log/commit_changes plus write tools git.stage/commit/pull/push, with a shared
snapshot cache invalidated on every mutation. Deleted-file staging now routes
missing paths to `git.remove`. Verified end-to-end from obsidian-ai (17-check
smoke: deletion staging, commit hash == HEAD, cache invalidation). Remaining
work is Changes revert, renaming or removing remote filenames that mobile
cannot create, Log clear/export, cancellation only with a tested abort path,
remote edge cases, and controlled cold/warm timings in the large target vault.

The Changes panel now has a configurable background refresh delay (Off, 5,
15, 30, or 60 seconds). While its view is open but inactive, vault file events
are coalesced and only affected repository paths are checked after the quiet
period; returning to the view flushes pending paths immediately. This avoids
periodic full-vault scans. Production build passed; live Obsidian behavior has
not yet been verified.

T16 source now includes a schema-v2 repository registry, sidebar selector,
add/open/initialize and clone flows, selected-repository settings, per-repository
SecretStorage references, local branch controls, and selected index restore.
Local Git operations and provider calls carry explicit roots; remote requests
capture repository-specific settings and credentials. Same-root writes
serialize, overlapping roots are blocked, and sibling repositories can mutate
independently. The parent filesystem bridge excludes nested Git roots and
push/pull preflight paths before changing the parent checkout.

`pnpm test` passed 25 tests and the production build on 2026-10-31. Coverage
includes two independent local repositories, provider repository IDs, index
restore, local branch switching, nested boundaries, packed refs, path safety,
and mutation coordination. The current working-tree build was installed into
the open `typora-notes` vault and Obsidian 1.14.5 reloaded. The plugin loaded its
schema-v2 registry; the Vault root selector, Add/Clone controls, folder picker,
clone form, and branch manager rendered. No repository, branch, or Git state was
changed, so this is UI smoke rather than multi-repository workflow acceptance.
The follow-up Settings build now displays “Vault root” instead of “.”; the
updated label was confirmed after reload. The 25-test suite was not rerun for
this presentation-only change; `pnpm run build` passed.
The active vault's root is already a repository, so parent/child protection
prevents adding a nested test repository there. Named remotes/upstreams, T16e
merge recovery, tags, full branch management, commit-based restore, remote
tests, full desktop workflow, Android/iOS acceptance, and T14 history extraction
remain open.

## Current Decisions

- Tasks are organized by app component, not abstract project goals.
- Keep the task tree shallow and the implementation direct.
- Do not add edge-case machinery without a demonstrated need.
- Keep vault-wide Changes scans explicit; use known-state or targeted
  reconciliation for successful mutations and surface uncertainty visibly.
- Background refresh is event-driven and path-scoped; do not add periodic
vault-wide status scans.
- T14 history extraction belongs with T16c; Changes and refresh extractions
  follow the feature seams that require them.
- T15 feature tests belong beside T16/T17 features; shared tooling, CI, and
  evidence ownership remain in T15.

The first T14 source-organization pass moved plugin-data handling, the Settings
tab, the sidebar view, remote-operation coordination, dialogs, and focused
Activity/Commits renderers out of `src/main.ts`. The 2026-10-31 review extracted
selection and Changes snapshot helpers. This T16/T17 pass added canonical
repository paths and a shared mutation coordinator; `GitSyncView` still owns
history state, so T14's history-controller extraction remains open. All 25
tests and the production build passed; a follow-up Settings label fix also
passed `pnpm run build`. The installed desktop UI smoke is recorded under T10;
full repository workflow and mobile acceptance remain open.
- Treat mobile-incompatible remote paths as an explicit compatibility boundary:
  skip and report them on mobile, while preserving complete checkout behavior
  on desktop.
- `git.stage` keeps its explicit vault-relative path contract; `git.unstage` and
  `git.restore` use explicit repository-relative paths, with confirmation for
  restore. No stage-all tool is exposed.
- The snapshot cache must be invalidated by every new mutation capability.

## Next Actions

1. Design and implement a repository-scoped Changes state/scanning owner with
   startup reconciliation, path-scoped updates, and authoritative full-scan
   fallback; measure larger repositories under T10 and add T15 coverage.
2. T16d/e: add named remote/upstream controls and scoped merge/conflict recovery
   with focused remote and recovery tests.
3. T16b/T17: add remote default-branch/shallow clone handling, tags, branch
   rename/delete/tracking, and restore from a chosen commit as capacity allows.
4. T16c/T14: extract history loading/cache/paging behind a repository-scoped
   controller and test late results across repository/ref changes.
5. Complete desktop and Android multi-repository workflow acceptance in a safe
   vault, and record iOS separately under T10.
6. Continue the remaining provider tools and decide whether note snapshots,
   per-note history, note-aware commits, and rendered/link-checked diffs need a
   separate task owner.
5. Keep cancellation and large-vault timing open until a concrete acceptance
   workflow is available.

## T16 Planning — 2026-10-31 13:41:41 IST

- [T16](tasks/T16.md) owns the vault-only, fully mobile multi-repository Git interface. Architecture, workflow/backend limits, and mobile verification are linked from the task.
- Source implementation covers repository selection, initialization, clone,
  local Git operations, repository-scoped remote/provider contexts, and core
  boundaries; advanced remote/merge features and device acceptance remain open.

## T16/T17 Feature Split — 2026-10-31 13:50:23 IST

- T16 is the high-priority core: repository management, clone, changes/commits/history, remote sync, merging/conflicts.
- [T17](tasks/T17.md) is lower priority: local branch management and index-based selected restore have partial source implementations; tags and remaining branch/restore work are open.
- T14 review/extraction and T15 feature tests are integrated with T16/T17; T15 retains the shared test harness, CI gate, and evidence rules.
