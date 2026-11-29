# T10: Platform Integration and Verification

*Last Updated: 2026-11-29 14:32:06 IST*

## Purpose

Confirm that the completed components behave in the actual Obsidian hosts.

## Initial scope

- Desktop Obsidian
- Android Obsidian
- iOS Obsidian where available
- Build and archive checks
- Basic install and reload checks

## KISS boundary

Test the workflows users actually perform. Do not create a large compatibility
matrix before a platform-specific failure is observed.

## Completion evidence

Each supported platform has recorded results for loading, configuration, local
changes, commit, and the remote workflow that the platform supports.

## Current evidence

TypeScript, production-build, and whitespace checks passed locally. GitHub
build-and-release workflows passed for the sidebar, local repository, activity,
updater, and sidebar Settings changes. The user installed the pushed build and
verified the Log and Changes behavior.

## Current session evidence

- 2026-10-31: Installed the current working-tree plugin assets in the open
  `typora-notes` vault and reloaded Obsidian 1.14.5. The plugin loaded; the
  repository selector, Add/Clone actions, add-folder picker, clone setup form,
  and branch manager rendered. No repository or branch was changed and no Git
  operation ran. This is UI smoke only; desktop core workflow and Android/iOS
  acceptance remain open. A follow-up build changed the selected-root Settings
  label from “.” to “Vault root”; the refreshed text was verified live.
- pnpm 9 `install --frozen-lockfile` and the production build passed.
- The temporary local Git flow passed through untracked, staged, committed, and
  clean states.
- Mobile initially exposed `Buffer is not defined`; the Buffer polyfill fix was
  pushed in `8a90e91`, after which the user observed the Changes panel rendering.
- The user verified the pushed Remote commits view and confirmed that Pull and
  Push work from the Changes toolbar.
- Earlier platform-specific results were not identified in the current evidence.
  The 2026-11-28 Android install/reload smoke is recorded below; complete
  platform workflow acceptance still needs separate results.
- The final tuning sequence passed the production build and `git diff --check`;
  local HEAD and `origin/codex/kiss-restart` both resolve to `574633a`.
- Latency evidence remains diagnostic: controlled cold/warm measurements in the
  large `typora-notes` vault and explicit host identity records are still open.

- The from-scratch rewrite is now the `main` branch. The previous main history
  is preserved as `main-before-kiss-restart`; redundant rewrite branches remain
  only as historical references.
- The main development-build workflow correction is in `97210c3`, and the
  current source/build parity is `f67860e` on local `main` and `origin/main`.
- The user confirmed the force-sync button icons and muted-red colors render on
  desktop and mobile. Desktop Force Push reached the remote successfully.
- The user confirmed mobile Force Pull completed after the compatibility fix;
  it reset local `main` to `f0201a9` and reported one skipped note whose `?`
  filename cannot be created on that mobile filesystem.
- These are user-reported installed-host checks for the tested actions; they do
  not close the separate Android/iOS identity, install/reload, or large-vault
  acceptance gates.

## 2026-11-28 Android install/reload

Installed the working-tree `main.js`, `styles.css`, and `manifest.json` directly
in the `typora-notes` vault's plugin folder on a OnePlus Nord 4 (CPH2661), then
reloaded the full Obsidian app. The build and 59-test suite passed during this
session. This is Android install/reload evidence; no complete multi-repository
workflow or iOS acceptance was recorded. The Obsidian version was not captured.

The plugin updater's GitHub API request returned an unauthenticated rate-limit
error; the direct install worked around it and did not verify updater behavior.

## 2026-11-29 Android adb install and scan timing

- Pushed `main.js`, `styles.css`, and `manifest.json` via `adb` to `/storage/emulated/0/Notes/typora-notes/.obsidian/plugins/obsidian-git-sync/` on OnePlus Nord 4 (`CPH2661`) and restarted `md.obsidian`.
- Verified `FastStatusScanner` + `ChangesSnapshotCache` live in `activity.log`: cold startup scan dropped from `11,486 ms` (`205` directory lists, `229` boundary checks) to `2,407 ms` (`1` directory list, `4` boundary checks) with immediate saved preview rendering.
- All 73 automated tests and the production build passed. Visual confirmation of the final collapsible commit composer and compact button sizing push remains pending; iOS and full multi-repository workflow acceptance remain open.

## 2026-11-29 corrected refresh subsystem verification

Installed and restarted on OnePlus Nord 4 CPH2661, typora-notes, using ADB; verified installed main.js SHA-256. Final startup refresh 3.365 s; final consecutive manual calls about 3.3 s each (earlier 4.8 s); targeted refresh 0.66 s. All returned 10 changed files, idle/current state, no Changes error or lingering checking banner. Larger repositories, full multi-repository device workflows and iOS remain unverified.

Plugin files were copied to `/storage/emulated/0/Notes/typora-notes/.obsidian/plugins/obsidian-git-sync/`. Final installed main.js SHA-256: `0807345a476f129a76e24be0e2863cf0a776dc2fb76c02755ebe4ad95bb00abf`, matching the host build. Temporary CDP forwarding was removed. Build backups are under `/tmp/obsidian-git-device-backup-20261129/`; these are temporary, not durable release artifacts.
