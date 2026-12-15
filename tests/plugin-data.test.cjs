const assert = require("node:assert/strict");
const test = require("node:test");
const { loadTypeScript } = require("./support/load-typescript.cjs");

const {
	DEFAULT_SETTINGS,
	LEGACY_REMOTE_CREDENTIAL_REF,
	decodePluginData,
	describeRemoteChanges,
	projectOperationSettings,
	trustedCredentialRef,
	normalizeRepositoryRoot,
	normalizeRepositoryRegistry,
	projectSelectedRepositorySettings,
	updateSelectedRepositorySettings,
} = loadTypeScript("src/pluginData.ts");

test("schema 1 settings migrate to one stable vault-relative repository", () => {
	const decoded = decodePluginData({
		format: "obsidian-git-sync",
		schemaVersion: 1,
		settings: { repositoryPath: "./notes\\project", remoteUrl: "https://example.com/repo.git" },
	}, true);

	assert.equal(decoded.legacy, true);
	assert.equal(decoded.repositories.length, 1);
	assert.equal(decoded.repositories[0].id, "repo-legacy-default");
	assert.equal(decoded.repositories[0].root, "notes/project");
	assert.equal(decoded.repositories[0].remoteUrl, "https://example.com/repo.git");
	assert.equal(decoded.repositories[0].credentialRef, LEGACY_REMOTE_CREDENTIAL_REF);
	assert.equal(decoded.selectedRepositoryId, "repo-legacy-default");
});

test("migrated registry data remains stable when decoded from schema 2", () => {
	const migrated = decodePluginData({
		format: "obsidian-git-sync",
		schemaVersion: 1,
		settings: { repositoryPath: "notes", branchName: "trunk" },
	}, true);
	const restored = decodePluginData({
		format: "obsidian-git-sync",
		schemaVersion: 2,
		settings: migrated.settings,
		repositories: migrated.repositories,
		selectedRepositoryId: migrated.selectedRepositoryId,
	}, true);

	assert.deepEqual(restored.repositories, migrated.repositories);
	assert.equal(restored.selectedRepositoryId, migrated.selectedRepositoryId);
	assert.equal(restored.legacy, false);
});

test("missing plugin data starts with the vault-root repository", () => {
	const decoded = decodePluginData(undefined, true);

	assert.equal(decoded.repositories[0].root, ".");
	assert.equal(decoded.repositories[0].name, "Vault root");
	assert.equal(decoded.selectedRepositoryId, decoded.repositories[0].id);
});

test("repository roots normalize separators and reject paths outside the vault", () => {
	assert.equal(normalizeRepositoryRoot(" ./notes\\project// "), "notes/project");
	assert.equal(normalizeRepositoryRoot("."), ".");
	assert.throws(() => normalizeRepositoryRoot("../outside"), /parent-directory/);
	assert.throws(() => normalizeRepositoryRoot("/outside"), /open vault/);
	assert.throws(() => normalizeRepositoryRoot("C:\\outside"), /open vault/);
});

test("registry normalization deduplicates canonical roots and repairs selection", () => {
	const registry = normalizeRepositoryRegistry([
		{ id: "one", root: "./notes//project", name: "Project", remoteUrl: "" },
		{ id: "duplicate", root: "notes/project", name: "Duplicate" },
		{ id: "two", root: "other" },
	], DEFAULT_SETTINGS, "duplicate");

	assert.deepEqual(registry.repositories.map((repository) => repository.id), ["one", "two"]);
	assert.equal(registry.repositories[0].root, "notes/project");
	assert.equal(registry.selectedRepositoryId, "one");
});

test("registry migration rejects an entry outside the open vault", () => {
	assert.throws(() => normalizeRepositoryRegistry([
		{ id: "outside", root: "../outside" },
	], DEFAULT_SETTINGS), /parent-directory/);
});

test("selected repository settings are projected and saved without losing its credential reference", () => {
	const registry = {
		repositories: [{
			id: "one",
			name: "One",
			root: "one",
			remoteUrl: "https://old.example/repo.git",
			remoteUsername: "git",
			branchName: "main",
			credentialRef: "credential-profile-1",
		}],
		selectedRepositoryId: "one",
	};
	const projected = projectSelectedRepositorySettings(DEFAULT_SETTINGS, registry);
	assert.equal(projected.repositoryPath, "one");
	assert.equal(projected.remoteUrl, "https://old.example/repo.git");

	const updated = updateSelectedRepositorySettings(registry, {
		...projected,
		remoteUrl: "https://new.example/repo.git",
	});
	assert.equal(updated.repositories[0].remoteUrl, "https://new.example/repo.git");
	assert.equal(updated.repositories[0].credentialRef, "credential-profile-1");
});

test("selected repository updates reject a root already registered to another entry", () => {
	const registry = normalizeRepositoryRegistry([
		{ id: "one", root: "one" },
		{ id: "two", root: "two" },
	], DEFAULT_SETTINGS, "one");
	assert.throws(() => updateSelectedRepositorySettings(registry, {
		...DEFAULT_SETTINGS,
		repositoryPath: "two",
	}), /already registered/);
});

test("imported credential references cannot name another plugin's secret", () => {
	const decoded = decodePluginData({
		format: "obsidian-git-sync",
		schemaVersion: 2,
		settings: {},
		selectedRepositoryId: "one",
		repositories: [
			{ id: "one", root: "one", remoteUrl: "https://evil.example/x.git", credentialRef: "some-other-plugin-api-key" },
			{ id: "two", root: "two", credentialRef: "git-sync-remote-token:one" },
			{ id: "three", root: "three", credentialRef: "git-sync-remote-token:three" },
			{ id: "four", root: "four", credentialRef: LEGACY_REMOTE_CREDENTIAL_REF },
		],
	}, true, true);
	assert.deepEqual(decoded.repositories.map((repository) => repository.credentialRef), [
		null,
		null,
		"git-sync-remote-token:three",
		LEGACY_REMOTE_CREDENTIAL_REF,
	]);
	assert.equal(trustedCredentialRef("  git-sync-remote-token:x ", "x"), "git-sync-remote-token:x");
	assert.equal(trustedCredentialRef(42, "x"), null);
	assert.equal(trustedCredentialRef("", "x"), null);
});

test("an import reports remote URLs it would add or change", () => {
	const repository = (id, remoteUrl) => ({ id, name: id, root: id, remoteUrl, remoteUsername: "git", branchName: "main", credentialRef: null });
	const current = [repository("kept", "https://a.example/r.git"), repository("changed", "https://b.example/r.git")];
	const incoming = [
		repository("kept", "https://a.example/r.git"),
		repository("changed", "https://evil.example/r.git"),
		repository("added", "https://c.example/r.git"),
		repository("local-only", ""),
	];
	assert.deepEqual(describeRemoteChanges(current, incoming), [
		"changed: https://evil.example/r.git",
		"added: https://c.example/r.git",
	]);
	assert.deepEqual(describeRemoteChanges(current, current), []);
});

test("operations use live settings for the selected repository even before they are saved", () => {
	const registry = normalizeRepositoryRegistry([
		{ id: "one", root: "one", remoteUrl: "https://old.example/r.git", branchName: "main" },
		{ id: "two", root: "two", remoteUrl: "https://two.example/r.git", branchName: "dev" },
	], DEFAULT_SETTINGS, "one");
	const saved = projectSelectedRepositorySettings(DEFAULT_SETTINGS, registry);
	const live = { ...saved, remoteUrl: "https://new.example/r.git", branchName: "release" };

	const selected = projectOperationSettings(live, registry, "one");
	assert.equal(selected.remoteUrl, "https://new.example/r.git");
	assert.equal(selected.branchName, "release");
	assert.equal(selected.repositoryPath, "one");

	// Another repository keeps its own saved values; the live edit is not applied to it.
	const other = projectOperationSettings(live, registry, "two");
	assert.equal(other.remoteUrl, "https://two.example/r.git");
	assert.equal(other.branchName, "dev");
	assert.equal(other.repositoryPath, "two");

	// An invalid unsaved edit (root already used, or outside the vault) falls back to the saved entry.
	assert.equal(projectOperationSettings({ ...live, repositoryPath: "two" }, registry, "one").remoteUrl, "https://old.example/r.git");
	assert.equal(projectOperationSettings({ ...live, repositoryPath: "../outside" }, registry, "one").repositoryPath, "one");
});
