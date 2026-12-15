const assert = require("node:assert/strict");
const test = require("node:test");
const git = require("isomorphic-git");
const { loadTypeScript } = require("./support/load-typescript.cjs");
const { MemoryAdapter } = require("./support/memory-adapter.cjs");

const { ObsidianGitFs, initializeRepository } = loadTypeScript("src/repository.ts");
const { authCallback, fetchRepository } = loadTypeScript("src/remote.ts");

test("credentials are trimmed the same way the saved copy is", () => {
	const auth = authCallback({ username: "  octo  ", token: "ghp_secret \n" })("https://example.com/r.git", { headers: { a: "b" } });
	assert.equal(auth.username, "octo");
	assert.equal(auth.password, "ghp_secret");
	assert.deepEqual(auth.headers, { a: "b" });
	assert.deepEqual(authCallback(null)("https://example.com/r.git", { username: "keep" }), { username: "keep" });
});

async function repositoryWithOrigin(url) {
	const adapter = new MemoryAdapter();
	await initializeRepository(adapter, ".");
	if (url) await git.addRemote({ fs: new ObsidianGitFs(adapter, "."), dir: ".", remote: "origin", url });
	return adapter;
}
const options = (adapter, remoteUrl, notices) => ({
	adapter, repositoryPath: ".", remoteUrl, branchName: "main", credential: null, author: null,
	onNotice: (message) => notices.push(message),
});
// The test environment has no network, so the operation fails after remote setup; only the setup matters here.
const failsAfterSetup = (promise) => assert.rejects(promise, /Network requests are unavailable|network|fetch/i);

test("a saved origin that differs from the configured remote URL is reported once per operation, without credentials", async () => {
	const adapter = await repositoryWithOrigin("https://user:topsecret@old.example/r.git");
	const notices = [];
	await failsAfterSetup(fetchRepository(options(adapter, "https://new.example/r.git", notices)));
	assert.equal(notices.length, 1);
	assert.match(notices[0], /old\.example/);
	assert.match(notices[0], /new\.example/);
	assert.doesNotMatch(notices[0], /topsecret/);
	// The saved origin is deliberately left alone.
	const remotes = await git.listRemotes({ fs: new ObsidianGitFs(adapter, "."), dir: "." });
	assert.equal(remotes[0].url, "https://user:topsecret@old.example/r.git");
});

test("no notice when origin matches or does not exist yet", async () => {
	const same = await repositoryWithOrigin("https://same.example/r.git");
	const notices = [];
	await failsAfterSetup(fetchRepository(options(same, "https://same.example/r.git", notices)));
	const none = await repositoryWithOrigin(null);
	await failsAfterSetup(fetchRepository(options(none, "https://fresh.example/r.git", notices)));
	assert.deepEqual(notices, []);
	assert.equal((await git.listRemotes({ fs: new ObsidianGitFs(none, "."), dir: "." }))[0].url, "https://fresh.example/r.git");
});
