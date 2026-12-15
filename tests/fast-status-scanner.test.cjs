const assert = require("node:assert/strict");
const test = require("node:test");
const { loadTypeScript } = require("./support/load-typescript.cjs");

const {
	parseGitIndexBinary,
	compileIgnoreRules,
	matchesIgnoreRules,
} = loadTypeScript("src/FastStatusScanner.ts");
const {
	configureChangesSnapshotCache,
	cacheHeadBlobDelta,
	cachedHeadBlobMapFromDelta,
} = loadTypeScript("src/ChangesSnapshotCache.ts");

test("parseGitIndexBinary rejects invalid headers and unsupported versions", () => {
	assert.equal(parseGitIndexBinary(new Uint8Array(4)), null);
	const v4 = new Uint8Array(32);
	new DataView(v4.buffer).setUint32(0, 0x44495243);
	new DataView(v4.buffer).setUint32(4, 4);
	assert.equal(parseGitIndexBinary(v4), null);
});

test("compileIgnoreRules handles comments, negation, directory-only, anchored, and glob patterns", () => {
	const rules = compileIgnoreRules([
		"# comment",
		"*.tmp",
		"!keep.tmp",
		"build/",
		"/root-only.md",
		"docs/**/*.bak",
	].join("\n"));

	assert.equal(matchesIgnoreRules(rules, "a.tmp", false), true);
	assert.equal(matchesIgnoreRules(rules, "sub/a.tmp", false), true);
	assert.equal(matchesIgnoreRules(rules, "keep.tmp", false), false);
	assert.equal(matchesIgnoreRules(rules, "build", true), true);
	assert.equal(matchesIgnoreRules(rules, "build", false), false);
	assert.equal(matchesIgnoreRules(rules, "root-only.md", false), true);
	assert.equal(matchesIgnoreRules(rules, "sub/root-only.md", false), false);
	assert.equal(matchesIgnoreRules(rules, "docs/a/b/c.bak", false), true);
	assert.equal(matchesIgnoreRules(rules, "build/nested/output.js", false), true);

	const vaultRules = compileIgnoreRules(".obsidian/\n.trash/*\n");
	assert.equal(matchesIgnoreRules(vaultRules, ".obsidian/plugins/chat-lab/main.js", false), true);
	assert.equal(matchesIgnoreRules(vaultRules, ".trash/sub/deleted.md", false), true);
});

test("persisted HEAD-vs-index delta reconstructs HEAD map across restart without packfile reads", () => {
	const adapter1 = {};
	let persisted = null;
	configureChangesSnapshotCache(adapter1, undefined, (value) => { persisted = value; });

	const headOid = "1".repeat(40);
	const indexChecksum = "2".repeat(40);
	const oidA = "a".repeat(40);
	const oidB1 = "b".repeat(40);
	const oidB2 = "c".repeat(40);
	const oidDeleted = "d".repeat(40);
	const oidAdded = "e".repeat(40);

	const headMap = new Map([
		["same.md", oidA],
		["modified.md", oidB1],
		["deleted.md", oidDeleted],
	]);
	const indexMap = new Map([
		["same.md", { oid: oidA }],
		["modified.md", { oid: oidB2 }],
		["added.md", { oid: oidAdded }],
	]);

	cacheHeadBlobDelta(adapter1, ".", headOid, indexChecksum, headMap, indexMap);

	const adapter2 = {};
	configureChangesSnapshotCache(adapter2, persisted, () => {});
	const reconstructed = cachedHeadBlobMapFromDelta(adapter2, ".", headOid, indexChecksum, indexMap);
	assert.deepEqual([...reconstructed.entries()].sort(), [...headMap.entries()].sort());
	assert.equal(cachedHeadBlobMapFromDelta(adapter2, ".", headOid, "f".repeat(40), indexMap), undefined);
});

const { MemoryAdapter } = require('./support/memory-adapter.cjs');
const { initializeRepository, readChanges, stageFile, commitChanges } = loadTypeScript('src/repository.ts');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

async function gitUntracked(files) {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'git-status-oracle-'));
 try {
  execFileSync('git', ['init', '--quiet', root]);
  for (const [name, content] of Object.entries(files)) {
   await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
   await fs.writeFile(path.join(root, name), content);
  }
  return execFileSync('git', ['-C', root, '-c', 'core.excludesFile=/dev/null', '-c', 'core.ignorecase=false', 'ls-files', '--others', '--exclude-standard', '-z'], { encoding: 'utf8' })
   .split('\0').filter(Boolean).sort();
 } finally { await fs.rm(root, { recursive: true, force: true }); }
}

const ignoreCases = [
 ['root ignores and hidden discovery', { '.gitignore': '*.tmp\n', 'notes/drop.tmp': 'x', 'notes/visible.md': 'x', '.hidden/new.md': 'x', 'notes/.secret': 'x' }],
 ['anchored nested rules', { 'notes/.gitignore': '/local.md\n', 'notes/local.md': 'x', 'notes/other/local.md': 'x', 'elsewhere/local.md': 'x' }],
 ['negated children', { '.gitignore': 'build/*\n!build/keep.md\n', 'build/keep.md': 'x', 'build/drop.md': 'x' }],
 ['nested negation and excluded ancestors', { '.gitignore': '*.tmp\nclosed/\n', 'notes/.gitignore': '!keep.tmp\n', 'notes/keep.tmp': 'x', 'notes/drop.tmp': 'x', 'closed/.gitignore': '!keep.md\n', 'closed/keep.md': 'x' }],
 ['escaping, brackets, whitespace and case', { '.gitignore': '\\#secret\n\\!literal\nfile[0-9].txt\nspace\\ \nCase.md\n', '#secret': 'x', '!literal': 'x', 'file3.txt': 'x', 'filex.txt': 'x', 'space ': 'x', 'case.md': 'x' }],
 ['root anchors stay anchored in descendants', { '.gitignore': '/root.md\n', 'root.md': 'x', 'notes/root.md': 'x', 'notes/.gitignore': '/drop.md\n', 'notes/drop.md': 'x', 'notes/deep/drop.md': 'x' }],
 ['exclude precedence', { '.git/info/exclude': '*.tmp\n', '.gitignore': '!keep.tmp\n', 'keep.tmp': 'x', 'drop.tmp': 'x' }],
];
for (const [name, files] of ignoreCases) {
 test(`scanner matches native Git: ${name}, with and without loaded metadata`, async () => {
  const expected = await gitUntracked(files);
  for (const root of ['.', 'vault/repository']) {
   const adapter = new MemoryAdapter();
   await initializeRepository(adapter, root);
   const prefix = root === '.' ? '' : `${root}/`;
   for (const [file, content] of Object.entries(files)) await adapter.write(prefix + file, content);
   const loadedStats = new Map([['.', { type: 'folder', size: 0, ctime: 0, mtime: 0 }]]);
   for (const file of Object.keys(files)) {
    if (file.split('/').some(part => part.startsWith('.'))) continue;
    loadedStats.set(prefix + file, await adapter.stat(prefix + file));
   }
   for (const options of [undefined, { loadedStats }, { forceVerify: true, loadedStats }]) {
    const changes = await readChanges(adapter, root, undefined, undefined, options);
    assert.deepEqual(changes.map(change => change.path).sort(), expected, `${root}: ${JSON.stringify(options)}`);
   }
  }
 });
}

test('loaded metadata cannot resurrect deleted files or omit newly created visible files', async () => {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 await adapter.write('notes/old.md', 'x');
 const loadedStats = new Map([['notes/old.md', await adapter.stat('notes/old.md')]]);
 await adapter.remove('notes/old.md');
 await adapter.write('notes/new.md', 'x');
 assert.deepEqual((await readChanges(adapter, '.', undefined, undefined, { loadedStats })).map(c => c.path), ['notes/new.md']);
});

test('nested repository boundary is respected even when the parent tracks descendants', async () => {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 await adapter.write('nested/note.md', 'before');
 await stageFile(adapter, '.', 'nested/note.md');
 await commitChanges(adapter, '.', 'Initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('nested/.git/config', '');
 await adapter.write('nested/note.md', 'after');
 assert.deepEqual(await readChanges(adapter, '.'), []);
});

test('index reader accepts ordinary v2/v3 entries and declines unsupported or truncated features', async () => {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 await adapter.write('note.md', 'x');
 await stageFile(adapter, '.', 'note.md');
 const original = new Uint8Array(await adapter.readBinary('.git/index'));
 assert.equal(parseGitIndexBinary(original).get('note.md').size, 1);
 const version3 = original.slice();
 new DataView(version3.buffer).setUint32(4, 3);
 assert.ok(parseGitIndexBinary(version3));
 for (const flags of [0x1000, 0x4000, 0x8000]) {
  const modified = original.slice();
  new DataView(modified.buffer).setUint16(12 + 60, flags);
  assert.equal(parseGitIndexBinary(modified), null);
 }
 const symlink = original.slice();
 new DataView(symlink.buffer).setUint32(12 + 24, 0o120000);
 assert.equal(parseGitIndexBinary(symlink), null);
 assert.equal(parseGitIndexBinary(original.slice(0, 74)), null);
 const requiredExtension = new Uint8Array(original.length + 8);
 requiredExtension.set(original.subarray(0, original.length - 20));
 requiredExtension.set(new TextEncoder().encode('link'), original.length - 20);
 assert.equal(parseGitIndexBinary(requiredExtension), null);
});

test('index access failures are reported instead of being interpreted as an empty index', async () => {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 const stat = adapter.stat.bind(adapter);
 adapter.stat = async path => {
  if (path === '.git/index') throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
  return stat(path);
 };
 await assert.rejects(readChanges(adapter, '.'), /Permission denied/);
});

test('tracked ignored hidden files remain visible and targeted scans retain scoped ignore rules', async () => {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 await adapter.write('.hidden/tracked.md', 'before');
 await stageFile(adapter, '.', '.hidden/tracked.md');
 await commitChanges(adapter, '.', 'Initial', { name: 'Test', email: 'test@example.com' });
 await adapter.write('.gitignore', '.hidden/\n');
 await adapter.write('.hidden/tracked.md', 'after');
 await adapter.write('.hidden/untracked.md', 'new');
 const changes = await readChanges(adapter, '.', ['.hidden']);
 assert.deepEqual(changes.map(c => [c.path, c.status]), [['.hidden/tracked.md', 'Modified']]);
});

async function racyFixture(indexSecondsAfterEntry) {
 const adapter = new MemoryAdapter();
 await initializeRepository(adapter, '.');
 const entrySeconds = Math.floor(Date.now() / 1000) - 60;
 await adapter.write('note.md', 'aaaa');
 adapter.modifiedTimes.set('note.md', entrySeconds * 1000);
 await stageFile(adapter, '.', 'note.md');
 await commitChanges(adapter, '.', 'Initial', { name: 'Test', email: 'test@example.com' });
 // The index was rewritten `indexSecondsAfterEntry` seconds after the file's mtime.
 adapter.modifiedTimes.set('.git/index', (entrySeconds + indexSecondsAfterEntry) * 1000 + 500);
 // Same-size edit that leaves the file's mtime unchanged.
 adapter.files.set('note.md', 'bbbb');
 return adapter;
}

test('racily clean entries (mtime not older than the index file) are content-verified', async () => {
 const adapter = await racyFixture(0);
 assert.deepEqual((await readChanges(adapter, '.')).map(c => [c.path, c.status]), [['note.md', 'Modified']]);
});

test('entries strictly older than the index file still use the stat shortcut', async () => {
 const adapter = await racyFixture(5);
 const reads = [];
 const readBinary = adapter.readBinary.bind(adapter);
 adapter.readBinary = async path => { reads.push(path); return readBinary(path); };
 assert.deepEqual(await readChanges(adapter, '.'), []);
 assert.ok(!reads.includes('note.md'), 'worktree file should not have been read');
});
