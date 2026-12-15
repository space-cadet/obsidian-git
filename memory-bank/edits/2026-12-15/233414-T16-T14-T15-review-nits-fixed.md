---
kind: edit_chunk
id: 233414-T16-T14-T15-review-nits-fixed
created_at: 2026-12-15 23:34:14 IST
task_ids: [T16, T14, T15]
source_branch: codex/main-ts-modularity
source_commit: d8b218f0534363ae52b6304914fcac7938ca4e65
---

#### 23:34:14 IST - T16/T14/T15: Fix the four verified review nits
- Modified `src/RemoteOperationController.ts` - Touch the selected repository's views only for operations that target it; wire origin notices
- Modified `src/repository.ts` - Block branch create/switch only on tracked changes and staged additions
- Modified `src/remote.ts` - Trim credentials; report a differing saved origin
- Created `tests/remote-operation-controller.test.cjs` - Cover clone refresh targeting
- Created `tests/remote-setup.test.cjs` - Cover credential trimming and the origin notice
- Modified `tests/repository-isolation.test.cjs` - Cover untracked files and branch switching
- Modified `memory-bank/tasks/T16.md` - Mark the nits fixed
- Modified `memory-bank/tasks/T14.md` - Update nit status
- Modified `memory-bank/tasks/T15.md` - Test count 146
- Modified `memory-bank/sessions/2026-12-15-night.md` - Follow-up record
- Modified `memory-bank/activeContext.md` - Current state
- Modified `memory-bank/changelog.md` - Fix entry
- Modified `memory-bank/session_cache.md` - Refresh timestamp
- Modified `memory-bank/tasks.md` - Refresh timestamp
