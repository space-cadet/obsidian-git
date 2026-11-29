import type { DataAdapter } from "obsidian";
import type { ChangedFile } from "./repository";
import { normalizeRepositoryRoot } from "./repositoryPaths";

const VERSION = 1;
const MAX_REPOSITORIES = 12;
const MAX_ENTRIES_PER_REPOSITORY = 2_000;
const MAX_BYTES = 500_000;

interface SavedHeadDelta {
	headOid: string;
	indexChecksum: string;
	deltas: Array<[string, string | null]>;
}

interface SavedChangesEntry {
	updatedAt: number;
	changes: ChangedFile[];
	headDelta?: SavedHeadDelta;
}

interface SavedChangesStore {
	version: 1;
	repositories: Array<[string, SavedChangesEntry]>;
}

const stores = new WeakMap<DataAdapter, ChangesSnapshotStore>();

function validChange(value: unknown): value is ChangedFile {
	if (!value || typeof value !== "object") return false;
	const item = value as Partial<ChangedFile>;
	return typeof item.path === "string" && item.path.length > 0
		&& typeof item.status === "string" && item.status.length > 0
		&& typeof item.staged === "boolean";
}

function validHeadDelta(value: unknown): value is SavedHeadDelta {
	if (!value || typeof value !== "object") return false;
	const delta = value as Partial<SavedHeadDelta>;
	return typeof delta.headOid === "string" && /^[a-f0-9]{40}$/.test(delta.headOid)
		&& typeof delta.indexChecksum === "string" && /^[a-f0-9]{40}$/.test(delta.indexChecksum)
		&& Array.isArray(delta.deltas) && delta.deltas.length <= MAX_ENTRIES_PER_REPOSITORY
		&& delta.deltas.every((item) => Array.isArray(item) && item.length === 2
			&& typeof item[0] === "string" && (item[1] === null || (typeof item[1] === "string" && /^[a-f0-9]{40}$/.test(item[1]))));
}

function validEntry(value: unknown): value is SavedChangesEntry {
	if (!value || typeof value !== "object") return false;
	const entry = value as Partial<SavedChangesEntry>;
	if (entry.headDelta !== undefined && !validHeadDelta(entry.headDelta)) return false;
	return typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
		&& Array.isArray(entry.changes) && entry.changes.length <= MAX_ENTRIES_PER_REPOSITORY
		&& entry.changes.every(validChange);
}

function cloneChanges(changes: readonly ChangedFile[]): ChangedFile[] {
	return changes.map((change) => ({ path: change.path, status: change.status, staged: change.staged }));
}

class ChangesSnapshotStore {
	readonly repositories = new Map<string, SavedChangesEntry>();

	constructor(private readonly save?: (value: unknown) => void) {}

	persist(): void {
		while (this.repositories.size > MAX_REPOSITORIES) {
			this.repositories.delete(this.repositories.keys().next().value!);
		}
		const snapshot = (): SavedChangesStore => ({
			version: VERSION,
			repositories: [...this.repositories],
		});
		// localStorage uses UTF-16; budget conservatively at 2 bytes per char.
		while (JSON.stringify(snapshot()).length * 2 > MAX_BYTES && this.repositories.size > 0) {
			this.repositories.delete(this.repositories.keys().next().value!);
		}
		try {
			this.save?.(snapshot());
		} catch {
			/* Cache storage failure must never break Changes scans. */
		}
	}
}

function getStore(adapter: DataAdapter): ChangesSnapshotStore {
	let store = stores.get(adapter);
	if (!store) {
		store = new ChangesSnapshotStore();
		stores.set(adapter, store);
	}
	return store;
}

export function configureChangesSnapshotCache(
	adapter: DataAdapter,
	saved: unknown,
	save: (value: unknown) => void,
): void {
	const store = new ChangesSnapshotStore(save);
	stores.set(adapter, store);
	if (!saved || typeof saved !== "object") return;
	try {
		if (JSON.stringify(saved).length * 2 > MAX_BYTES) return;
		const data = saved as Partial<SavedChangesStore>;
		if (data.version !== VERSION || !Array.isArray(data.repositories)) return;
		for (const item of data.repositories.slice(-MAX_REPOSITORIES)) {
			if (!Array.isArray(item) || item.length !== 2 || typeof item[0] !== "string") continue;
			if (!validEntry(item[1])) continue;
			const root = normalizeRepositoryRoot(item[0]);
			store.repositories.set(root, {
				updatedAt: item[1].updatedAt,
				changes: cloneChanges(item[1].changes),
				...(item[1].headDelta ? { headDelta: item[1].headDelta } : {}),
			});
		}
	} catch {
		/* Discard malformed cache payloads and fall back to a live scan. */
	}
}

/** Saved Changes are a startup preview only; background reconciliation remains authoritative. */
export function cachedChangesPreview(adapter: DataAdapter, root: string): ChangedFile[] | undefined {
	const entry = getStore(adapter).repositories.get(normalizeRepositoryRoot(root));
	return entry ? cloneChanges(entry.changes) : undefined;
}

export function cacheChangesSnapshot(adapter: DataAdapter, root: string, changes: readonly ChangedFile[]): void {
	if (changes.length > MAX_ENTRIES_PER_REPOSITORY || !changes.every(validChange)) return;
	const store = getStore(adapter);
	const key = normalizeRepositoryRoot(root);
	const existing = store.repositories.get(key);
	store.repositories.delete(key);
	store.repositories.set(key, {
		updatedAt: Date.now(),
		changes: cloneChanges(changes),
		...(existing?.headDelta ? { headDelta: existing.headDelta } : {}),
	});
	store.persist();
}

export function cachedHeadBlobMapFromDelta(
	adapter: DataAdapter,
	root: string,
	headOid: string,
	indexChecksum: string,
	indexOids: ReadonlyMap<string, { oid: string }>,
): Map<string, string> | undefined {
	if (!indexChecksum) return undefined;
	const delta = getStore(adapter).repositories.get(normalizeRepositoryRoot(root))?.headDelta;
	if (!delta || delta.headOid !== headOid || delta.indexChecksum !== indexChecksum) return undefined;
	const headMap = new Map<string, string>();
	for (const [path, entry] of indexOids) headMap.set(path, entry.oid);
	for (const [path, oid] of delta.deltas) {
		if (oid === null) headMap.delete(path);
		else headMap.set(path, oid);
	}
	return headMap;
}

export function cacheHeadBlobDelta(
	adapter: DataAdapter,
	root: string,
	headOid: string,
	indexChecksum: string,
	headMap: ReadonlyMap<string, string>,
	indexOids: ReadonlyMap<string, { oid: string }>,
): void {
	if (!/^[a-f0-9]{40}$/.test(headOid) || !/^[a-f0-9]{40}$/.test(indexChecksum)) return;
	const deltas: Array<[string, string | null]> = [];
	for (const [path, oid] of headMap) {
		if (indexOids.get(path)?.oid !== oid) deltas.push([path, oid]);
	}
	for (const path of indexOids.keys()) {
		if (!headMap.has(path)) deltas.push([path, null]);
	}
	if (deltas.length > MAX_ENTRIES_PER_REPOSITORY) return;
	const store = getStore(adapter);
	const key = normalizeRepositoryRoot(root);
	const existing = store.repositories.get(key);
	if (
		existing?.headDelta
		&& existing.headDelta.headOid === headOid
		&& existing.headDelta.indexChecksum === indexChecksum
	) {
		return;
	}
	store.repositories.set(key, {
		updatedAt: existing?.updatedAt ?? Date.now(),
		changes: existing?.changes ?? [],
		headDelta: { headOid, indexChecksum, deltas },
	});
	store.persist();
}

export function clearChangesSnapshotCache(adapter: DataAdapter, root: string): void {
	const store = getStore(adapter);
	const key = normalizeRepositoryRoot(root);
	if (!store.repositories.delete(key)) return;
	store.persist();
}
