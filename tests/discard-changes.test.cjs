const assert = require("node:assert/strict");
const test = require("node:test");
const { loadTypeScript } = require("./support/load-typescript.cjs");
const { MemoryAdapter } = require("./support/memory-adapter.cjs");

const { commitChanges, discardChanges, initializeRepository, readChanges, stageFile } = loadTypeScript("src/repository.ts");
const author = { name: "Test", email: "test@example.com" };

async function repositoryWithCommit(root = ".") {
	const adapter = new MemoryAdapter();
	const prefix = root === "." ? "" : `${root}/`;
	await adapter.write(`${prefix}keep.md`, "keep\n");
	await adapter.write(`${prefix}edit.md`, "original\n");
	await adapter.write(`${prefix}gone.md`, "gone\n");
	await initializeRepository(adapter, root);
	await stageFile(adapter, root, ["keep.md", "edit.md", "gone.md"]);
	await commitChanges(adapter, root, "Initial", author);
	return { adapter, prefix };
}

for (const root of [".", "vault/repo"]) {
	test(`discard restores modified and deleted tracked files from HEAD, working copy and index (${root})`, async () => {
		const { adapter, prefix } = await repositoryWithCommit(root);
		await adapter.write(`${prefix}edit.md`, "changed\n");
		await stageFile(adapter, root, "edit.md"); // staged edit
		await adapter.write(`${prefix}edit.md`, "changed again\n"); // plus an unstaged edit
		await adapter.remove(`${prefix}gone.md`);

		const result = await discardChanges(adapter, root, ["edit.md", "gone.md"]);

		assert.deepEqual(result, { restored: ["edit.md", "gone.md"], trashed: [] });
		assert.equal(await adapter.read(`${prefix}edit.md`), "original\n");
		assert.equal(await adapter.read(`${prefix}gone.md`), "gone\n");
		assert.deepEqual(await readChanges(adapter, root, undefined, undefined, { forceVerify: true }), []);
	});
}

test("discard leaves unrelated changes alone", async () => {
	const { adapter } = await repositoryWithCommit();
	await adapter.write("edit.md", "changed\n");
	await adapter.write("keep.md", "also changed\n");
	await discardChanges(adapter, ".", ["edit.md"]);
	assert.equal(await adapter.read("keep.md"), "also changed\n");
	assert.deepEqual((await readChanges(adapter, ".", undefined, undefined, { forceVerify: true })).map((c) => c.path), ["keep.md"]);
});

test("discard moves untracked files to the trash, falling back to local trash", async () => {
	const { adapter } = await repositoryWithCommit();
	await adapter.write("new.md", "new\n");
	await adapter.write("other.md", "other\n");
	const system = [];
	adapter.trashSystem = async (path) => {
		system.push(path);
		if (path !== "new.md") return false;
		await adapter.remove(path);
		return true;
	};
	const result = await discardChanges(adapter, ".", ["new.md", "other.md"]);
	assert.deepEqual(result.trashed, ["new.md", "other.md"]);
	assert.deepEqual(system, ["new.md", "other.md"]);
	assert.equal(await adapter.exists("new.md"), false);
	assert.equal(await adapter.exists("other.md"), false);
});

test("discard refuses staged additions and changes nothing when any path is invalid", async () => {
	const { adapter } = await repositoryWithCommit();
	await adapter.write("edit.md", "changed\n");
	await adapter.write("added.md", "added\n");
	await stageFile(adapter, ".", "added.md");
	await assert.rejects(discardChanges(adapter, ".", ["edit.md", "added.md"]), /Unstage added files/);
	assert.equal(await adapter.read("edit.md"), "changed\n");
	assert.equal(await adapter.read("added.md"), "added\n");
});

test("discard rejects missing untracked paths, empty selections and .git metadata", async () => {
	const { adapter } = await repositoryWithCommit();
	await adapter.write("edit.md", "changed\n");
	await assert.rejects(discardChanges(adapter, ".", ["edit.md", "ghost.md"]), /no longer exists/);
	assert.equal(await adapter.read("edit.md"), "changed\n");
	await assert.rejects(discardChanges(adapter, ".", []), /at least one file/);
	await assert.rejects(discardChanges(adapter, ".", [".git/config"]), /Git metadata/);
	await assert.rejects(discardChanges(adapter, ".", ["../outside.md"]), /parent-directory/);
});

test("discard in a repository without commits only trashes untracked files", async () => {
	const adapter = new MemoryAdapter();
	await initializeRepository(adapter, ".");
	await adapter.write("new.md", "new\n");
	assert.deepEqual((await discardChanges(adapter, ".", ["new.md"])).trashed, ["new.md"]);
	assert.equal(await adapter.exists("new.md"), false);
});
