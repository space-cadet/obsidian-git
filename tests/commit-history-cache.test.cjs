const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { MemoryAdapter } = require('./support/memory-adapter.cjs');
const { initializeRepository, stageFile, commitChanges, readCommits, readCommitChanges } = loadTypeScript('src/repository.ts');

test('commit summaries reuse immutable history but follow HEAD changes and isolate callers', async () => {
 const adapter = new MemoryAdapter();
 await adapter.write('note.md', 'first\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'first', { name: 'Test', email: 'test@example.com' });
 let objectReads = 0;
 const read = adapter.readBinary.bind(adapter);
 adapter.readBinary = async path => { if (path.startsWith('.git/objects/')) objectReads++; return read(path); };
 const first = await readCommits(adapter, '.', 30);
 assert.ok(objectReads > 0);
 first.commits[0].message = 'caller mutation';
 objectReads = 0;
 const again = await readCommits(adapter, '.', 30);
 assert.equal(objectReads, 0);
 assert.equal(again.commits[0].message, 'first\n');
 await adapter.write('note.md', 'second\n');
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'second', { name: 'Test', email: 'test@example.com' });
 const next = await readCommits(adapter, '.', 30);
 assert.equal(next.commits.length, 2);
 assert.equal(next.commits[0].message, 'second\n');
});

const cacheModule = require('../src/CommitHistoryCache.ts');
const { configureCommitHistoryCache, cachedHistoryPreview, cachedCommitDetails } = cacheModule;

test('saved summaries and file details survive reload without rereading commit objects', async () => {
 const adapter = new MemoryAdapter();
 let saved;
 configureCommitHistoryCache(adapter, null, value => { saved = JSON.parse(JSON.stringify(value)); });
 await adapter.write('note.md', 'note body must not be stored\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 const hash = await commitChanges(adapter, '.', 'first', { name: 'Test', email: 'test@example.com' });
 await readCommits(adapter, '.', 30);
 await readCommitChanges(adapter, '.', hash);
 assert.ok(saved.histories.length);
 assert.ok(saved.details.length);
 assert.ok(!JSON.stringify(saved).includes('note body must not be stored'));
 const restarted = new MemoryAdapter();
 restarted.files = new Map(adapter.files);
 restarted.folders = new Set(adapter.folders);
 restarted.modifiedTimes = new Map(adapter.modifiedTimes);
 configureCommitHistoryCache(restarted, saved, () => {});
 const preview = cachedHistoryPreview(restarted, '.', 'HEAD', 30);
 assert.equal(preview.commits[0].oid, hash);
 assert.equal(cachedHistoryPreview(restarted, 'other-repo', 'HEAD', 30), undefined);
 let reads = 0;
 const read = restarted.readBinary.bind(restarted);
 restarted.readBinary = async path => { if(path.startsWith('.git/objects/')) reads++; return read(path); };
 assert.equal((await readCommits(restarted, '.', 30)).commits[0].oid, hash);
 assert.equal((await readCommitChanges(restarted, '.', hash))[0].path, 'note.md');
 assert.equal(reads, 0);
 await restarted.write('note.md', 'new body\n');
 await stageFile(restarted, '.', 'note.md');
 const nextHash = await commitChanges(restarted, '.', 'new head', { name: 'Test', email: 'test@example.com' });
 assert.equal((await readCommits(restarted, '.', 30)).commits[0].oid, nextHash);
 assert.ok(reads > 0);
});

test('cache import rejects malformed entries and storage failures do not break history', async () => {
 const adapter = new MemoryAdapter();
 configureCommitHistoryCache(adapter, {version:1,histories:[['bad',{commits:[{oid:'bad'}],hasMore:true}]],refs:[['bad','bad']],details:[['bad',[{path:'a',status:'unknown'}]]]}, () => { throw new Error('full'); });
 assert.equal(cachedHistoryPreview(adapter, '.', 'HEAD', 30), undefined);
 await adapter.write('note.md', 'text\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 const hash = await commitChanges(adapter, '.', 'initial', { name:'Test',email:'test@example.com' });
 assert.equal((await readCommits(adapter, '.', 30)).commits[0].oid, hash);
 assert.equal((await readCommitChanges(adapter, '.', hash)).length, 1);
 assert.equal(cachedCommitDetails(adapter, 'other', hash), undefined);
});

test('remote history reuses persisted local summaries at the same commit and saves its own preview', async () => {
 const { readRemoteCommits } = require('../src/repository.ts');
 const adapter = new MemoryAdapter();
 let saved;
 configureCommitHistoryCache(adapter, null, value => { saved = JSON.parse(JSON.stringify(value)); });
 await adapter.write('note.md', 'content\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 const hash = await commitChanges(adapter, '.', 'shared', { name:'Test',email:'test@example.com' });
 await readCommits(adapter, '.', 30);
 await adapter.write('.git/refs/remotes/origin/main', `${hash}\n`);
 const restarted = new MemoryAdapter();
 restarted.files = new Map(adapter.files); restarted.folders = new Set(adapter.folders);
 restarted.modifiedTimes = new Map(adapter.modifiedTimes);
 configureCommitHistoryCache(restarted, saved, value => { saved = JSON.parse(JSON.stringify(value)); });
 const read = restarted.readBinary.bind(restarted);
 restarted.readBinary = async path => {
  assert.ok(!path.startsWith('.git/objects/'), 'remote should reuse the persisted summary');
  return read(path);
 };
 const remote = await readRemoteCommits(restarted, '.', 'main', 30);
 assert.equal(remote.available, true);
 assert.equal(remote.commits[0].oid, hash);
 assert.equal(cachedHistoryPreview(restarted, '.', 'refs/remotes/origin/main', 30).commits[0].oid, hash);
});
