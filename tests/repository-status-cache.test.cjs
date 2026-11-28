const assert = require("node:assert/strict");
const test = require("node:test");
const git = require("isomorphic-git");
const { loadTypeScript } = require("./support/load-typescript.cjs");
const { MemoryAdapter } = require("./support/memory-adapter.cjs");
const { initializeRepository, stageFile, unstageFile, commitChanges, readChanges, ObsidianGitFs } = loadTypeScript("src/repository.ts");
// Use the same module instance loaded by repository.ts.
const {
	configureStatusCache,
	invalidateStatusHashCache,
	registerStatusCacheInvalidationEvents,
} = require("../src/RepositoryStatusCache.ts");

class ObservedAdapter extends MemoryAdapter {
	constructor() { super(); this.clock = Date.now() - 10_000_000; this.reset(); }
	reset() { this.reads = []; this.stats = []; this.writes = []; }
	async read(path) { this.reads.push(path); return super.read(path); }
	async readBinary(path) { this.reads.push(path); return super.readBinary(path); }
	async stat(path) { this.stats.push(path); return super.stat(path); }
	async write(path, value) { this.writes.push(path); return super.write(path, value); }
	async writeBinary(path, value) { this.writes.push(path); return super.writeBinary(path, value); }
}
async function fixture(root = ".") {
	const adapter = new ObservedAdapter();
	const prefix = root === "." ? "" : `${root}/`;
	for (let i = 0; i < 8; i++) await adapter.write(`${prefix}notes/file-${i}.md`, `original ${i}\n`);
	await initializeRepository(adapter, root);
	await stageFile(adapter, root, "notes");
	await commitChanges(adapter, root, "Initial", { name: "Test", email: "test@example.com" });
	// Reproduce synced files whose metadata drifted without content changes.
	for (let i = 0; i < 8; i++) {
		const path = `${prefix}notes/file-${i}.md`;
		adapter.modifiedTimes.set(path, adapter.modifiedTimes.get(path) + 9000);
	}
	adapter.reset();
	return adapter;
}
async function scan(adapter, root = ".", paths) {
	let metrics;
	const changes = await readChanges(adapter, root, paths, (value) => { metrics = value; });
	return { changes, metrics };
}
async function reference(adapter, root = ".", paths = ["."]) {
	return (await git.statusMatrix({ fs: new ObsidianGitFs(adapter, root, { filepaths: paths }), dir: root, filepaths: paths, refresh: false }))
		.filter(([, h, w, s]) => h !== w || h !== s)
		.map(([path, h, w, s]) => ({ path, staged: h !== s, status: h === 0 ? s === 0 ? "Untracked" : "Added" : w === 0 ? "Deleted" : "Modified" }));
}

test("verified hashes survive a simulated app restart and do not rewrite the index", async () => {
	const adapter = await fixture();
	let saved;
	configureStatusCache(adapter, null, (value) => { saved = JSON.parse(JSON.stringify(value)); });
	const index = await adapter.readBinary(".git/index");
	assert.deepEqual((await scan(adapter)).changes, []);
	assert.equal(saved.repositories[0].files.length, 8);
	assert.ok(!JSON.stringify(saved).includes("original 0"));
	adapter.reset();
	assert.equal((await scan(adapter)).metrics.hashCacheHits, 8);
	assert.ok(!adapter.reads.some((path) => path.startsWith("notes/")));
	configureStatusCache(adapter, saved, (value) => { saved = value; });
	adapter.reset();
	const restarted = await scan(adapter);
	assert.deepEqual(restarted.changes, []);
	assert.equal(restarted.metrics.hashCacheHits, 8);
	assert.ok(!adapter.reads.some((path) => path.startsWith("notes/")));
	assert.deepEqual(adapter.writes, []);
	assert.deepEqual(await adapter.readBinary(".git/index"), index);
});

test("startup file creation events cannot invalidate restored hashes", async () => {
	const adapter = await fixture();
	let saved;
	configureStatusCache(adapter, null, (value) => { saved = JSON.parse(JSON.stringify(value)); });
	await scan(adapter);
	assert.equal(saved.repositories[0].files.length, 8);
	configureStatusCache(adapter, saved, (value) => { saved = value; });

	let onLayoutReady;
	const handlers = new Map();
	const registered = [];
	registerStatusCacheInvalidationEvents(
		{ onLayoutReady: (callback) => { onLayoutReady = callback; } },
		{ on: (name, callback) => { handlers.set(name, callback); return {}; } },
		(event) => registered.push(event),
		(path) => invalidateStatusHashCache(adapter, path),
	);
	assert.equal(handlers.size, 0);
	assert.equal(registered.length, 0);

	// Obsidian's startup `create` events occur before layout-ready and therefore
	// have no cache invalidation listeners attached.
	onLayoutReady();
	assert.deepEqual([...handlers.keys()], ["create", "modify", "delete", "rename"]);
	assert.equal(registered.length, 4);
	assert.equal((await scan(adapter)).metrics.hashCacheHits, 8);

	adapter.reset();
	handlers.get("modify")({ path: "notes/file-0.md" });
	const modified = await scan(adapter);
	assert.equal(modified.metrics.hashCacheHits, 7);
	assert.ok(adapter.reads.includes("notes/file-0.md"));
});

test("millisecond timestamp changes detect same-size edits; staging and unstaging use the current index", async () => {
	const adapter = await fixture();
	await scan(adapter);
	const path = "notes/file-0.md";
	adapter.files.set(path, "modified 0\n");
	adapter.modifiedTimes.set(path, adapter.modifiedTimes.get(path) + 1);
	const changed = await scan(adapter);
	assert.deepEqual(changed.changes, [{ path, status: "Modified", staged: false }]);
	assert.equal(changed.metrics.hashCacheHits, 7);
	await stageFile(adapter, ".", path);
	assert.equal((await scan(adapter)).changes[0].staged, true);
	await unstageFile(adapter, ".", path);
	assert.equal((await scan(adapter)).changes[0].staged, false);
});

test("vault invalidation detects same-size edits even if metadata was preserved", async () => {
	const adapter = await fixture();
	await scan(adapter);
	const path = "notes/file-0.md";
	adapter.files.set(path, "modified 0\n");
	invalidateStatusHashCache(adapter, path);
	assert.deepEqual((await scan(adapter)).changes, [{ path, status: "Modified", staged: false }]);
});

test("files changed during hashing cannot publish a verified hash", async () => {
	const adapter = await fixture();
	const path = "notes/file-0.md";
	const read = adapter.readBinary.bind(adapter);
	let race = true;
	adapter.readBinary = async (value) => {
		const bytes = await read(value);
		if (value === path && race) {
			race = false;
			adapter.files.set(path, "modified 0\n");
			adapter.modifiedTimes.set(path, adapter.modifiedTimes.get(path) + 1000);
		}
		return bytes;
	};
	await scan(adapter);
	assert.equal((await scan(adapter)).metrics.hashCacheHits, 7);
	assert.equal((await scan(adapter)).changes[0].path, path);
});

test("ignore contents and missing rule files are read once per scan and refreshed next time", async () => {
	const adapter = await fixture();
	await adapter.write(".gitignore", "*.tmp\n");
	for (let i = 0; i < 12; i++) await adapter.write(`untracked/note-${i}.tmp`, "ignored\n");
	adapter.reset();
	assert.ok(!(await scan(adapter)).changes.some((change) => change.path.endsWith(".tmp")));
	assert.equal(adapter.reads.filter((path) => path === ".gitignore").length, 1);
	assert.equal(adapter.reads.filter((path) => path === "untracked/.gitignore").length, 1);
	assert.equal(adapter.stats.filter((path) => path === ".git/info/exclude").length, 1);
	await adapter.write(".gitignore", "\n");
	assert.equal((await scan(adapter)).changes.filter((change) => change.path.endsWith(".tmp")).length, 12);
});

test("config normalization changes invalidate saved hashes", async () => {
	const adapter = await fixture();
	const path = "notes/file-0.md";
	await adapter.write(path, "original 0\r\n");
	await adapter.write(".git/config", (await adapter.read(".git/config")) + "\n[core]\n\tautocrlf = false\n");
	assert.ok((await scan(adapter)).changes.some((change) => change.path === path));
	await adapter.write(".git/config", (await adapter.read(".git/config")).replace("autocrlf = false", "autocrlf = true"));
	assert.ok(!(await scan(adapter)).changes.some((change) => change.path === path));
	assert.deepEqual((await scan(adapter)).changes, await reference(adapter));
});

test("cache is isolated by adapter and repository; folder events invalidate descendants", async () => {
	const adapter = await fixture("alpha");
	await adapter.write("beta/notes/file-0.md", "beta text\n");
	await initializeRepository(adapter, "beta");
	assert.equal((await scan(adapter, "alpha")).metrics.hashCacheHits, 0);
	assert.equal((await scan(adapter, "alpha")).metrics.hashCacheHits, 8);
	assert.equal((await scan(adapter, "beta")).metrics.hashCacheHits, 0);
	invalidateStatusHashCache(adapter, "alpha/notes");
	assert.equal((await scan(adapter, "alpha")).metrics.hashCacheHits, 0);
	const other = await fixture("alpha");
	assert.equal((await scan(other, "alpha")).metrics.hashCacheHits, 0);
});

test("missing/malformed/failed storage falls back to correct scans, and recent files are not cached", async () => {
	const adapter = await fixture();
	configureStatusCache(adapter, { version: 1, repositories: [{ root: "../bad", files: null }] }, () => { throw new Error("quota"); });
	const first = await scan(adapter);
	assert.deepEqual(first.changes, []);
	assert.equal(first.metrics.cachePersistenceFailed, true);
	const recent = "notes/file-0.md";
	adapter.modifiedTimes.set(recent, Date.now());
	await scan(adapter);
	adapter.reset();
	const next = await scan(adapter);
	assert.equal(next.metrics.hashCacheHits, 7);
	assert.ok(adapter.reads.includes(recent));
	await adapter.remove(recent);
	assert.ok((await scan(adapter)).changes.some((change) => change.path === recent && change.status === "Deleted"));
});


test("cached status agrees with the library for mixed edits, ignored tracked files and directory replacements", async () => {
	const adapter = await fixture();
	await scan(adapter);
	await adapter.write("notes/file-0.md", "unstaged edit\n");
	await adapter.write("notes/file-1.md", "staged edit\n");
	await stageFile(adapter, ".", "notes/file-1.md");
	await adapter.remove("notes/file-2.md");
	await adapter.remove("notes/file-3.md");
	await stageFile(adapter, ".", "notes/file-3.md");
	await adapter.write("notes/new.md", "untracked\n");
	await adapter.write("notes/added.md", "added\n");
	await stageFile(adapter, ".", "notes/added.md");
	await adapter.write(".gitignore", "notes/file-5.md\n*.tmp\n");
	await adapter.write("notes/file-5.md", "tracked ignored edit\n");
	await adapter.write("notes/hidden.tmp", "ignored\n");
	await adapter.remove("notes/file-7.md");
	await adapter.write("notes/file-7.md/child.md", "replacement folder\n");
	assert.deepEqual((await scan(adapter)).changes, await reference(adapter));
	assert.deepEqual((await scan(adapter)).changes, await reference(adapter));
});


test("explicit content verification bypasses all shortcuts and repairs a preserved-metadata edit", async () => {
	const adapter = await fixture();
	await scan(adapter);
	const path = "notes/file-0.md";
	adapter.files.set(path, "modified 0\n");
	let metrics;
	const changes = await readChanges(adapter, ".", undefined, (value) => { metrics = value; }, { forceVerify: true });
	assert.equal(metrics.hashCacheHits, 0);
	assert.deepEqual(changes, [{ path, status: "Modified", staged: false }]);
	assert.deepEqual((await scan(adapter)).changes, changes);
});

test("status scans can discover packed HEAD objects without exposing metadata as changes", async () => {
 const adapter = await fixture();
 const fs = new ObsidianGitFs(adapter, ".");
 const oid = await git.resolveRef({ fs, dir: ".", ref: "HEAD" });
 const packed = await git.packObjects({ fs, dir: ".", oids: [oid], write: true });
 assert.ok(packed.filename);
 await git.indexPack({ fs, dir: ".", filepath: `.git/objects/pack/${packed.filename}` });
 await adapter.remove(`.git/objects/${oid.slice(0, 2)}/${oid.slice(2)}`);
 const changes = await readChanges(adapter, ".");
 assert.equal(changes.some(change => change.path.startsWith(".git/")), false);
 assert.equal(changes.length, 0);
 await adapter.write("notes/file-0.md", "changed\n");
 assert.equal((await readChanges(adapter, ".", ["notes/file-0.md"])).length, 1);
});

test('status reads are bounded while independent metadata readers remain responsive', async () => {
 const adapter = new MemoryAdapter();
 let active = 0, peak = 0;
 const release = [];
 adapter.stat = async () => {
  active++; peak = Math.max(peak, active);
  await new Promise(resolve => release.push(resolve));
  active--;
  return { type: 'file', size: 1, ctime: 0, mtime: 0 };
 };
 const fs = new ObsidianGitFs(adapter, '.', { filepaths: ['.'] });
 const pending = Array.from({ length: 80 }, (_, i) => fs.promises.stat(`.git/object-${i}`));
 for (let i = 0; i < 20; i++) await Promise.resolve();
 assert.equal(active, 32);
 const metadata = new ObsidianGitFs(adapter);
 const history = metadata.promises.stat('.git/HEAD');
 for (let i = 0; i < 10; i++) await Promise.resolve();
 assert.equal(active, 33, 'history must bypass the status queue');
 while (release.length) {
  release.splice(0).forEach(resolve => resolve());
  for (let i = 0; i < 20; i++) await Promise.resolve();
 }
 await Promise.all([...pending, history]);
 assert.equal(peak, 33);
 assert.equal(active, 0);
});

test('initial scans reuse loaded note metadata, discover new files, and keep explicit refresh fresh', async () => {
 const adapter = await fixture();
 configureStatusCache(adapter, null, () => {});
 await scan(adapter);
 const loadedStats = new Map();
 for (let i = 0; i < 8; i++) loadedStats.set(`notes/file-${i}.md`, await adapter.stat(`notes/file-${i}.md`));
 await adapter.write('notes/new.md', 'new');
 await adapter.remove('notes/file-7.md');
 adapter.reset();
 const initial = await readChanges(adapter, '.', undefined, undefined, { loadedStats });
 assert.ok(initial.some(file => file.path === 'notes/new.md' && file.status === 'Untracked'));
 assert.ok(initial.some(file => file.path === 'notes/file-7.md' && file.status === 'Deleted'));
 assert.ok(!adapter.stats.includes('notes/file-0.md'));
 await adapter.write('notes/file-0.md', 'external edit');
 adapter.reset();
 const fresh = await readChanges(adapter, '.', undefined, undefined, { loadedStats, forceVerify: true });
 assert.ok(adapter.stats.includes('notes/file-0.md'));
 assert.ok(fresh.some(file => file.path === 'notes/file-0.md' && file.status === 'Modified'));
});

test('ignored directories are skipped before listing but tracked ignored files remain visible', async () => {
 const adapter = await fixture();
 await adapter.write('.gitignore', 'ignored/\n');
 await adapter.write('ignored/tracked.md', 'tracked');
 // Commit it despite the later ignore rule.
 await adapter.write('.gitignore', '');
 await stageFile(adapter, '.', 'ignored/tracked.md');
 await commitChanges(adapter, '.', 'Tracked ignored file', { name: 'Test', email: 'test@example.com' });
 await adapter.write('.gitignore', 'ignored/\nignored-only/\n');
 await adapter.write('ignored/tracked.md', 'edited');
 await adapter.write('ignored-only/new.md', 'ignored');
 const listed = [];
 const original = adapter.list.bind(adapter);
 adapter.list = path => { listed.push(path); return original(path); };
 const changes = await readChanges(adapter, '.');
 assert.ok(changes.some(file => file.path === 'ignored/tracked.md' && file.status === 'Modified'));
 assert.ok(!changes.some(file => file.path.startsWith('ignored-only/')));
 assert.ok(!listed.includes('ignored-only'));
 assert.deepEqual(changes, await reference(adapter));
 // HEAD still protects the folder after its tracked file is removed from index.
 await git.remove({ fs: new ObsidianGitFs(adapter), dir: '.', filepath: 'ignored/tracked.md' });
 const deleted = await readChanges(adapter, '.');
 assert.ok(deleted.some(file => file.path === 'ignored/tracked.md' && file.staged));
});

test('loaded note scans do not add native metadata requests for every note', async () => {
 const adapter = new ObservedAdapter();
 await initializeRepository(adapter, '.');
 const loadedStats = new Map();
 for (let i = 0; i < 2000; i++) {
  const path = `notes/note-${i}.md`;
  await adapter.write(path, 'note');
  loadedStats.set(path, await adapter.stat(path));
 }
 loadedStats.set('notes', { type: 'folder', size: 0, ctime: 0, mtime: 0 });
 adapter.reset();
 let metrics;
 const changes = await readChanges(adapter, '.', undefined, value => { metrics = value; }, { loadedStats });
 assert.equal(changes.length, 2000);
 assert.equal(adapter.stats.filter(path => path.startsWith('notes/')).length, 0);
 assert.equal(metrics.worktreeFileReads, 0);
 assert.ok(metrics.statCalls < 20, `expected bounded metadata reads, got ${metrics.statCalls}`);
});
