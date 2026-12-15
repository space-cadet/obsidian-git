const assert = require("node:assert/strict");
const test = require("node:test");
const { loadTypeScript } = require("./support/load-typescript.cjs");
const { MemoryAdapter } = require("./support/memory-adapter.cjs");

const { commitChanges, initializeRepository, readChanges, stageFile } = loadTypeScript("src/repository.ts");
const {
	checkIndexHealth,
	findLatestIndexBackup,
	rebuildIndexFromHead,
	restoreLatestIndexBackup,
} = loadTypeScript("src/IndexRepair.ts");
const author = { name: "Test", email: "test@example.com" };
const GARBAGE = new TextEncoder().encode("this is not a git index file at all, just garbage bytes");

async function fixture(root = ".") {
	const adapter = new MemoryAdapter();
	const prefix = root === "." ? "" : `${root}/`;
	await adapter.write(`${prefix}same.md`, "same\n");
	await adapter.write(`${prefix}edit.md`, "original\n");
	await adapter.write(`${prefix}gone.md`, "gone\n");
	await initializeRepository(adapter, root);
	await stageFile(adapter, root, ["same.md", "edit.md", "gone.md"]);
	await commitChanges(adapter, root, "Initial", author);
	return { adapter, prefix, indexPath: `${prefix}.git/index` };
}

const summarize = async (adapter, root) =>
	(await readChanges(adapter, root, undefined, undefined, { forceVerify: true }))
		.map((c) => [c.path, c.status, c.staged]).sort();

test("health check classifies healthy, missing, empty and corrupt indexes", async () => {
	const { adapter, indexPath } = await fixture();
	assert.equal((await checkIndexHealth(adapter, ".")).state, "healthy");
	await adapter.writeBinary(indexPath, GARBAGE);
	const invalid = await checkIndexHealth(adapter, ".");
	assert.equal(invalid.state, "invalid");
	assert.ok(invalid.reason);
	await adapter.writeBinary(indexPath, new Uint8Array(0));
	assert.equal((await checkIndexHealth(adapter, ".")).state, "empty");
	await adapter.remove(indexPath);
	assert.equal((await checkIndexHealth(adapter, ".")).state, "missing");

	// No commits yet: an absent index is normal, not damage.
	const fresh = new MemoryAdapter();
	await initializeRepository(fresh, ".");
	assert.equal((await checkIndexHealth(fresh, ".")).state, "healthy");
});

for (const root of [".", "vault/repo"]) {
	for (const [label, corrupt] of [
		["corrupt", (adapter, indexPath) => adapter.writeBinary(indexPath, GARBAGE)],
		["empty", (adapter, indexPath) => adapter.writeBinary(indexPath, new Uint8Array(0))],
		["missing", (adapter, indexPath) => adapter.remove(indexPath)],
	]) {
		test(`rebuild from HEAD recovers a ${label} index and shows edits as unstaged (${root})`, async () => {
			const { adapter, prefix, indexPath } = await fixture(root);
			await adapter.write(`${prefix}edit.md`, "edited\n");
			await adapter.remove(`${prefix}gone.md`);
			await adapter.write(`${prefix}new.md`, "new\n");
			await corrupt(adapter, indexPath);

			const result = await rebuildIndexFromHead(adapter, root);

			assert.equal(result.trackedFiles, 3);
			assert.equal((await checkIndexHealth(adapter, root)).state, "healthy");
			assert.deepEqual(await summarize(adapter, root), [
				["edit.md", "Modified", false],
				["gone.md", "Deleted", false],
				["new.md", "Untracked", false],
			]);
			// Working files are never touched.
			assert.equal(await adapter.read(`${prefix}edit.md`), "edited\n");
			assert.equal(await adapter.read(`${prefix}new.md`), "new\n");
			assert.equal(await adapter.exists(`${prefix}gone.md`), false);
		});
	}
}

test("rebuild backs up a corrupt index and refuses a healthy one", async () => {
	const { adapter, indexPath } = await fixture();
	await assert.rejects(rebuildIndexFromHead(adapter, "."), /healthy/);
	await adapter.writeBinary(indexPath, GARBAGE);
	const result = await rebuildIndexFromHead(adapter, ".");
	assert.match(result.backupFilename, /^index\.obsidian-git-backup-\d+$/);
	assert.deepEqual([...new Uint8Array(await adapter.readBinary(`.git/${result.backupFilename}`))], [...GARBAGE]);
	assert.equal((await findLatestIndexBackup(adapter, ".")).validFormat, false);
});

test("rebuild refuses to run while index.lock exists and leaves the index untouched", async () => {
	const { adapter, indexPath } = await fixture();
	await adapter.writeBinary(indexPath, GARBAGE);
	await adapter.write(".git/index.lock", "");
	await assert.rejects(rebuildIndexFromHead(adapter, "."), /index\.lock/);
	assert.deepEqual([...new Uint8Array(await adapter.readBinary(indexPath))], [...GARBAGE]);
});

test("a failed rebuild puts the original index back", async () => {
	const { adapter, indexPath } = await fixture();
	await adapter.writeBinary(indexPath, GARBAGE);
	// isomorphic-git retries a failed write once, so fail every write of a rebuilt
	// index; only the rollback (which writes the original bytes) may succeed.
	let failed = false;
	for (const method of ["write", "writeBinary"]) {
		const original = adapter[method].bind(adapter);
		adapter[method] = async (path, data) => {
			if (path === indexPath && !(data instanceof ArrayBuffer && data.byteLength === GARBAGE.byteLength)) {
				failed = true;
				throw Object.assign(new Error("disk exploded"), { code: "EIO" });
			}
			return original(path, data);
		};
	}
	await assert.rejects(rebuildIndexFromHead(adapter, "."), /previous index was put back/);
	assert.ok(failed);
	assert.deepEqual([...new Uint8Array(await adapter.readBinary(indexPath))], [...GARBAGE]);
});

test("rebuild in a repository without commits leaves an empty, healthy index", async () => {
	const adapter = new MemoryAdapter();
	await initializeRepository(adapter, ".");
	await adapter.write("new.md", "new\n");
	await adapter.writeBinary(".git/index", GARBAGE);
	assert.equal((await checkIndexHealth(adapter, ".")).state, "invalid");
	assert.equal((await rebuildIndexFromHead(adapter, ".")).trackedFiles, 0);
	assert.equal((await checkIndexHealth(adapter, ".")).state, "healthy");
	assert.deepEqual(await summarize(adapter, "."), [["new.md", "Untracked", false]]);
});

test("restore brings back the latest backup and keeps the replaced index aside", async () => {
	const { adapter, indexPath } = await fixture();
	const goodIndex = new Uint8Array(await adapter.readBinary(indexPath));
	assert.equal(await findLatestIndexBackup(adapter, "."), null);
	await assert.rejects(restoreLatestIndexBackup(adapter, "."), /No Git index repair backup/);

	// A valid index saved as a backup, then a broken current index.
	await adapter.writeBinary(".git/index.obsidian-git-backup-100", goodIndex);
	await adapter.writeBinary(".git/index.obsidian-git-backup-200", GARBAGE);
	await adapter.writeBinary(indexPath, new Uint8Array(0));
	await assert.rejects(restoreLatestIndexBackup(adapter, "."), /not a valid Git index.*backup-200/);

	await adapter.remove(".git/index.obsidian-git-backup-200");
	assert.equal(await restoreLatestIndexBackup(adapter, "."), "index.obsidian-git-backup-100");
	assert.deepEqual([...new Uint8Array(await adapter.readBinary(indexPath))], [...goodIndex]);
	assert.equal((await checkIndexHealth(adapter, ".")).state, "healthy");
});

test("restore rolls back when the backup cannot be read as an index", async () => {
	const { adapter, indexPath } = await fixture();
	const current = new Uint8Array(await adapter.readBinary(indexPath));
	// Right signature, unreadable body.
	const bogus = new Uint8Array(64);
	bogus.set(new TextEncoder().encode("DIRC"));
	await adapter.writeBinary(".git/index.obsidian-git-backup-1", bogus);
	await assert.rejects(restoreLatestIndexBackup(adapter, "."), /previous index was put back/);
	assert.deepEqual([...new Uint8Array(await adapter.readBinary(indexPath))], [...current]);
});
