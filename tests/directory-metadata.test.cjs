const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { MemoryAdapter } = require('./support/memory-adapter.cjs');
const { readDirectoryMetadata } = loadTypeScript('src/DirectoryMetadata.ts');
const { initializeRepository, stageFile, commitChanges, readChanges } = loadTypeScript('src/repository.ts');

function nativeAdapter(adapter) {
 const list = adapter.list.bind(adapter);
 const stat = adapter.stat.bind(adapter);
 const calls = { native: 0, public: 0, stat: 0, queue: 0 };
 adapter.getFullPath = path => path;
 let pending = Promise.resolve();
 adapter.queue = task => { calls.queue++; pending = pending.then(task, task); return pending; };
 adapter.fs = { readdir: async path => {
  calls.native++;
  const entries = await list(path);
  return Promise.all([...entries.files, ...entries.folders].map(async path => {
   const info = await stat(path);
   return { name: path.split('/').pop(), ...info, type: info.type === 'folder' ? 'directory' : 'file' };
  }));
 } };
 adapter.list = async path => { calls.public++; return list(path); };
 adapter.stat = async path => { calls.stat++; return stat(path); };
 return calls;
}

test('native directory metadata avoids per-file stat calls and detects fresh external edits', async () => {
 const adapter = new MemoryAdapter();
 adapter.clock = Date.now() - 10000000;
 await initializeRepository(adapter, '.');
 for (let i = 0; i < 100; i++) await adapter.write(`notes/note-${i}.md`, 'before');
 await stageFile(adapter, '.', 'notes');
 await commitChanges(adapter, '.', 'Initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('.gitignore', '*.tmp\n');
 await adapter.write('.hidden/new.md', 'new');
 await adapter.write('notes/drop.tmp', 'ignore me');
 const staleStats = new Map([['notes/note-1.md', await adapter.stat('notes/note-1.md')]]);
 const calls = nativeAdapter(adapter);
 await readChanges(adapter, '.');
 assert.equal(calls.public, 0);
 assert.equal(calls.queue, calls.native);
 // Edit without a Vault event. A loaded-stat shortcut would miss this.
 await adapter.write('notes/note-1.md', 'changed');
 let metrics;
 const actual = await readChanges(adapter, '.', undefined, value => { metrics = value; }, { loadedStats: staleStats });
 assert.ok(actual.some(c => c.path === 'notes/note-1.md' && c.status === 'Modified'));
 assert.ok(actual.some(c => c.path === '.hidden/new.md'));
 assert.ok(!actual.some(c => c.path === 'notes/drop.tmp'));
 assert.ok(metrics.statCalls < 10, JSON.stringify(metrics));
 const expected = await readChanges(adapter, '.', undefined, undefined, { forceVerify: true });
 assert.deepEqual(actual, expected);
});

test('incompatible native adapters fall back to public listings without trusting partial results', async () => {
 const adapter = new MemoryAdapter();
 await adapter.write('note.md', 'x');
 nativeAdapter(adapter);
 for (const value of [['old-style-string'], [{ name: '../escape', type: 'file' }], { files: [] }]) {
  adapter.fs.readdir = async () => value;
  const listed = await readDirectoryMetadata(adapter, '.');
  assert.deepEqual(listed.files, ['note.md']);
  assert.equal(listed.stats.size, 0);
 }
 adapter.fs.readdir = async () => { throw new Error('native API unavailable'); };
 assert.deepEqual((await readDirectoryMetadata(adapter, '.')).files, ['note.md']);
});

test('native entries without timestamps still discover paths and require separate stats', async () => {
 const adapter = new MemoryAdapter();
 nativeAdapter(adapter);
 adapter.fs.readdir = async () => [{ name: 'note.md', type: 'file', size: 10, mtime: 100 }];
 const listed = await readDirectoryMetadata(adapter, 'nested');
 assert.deepEqual(listed.files, ['nested/note.md']);
 assert.equal(listed.stats.size, 0);
});

test('native listing errors do not conceal public filesystem errors', async () => {
 const adapter = new MemoryAdapter();
 nativeAdapter(adapter);
 adapter.fs.readdir = async () => { throw new Error('native failure'); };
 adapter.list = async () => { throw Object.assign(new Error('Permission denied'), { code: 'EACCES' }); };
 await assert.rejects(readDirectoryMetadata(adapter, '.'), /Permission denied/);
});
