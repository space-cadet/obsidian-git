const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { normalizeRepositoryRoot } = loadTypeScript('src/repositoryPaths.ts');

// Runs the real controller with its UI and Git dependencies replaced.
function fixture({ selectedRoot, clone = async () => ({ summary: 'ok', details: [] }) }) {
 const calls = { refreshViews: [], marked: [], history: [], activity: [] };
 class Notice {}
 class GitProgressModal { open() {} complete() {} fail() {} setPhase() {} updateProgress() {} addRemoteMessage() {} }
 const exports = {};
 const code = ts.transpileModule(fs.readFileSync('src/RemoteOperationController.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
 }).outputText;
 vm.runInNewContext(code, {
  exports, Date, Promise,
  require: name => name === 'obsidian' ? { Notice }
   : name === './repository' ? { invalidateRepositorySnapshot() {} }
   : name === './repositoryPaths' ? { normalizeRepositoryRoot }
   : name === './remote' ? { cloneRepository: clone, pullRepository: clone, fetchRepository: clone, pushRepository: clone, forcePullRepository: clone, forcePushRepository: clone, testRemoteConnection: async () => ({}) }
   : name === './dialogs' ? { ConfirmActionModal: class {}, GitProgressModal }
   : name === './operationDiagnostics' ? { describeOperationError: (e, f) => (e && e.message) || f, elapsedMilliseconds: () => 0, formatMilliseconds: String }
   : {},
 });
 const settings = root => ({ repositoryPath: root, remoteUrl: 'https://example.com/r.git', remoteUsername: 'git', branchName: 'main', authorName: 'A', authorEmail: 'a@e' });
 const controller = new exports.RemoteOperationController({
  app: { vault: { adapter: {} } },
  getRepositoryOperationContext: () => ({ repositoryId: 'selected', settings: settings(selectedRoot), credential: null }),
  recordActivity: (message, level) => calls.activity.push([level || 'INFO', message]),
  refreshViews: (...args) => calls.refreshViews.push(args),
  refreshRemoteHistoryViews: (...args) => calls.history.push(args),
  markChangesRefreshRequiredViews: (...args) => calls.marked.push(args),
 });
 return { controller, calls, context: root => ({ repositoryId: `clone:${root}`, settings: settings(root), credential: null }) };
}

test('cloning into another folder does not reset the selected repository\'s Changes', async () => {
 const f = fixture({ selectedRoot: 'notes' });
 const ok = await f.controller.clone(f.context('other/clone'));
 assert.equal(ok, true, JSON.stringify(f.calls.activity.filter(a => a[0] === 'ERROR')));
 assert.deepEqual(f.calls.refreshViews, []);
 const failing = fixture({ selectedRoot: 'notes', clone: async () => { throw new Error('network down'); } });
 assert.equal(await failing.controller.clone(failing.context('other/clone')), false);
 assert.deepEqual(failing.calls.marked, []);
});

test('operations on the selected repository still refresh it, including equivalent root spellings', async () => {
 const f = fixture({ selectedRoot: 'notes' });
 assert.equal(await f.controller.clone(f.context('./notes/')), true);
 assert.equal(f.calls.refreshViews.length, 1);
 assert.equal(f.calls.refreshViews[0][1], false);
 const pull = fixture({ selectedRoot: '.' });
 await pull.controller.pull();
 assert.equal(pull.calls.refreshViews.length, 1);
 const failing = fixture({ selectedRoot: 'notes', clone: async () => { throw new Error('boom'); } });
 await failing.controller.clone(failing.context('notes'));
 assert.deepEqual(failing.calls.marked, [['Clone']]);
});
