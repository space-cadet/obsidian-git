const assert = require("node:assert/strict");
const test = require("node:test");
const { loadTypeScript } = require("./support/load-typescript.cjs");

const {
	configureChangesSnapshotCache,
	cachedChangesPreview,
	cacheChangesSnapshot,
	clearChangesSnapshotCache,
} = loadTypeScript("src/ChangesSnapshotCache.ts");

test("saved Changes snapshots survive reload and isolate callers and adapters", () => {
	const adapterA = {};
	const adapterB = {};
	let persisted = null;
	configureChangesSnapshotCache(adapterA, undefined, (value) => { persisted = value; });

	const initial = [{ path: "notes/a.md", status: "Modified", staged: true }];
	cacheChangesSnapshot(adapterA, ".", initial);
	initial[0].status = "Mutated";

	const preview = cachedChangesPreview(adapterA, ".");
	assert.deepEqual(preview, [{ path: "notes/a.md", status: "Modified", staged: true }]);
	assert.equal(cachedChangesPreview(adapterB, "."), undefined);

	const reloadedAdapter = {};
	configureChangesSnapshotCache(reloadedAdapter, persisted, () => {});
	assert.deepEqual(cachedChangesPreview(reloadedAdapter, "."), [{ path: "notes/a.md", status: "Modified", staged: true }]);

	clearChangesSnapshotCache(adapterA, ".");
	assert.equal(cachedChangesPreview(adapterA, "."), undefined);
});

test("malformed cache payloads are discarded and storage failures do not throw", () => {
	const adapter = {};
	configureChangesSnapshotCache(adapter, { version: 99, repositories: [["bad", {}]] }, () => {
		throw new Error("quota exceeded");
	});
	assert.equal(cachedChangesPreview(adapter, "."), undefined);

	assert.doesNotThrow(() => {
		cacheChangesSnapshot(adapter, "sub/repo", [{ path: "x.md", status: "Untracked", staged: false }]);
	});
	assert.deepEqual(cachedChangesPreview(adapter, "sub/repo"), [{ path: "x.md", status: "Untracked", staged: false }]);
});
