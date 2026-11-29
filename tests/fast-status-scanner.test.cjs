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
	const v4 = new Uint8Array(12);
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
