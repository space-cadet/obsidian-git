import { normalizeRepositoryRoot } from "./repositoryPaths";

export { normalizeRepositoryRoot } from "./repositoryPaths";

export const PLUGIN_DATA_FORMAT = "obsidian-git-sync";
export const PLUGIN_DATA_SCHEMA_VERSION = 2 as const;
export const LEGACY_REMOTE_CREDENTIAL_REF = "git-sync-remote-token";
export const ACTIVITY_PAGE_SIZE = 100;
export const MAX_ACTIVITY_ENTRIES = 1000;
export const ACTIVITY_LOG_COMPACTION_THRESHOLD = MAX_ACTIVITY_ENTRIES + ACTIVITY_PAGE_SIZE;

export interface GitSyncSettings {
	repositoryPath: string;
	remoteUrl: string;
	remoteUsername: string;
	branchName: string;
	authorName: string;
	authorEmail: string;
	checkForUpdates: boolean;
	updateChannel: "stable" | "dev";
	autoUpdate: boolean;
	lastUpdateCheck: number;
	includeActivityInExports: boolean;
	backgroundRefreshDelaySeconds: number;
}

export interface ActivityEntry {
	message: string;
	timestamp: number;
	level: ActivityLevel;
}

export type ActivityLevel = "DEBUG" | "INFO" | "METRIC" | "ERROR";

export interface StoredPluginData {
	format: typeof PLUGIN_DATA_FORMAT;
	schemaVersion: typeof PLUGIN_DATA_SCHEMA_VERSION;
	settings: GitSyncSettings;
	repositories: RepositoryConfig[];
	selectedRepositoryId: string;
}

export interface DecodedPluginData {
	settings: Partial<GitSyncSettings>;
	activity: unknown;
	repositories: RepositoryConfig[];
	selectedRepositoryId: string;
	legacy: boolean;
}

export interface RepositoryConfig {
	id: string;
	name: string;
	root: string;
	remoteUrl: string;
	remoteUsername: string;
	branchName: string;
	credentialRef: string | null;
}

export interface RepositoryRegistry {
	repositories: RepositoryConfig[];
	selectedRepositoryId: string;
}

export const DEFAULT_SETTINGS: GitSyncSettings = {
	repositoryPath: ".",
	remoteUrl: "",
	remoteUsername: "git",
	branchName: "main",
	authorName: "",
	authorEmail: "",
	checkForUpdates: true,
	updateChannel: "dev",
	autoUpdate: false,
	lastUpdateCheck: 0,
	includeActivityInExports: false,
	backgroundRefreshDelaySeconds: 30,
};

export function decodePluginData(
	value: unknown,
	allowLegacy: boolean,
	requireRecognizedData = false,
): DecodedPluginData {
	if (!isRecord(value)) {
		if (requireRecognizedData) throw new Error("Git Sync data must be a JSON object.");
		const settings = normalizeSettings({});
		const registry = normalizeRepositoryRegistry(undefined, settings);
		return { settings: {}, activity: [], ...registry, legacy: false };
	}
	if ("format" in value && value.format !== PLUGIN_DATA_FORMAT) {
		throw new Error("This file belongs to a different plugin or data format.");
	}

	if (value.format === PLUGIN_DATA_FORMAT) {
		if (value.schemaVersion !== 1 && value.schemaVersion !== PLUGIN_DATA_SCHEMA_VERSION) {
			throw new Error(`Unsupported Git Sync data schema: ${String(value.schemaVersion)}.`);
		}
		if (!isRecord(value.settings)) throw new Error("Git Sync data is missing its settings object.");
		const settings = value.settings as Partial<GitSyncSettings>;
		const hasRegistry = value.schemaVersion === PLUGIN_DATA_SCHEMA_VERSION;
		const registry = normalizeRepositoryRegistry(
			hasRegistry ? value.repositories : undefined,
			settings,
			hasRegistry ? value.selectedRepositoryId : undefined,
		);
		return {
			settings,
			activity: value.activity,
			...registry,
			legacy: !hasRegistry
				|| !Array.isArray(value.repositories)
				|| registry.repositories.length !== value.repositories.length
				|| registry.selectedRepositoryId !== value.selectedRepositoryId,
		};
	}

	if (!allowLegacy) throw new Error("This is not a Git Sync data file.");
	const legacyKeys = [
		"repositoryPath",
		"remoteUrl",
		"remoteUsername",
		"branchName",
		"authorName",
		"authorEmail",
		"checkForUpdates",
		"updateChannel",
		"autoUpdate",
		"lastUpdateCheck",
		"includeActivityInExports",
		"activity",
	];
	if (requireRecognizedData && !legacyKeys.some((key) => key in value)) {
		throw new Error("The selected file is not Git Sync plugin data.");
	}
	const settings = value as Partial<GitSyncSettings>;
	const registry = normalizeRepositoryRegistry(undefined, settings);
	return { settings, activity: value.activity, ...registry, legacy: true };
}

export function normalizeRepositoryRegistry(
	value: unknown,
	settings: Partial<GitSyncSettings>,
	selectedRepositoryId?: unknown,
): RepositoryRegistry {
	const candidates = Array.isArray(value) ? value : [];
	const repositories: RepositoryConfig[] = [];
	const ids = new Set<string>();
	const roots = new Set<string>();

	for (const candidate of candidates) {
		if (!isRecord(candidate)) throw new Error("Repository registry contains an invalid entry.");
		const id = nonEmptyString(candidate.id);
		if (!id) throw new Error("Repository registry entries must have an ID.");
		if (ids.has(id)) throw new Error(`Repository registry contains duplicate ID "${id}".`);
		const root = normalizeRepositoryRoot(candidate.root);
		if (roots.has(root)) continue;
		ids.add(id);
		roots.add(root);
		repositories.push({
			id,
			name: nonEmptyString(candidate.name) || repositoryName(root),
			root,
			remoteUrl: stringValue(candidate.remoteUrl),
			remoteUsername: nonEmptyString(candidate.remoteUsername) || DEFAULT_SETTINGS.remoteUsername,
			branchName: nonEmptyString(candidate.branchName) || DEFAULT_SETTINGS.branchName,
			credentialRef: trustedCredentialRef(candidate.credentialRef, id),
		});
	}

	if (repositories.length === 0) {
		const root = normalizeRepositoryRoot(settings.repositoryPath ?? DEFAULT_SETTINGS.repositoryPath);
		const repository: RepositoryConfig = {
			id: "repo-legacy-default",
			name: repositoryName(root),
			root,
			remoteUrl: stringValue(settings.remoteUrl),
			remoteUsername: nonEmptyString(settings.remoteUsername) || DEFAULT_SETTINGS.remoteUsername,
			branchName: nonEmptyString(settings.branchName) || DEFAULT_SETTINGS.branchName,
			credentialRef: LEGACY_REMOTE_CREDENTIAL_REF,
		};
		repositories.push(repository);
	}

	const selected = nonEmptyString(selectedRepositoryId);
	return {
		repositories,
		selectedRepositoryId: repositories.some((repository) => repository.id === selected)
			? selected
			: repositories[0].id,
	};
}

/**
 * Credential references are looked up in the shared Obsidian SecretStorage, so
 * a value read from a file must never be able to name another plugin's secret.
 * Only this plugin's own reference formats are accepted; anything else is
 * dropped and the repository simply has no saved credential.
 */
export function trustedCredentialRef(value: unknown, repositoryId: string): string | null {
	const ref = nonEmptyString(value);
	return ref === LEGACY_REMOTE_CREDENTIAL_REF || ref === `${LEGACY_REMOTE_CREDENTIAL_REF}:${repositoryId}` ? ref : null;
}

/** Remote URLs an incoming registry would introduce or change, for the import confirmation. */
export function describeRemoteChanges(current: readonly RepositoryConfig[], incoming: readonly RepositoryConfig[]): string[] {
	const known = new Map(current.map((repository) => [repository.id, repository.remoteUrl]));
	return incoming
		.filter((repository) => repository.remoteUrl && known.get(repository.id) !== repository.remoteUrl)
		.map((repository) => `${repository.name}: ${repository.remoteUrl}`);
}

/**
 * Settings an operation must use for a repository. For the selected repository
 * the live, possibly not yet saved, settings win over the saved registry entry,
 * so Push right after editing the remote URL cannot use the previous URL. An
 * invalid unsaved edit (for example a root another entry already uses) falls
 * back to the saved values.
 */
export function projectOperationSettings(
	settings: GitSyncSettings,
	registry: RepositoryRegistry,
	repositoryId: string,
): GitSyncSettings {
	let effective: RepositoryRegistry = { repositories: registry.repositories, selectedRepositoryId: repositoryId };
	if (repositoryId === registry.selectedRepositoryId) {
		try {
			effective = updateSelectedRepositorySettings(effective, settings);
		} catch {
			// Keep the saved values.
		}
	}
	return projectSelectedRepositorySettings(settings, effective);
}

export function updateSelectedRepositorySettings(
	registry: RepositoryRegistry,
	settings: GitSyncSettings,
): RepositoryRegistry {
	const root = normalizeRepositoryRoot(settings.repositoryPath);
	const selectedIndex = registry.repositories.findIndex(
		(repository) => repository.id === registry.selectedRepositoryId,
	);
	if (selectedIndex < 0) throw new Error("The selected repository is no longer registered.");
	if (registry.repositories.some((repository, index) => index !== selectedIndex && repository.root === root)) {
		throw new Error(`A repository is already registered at "${root}".`);
	}
	const repositories = registry.repositories.slice();
	const selected = repositories[selectedIndex];
	repositories[selectedIndex] = {
		...selected,
		root,
		remoteUrl: settings.remoteUrl,
		remoteUsername: settings.remoteUsername,
		branchName: settings.branchName,
	};
	return { repositories, selectedRepositoryId: registry.selectedRepositoryId };
}

export function projectSelectedRepositorySettings(
	settings: GitSyncSettings,
	registry: RepositoryRegistry,
): GitSyncSettings {
	const selected = registry.repositories.find(
		(repository) => repository.id === registry.selectedRepositoryId,
	);
	if (!selected) throw new Error("The selected repository is no longer registered.");
	return {
		...settings,
		repositoryPath: selected.root,
		remoteUrl: selected.remoteUrl,
		remoteUsername: selected.remoteUsername,
		branchName: selected.branchName,
	};
}

export function normalizeSettings(value: Partial<GitSyncSettings>): GitSyncSettings {
	const settings = isRecord(value) ? value : {};
	const updateChannel = settings.updateChannel === "stable" ? "stable" : "dev";
	return {
		repositoryPath: nonEmptyString(settings.repositoryPath) || DEFAULT_SETTINGS.repositoryPath,
		remoteUrl: stringValue(settings.remoteUrl),
		remoteUsername: nonEmptyString(settings.remoteUsername) || DEFAULT_SETTINGS.remoteUsername,
		branchName: nonEmptyString(settings.branchName) || DEFAULT_SETTINGS.branchName,
		authorName: stringValue(settings.authorName),
		authorEmail: stringValue(settings.authorEmail),
		checkForUpdates: booleanValue(settings.checkForUpdates, DEFAULT_SETTINGS.checkForUpdates),
		updateChannel,
		autoUpdate: booleanValue(settings.autoUpdate, DEFAULT_SETTINGS.autoUpdate),
		lastUpdateCheck: finiteNumber(settings.lastUpdateCheck, DEFAULT_SETTINGS.lastUpdateCheck),
		includeActivityInExports: booleanValue(settings.includeActivityInExports, DEFAULT_SETTINGS.includeActivityInExports),
		backgroundRefreshDelaySeconds: normalizeBackgroundRefreshDelay(settings.backgroundRefreshDelaySeconds),
	};
}

export function normalizeActivity(value: unknown): ActivityEntry[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter((entry): entry is Record<string, unknown> => isRecord(entry))
		.filter((entry) => typeof entry.message === "string" && Number.isFinite(entry.timestamp))
		.map((entry): ActivityEntry => ({
			message: String(entry.message),
			timestamp: Number(entry.timestamp),
			level: entry.level === "DEBUG" || entry.level === "METRIC" || entry.level === "ERROR" ? entry.level : "INFO",
		}))
		.slice(0, MAX_ACTIVITY_ENTRIES);
}

export function mergeActivity(...sources: ActivityEntry[][]): ActivityEntry[] {
	const seen = new Set<string>();
	const combined = sources.reduce<ActivityEntry[]>((all, source) => all.concat(source), []);
	return combined
		.filter((entry) => {
			const key = activityKey(entry);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		})
		.sort((left, right) => right.timestamp - left.timestamp)
		.slice(0, MAX_ACTIVITY_ENTRIES);
}

export function serializeActivityEntry(entry: ActivityEntry): string {
	const message = entry.message.replace(/[\r\n]+/g, "\\n");
	return `${new Date(entry.timestamp).toISOString()} [${entry.level}] ${message}`;
}

export function parseActivityEntry(line: string): ActivityEntry | null {
	const match = /^(\S+)\s+\[(DEBUG|INFO|METRIC|ERROR)\]\s?(.*)$/.exec(line);
	if (!match) return null;
	const timestamp = Date.parse(match[1]);
	if (!Number.isFinite(timestamp)) return null;
	return {
		timestamp,
		level: match[2] as ActivityLevel,
		message: match[3].replace(/\\n/g, "\n"),
	};
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBackgroundRefreshDelay(value: unknown): number {
	const delay = finiteNumber(value, DEFAULT_SETTINGS.backgroundRefreshDelaySeconds);
	return [0, 5, 15, 30, 60].indexOf(delay) >= 0 ? delay : DEFAULT_SETTINGS.backgroundRefreshDelaySeconds;
}

function activityKey(entry: ActivityEntry): string {
	return `${entry.timestamp}\u0000${entry.level}\u0000${entry.message}`;
}

function repositoryName(root: string): string {
	return root === "." ? "Vault root" : root.split("/").pop() || root;
}

function stringValue(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function nonEmptyString(value: unknown): string {
	return stringValue(value).trim();
}

function booleanValue(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function finiteNumber(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}
