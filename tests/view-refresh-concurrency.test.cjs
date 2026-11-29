const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function deferred() {
 let resolve;
 const promise = new Promise(r => { resolve = r; });
 return { promise, resolve };
}
function fixture() {
 const remote = [];
 const local = [];
 const detailReads = [];
 const repository = {
  readCommitChanges: async (_adapter, _root, hash) => { detailReads.push(hash); return []; },
  readCommits: (_adapter, _root, depth) => { const job = deferred(); job.depth = depth; local.push(job); return job.promise; },
  readRemoteCommits: () => { const job = deferred(); remote.push(job); return job.promise; },
  inspectLocalRepository: async () => ({ kind: 'ready', repositoryPath: '.', branch: 'main', head: 'abc' }),
  invalidateRepositorySnapshot: () => {},
 };
 const exports = {};
 const code = ts.transpileModule(fs.readFileSync('src/GitSyncView.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
 }).outputText;
 const savedSnapshots = [];
 let previewChanges;
 const changesCache = {
  cachedChangesPreview: () => previewChanges,
  cacheChangesSnapshot: (_adapter, root, changes) => savedSnapshots.push({ root, changes }),
  clearChangesSnapshotCache: () => { previewChanges = undefined; },
 };
 vm.runInNewContext(code, {
  exports, Date, Map, Set, Promise,
  require: name => name === 'obsidian' ? { ItemView: class {} }
   : name === './CommitHistoryCache' ? { cachedHistoryPreview: () => undefined, cachedCommitDetails: () => undefined, clearRepositoryHistoryCache: () => {} }
   : name === './ChangesSnapshotCache' ? changesCache
   : name === './repository' ? repository
   : name === './operationDiagnostics' ? { elapsedMilliseconds: t => Date.now() - t, formatMilliseconds: String }
   : {},
 });
 const view = Object.create(exports.GitSyncView.prototype);
 Object.assign(view, {
  plugin: { settings: { repositoryPath: '.', branchName: 'main' }, recordActivity() {} },
  app: { vault: { adapter: {} } }, contentEl: { isConnected: true },
  repositoryState: { kind: 'ready' }, refreshGeneration: 7, remoteHistoryGeneration: 0,
  activeTab: 'Changes', commitSource: 'local', commitDepth: new Map(), commitHasMore: new Map(),
  commitHistoryRepositoryPath: '.', commitHistoryBranchName: 'main',
  changeSelection: { retainAvailablePaths() {} },
  commitChangesCache: new Map(), commitChangesLoading: new Set(),
  render() {}, hydrateCommitChanges: value => value, recordRepositoryActivity() {},
  flushPendingIntegrationStagePaths() {},
 });
 return { view, remote, local, detailReads, savedSnapshots, setPreview: value => { previewChanges = value; } };
}

test('remote history refresh does not abandon an in-flight Changes scan or leave its spinner active', async () => {
 const { view, remote } = fixture();
 const changes = deferred();
 view.readChangesForRefresh = () => changes.promise;
 const full = view.refreshRepositoryState();
 await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
 // Wait until inspection has completed and the working-tree scan is active.
 while (view.repositoryState.kind !== 'ready') await Promise.resolve();
 const generation = view.refreshGeneration;
 const history = view.refreshRemoteHistory();
 assert.equal(view.refreshGeneration, generation);
 remote[0].resolve({ commits: [], available: true, hasMore: false });
 await history;
 changes.resolve([{ path: 'note.md', status: 'Modified', staged: false }]);
 await full;
 assert.equal(view.changes[0].path, 'note.md');
 assert.equal(view.repositoryRefreshInProgress, false);
});

test('late history reads cannot overwrite a newer history result or repository switch', async () => {
 const { view, remote } = fixture();
 const first = view.refreshRemoteHistory();
 const second = view.refreshRemoteHistory();
 remote[0].resolve({ commits: [{ oid: 'old' }], available: true, hasMore: false });
 await first;
 assert.equal(view.remoteHistoryLoading, true);
 assert.equal(view.remoteCommits, undefined);
 remote[1].resolve({ commits: [{ oid: 'new' }], available: true, hasMore: false });
 await second;
 assert.equal(view.remoteCommits[0].oid, 'new');
 assert.equal(view.remoteHistoryLoading, false);
 const third = view.refreshRemoteHistory();
 view.refreshGeneration++;
 remote[2].resolve({ commits: [{ oid: 'other-repository' }], available: true, hasMore: false });
 await third;
 assert.equal(view.remoteCommits[0].oid, 'new');
});

test('a temporarily detached mobile drawer retains completed Changes and clears the refresh indicator', async () => {
 const { view } = fixture();
 const changes = deferred();
 view.readChangesForRefresh = () => changes.promise;
 const full = view.refreshRepositoryState();
 while (view.repositoryState.kind !== 'ready') await Promise.resolve();
 view.contentEl.isConnected = false;
 changes.resolve([{ path: 'note.md', status: 'Modified', staged: false }]);
 await full;
 assert.equal(view.changes[0].path, 'note.md');
 assert.equal(view.repositoryRefreshInProgress, false);
});

test('history loads only the selected source in pages of 30 without waiting for a Changes scan', async () => {
 const { view, remote, local } = fixture();
 view.repositoryRefreshInProgress = true;
 const request = view.loadCommitHistories('test');
 assert.equal(local.length, 1);
 assert.equal(remote.length, 0);
 assert.equal(local[0].depth, 30);
 local[0].resolve({ commits: [{ oid: 'local' }], hasMore: true });
 await request;
 assert.equal(view.commits[0].oid, 'local');
 assert.equal(view.commitHasMore.get('local'), true);
 assert.equal(view.remoteCommits, undefined);
 view.commitSource = 'remote';
 const next = view.loadCommitHistories('source-switch');
 assert.equal(local.length, 1);
 assert.equal(remote.length, 1);
 remote[0].resolve({ commits: [{ oid: 'remote' }], available: true, hasMore: false });
 await next;
 assert.equal(view.remoteCommits[0].oid, 'remote');
 assert.equal(view.commits[0].oid, 'local');
});

test('refreshing the Commits page skips the working-tree scan', async () => {
 const { view, local } = fixture();
 view.activeTab = 'Commits';
 view.readChangesForRefresh = () => { throw new Error('must not scan working files'); };
 view.changeSelection.clear = () => {};
 const request = view.refreshRepositoryState('manual-refresh');
 while (local.length === 0) await Promise.resolve();
 local[0].resolve({ commits: [{ oid: 'fresh' }], hasMore: false });
 await request;
 assert.equal(view.commits[0].oid, 'fresh');
 assert.equal(view.changesRefreshRequired, undefined);
 assert.equal(view.repositoryRefreshInProgress, false);
});

test('history prefetches details for only the first three commits', async () => {
 const { view, local, detailReads } = fixture();
 view.activeTab = 'Commits';
 const job = view.loadCommitHistories('prefetch-test');
 local[0].resolve({ commits: ['a','b','c','d'].map(oid => ({ oid })), hasMore:false });
 await job;
 for(let i=0;i<10;i++) await Promise.resolve();
 assert.deepEqual(detailReads, ['a','b','c']);
 assert.equal(view.commitChangesCache.size, 3);
});

test('history-only refresh preserves the Changes list without introducing a warning', async () => {
 const { view, local } = fixture();
 view.activeTab = 'Commits';
 view.changes = [{ path:'note.md',status:'Modified',staged:false }];
 view.changesRefreshRequired = false;
 view.changesRefreshReason = '';
 const request = view.refreshRepositoryState('history-only');
 while(local.length === 0) await Promise.resolve();
 local[0].resolve({commits:[],hasMore:false});
 await request;
 assert.equal(view.changes.length,1);
 assert.equal(view.changesRefreshRequired,false);
 assert.equal(view.changesRefreshReason,'');
});


test('remote history survives a temporarily detached mobile drawer and is reused on revisit', async () => {
 const { view, remote } = fixture();
 view.commitSource = 'remote';
 const request = view.refreshRemoteHistory();
 view.contentEl.isConnected = false;
 remote[0].resolve({ commits: [{ oid: 'retained' }], available: true, hasMore: false });
 await request;
 assert.equal(view.remoteCommits[0].oid, 'retained');
 assert.equal(view.remoteHistoryLoading, false);
 view.contentEl.isConnected = true;
 view.activeTab = 'Commits';
 await view.refreshRepositoryState('revisit');
 assert.equal(remote.length, 1);
 assert.equal(view.remoteCommits[0].oid, 'retained');
});

test('remote history requests during repository inspection do not invalidate Changes', async () => {
 const { view, remote } = fixture();
 const changes = [{ path: 'note.md', status: 'Modified', staged: false }];
 view.changes = changes;
 view.changesRefreshRequired = false;
 view.repositoryState = { kind: 'checking', repositoryPath: '.' };
 await view.refreshRemoteHistory();
 assert.equal(remote.length, 0);
 assert.equal(view.changes, changes);
 assert.equal(view.changesRefreshRequired, false);
});

test('changing the configured remote branch discards history from the previous branch', async () => {
 const { view, remote } = fixture();
 view.activeTab = 'Commits';
 view.commitSource = 'remote';
 view.remoteCommits = [{ oid: 'old-branch' }];
 view.plugin.settings.branchName = 'other';
 const request = view.refreshRepositoryState('branch-change');
 while (remote.length === 0) await Promise.resolve();
 remote[0].resolve({ commits: [{ oid: 'new-branch' }], available: true, hasMore: false });
 await request;
 for (let i = 0; i < 10; i++) await Promise.resolve();
 assert.equal(view.remoteCommits[0].oid, 'new-branch');
 assert.equal(view.commitHistoryBranchName, 'other');
});

test('saved Changes preview hydrates immediately while background scan reconciles', async () => {
 const { view, savedSnapshots, setPreview } = fixture();
 setPreview([{ path: 'cached.md', status: 'Modified', staged: true }]);
 const changes = deferred();
 view.readChangesForRefresh = () => changes.promise;
 const refresh = view.refreshRepositoryState('view-open');
 assert.deepEqual(view.changes, [{ path: 'cached.md', status: 'Modified', staged: true }]);
 assert.equal(view.changesPreviewOnly, true);
 while (view.repositoryState.kind !== 'ready') await Promise.resolve();
 changes.resolve([{ path: 'live.md', status: 'Untracked', staged: false }]);
 await refresh;
 assert.deepEqual(view.changes, [{ path: 'live.md', status: 'Untracked', staged: false }]);
 assert.equal(view.changesPreviewOnly, false);
 assert.equal(savedSnapshots.length, 1);
 assert.equal(savedSnapshots[0].changes[0].path, 'live.md');
});
