const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { RepositoryChangesStore } = loadTypeScript('src/RepositoryChangesStore.ts');

function deferred() {
 let resolve;
 const promise = new Promise(r => { resolve = r; });
 return { promise, resolve };
}
function fixture() {
 const remote = [];
 const local = [];
 const historyClears = [];
 const detailReads = [];
 const statusReads = [];
 class TFile {}
 class TFolder {}
 const repository = {
  readChanges: async (...args) => { statusReads.push(args); return []; },
  readCommitChanges: async (_adapter, _root, hash) => { detailReads.push(hash); return []; },
  readCommits: (_adapter, _root, depth) => { const job = deferred(); job.depth = depth; local.push(job); return job.promise; },
  readRemoteCommits: () => { const job = deferred(); remote.push(job); return job.promise; },
  inspectLocalRepository: async (_adapter, root) => ({ kind: 'ready', repositoryPath: root, branch: 'main', head: 'abc' }),
  invalidateRepositorySnapshot: () => {},
 };
 const stores = new Map();
 let loadedMetadataReads = 0;
 const loadedMetadata = new Map([['note.md', { type: 'file', size: 1, mtime: 1000, ctime: 1000 }]]);
 function getStore(root) {
  if (!stores.has(root)) {
   const store = new RepositoryChangesStore({ adapter: {}, root,
    inspect: (...args) => repository.inspectLocalRepository(...args),
    read: (...args) => repository.readChanges(...args),
    preview: (...args) => changesCache.cachedChangesPreview(...args),
    save: (...args) => changesCache.cacheChangesSnapshot(...args), clear: () => {},
    loadedStats: () => { loadedMetadataReads++; return loadedMetadata; },
   });
   // Seed only the view fixture. Store lifecycle and transitions have their own tests.
   store.value = { repository: { kind: 'ready', repositoryPath: root, branch: 'main', head: 'abc' }, changes: null, freshness: 'unknown', phase: 'idle', error: null };
   stores.set(root, store);
  }
  return stores.get(root);
 }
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
  require: name => name === 'obsidian' ? { ItemView: class {}, TFile, TFolder }
   : name === './CommitHistoryCache' ? { cachedHistoryPreview: () => undefined, cachedCommitDetails: () => undefined, clearRepositoryHistoryCache: (_adapter, root) => historyClears.push(root) }
   : name === './ChangesSnapshotCache' ? changesCache
   : name === './repository' ? repository
   : name === './operationDiagnostics' ? { elapsedMilliseconds: t => Date.now() - t, formatMilliseconds: String }
   : {},
 });
 const view = Object.create(exports.GitSyncView.prototype);
 Object.assign(view, {
  plugin: { settings: { repositoryPath: '.', branchName: 'main' }, recordActivity() {}, getChangesStore: getStore },
  app: { vault: { adapter: {} }, workspace: { activeLeaf: null } }, contentEl: { isConnected: true },
  repositoryChanges: getStore('.'), repositoryHistoryRefreshing: false, refreshGeneration: 7, remoteHistoryGeneration: 0,
  activeTab: 'Changes', commitSource: 'local', commitDepth: new Map(), commitHasMore: new Map(),
  commitHistoryRepositoryPath: '.', commitHistoryBranchName: 'main',
  changeSelection: { retainAvailablePaths() {}, clear() {} },
  commitChangesErrors: new Map(), changeFilters: new Map(), changeSorts: new Map(),
  collapsedSections: new Set(), collapsedChangeFolders: new Set(),
  commitChangesCache: new Map(), commitChangesLoading: new Set(),
  render() {}, renderChangesState() {}, hydrateCommitChanges: value => value, recordRepositoryActivity() {},
 });
 return { view, remote, local, historyClears, detailReads, statusReads, TFile, store: getStore('.'), repository, stores, getStore, metadataReads: () => loadedMetadataReads, savedSnapshots, setPreview: value => { previewChanges = value; } };
}

test('remote history refresh does not abandon an in-flight Changes scan or leave its spinner active', async () => {
 const { view, remote, repository } = fixture();
 const changes = deferred();
 repository.readChanges = () => changes.promise;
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
 const { view, repository } = fixture();
 const changes = deferred();
 repository.readChanges = () => changes.promise;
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
 view.repositoryHistoryRefreshing = true;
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
 const { view, local, repository } = fixture();
 view.activeTab = 'Commits';
 repository.readChanges = () => { throw new Error('must not scan working files'); };
 view.changeSelection.clear = () => {};
 const request = view.refreshRepositoryState('manual-refresh');
 while (local.length === 0) await Promise.resolve();
 local[0].resolve({ commits: [{ oid: 'fresh' }], hasMore: false });
 await request;
 assert.equal(view.commits[0].oid, 'fresh');
 assert.equal(view.changesRefreshRequired, false);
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
 const { view, local, store } = fixture();
 view.activeTab = 'Commits';
 store.value = { ...store.state, changes: [{ path:'note.md',status:'Modified',staged:false }], freshness: 'current' };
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
 const { view, remote, store } = fixture();
 const changes = [{ path: 'note.md', status: 'Modified', staged: false }];
 store.value = { ...store.state, changes, freshness: 'current', phase: 'inspecting' };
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
 const { view, savedSnapshots, setPreview, repository } = fixture();
 setPreview([{ path: 'cached.md', status: 'Modified', staged: true }]);
 const changes = deferred();
 repository.readChanges = () => changes.promise;
 const refresh = view.refreshRepositoryState('view-open', 'open');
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


test('opening, manual refresh, and verification reach the store with distinct read policies', async () => {
 const { view, statusReads, metadataReads } = fixture();
 await view.refreshRepositoryState('view-open', 'open');
 assert.equal(statusReads[0][4].loadedStats.size, 1);
 await view.refreshRepositoryState('manual-refresh');
 await view.refreshRepositoryState('verify-contents', 'verify');
 assert.equal(metadataReads(), 1);
 assert.equal(statusReads[1][4].loadedStats, undefined);
 assert.equal(statusReads[2][4].loadedStats, undefined);
 assert.equal(statusReads[2][4].forceVerify, true);
});


test('switching repositories during a scan cannot replace the newly selected Changes list', async () => {
 const { view, repository, savedSnapshots } = fixture();
 const reads = [];
 repository.readChanges = (_adapter, root) => { const job = deferred(); reads.push({root, ...job}); return job.promise; };
 const old = view.refreshRepositoryState('manual-refresh');
 while (!reads.length) await Promise.resolve();
 view.plugin.settings.repositoryPath = 'other';
 const next = view.refreshRepositoryState('repository-switch');
 while (reads.length < 2) await Promise.resolve();
 reads[1].resolve([{path:'new.md',status:'Modified',staged:false}]); await next;
 reads[0].resolve([{path:'old.md',status:'Modified',staged:false}]); await old;
 assert.equal(view.changes[0].path,'new.md');
 assert.equal(view.repositoryState.repositoryPath,'other');
 assert.ok(savedSnapshots.some(entry => entry.root === '.' && entry.changes[0].path === 'old.md'));
});

test('consecutive store changes produce one view update using the latest state', async () => {
 const { view, store } = fixture();
 view.repositoryChanges=null;
 view.backgroundViewOpen=true;
 store.value={...store.state, freshness:'current', changes:[{path:'a.md',status:'Modified',staged:false}]};
 let renders=0;
 view.renderChangesState=()=>{renders++;};
 view.bindChangesStore();
 store.applyStaging(store.state.changes,true);
 store.applyStaging(store.state.changes,false);
 assert.equal(renders,0);
 await Promise.resolve();
 assert.equal(renders,1);
 assert.equal(view.changes[0].staged,false);
 view.unsubscribeChanges();
});

test('a history read made obsolete by a refresh is retried for the current generation', async () => {
 const { view, local } = fixture();
 view.activeTab = 'Commits';
 const first = view.loadCommitHistories('first');
 assert.equal(local.length, 1);
 view.refreshGeneration++; // a repository switch or manual refresh arrives mid-read
 await view.loadCommitHistories('second'); // ignored while a read is in flight
 assert.equal(local.length, 1);
 local[0].resolve({ commits: [{ oid: 'obsolete' }], hasMore: false });
 await first;
 for (let i = 0; i < 20 && local.length < 2; i++) await Promise.resolve();
 assert.equal(local.length, 2, 'a replacement read was started');
 local[1].resolve({ commits: [{ oid: 'current' }], hasMore: false });
 for (let i = 0; i < 20; i++) await Promise.resolve();
 assert.equal(view.commits[0].oid, 'current');
 assert.equal(view.commitHistoryRefreshInProgress, false);
});

test('an obsolete history read is not retried once the view is closed, detached or off the Commits tab', async () => {
 for (const change of [view => { view.contentEl.isConnected = false; }, view => { view.repositoryChanges = null; }, view => { view.activeTab = 'Changes'; }]) {
  const { view, local } = fixture();
  view.activeTab = 'Commits';
  const read = view.loadCommitHistories('first');
  view.refreshGeneration++;
  change(view);
  local[0].resolve({ commits: [{ oid: 'obsolete' }], hasMore: false });
  await read;
  for (let i = 0; i < 20; i++) await Promise.resolve();
  assert.equal(local.length, 1);
  assert.equal(view.commits, undefined);
 }
});

test('switching local branches discards the previous branch history and its cached preview', async () => {
 const { view, local, historyClears } = fixture();
 view.activeTab = 'Commits';
 view.commits = [{ oid: 'old-branch' }];
 view.selectedCommitOid = 'old-branch';
 view.commitDepth.set('local', 90);
 view.commitHasMore.set('local', true);
 const request = view.refreshRepositoryState('branch-switch');
 for (let i = 0; i < 50 && local.length === 0; i++) await Promise.resolve();
 assert.equal(local.length, 1, 'history was reloaded for the new branch');
 assert.equal(view.commits, null);
 assert.equal(view.selectedCommitOid, null);
 assert.equal(local[0].depth, 30);
 local[0].resolve({ commits: [{ oid: 'new-branch' }], hasMore: false });
 await request;
 assert.equal(view.commits[0].oid, 'new-branch');
 assert.deepEqual(historyClears, ['.']);
});

test('an ordinary refresh keeps the loaded local history', async () => {
 const { view, local, historyClears } = fixture();
 view.activeTab = 'Commits';
 view.commits = [{ oid: 'kept' }];
 await view.refreshRepositoryState('refresh');
 assert.equal(view.commits[0].oid, 'kept');
 assert.equal(local.length, 0);
 assert.deepEqual(historyClears, []);
});
