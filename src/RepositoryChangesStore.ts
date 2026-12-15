import type { DataAdapter, Stat } from "obsidian";
import { inspectLocalRepository, invalidateRepositorySnapshot, readChanges, type ChangedFile, type RepositoryState } from "./repository";
import { cachedChangesPreview, cacheChangesSnapshot, clearChangesSnapshotCache } from "./ChangesSnapshotCache";
import { applyStagingToSnapshot } from "./ChangeListState";
import { normalizeRepositoryRoot } from "./repositoryPaths";

export interface ChangesState {
	repository: RepositoryState | null;
	changes: ChangedFile[] | null;
	freshness: "unknown" | "preview" | "current" | "required";
	phase: "idle" | "inspecting" | "scanning";
	error: string | null;
}
interface StoreOptions {
	adapter: DataAdapter;
	root: string;
	loadedStats?: () => ReadonlyMap<string, Stat>;
	backgroundDelay?: () => number;
	record?: (message: string) => void;
	// These dependencies also let race tests control I/O without a DOM.
	inspect?: typeof inspectLocalRepository;
	read?: typeof readChanges;
	preview?: typeof cachedChangesPreview;
	save?: typeof cacheChangesSnapshot;
	clear?: typeof clearChangesSnapshotCache;
}
type Request = { kind: "open" | "full" | "verify" | "metadata"; reason: string }
	// `inspect` records that a metadata request was folded into this paths request.
	| { kind: "paths"; reason: string; paths: string[]; affected: string[]; inspect?: boolean };
const covers = (scope: string, path: string): boolean => scope === "." || scope === path || path.startsWith(`${scope}/`);
const unique = (paths: readonly string[]): string[] => [...new Set(paths.map(normalizeRepositoryRoot))];
function ignoreScope(path: string): string {
	return path === ".gitignore" ? "." : path.endsWith("/.gitignore") ? path.slice(0, -11) : path;
}

/** Owns Changes for one repository, independently of any sidebar's lifetime. */
export class RepositoryChangesStore {
	readonly root: string;
	private value: ChangesState = { repository: null, changes: null, freshness: "unknown", phase: "idle", error: null };
	private readonly listeners = new Map<object, () => void>();
	private readonly active = new Set<object>();
	private readonly dirtyPaths = new Set<string>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private pending: Request | null = null;
	private running: Promise<void> | null = null;
	private revision = 0;
	private cancellation = 0;
	private disposed = false;
	constructor(private readonly options: StoreOptions) { this.root = normalizeRepositoryRoot(options.root); }
	get state(): Readonly<ChangesState> { return this.value; }

	subscribe(owner: object, listener: () => void): () => void {
		this.listeners.set(owner, listener);
		return () => {
			this.listeners.delete(owner);
			this.active.delete(owner);
			if (!this.listeners.size) this.clearTimer();
		};
	}
	setActive(owner: object, active: boolean): void {
		if (active) this.active.add(owner); else this.active.delete(owner);
		if (active && this.delay > 0) void this.flushPendingPaths("background-return");
		else this.scheduleBackground();
	}
	private publish(update: Partial<ChangesState>): void {
		this.value = { ...this.value, ...update };
		for (const listener of this.listeners.values()) listener();
	}
	hydratePreview(): void {
		if (this.value.changes || this.value.freshness === "required") return;
		const changes = (this.options.preview ?? cachedChangesPreview)(this.options.adapter, this.root);
		if (changes) this.publish({ changes, freshness: "preview" });
	}
	open(reason = "view-open"): Promise<void> {
		this.hydratePreview();
		return this.enqueue({ kind: "open", reason });
	}
	refreshAll(reason = "manual-refresh"): Promise<void> { return this.enqueue({ kind: "full", reason }); }
	verifyContents(reason = "verify-contents"): Promise<void> { return this.enqueue({ kind: "verify", reason }); }
	refreshMetadata(reason = "metadata-refresh"): Promise<void> { return this.enqueue({ kind: "metadata", reason }); }
	refreshPaths(paths: readonly string[], reason = "paths-refresh", affected: readonly string[] = paths): Promise<void> {
		const scopes = unique(paths.map(ignoreScope));
		if (!scopes.length) return Promise.resolve();
		return this.enqueue({ kind: "paths", reason, paths: scopes, affected: unique([...affected, ...scopes]) });
	}

	/** Events invalidate an in-flight read even when automatic refresh is off. */
	noteVaultPath(vaultPath: string): void {
		const path = normalizeRepositoryRoot(vaultPath);
		let relative: string;
		if (this.root === ".") relative = path;
		else if (path === this.root || this.root.startsWith(`${path}/`)) relative = ".";
		else if (path.startsWith(`${this.root}/`)) relative = path.slice(this.root.length + 1);
		else return;
		if (relative === ".git" || relative.startsWith(".git/")) return;
		this.dirtyPaths.add(ignoreScope(relative));
		this.revision++;
		if (this.running) {
			// Finish reconciliation before reporting the explicit refresh complete.
			this.merge({ kind: "paths", reason: "events-during-refresh", paths: [...this.dirtyPaths], affected: [...this.dirtyPaths] });
			this.dirtyPaths.clear();
		} else this.scheduleBackground();
	}
	backgroundSettingsChanged(): void {
		this.clearTimer();
		if (this.delay <= 0) this.dirtyPaths.clear();
		else this.scheduleBackground();
	}
	private get delay(): number { return this.options.backgroundDelay?.() ?? 0; }
	private scheduleBackground(): void {
		this.clearTimer();
		if (!this.listeners.size || this.active.size || this.delay <= 0 || !this.dirtyPaths.size || this.running) return;
		this.timer = setTimeout(() => { this.timer = null; void this.flushPendingPaths("background-idle"); }, this.delay * 1000);
	}
	private clearTimer(): void { if (this.timer !== null) clearTimeout(this.timer); this.timer = null; }
	async flushPendingPaths(reason = "background-return"): Promise<void> {
		this.clearTimer();
		const paths = [...this.dirtyPaths];
		this.dirtyPaths.clear();
		if (paths.length) await this.refreshPaths(paths, reason);
	}

	requireRefresh(): void {
		this.revision++;
		this.cancellation++;
		this.pending = null;
		this.dirtyPaths.clear();
		this.clearTimer();
		(this.options.clear ?? clearChangesSnapshotCache)(this.options.adapter, this.root);
		this.publish({ changes: null, freshness: "required", error: null, phase: "idle" });
	}
	private persist(): void {
		if (this.value.freshness === "current" && this.value.changes) {
			(this.options.save ?? cacheChangesSnapshot)(this.options.adapter, this.root, this.value.changes);
		}
	}
	applyStaging(changes: readonly ChangedFile[], staged: boolean): void {
		this.revision++;
		this.publish({ changes: applyStagingToSnapshot(this.value.changes, changes, staged), error: null });
		this.persist();
	}
	async reconcileCommit(oid: string, paths: readonly string[]): Promise<void> {
		this.revision++;
		if (this.value.repository?.kind === "ready") this.publish({ repository: { ...this.value.repository, head: oid } });
		// A staged file may also contain unstaged edits: check it rather than removing it.
		await this.refreshPaths(paths, "after-commit");
	}
	async reconcileStaging(paths: readonly string[]): Promise<void> {
		if (!paths.length) return;
		if (this.value.freshness !== "current" && !this.running) await this.refreshAll("integration-stage");
		else await this.refreshPaths(paths, "integration-stage");
	}
	dispose(): void {
		this.disposed = true;
		this.cancellation++;
		this.pending = null;
		this.clearTimer();
		this.listeners.clear();
		this.active.clear();
	}

	private merge(request: Request): void {
		const previous = this.pending;
		if (!previous) { this.pending = request; return; }
		if (previous.kind === "verify" || request.kind === "verify") { this.pending = { kind: "verify", reason: request.reason }; return; }
		if (previous.kind === "full" || request.kind === "full" || previous.kind === "open" || request.kind === "open") {
			// Once work is superseded, reconcile using fresh metadata.
			this.pending = { kind: "full", reason: request.reason }; return;
		}
		if (previous.kind === "paths" && request.kind === "paths") {
			this.pending = { kind: "paths", reason: request.reason, paths: unique([...previous.paths, ...request.paths]), affected: unique([...previous.affected, ...request.affected]), inspect: previous.inspect || request.inspect };
		} else if (previous.kind === "paths" || request.kind === "paths") {
			// A metadata request must not be lost behind a paths request (or the reverse):
			// scan the paths and also inspect the repository for a new HEAD or branch.
			const paths = previous.kind === "paths" ? previous : request;
			if (paths.kind === "paths") this.pending = { ...paths, inspect: true };
		} else this.pending = request;
	}
	private enqueue(request: Request): Promise<void> {
		if (this.disposed) return Promise.resolve();
		this.clearTimer();
		this.revision++;
		if (request.kind !== "metadata" && request.kind !== "paths") this.dirtyPaths.clear();
		this.merge(request);
		if (!this.running) {
			// Start on a microtask so reentrant subscribers see the same running job.
			this.running = Promise.resolve().then(() => this.runQueue());
		}
		return this.running!;
	}
	private async runQueue(): Promise<void> {
		try { await this.drain(); }
		finally {
			this.running = null;
			if (this.pending && !this.disposed) await this.enqueue(this.pending);
			else this.scheduleBackground();
		}
	}
	private async drain(): Promise<void> {
		while (this.pending && !this.disposed) {
			const request = this.pending;
			this.pending = null;
			const revision = this.revision;
			const cancellation = this.cancellation;
			const startedAt = Date.now();
			let inspectMs = 0;
			let scanMs = 0;
			const current = (): boolean => !this.disposed && cancellation === this.cancellation && revision === this.revision;
			try {
				invalidateRepositorySnapshot(this.root);
				const inspects = request.kind !== "paths" || request.inspect === true;
				if (inspects) {
					this.publish({ phase: "inspecting", error: null });
					const repository = await (this.options.inspect ?? inspectLocalRepository)(this.options.adapter, this.root);
					inspectMs = Date.now() - startedAt;
					if (!current()) continue;
					const previous = this.value.repository;
					if ((request.kind === "metadata" || request.kind === "paths") && previous?.kind === "ready" && repository.kind === "ready" && previous.head !== repository.head) {
						(this.options.clear ?? clearChangesSnapshotCache)(this.options.adapter, this.root);
						this.publish({ repository, changes: null, freshness: "required" });
					} else this.publish({ repository });
					if (repository.kind !== "ready") {
						this.publish({ changes: null, freshness: "unknown", error: null });
						continue;
					}
				}
				if (request.kind === "metadata") continue;
				if (request.kind === "paths" && (this.value.freshness !== "current" || !this.value.changes)) {
					this.requireRefresh();
					continue;
				}
				this.publish({ phase: "scanning", error: null });
				const scanStarted = Date.now();
				const paths = request.kind === "paths" ? request.paths : undefined;
				const changes = await (this.options.read ?? readChanges)(this.options.adapter, this.root, paths, metrics => {
					this.options.record?.(`Changes scan [${request.reason}; ${paths ? `${paths.length} paths` : "full"}]: ${metrics.directoryLists} directory lists, ${metrics.statCalls} stat calls (${metrics.indexStatCalls} index), ${metrics.nestedRepositoryChecks} repository-boundary checks, ${metrics.worktreeFileReads} worktree reads (${metrics.worktreeBytesRead} bytes), ${metrics.hashCacheHits} verified hash hits${metrics.cachePersistenceFailed ? "; local hash cache could not be saved" : ""}.`);
				}, { forceVerify: request.kind === "verify", loadedStats: request.kind === "open" ? this.options.loadedStats?.() : undefined });
				scanMs = Date.now() - scanStarted;
				if (!current()) continue;
				const merged = request.kind === "paths"
					? (this.value.changes ?? []).filter(change => !request.affected.some(scope => covers(scope, change.path))).concat(changes)
					: changes;
				this.publish({ changes: merged, freshness: "current", error: null });
				this.persist();
			} catch (error) {
				if (current()) this.publish({ changes: null, freshness: "required", error: error instanceof Error ? error.message : "Unable to read local changes." });
			} finally {
				if (!this.disposed && cancellation === this.cancellation && revision !== this.revision) this.merge(request);
				if (current()) {
					this.publish({ phase: "idle" });
					this.options.record?.(`Repository refresh [${request.reason}] completed in ${Date.now() - startedAt} ms (inspect ${inspectMs} ms, changes ${scanMs} ms; ${this.value.changes?.length ?? 0} changes, commit history deferred).`);
				}
			}
		}
	}
}
