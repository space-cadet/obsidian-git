const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { RepositoryChangesStore } = loadTypeScript('src/RepositoryChangesStore.ts');
const deferred = () => { let resolve, reject; const promise = new Promise((r,j) => { resolve=r; reject=j; }); return { promise, resolve, reject }; };
const change = (path, staged = false) => ({ path, status: 'Modified', staged });
async function until(predicate) { for (let i=0;i<100;i++) { if(predicate()) return; await Promise.resolve(); } throw new Error('Expected operation did not start'); }
function fixture(overrides = {}) {
 const reads = [], saves = [], inspections = [];
 const options = {
  adapter: {}, root: '.',
  inspect: async (_adapter, root) => { inspections.push(root); return { kind:'ready',repositoryPath:root,branch:'main',head:'abc' }; },
  read: async (...args) => { const job = deferred(); job.paths=args[2]; job.options=args[4]; reads.push(job); return job.promise; },
  preview: () => undefined,
  save: (_adapter, root, changes) => saves.push({root, changes}), clear: () => {}, ...overrides,
 };
 const store = new RepositoryChangesStore(options);
 return { store, reads, saves, inspections };
}
async function seed(f, changes = []) { const job=f.store.refreshAll(); await until(()=>f.reads.length===1); f.reads[0].resolve(changes); await job; }

test('saved preview remains pending until reconciliation; explicit refresh and verification have distinct read options', async () => {
 const loaded = new Map();
 const f = fixture({ preview:()=>[change('cached.md')], loadedStats:()=>loaded });
 const job=f.store.open();
 assert.equal(f.store.state.freshness,'preview');
 await until(()=>f.reads.length===1);
 assert.equal(f.reads[0].options.loadedStats,loaded);
 f.reads[0].resolve([change('live.md')]); await job;
 assert.equal(f.store.state.freshness,'current');
 const next=f.store.verifyContents(); await until(()=>f.reads.length===2);
 assert.equal(f.reads[1].options.forceVerify,true);
 assert.equal(f.reads[1].options.loadedStats,undefined);
 f.reads[1].resolve([]); await next;
 const fresh=f.store.refreshAll(); await until(()=>f.reads.length===3);
 assert.equal(f.reads[2].options.forceVerify,false);
 assert.equal(f.reads[2].options.loadedStats,undefined);
 f.reads[2].resolve([]); await fresh;
});

test('events during a full scan reject its outdated result and reconcile before the caller completes', async () => {
 const f=fixture(); const job=f.store.refreshAll(); await until(()=>f.reads.length===1);
 f.store.noteVaultPath('new.md');
 f.reads[0].resolve([change('outdated.md')]);
 await until(()=>f.reads.length===2);
 assert.equal(f.saves.length,0);
 assert.equal(f.reads[1].paths,undefined);
 f.reads[1].resolve([change('new.md')]); await job;
 assert.deepEqual(f.store.state.changes,[change('new.md')]);
 assert.equal(f.saves.length,1);
});

test('overlapping targeted requests coalesce without losing either set of paths', async () => {
 const f=fixture(); await seed(f,[change('a.md'),change('b.md'),change('keep.md')]);
 const first=f.store.refreshPaths(['a.md']); await until(()=>f.reads.length===2);
 const second=f.store.refreshPaths(['b.md']);
 f.reads[1].resolve([]); await until(()=>f.reads.length===3);
 assert.deepEqual(f.reads[2].paths.sort(),['a.md','b.md']);
 f.reads[2].resolve([change('b.md',true)]); await Promise.all([first,second]);
 assert.deepEqual(f.store.state.changes,[change('keep.md'),change('b.md',true)]);
});

test('ignore edits refresh their subtree and remove stale descendants from the snapshot', async () => {
 const f=fixture(); await seed(f,[change('notes/old.md'),change('elsewhere.md')]);
 const job=f.store.refreshPaths(['notes/.gitignore']); await until(()=>f.reads.length===2);
 assert.deepEqual(f.reads[1].paths,['notes']);
 f.reads[1].resolve([change('notes/new.md')]); await job;
 assert.deepEqual(f.store.state.changes,[change('elsewhere.md'),change('notes/new.md')]);
});

test('required refresh cancels stale results and errors without resurrecting a saved preview', async () => {
 const f=fixture({preview:()=>[change('cached.md')]});
 const job=f.store.refreshAll(); await until(()=>f.reads.length===1);
 f.store.requireRefresh(); f.reads[0].reject(new Error('obsolete failure')); await job;
 f.store.hydratePreview();
 assert.equal(f.store.state.changes,null);
 assert.equal(f.store.state.freshness,'required');
 assert.equal(f.store.state.error,null);
 assert.equal(f.store.state.phase,'idle');
 assert.equal(f.saves.length,0);
});

test('a staging update cannot be overwritten by an older scan', async () => {
 const f=fixture(); await seed(f,[change('a.md')]);
 const job=f.store.refreshAll(); await until(()=>f.reads.length===2);
 f.store.applyStaging([change('a.md')],true);
 f.reads[1].resolve([change('a.md')]); await until(()=>f.reads.length===3);
 f.reads[2].resolve([change('a.md',true)]); await job;
 assert.equal(f.store.state.changes[0].staged,true);
});

test('metadata refresh preserves Changes without reading worktree files', async () => {
 const f=fixture(); await seed(f,[change('a.md')]);
 await f.store.refreshMetadata();
 assert.equal(f.reads.length,1);
 assert.deepEqual(f.store.state.changes,[change('a.md')]);
});

test('commit reconciliation retains unstaged edits in a partially staged file', async () => {
 const f=fixture(); await seed(f,[change('a.md',true)]);
 const job=f.store.reconcileCommit('newhead',['a.md']); await until(()=>f.reads.length===2);
 assert.deepEqual(f.reads[1].paths,['a.md']);
 f.reads[1].resolve([change('a.md')]); await job;
 assert.equal(f.store.state.repository.head,'newhead');
 assert.deepEqual(f.store.state.changes,[change('a.md')]);
});

test('unsubscribe leaves repository work intact; disposal discards pending results', async () => {
 const f=fixture(); let updates=0; const owner={};
 const unsubscribe=f.store.subscribe(owner,()=>updates++);
 const job=f.store.refreshAll(); await until(()=>f.reads.length===1);
 unsubscribe(); const before=updates;
 f.reads[0].resolve([change('a.md')]); await job;
 assert.equal(updates,before);
 assert.deepEqual(f.store.state.changes,[change('a.md')]);
 const next=f.store.refreshAll(); await until(()=>f.reads.length===2);
 f.store.dispose(); f.reads[1].resolve([change('late.md')]); await next;
 assert.equal(f.saves.length,1);
});

test('repository stores isolate events and pending reads', async () => {
 const a=fixture({root:'a'}), b=fixture({root:'b'});
 await seed(a); await seed(b);
 a.store.noteVaultPath('b/new.md');
 await a.store.flushPendingPaths(); assert.equal(a.reads.length,1);
 b.store.noteVaultPath('b/new.md');
 const job=b.store.flushPendingPaths(); await until(()=>b.reads.length===2);
 assert.deepEqual(b.reads[1].paths,['new.md']); b.reads[1].resolve([change('new.md')]); await job;
 assert.deepEqual(a.store.state.changes,[]);
});

test('failed inspection clears loading state and targeted refresh cannot manufacture a complete snapshot', async () => {
 const f=fixture({inspect:async()=>{throw new Error('inspect failed');}});
 await f.store.refreshAll();
 assert.equal(f.store.state.phase,'idle'); assert.equal(f.store.state.error,'inspect failed');
 await f.store.refreshPaths(['a.md']);
 assert.equal(f.reads.length,0); assert.equal(f.store.state.freshness,'required');
});

test('background events coalesce while inactive; active views and Off suppress automatic scans', async () => {
 let delay=0.005;
 const f=fixture({backgroundDelay:()=>delay}); await seed(f,[]);
 const owner={}; const unsubscribe=f.store.subscribe(owner,()=>{});
 f.store.setActive(owner,true);
 f.store.noteVaultPath('a.md'); f.store.noteVaultPath('b.md');
 await new Promise(r=>setTimeout(r,15)); assert.equal(f.reads.length,1);
 f.store.setActive(owner,false);
 await new Promise(r=>setTimeout(r,15)); assert.equal(f.reads.length,2);
 assert.deepEqual(f.reads[1].paths.sort(),['a.md','b.md']);
 f.reads[1].resolve([change('a.md'),change('b.md')]);
 await until(()=>f.store.state.phase==='idle');
 delay=0; f.store.backgroundSettingsChanged(); f.store.noteVaultPath('c.md');
 await new Promise(r=>setTimeout(r,15)); assert.equal(f.reads.length,2);
 unsubscribe(); f.store.dispose();
});

test('reconciliation uses real Git state after committing only the staged version of a file', async () => {
 const { MemoryAdapter } = require('./support/memory-adapter.cjs');
 const { initializeRepository, stageFile, commitChanges } = loadTypeScript('src/repository.ts');
 const adapter=new MemoryAdapter();
 await initializeRepository(adapter,'.');
 await adapter.write('note.md','initial'); await stageFile(adapter,'.','note.md');
 const author={name:'Test',email:'test@example.com'};
 await commitChanges(adapter,'.','Initial',author);
 await adapter.write('note.md','staged'); await stageFile(adapter,'.','note.md');
 await adapter.write('note.md','unstaged');
 const store=new RepositoryChangesStore({adapter,root:'.'});
 await store.refreshAll(); assert.equal(store.state.changes[0].staged,true);
 const oid=await commitChanges(adapter,'.','Partial edit',author);
 await store.reconcileCommit(oid,['note.md']);
 assert.deepEqual(store.state.changes,[{path:'note.md',status:'Modified',staged:false}]);
});

test('metadata observing a different HEAD invalidates Changes from the old commit', async () => {
 let head='before';
 const f=fixture({inspect:async()=>({kind:'ready',repositoryPath:'.',branch:'main',head})});
 await seed(f,[change('old.md')]);
 head='after'; await f.store.refreshMetadata();
 assert.equal(f.store.state.repository.head,'after');
 assert.equal(f.store.state.changes,null);
 assert.equal(f.store.state.freshness,'required');
 assert.equal(f.reads.length,1);
});

test('a metadata request queued beside a paths request is not lost and detects a new HEAD', async () => {
 let head='abc'; let inspected=0;
 const f=fixture({ inspect: async (_adapter, root) => { inspected++; return { kind:'ready', repositoryPath:root, branch:'main', head }; } });
 await seed(f,[change('a.md')]);
 const inspectionsAfterSeed=inspected;
 const job=f.store.refreshPaths(['a.md']); await until(()=>f.reads.length===2);
 // A pull finishes while the targeted scan runs: metadata is requested, then file events arrive.
 head='def';
 const metadata=f.store.refreshMetadata('pull-finished');
 f.store.noteVaultPath('b.md');
 f.reads[1].resolve([change('a.md')]);
 await Promise.all([job,metadata]);
 assert.equal(inspected>inspectionsAfterSeed,true,'repository was inspected after the pull');
 assert.equal(f.store.state.repository.head,'def');
 assert.equal(f.store.state.freshness,'required');
 assert.equal(f.store.state.changes,null);
});

test('an explicit paths request queued after a metadata request also keeps the metadata inspection', async () => {
 let head='abc'; let inspected=0;
 const f=fixture({ inspect: async (_adapter, root) => { inspected++; return { kind:'ready', repositoryPath:root, branch:'main', head }; } });
 await seed(f,[change('a.md')]);
 const afterSeed=inspected;
 const job=f.store.refreshPaths(['a.md']); await until(()=>f.reads.length===2);
 head='def';
 const metadata=f.store.refreshMetadata();
 const paths=f.store.refreshPaths(['b.md']);
 f.reads[1].resolve([change('a.md')]);
 await Promise.all([job,metadata,paths]);
 assert.equal(inspected>afterSeed,true);
 assert.equal(f.store.state.repository.head,'def');
 assert.equal(f.store.state.freshness,'required');
});
