const assert = require('node:assert/strict');
const test = require('node:test');
const { loadTypeScript } = require('./support/load-typescript.cjs');
const { MemoryAdapter } = require('./support/memory-adapter.cjs');
const { initializeRepository, stageFile, commitChanges } = loadTypeScript('src/repository.ts');
const { readDiff } = loadTypeScript('src/GitDiff.ts');

test('unstaged diff skips untracked files and folders before reading their contents', async () => {
 const adapter = new MemoryAdapter();
 await adapter.write('note.md', 'original\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('note.md', 'edited\n');
 for (let i = 0; i < 210; i++) await adapter.write(`attachments/untracked-${i}.md`, 'untracked\n');
 const readBinary = adapter.readBinary.bind(adapter);
 adapter.readBinary = async path => {
  assert.ok(!path.startsWith('attachments/'), 'must not read untracked attachments');
  return readBinary(path);
 };
 const diffs = await readDiff(adapter, '.');
 assert.deepEqual(diffs.map(d => d.path), ['note.md']);
 assert.match(diffs[0].patch, /\+edited/);
 assert.deepEqual(await readDiff(adapter, '.', { path: 'attachments' }), []);
});

test('staged and unstaged diffs read their respective versions', async () => {
 const adapter = new MemoryAdapter();
 await adapter.write('note.md', 'original\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('note.md', 'staged\n');
 await stageFile(adapter, '.', 'note.md');
 await adapter.write('note.md', 'working\n');
 const staged = await readDiff(adapter, '.', { mode: 'staged', path: 'note.md' });
 assert.match(staged[0].patch, /-original\n\+staged/);
 const unstaged = await readDiff(adapter, '.', { path: 'note.md' });
 assert.match(unstaged[0].patch, /-staged\n\+working/);
});

test('provider returns an explicitly partial diff instead of failing after a large scan', async () => {
 const { createIntegrationProvider } = loadTypeScript('src/integrationProvider.ts');
 const adapter = new MemoryAdapter();
 await adapter.write('note.md', 'original\n');
 await initializeRepository(adapter, '.');
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('note.md', Array.from({ length: 500 }, (_, i) => `line ${i}\n`).join(''));
 await stageFile(adapter, '.', 'note.md');
 const plugin = { app: { vault: { adapter } }, settings: { repositoryPath: '.', remoteUrl: '', branchName: 'main', remoteUsername: '', authorName: '', authorEmail: '' } };
 const provider = createIntegrationProvider(plugin);
 const tool = provider.capabilities.find(t => t.id === 'git.diff');
 const result = await tool.execute({ mode: 'staged', maxChars: 1000 }, null);
 assert.equal(result.success, true);
 assert.match(result.content, /PARTIAL DIFF/);
 assert.ok(result.content.length < 1500);
 const complete = await tool.execute({ mode: 'staged', path: 'note.md', maxChars: 50000 }, null);
 assert.equal(complete.success, true);
 assert.doesNotMatch(complete.content, /PARTIAL DIFF/);
 assert.match(complete.content, /\+line 499/);
});
