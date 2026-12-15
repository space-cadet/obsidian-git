import { cachedCommitHistory, cacheCommitHistory, cachedCommitDetails, cacheCommitDetails } from "./CommitHistoryCache";
import { DataAdapter, Stat } from "obsidian";
import { Buffer } from "buffer";
import * as git from "isomorphic-git";
import { normalizeRepositoryFilePath, normalizeRepositoryRoot } from "./repositoryPaths";
import { repositoryMutationCoordinator } from "./RepositoryMutationCoordinator";
import { getStatusHashCache, flushStatusCache, invalidateStatusHashCache } from "./RepositoryStatusCache";
import { readFastStatusMatrix } from "./FastStatusScanner";

const browserGlobal = globalThis as typeof globalThis & { Buffer?: typeof Buffer };
browserGlobal.Buffer ??= Buffer;

export type RepositoryState =
	| { kind: "checking"; repositoryPath: string }
	| { kind: "missing"; repositoryPath: string }
	| { kind: "ready"; repositoryPath: string; branch: string; head: string | null }
	| { kind: "error"; repositoryPath: string; message: string };

export interface ChangedFile {
	path: string;
	status: string;
	staged: boolean;
}

export interface CommitAuthor {
	name: string;
	email: string;
}

export interface CommitFileChange {
	path: string;
	status: "Added" | "Modified" | "Deleted";
}

export interface LocalCommit {
	oid: string;
	message: string;
	author: CommitAuthor & {
		timestamp: number;
	};
	committer: CommitAuthor & {
		timestamp: number;
	};
	changes: CommitFileChange[];
	changesLoaded: boolean;
}

export interface CommitHistory {
	commits: LocalCommit[];
	hasMore: boolean;
}

export interface RemoteCommitHistory {
	commits: LocalCommit[];
	available: boolean;
	hasMore: boolean;
}

export function validateRepositoryPath(value: string): string | null {
	if (!value.trim()) return "Enter a repository path.";
	try {
		normalizeRepositoryRoot(value);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : "Repository root must stay inside the open vault.";
	}
}

export async function initializeRepository(
	adapter: DataAdapter,
	repositoryPath: string,
	defaultBranch = "main",
): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const validation = validateRepositoryPath(repositoryPath);
		if (validation) throw new Error(validation);
		const dir = normalizedRepositoryPath(repositoryPath);
		const gitEntryPath = pathInRepository(dir, ".git");
		if (await adapter.exists(gitEntryPath)) {
			throw new Error(`Git metadata already exists at "${dir}".`);
		}
		invalidateRepositorySnapshot(dir);
		try {
			await git.init({ fs: new ObsidianGitFs(adapter, dir), dir, defaultBranch });
		} finally {
			invalidateRepositorySnapshot(dir);
		}
	});
}

export async function inspectLocalRepository(
	adapter: DataAdapter,
	repositoryPath: string,
): Promise<RepositoryState> {
	const path = normalizedRepositoryPath(repositoryPath);
	const headPath = pathInRepository(path, ".git/HEAD");

	try {
		if (!(await adapter.exists(headPath))) {
			return { kind: "missing", repositoryPath: path };
		}

		const fs = new ObsidianGitFs(adapter, path);
		const branch = await git.currentBranch({ fs, dir: path, fullname: false });
		let head: string | null = null;
		try {
			head = await git.resolveRef({ fs, dir: path, ref: "HEAD" });
		} catch {
			// An initialized repository may not have a commit yet.
		}
		return {
			kind: "ready",
			repositoryPath: path,
			branch: branch ?? "Detached HEAD",
			head,
		};
	} catch (error) {
		return {
			kind: "error",
			repositoryPath: path,
			message: error instanceof Error ? error.message : "Unable to read the repository.",
		};
	}
}

export async function listLocalBranches(adapter: DataAdapter, repositoryPath: string): Promise<string[]> {
	const dir = normalizedRepositoryPath(repositoryPath);
	return git.listBranches({ fs: new ObsidianGitFs(adapter, dir), dir });
}

export async function switchLocalBranch(
	adapter: DataAdapter,
	repositoryPath: string,
	branchName: string,
): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const branch = branchName.trim();
		const branches = await listLocalBranches(adapter, repositoryPath);
		if (branches.indexOf(branch) === -1) throw new Error(`Local branch "${branch}" does not exist.`);
		const dir = normalizedRepositoryPath(repositoryPath);
		const fs = new ObsidianGitFs(adapter, dir);
		if (await git.currentBranch({ fs, dir, fullname: false }) === branch) return;
		await assertNoTrackedChanges(adapter, repositoryPath, "switching branches");
		invalidateRepositorySnapshot(repositoryPath);
		try {
			await git.checkout({ fs, dir, ref: branch });
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function createAndSwitchLocalBranch(
	adapter: DataAdapter,
	repositoryPath: string,
	branchName: string,
): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const branch = branchName.trim();
		if (!branch) throw new Error("Enter a branch name.");
		await assertNoTrackedChanges(adapter, repositoryPath, "creating a branch");
		invalidateRepositorySnapshot(repositoryPath);
		try {
			await git.branch({
				fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
				dir: normalizedRepositoryPath(repositoryPath),
				ref: branch,
				checkout: true,
			});
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

/**
 * Untracked files do not stop Git from switching branches, and a file the target
 * branch would overwrite is rejected by checkout itself, so only changes to
 * tracked files block the switch.
 */
async function assertNoTrackedChanges(adapter: DataAdapter, repositoryPath: string, action: string): Promise<void> {
	const changes = (await readChanges(adapter, repositoryPath)).filter((change) => change.status !== "Untracked");
	if (changes.length > 0) throw new Error(`Commit or discard changes to tracked files before ${action}.`);
}

export async function readChanges(
	adapter: DataAdapter,
	repositoryPath: string,
	filepaths?: string[],
	onMetrics?: (metrics: RepositoryScanMetrics) => void,
	options?: { forceVerify?: boolean; loadedStats?: ReadonlyMap<string, Stat> },
): Promise<ChangedFile[]> {
	const matrix = await readStatusMatrix(adapter, repositoryPath, filepaths, onMetrics, options?.forceVerify, options?.loadedStats);
	return matrix
		.filter(([, head, workdir, stage]) => head !== workdir || head !== stage)
		.map(([path, head, workdir, stage]) => ({
			path,
			status: statusLabel(head, workdir, stage),
			staged: head !== stage,
		}));
}

export async function assertNoNestedRepositoryPaths(
	adapter: DataAdapter,
	repositoryPath: string,
	paths: string[],
): Promise<void> {
	const root = normalizedRepositoryPath(repositoryPath);
	const checked = new Set<string>();
	for (const path of paths) {
		const safePath = normalizeRepositoryFilePath(path);
		const segments = safePath.split("/");
		for (let length = 1; length <= segments.length; length += 1) {
			const relative = segments.slice(0, length).join("/");
			const candidate = pathInRepository(root, relative);
			if (checked.has(candidate)) continue;
			checked.add(candidate);
			if (candidate !== root && await adapter.exists(`${candidate}/.git`)) {
				throw new Error(`Operation blocked because "${candidate}" contains a nested Git repository. Remove or move that repository before continuing.`);
			}
		}
	}
}

export interface RepositoryScanMetrics {
	directoryLists: number;
	statCalls: number;
	indexStatCalls: number;
	nestedRepositoryChecks: number;
	worktreeFileReads: number;
	worktreeBytesRead: number;
	hashCacheHits: number;
	cachePersistenceFailed: boolean;
}

type StatusMatrixRow = [string, 0 | 1, 0 | 1 | 2, 0 | 1 | 2 | 3];

async function readStatusMatrix(
	adapter: DataAdapter,
	repositoryPath: string,
	filepaths?: string[],
	onMetrics?: (metrics: RepositoryScanMetrics) => void,
	forceVerify = false,
	loadedStats?: ReadonlyMap<string, Stat>,
): Promise<StatusMatrixRow[]> {
	const dir = normalizedRepositoryPath(repositoryPath);
	const paths = filepaths ? filepaths.map(normalizeRepositoryRoot) : ["."];
	const fs = new ObsidianGitFs(adapter, dir, { filepaths: paths, loadedStats: forceVerify ? undefined : loadedStats });
	try {
		if (paths.length === 0) return [];
		const fast = await readFastStatusMatrix(
			adapter,
			dir,
			fs,
			fs.scanMetrics,
			paths,
			forceVerify,
			forceVerify ? undefined : loadedStats,
		);
		if (fast !== null) return fast;
		return await readCachedStatusMatrix(adapter, dir, fs, paths, forceVerify);
	} finally {
		fs.scanMetrics.cachePersistenceFailed = !flushStatusCache(adapter);
		onMetrics?.({ ...fs.scanMetrics });
	}
}


/** Same HEAD/workdir/index status mapping as statusMatrix, with public walker APIs. */
async function readCachedStatusMatrix(adapter: DataAdapter, dir: string, fs: ObsidianGitFs, paths: string[], forceVerify: boolean): Promise<StatusMatrixRow[]> {
	const hashes = getStatusHashCache(adapter, dir);
	const startedAt = Date.now();
	let config: Uint8Array | string;
	try { config = await fs.promises.readFile(pathInRepository(dir, ".git/config")); }
	catch (error) { if (!isMissingPathError(error)) throw error; config = ""; }
	// Git configuration controls content normalization (notably core.autocrlf).
	hashes.setSignature((await git.hashBlob({ object: config })).oid);
	// The walker calls readdir before its map callback. Prune ignored folders
	// there, but retain any folder containing HEAD or index entries.
	const cache = {};
	const tracked = new Set(await git.listFiles({ fs, dir, cache }));
	try { for (const path of await git.listFiles({ fs, dir, ref: "HEAD", cache })) tracked.add(path); }
	catch (error) {
		if (!error || typeof error !== "object" || !("code" in error) ||
			["NotFoundError", "NoCommitError"].indexOf(String(error.code)) === -1) throw error;
	}
	const trackedDirectories = new Set<string>(["."]);
	for (const path of tracked) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) trackedDirectories.add(parts.slice(0, i).join("/"));
	}
	fs.skipIgnoredEntry = async (path, directory) => {
		const relative = dir === "." ? path : path === dir ? "." : path.slice(dir.length + 1);
		return !(directory ? trackedDirectories.has(relative) : tracked.has(relative)) &&
			await git.isIgnored({ fs, dir, filepath: directory ? `${relative}/` : relative });
	};
	const rows = await git.walk({
		fs, dir, cache, trees: [git.TREE({ ref: "HEAD" }), git.WORKDIR({ refresh: false }), git.STAGE()],
		map: async (path, [head, workdir, stage]) => {
			if (!paths.some((base) => base === "." || path === "." || base === path || base.startsWith(`${path}/`) || path.startsWith(`${base}/`))) return null;
			if (!head && !stage && workdir && await git.isIgnored({ fs, dir, filepath: path })) return null;
			const [headType, workdirType, stageType] = await Promise.all([head?.type(), workdir?.type(), stage?.type()]);
			const isBlob = [headType, workdirType, stageType].some((type) => type === "blob");
			if ((headType === "tree" || headType === "special") && !isBlob) return;
			if (headType === "commit") return null;
			if ((workdirType === "tree" || workdirType === "special") && !isBlob) return;
			if (stageType === "commit") return null;
			if ((stageType === "tree" || stageType === "special") && !isBlob) return;
			const headOid = headType === "blob" ? await head!.oid() : undefined;
			const stageOid = stageType === "blob" ? await stage!.oid() : undefined;
			let workdirOid: string | undefined;
			if (headType !== "blob" && stageType !== "blob" && workdirType === "blob") workdirOid = "42";
			else if (workdirType === "blob") {
				const value = await fs.worktreeStat(path);
				const before = value ? { ...value } : null;
				workdirOid = before && !forceVerify ? hashes.get(path, before, startedAt) : undefined;
				if (workdirOid) fs.scanMetrics.hashCacheHits++;
				else {
					const revision = hashes.revision;
					// A changed fingerprint or explicit vault event must bypass Git's
					// second-resolution index shortcut, including same-size edits.
					if (forceVerify || hashes.needsHash(path)) {
						const content = await workdir!.content();
						workdirOid = content ? (await git.hashBlob({ object: content })).oid : undefined;
					} else workdirOid = await workdir!.oid();
					// Cache only hashes verified by an actual content read. Files
					// already using Git's index shortcut need no extra cache work.
					if (before && workdirOid && fs.wasWorktreeRead(path)) {
						const after = await fs.worktreeStat(path, true);
						hashes.put(path, before, after, workdirOid, revision, startedAt);
					}
				}
			}
			const entry = [undefined, headOid, workdirOid, stageOid];
			return [path, ...entry.slice(1).map((oid) => entry.indexOf(oid))] as StatusMatrixRow;
		},
	});
	return rows as StatusMatrixRow[];
}

export interface RepositorySnapshot {
	at: number;
	state: RepositoryState;
	counts: {
		total: number;
		staged: number;
		unstaged: number;
		conflicts: number;
	};
	changes: ChangedFile[];
}

/** How long a snapshot stays fresh before the next read walks the tree again. */
export const REPOSITORY_SNAPSHOT_TTL_MS = 120_000;

const repositorySnapshotCache = new Map<string, RepositorySnapshot>();
const repositorySnapshotGeneration = new Map<string, number>();

export function invalidateRepositorySnapshot(repositoryPath: string): void {
	const key = normalizedRepositoryPath(repositoryPath);
	repositorySnapshotCache.delete(key);
	repositorySnapshotGeneration.set(key, (repositorySnapshotGeneration.get(key) ?? 0) + 1);
}

/**
 * One repository pass (statusMatrix is the expensive walk) shared by the
 * integration provider's status-style capabilities. A full-tree statusMatrix
 * over a large vault can take tens of seconds on mobile storage, so
 * back-to-back tool calls reuse the same snapshot for a short TTL.
 */
export async function readRepositorySnapshot(
	adapter: DataAdapter,
	repositoryPath: string,
): Promise<RepositorySnapshot> {
	const key = normalizedRepositoryPath(repositoryPath);
	const generation = repositorySnapshotGeneration.get(key) ?? 0;
	const cached = repositorySnapshotCache.get(key);
	if (cached && Date.now() - cached.at < REPOSITORY_SNAPSHOT_TTL_MS) {
		return cached;
	}
	const state = await inspectLocalRepository(adapter, repositoryPath);
	if (state.kind !== "ready") {
		return {
			at: Date.now(),
			state,
			counts: { total: 0, staged: 0, unstaged: 0, conflicts: 0 },
			changes: [],
		};
	}
	const matrix = await readStatusMatrix(adapter, repositoryPath);
	let staged = 0;
	let unstaged = 0;
	let conflicts = 0;
	const changes: ChangedFile[] = [];
	for (const [path, head, workdir, stage] of matrix) {
		if (head !== workdir || head !== stage) {
			changes.push({
				path,
				status: statusLabel(head, workdir, stage),
			staged: head !== stage,
			});
		}
		if (head !== stage && !(head === 0 && stage === 0)) staged += 1;
		if (workdir !== stage) unstaged += 1;
		if (stage === 3) conflicts += 1;
	}
	const snapshot: RepositorySnapshot = {
		at: Date.now(),
		state,
		counts: { total: changes.length, staged, unstaged, conflicts },
		changes,
	};
	if ((repositorySnapshotGeneration.get(key) ?? 0) !== generation) {
		return readRepositorySnapshot(adapter, repositoryPath);
	}
	repositorySnapshotCache.set(key, snapshot);
	return snapshot;
}

export async function stageFile(adapter: DataAdapter, repositoryPath: string, path: string | string[]): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		try {
			const dir = normalizedRepositoryPath(repositoryPath);
			const fs = new ObsidianGitFs(adapter, dir);
			const paths = (Array.isArray(path) ? path : [path]).map(normalizeRepositoryFilePath);
			assertPathsDoNotTargetGitMetadata(paths);
			const present: string[] = [];
			const missing: string[] = [];
			for (const candidate of paths) {
				if (await adapter.exists(pathInRepository(repositoryPath, candidate))) present.push(candidate);
				else missing.push(candidate);
			}
			if (present.length > 0) await git.add({ fs, dir, filepath: present });
			for (const candidate of missing) {
				await git.remove({ fs, dir, filepath: candidate });
			}
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function unstageFile(adapter: DataAdapter, repositoryPath: string, path: string): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		try {
			const safePath = normalizeRepositoryFilePath(path);
			assertPathsDoNotTargetGitMetadata([safePath]);
			const dir = normalizedRepositoryPath(repositoryPath);
			await git.resetIndex({ fs: new ObsidianGitFs(adapter, dir), dir, filepath: safePath });
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function unstageFiles(adapter: DataAdapter, repositoryPath: string, paths: string[]): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		const dir = normalizedRepositoryPath(repositoryPath);
		const fs = new ObsidianGitFs(adapter, dir);
		const cache = {};
		try {
			for (const path of paths) {
				const safePath = normalizeRepositoryFilePath(path);
				assertPathsDoNotTargetGitMetadata([safePath]);
				await git.resetIndex({ fs, dir, filepath: safePath, cache });
			}
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function restoreFilesFromIndex(
	adapter: DataAdapter,
	repositoryPath: string,
	paths: string[],
): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const safePaths = paths.map(normalizeRepositoryFilePath);
		if (safePaths.length === 0) throw new Error("Select at least one file to restore.");
		assertPathsDoNotTargetGitMetadata(safePaths);
		invalidateRepositorySnapshot(repositoryPath);
		try {
			await git.checkout({
				fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
				dir: normalizedRepositoryPath(repositoryPath),
				filepaths: safePaths,
				noUpdateHead: true,
				force: true,
			});
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export interface DiscardResult {
	/** Tracked files reset to their HEAD version (working copy and index). */
	restored: string[];
	/** Untracked files moved to the trash. */
	trashed: string[];
}

/**
 * Discards local changes the way `git restore --source=HEAD --staged --worktree`
 * does for tracked files, and moves untracked files to the trash. Every path is
 * validated before anything changes: a path that is staged but not in HEAD
 * (an "Added" file) is rejected, because discarding it would silently lose work
 * that Unstage can keep.
 */
export async function discardChanges(
	adapter: DataAdapter,
	repositoryPath: string,
	paths: string[],
): Promise<DiscardResult> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const safePaths = [...new Set(paths.map(normalizeRepositoryFilePath))];
		if (safePaths.length === 0) throw new Error("Select at least one file to discard.");
		assertPathsDoNotTargetGitMetadata(safePaths);
		const dir = normalizedRepositoryPath(repositoryPath);
		const fs = new ObsidianGitFs(adapter, dir);
		const inHead = new Set(await listTrackedPathsAtHead(fs, dir));
		const inIndex = new Set(await git.listFiles({ fs, dir }));

		const restored = safePaths.filter((path) => inHead.has(path));
		const rest = safePaths.filter((path) => !inHead.has(path));
		const staged = rest.filter((path) => inIndex.has(path));
		if (staged.length > 0) {
			throw new Error(`Unstage added files instead of discarding them: ${staged.slice(0, 3).join(", ")}${staged.length > 3 ? ", …" : ""}.`);
		}
		const trashed = rest;
		for (const path of trashed) {
			if (!(await adapter.exists(pathInRepository(dir, path)))) {
				throw new Error(`"${path}" no longer exists, so it cannot be discarded.`);
			}
		}

		invalidateRepositorySnapshot(repositoryPath);
		try {
			if (restored.length > 0) {
				await git.checkout({
					fs,
					dir,
					ref: "HEAD",
					filepaths: restored,
					noUpdateHead: true,
					force: true,
				});
			}
			for (const path of trashed) {
				const full = pathInRepository(dir, path);
				if (!(await adapter.trashSystem(full))) await adapter.trashLocal(full);
			}
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
		return { restored, trashed };
	});
}

async function listTrackedPathsAtHead(fs: ObsidianGitFs, dir: string): Promise<string[]> {
	try {
		return await git.listFiles({ fs, dir, ref: "HEAD" });
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : "";
		if (code === "NotFoundError" || code === "NoCommitError") return [];
		throw error;
	}
}

export async function removeFile(adapter: DataAdapter, repositoryPath: string, path: string): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		try {
			const safePath = normalizeRepositoryFilePath(path);
			assertPathsDoNotTargetGitMetadata([safePath]);
			const dir = normalizedRepositoryPath(repositoryPath);
			await git.remove({ fs: new ObsidianGitFs(adapter, dir), dir, filepath: safePath });
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function addToGitignore(adapter: DataAdapter, repositoryPath: string, path: string): Promise<void> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		const repository = normalizedRepositoryPath(repositoryPath);
		const gitignorePath = repository === "." ? ".gitignore" : `${repository}/.gitignore`;
		const current = await adapter.exists(gitignorePath) ? await adapter.read(gitignorePath) : "";
		const normalizedPath = normalizeRepositoryFilePath(path);
		assertPathsDoNotTargetGitMetadata([normalizedPath]);

		const lines = current.split(/\r?\n/);
		if (lines.some((line) => line.trim() === normalizedPath)) return;
		const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
		await adapter.write(gitignorePath, `${prefix}${normalizedPath}\n`);
		invalidateRepositorySnapshot(repositoryPath);
	});
}

export async function commitChanges(
	adapter: DataAdapter,
	repositoryPath: string,
	message: string,
	author: CommitAuthor,
): Promise<string> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		invalidateRepositorySnapshot(repositoryPath);
		try {
			return await git.commit({
				fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
				dir: normalizedRepositoryPath(repositoryPath),
				message,
				author,
			});
		} finally {
			invalidateRepositorySnapshot(repositoryPath);
		}
	});
}

export async function readCommits(
	adapter: DataAdapter,
	repositoryPath: string,
	depth = 100,
): Promise<CommitHistory> {
	return readCommitsAtRef(adapter, repositoryPath, "HEAD", depth);
}

export async function readCommitChanges(
	adapter: DataAdapter,
	repositoryPath: string,
	commitOid: string,
): Promise<CommitFileChange[]> {
	const resolvedOid = await resolveCommitOid(adapter, repositoryPath, commitOid);
	const cachedDetails = cachedCommitDetails(adapter, repositoryPath, resolvedOid);
	if (cachedDetails) return cachedDetails;
	let result: Awaited<ReturnType<typeof git.log>>;
	try {
		result = await git.log({
				fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
				dir: normalizedRepositoryPath(repositoryPath),
			ref: resolvedOid,
			depth: 1,
			includeChanges: true,
		});
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "NoCommitError") return [];
		throw error;
	}

	const files = mapCommitChanges(result[0]?.commit.changes);
	cacheCommitDetails(adapter, repositoryPath, resolvedOid, files);
	return files;
}

export async function readRemoteCommits(
	adapter: DataAdapter,
	repositoryPath: string,
	branchName: string,
	depth = 100,
): Promise<RemoteCommitHistory> {
	const dir = normalizedRepositoryPath(repositoryPath);
	const fs = new ObsidianGitFs(adapter, dir);
	const branch = branchName.trim();
	if (!branch) return { commits: [], available: false, hasMore: false };

	const branches = await git.listBranches({ fs, dir, remote: "origin" });
	if (branches.indexOf(branch) === -1) return { commits: [], available: false, hasMore: false };
	const history = await readCommitsAtRef(adapter, repositoryPath, `refs/remotes/origin/${branch}`, depth);

	return {
		commits: history.commits,
		available: true,
		hasMore: history.hasMore,
	};
}

const commitHistoryCaches = new WeakMap<DataAdapter, Map<string, Promise<CommitHistory>>>();

function cloneCommitHistory(history: CommitHistory): CommitHistory {
    return { hasMore: history.hasMore, commits: history.commits.map(commit => ({
        ...commit, author: { ...commit.author }, committer: { ...commit.committer }, changes: [], changesLoaded: false,
    })) };
}

async function readCommitsAtRef(
	adapter: DataAdapter,
	repositoryPath: string,
	ref: string,
	depth: number,
): Promise<CommitHistory> {
    const dir = normalizedRepositoryPath(repositoryPath);
    const fs = new ObsidianGitFs(adapter, dir);
    let oid: string;
    try { oid = await git.resolveRef({ fs, dir, ref }); }
    catch (error) {
        if (error && typeof error === "object" && "code" in error && (error.code === "NotFoundError" || error.code === "NoCommitError")) return { commits: [], hasMore: false };
        throw error;
    }
    // Commits are immutable; refs are resolved on every request. Shallow clone
    // boundaries can change without HEAD moving, so include them in the key.
    const shallowPath = pathInRepository(dir, ".git/shallow");
    const shallow = await adapter.exists(shallowPath) ? await adapter.read(shallowPath) : "";
    const key = JSON.stringify([dir, oid, depth, shallow]);
    let cache = commitHistoryCaches.get(adapter);
    if (!cache) { cache = new Map(); commitHistoryCaches.set(adapter, cache); }
    const saved = cachedCommitHistory(adapter, key);
    if (saved) {
        cacheCommitHistory(adapter, key, dir, ref, depth, saved);
        return cloneCommitHistory(saved);
    }
    const cached = cache.get(key);
    if (cached) { const history = await cached; cacheCommitHistory(adapter, key, dir, ref, depth, history); return cloneCommitHistory(history); }
    const pending = readUncachedCommitHistory(adapter, dir, oid, depth);
    cache.set(key, pending);
    while (cache.size > 12) cache.delete(cache.keys().next().value!);
    try { const history = await pending; cacheCommitHistory(adapter, key, dir, ref, depth, history); return cloneCommitHistory(history); }
    catch (error) { if (cache.get(key) === pending) cache.delete(key); throw error; }
}

async function readUncachedCommitHistory(
	adapter: DataAdapter,
	repositoryPath: string,
	ref: string,
	depth: number,
): Promise<CommitHistory> {
	let result: Awaited<ReturnType<typeof git.log>>;
	try {
		result = await git.log({
				fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
				dir: normalizedRepositoryPath(repositoryPath),
			ref,
			depth: depth + 1,
			includeChanges: false,
		});
	} catch (error) {
		if (error && typeof error === "object" && "code" in error &&
			(error.code === "NoCommitError" || error.code === "NotFoundError")) {
			return { commits: [], hasMore: false };
		}
		throw error;
	}

	return {
		commits: result.slice(0, depth).map(({ oid, commit }) => ({
			oid,
			message: commit.message,
			author: {
				name: commit.author.name,
				email: commit.author.email,
				timestamp: commit.author.timestamp,
			},
			committer: {
				name: commit.committer.name,
				email: commit.committer.email,
				timestamp: commit.committer.timestamp,
			},
			changes: [],
			changesLoaded: false,
		})),
		hasMore: result.length > depth,
	};
}

async function resolveCommitOid(
	adapter: DataAdapter,
	repositoryPath: string,
	commitOid: string,
): Promise<string> {
	const oid = commitOid.trim();
	if (oid.length >= 40) return oid;
	try {
		return await git.expandOid({
			fs: new ObsidianGitFs(adapter, normalizedRepositoryPath(repositoryPath)),
			dir: normalizedRepositoryPath(repositoryPath),
			oid,
		});
	} catch {
		return oid;
	}
}

function mapCommitChanges(changes: Awaited<ReturnType<typeof git.log>>[number]["commit"]["changes"]): CommitFileChange[] {
	return (changes ?? []).map(([newOid, oldOid, path]) => ({
		path: String(path),
		status: newOid === null ? "Deleted" : oldOid === null ? "Added" : "Modified",
	}));
}

function normalizedRepositoryPath(path: string): string {
	return normalizeRepositoryRoot(path);
}

function pathInRepository(repositoryPath: string, path: string): string {
	const root = normalizedRepositoryPath(repositoryPath);
	const safePath = normalizeRepositoryFilePath(path);
	return root === "." ? safePath : `${root}/${safePath}`;
}

function assertPathsDoNotTargetGitMetadata(paths: string[]): void {
	if (paths.some((path) => path === ".git" || path.startsWith(".git/"))) {
		throw new Error("Git metadata cannot be changed as a repository file.");
	}
}

function statusLabel(head: number, workdir: number, stage: number): string {
	if (head === 0 && workdir === 2 && stage === 0) return "Untracked";
	if (head === 0 && stage === 2) return workdir === 2 ? "Added" : "Added, deleted";
	if (head === 1 && workdir === 0 && stage === 1) return "Deleted";
	if (head === 1 && stage === 0) return "Deleted";
	if (head === 1 && workdir === 2 && stage === 1) return "Modified";
	if (head === 1 && stage === 2) return workdir === 2 ? "Modified" : "Deleted";
	return "Changed";
}

export class ObsidianGitFs {
	skipIgnoredEntry?: (path: string, directory: boolean) => Promise<boolean>;
	// Obsidian's mobile vault index can briefly retain a path after the backing
	// file has been moved or deleted. Validate listed entries once and reuse the
	// result for isomorphic-git's immediately following lstat call.
	// Keep a status walk from flooding the mobile filesystem bridge. History
	// uses a separate, unrestricted reader so its small reads can run promptly.
	private activeScanReads = 0;
	private readonly waitingScanReads: Array<() => void> = [];

	private async scanRead<T>(operation: () => Promise<T>): Promise<T> {
		if (!this.statusScan) return operation();
		if (this.activeScanReads >= 32) await new Promise<void>(resolve => this.waitingScanReads.push(resolve));
		else this.activeScanReads++;
		try { return await operation(); }
		finally {
			const next = this.waitingScanReads.shift();
			if (next) next();
			else this.activeScanReads--;
		}
	}

	private readonly validatedStats = new Map<string, Stat>();
	private readonly nestedGitDirectoryCache = new Map<string, boolean>();
	private readonly knownFilePaths = new Set<string>();
	// Only status scans reuse index metadata. Mutating Git operations keep fresh
	// stats, and each new scan starts with an empty cache.
	private readonly scanStats = new Map<string, Promise<Stat | null>>();
	private readonly scanReads = new Map<string, Promise<Uint8Array | string>>();
	private readonly contentReads = new Set<string>();
	readonly scanMetrics: RepositoryScanMetrics = {
		directoryLists: 0,
		statCalls: 0,
		indexStatCalls: 0,
		nestedRepositoryChecks: 0,
		worktreeFileReads: 0,
		worktreeBytesRead: 0,
		hashCacheHits: 0,
		cachePersistenceFailed: false,
	};

	readonly promises = {
		readFile: async (path: string, options?: string | { encoding?: string }): Promise<Uint8Array | string> => {
			const normalized = this.normalized(path);
			const encoding = typeof options === "string" ? options : options?.encoding;
			const read = () => this.readAdapterFile(normalized, encoding);
			if (!this.statusScan || (!this.isGitMetadata(normalized) && normalized.split("/").pop() !== ".gitignore")) return read();
			const key = `${normalized}\0${encoding ?? "binary"}`;
			let pending = this.scanReads.get(key);
			if (!pending) { pending = read(); this.scanReads.set(key, pending); }
			return pending;
		},
		writeFile: async (path: string, data: Uint8Array | string): Promise<void> => {
			this.assertWritable();
			this.forgetPath(path);
			const normalizedPath = this.normalized(path);
			try {
				await this.assertRepositoryBoundary(normalizedPath);
				if (typeof data === "string") {
					await this.adapter.write(normalizedPath, data);
					return;
				}
				await this.adapter.writeBinary(
					normalizedPath,
					data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
				);
			} catch (error) {
				throw this.adapterOperationError("write", normalizedPath, error);
			}
		},
		unlink: async (path: string): Promise<void> => {
			this.assertWritable();
			this.forgetPath(path);
			const normalizedPath = this.normalized(path);
			try {
				await this.assertRepositoryBoundary(normalizedPath);
				await this.adapter.remove(normalizedPath);
			} catch (error) {
				throw this.adapterOperationError("remove", normalizedPath, error);
			}
		},
		readdir: async (path: string): Promise<string[]> => {
			try {
				const directory = this.normalized(path);
				await this.assertRepositoryBoundary(directory);
				if (this.statusScan && !this.isGitMetadata(directory) && !this.isStatusPathRelevant(directory)) return [];
				if (this.statusScan && !this.isGitMetadata(directory) && await this.skipIgnoredEntry?.(directory, true)) return [];
				this.scanMetrics.directoryLists += 1;
				const listed = await this.scanRead(() => this.adapter.list(directory));
				const stripDirectoryPrefix = (entry: string): string => {
					const normalizedEntry = entry.replace(/^\.\//, "");
					if (directory !== "." && normalizedEntry.startsWith(`${directory}/`)) {
						return normalizedEntry.slice(directory.length + 1);
					}
					return normalizedEntry;
				};
				const entries = [...listed.files, ...listed.folders];
				const folders = new Set(listed.folders);
				const existingEntries = await Promise.all(
					entries.map(async (entry) => {
						const relativePath = stripDirectoryPrefix(entry);
						const candidatePath = directory === "." ? relativePath : `${directory}/${relativePath}`;
						if (this.statusScan && !this.isGitMetadata(directory) && !this.isStatusPathRelevant(candidatePath)) return null;
						if (this.statusScan && !this.isGitMetadata(directory) &&
							await this.skipIgnoredEntry?.(candidatePath, folders.has(entry))) return null;
						try {
							const stat = await this.readStat(candidatePath, candidatePath);
							if (!stat) return null;
							if (stat.type === "file") this.knownFilePaths.add(candidatePath);
							else {
								this.knownFilePaths.delete(candidatePath);
								if (await this.isNestedGitRepository(candidatePath)) return null;
							}
							return { relativePath, candidatePath, stat };
						} catch (error) {
							if (isMissingPathError(error)) return null;
							throw error;
						}
					}),
				);

				for (const entry of existingEntries) {
					if (entry) this.validatedStats.set(entry.candidatePath, entry.stat);
				}
				return existingEntries
					.filter((entry): entry is { relativePath: string; candidatePath: string; stat: Stat } => entry !== null)
					.map((entry) => entry.relativePath);
			} catch (error) {
				throw this.fileSystemError(path, error);
			}
		},
		mkdir: async (path: string): Promise<void> => {
			this.assertWritable();
			this.forgetPath(path);
			const normalizedPath = this.normalized(path);
			try {
				await this.assertRepositoryBoundary(normalizedPath);
				await this.adapter.mkdir(normalizedPath);
			} catch (error) {
				throw this.adapterOperationError("create folder", normalizedPath, error);
			}
		},
		rmdir: async (path: string): Promise<void> => {
			this.assertWritable();
			this.forgetPath(path);
			const normalizedPath = this.normalized(path);
			try {
				await this.assertRepositoryBoundary(normalizedPath);
				await this.adapter.rmdir(normalizedPath, false);
			} catch (error) {
				throw this.adapterOperationError("remove folder", normalizedPath, error);
			}
		},
		stat: async (path: string): Promise<git.Stat> => this.stat(path),
		lstat: async (path: string): Promise<git.Stat> => this.stat(path),
		readlink: async (path: string): Promise<string> => {
			throw this.unsupportedLinkError(path);
		},
		symlink: async (_target: string, path: string): Promise<void> => {
			throw this.unsupportedLinkError(path);
		},
	};

	constructor(
		private readonly adapter: DataAdapter,
		private readonly repositoryRoot = ".",
		private readonly statusScan?: { filepaths: readonly string[]; loadedStats?: ReadonlyMap<string, Stat> },
	) {
		this.repositoryRoot = normalizeRepositoryRoot(repositoryRoot);
	}

	private normalized(path: string): string {
		return normalizeRepositoryRoot(path);
	}

	private async stat(path: string): Promise<git.Stat> {
		const normalizedPath = this.normalized(path);
		await this.assertRepositoryBoundary(normalizedPath);
		const validated = this.validatedStats.get(normalizedPath);
		const value = validated ?? await this.readStat(normalizedPath, path);
		if (validated) this.validatedStats.delete(normalizedPath);
		if (!value) {
			throw this.fileSystemError(path);
		}
		const directory = value.type === "folder";
		return {
			ctimeSeconds: Math.floor(value.ctime / 1000),
			ctimeNanoseconds: 0,
			mtimeSeconds: Math.floor(value.mtime / 1000),
			mtimeNanoseconds: 0,
			dev: 0,
			ino: 0,
			mode: directory ? 0o040000 : 0o100644,
			uid: 0,
			gid: 0,
			size: value.size,
			isDirectory: () => directory,
			isFile: () => !directory,
			isSymbolicLink: () => false,
		} as git.Stat;
	}

	private async readStat(path: string, originalPath: string): Promise<Stat | null> {
		if (!this.statusScan) return this.readAdapterStat(path, originalPath);
		const loaded = !this.isGitMetadata(path) && this.statusScan.loadedStats?.get(path);
		if (loaded) return { ...loaded };
		let pending = this.scanStats.get(path);
		if (!pending) { pending = this.readAdapterStat(path, originalPath); this.scanStats.set(path, pending); }
		return pending;
	}

	worktreeStat(relativePath: string, fresh = false): Promise<Stat | null> {
		const path = pathInRepository(this.repositoryRoot, relativePath);
		return fresh ? this.readAdapterStat(path, path) : this.readStat(path, path);
	}
	wasWorktreeRead(relativePath: string): boolean {
		return this.contentReads.has(pathInRepository(this.repositoryRoot, relativePath));
	}

	private async readAdapterFile(path: string, encoding?: string): Promise<Uint8Array | string> {
		try {
			await this.assertRepositoryBoundary(path);
			const data = encoding === "utf8" || encoding === "utf-8"
				? await this.scanRead(() => this.adapter.read(path)) : new Uint8Array(await this.scanRead(() => this.adapter.readBinary(path)));
			if (!this.isGitMetadata(path)) {
				if (encoding !== "utf8" && encoding !== "utf-8") this.contentReads.add(path);
				this.scanMetrics.worktreeFileReads++;
				this.scanMetrics.worktreeBytesRead += typeof data === "string" ? new TextEncoder().encode(data).byteLength : data.byteLength;
			}
			return data;
		} catch (error) { throw this.fileSystemError(path, error); }
	}

	private async readAdapterStat(path: string, originalPath: string): Promise<Stat | null> {
		try {
			this.scanMetrics.statCalls += 1;
			if (path === pathInRepository(this.repositoryRoot, ".git/index")) this.scanMetrics.indexStatCalls += 1;
			return await this.scanRead(() => this.adapter.stat(path));
		} catch (error) {
			throw this.fileSystemError(originalPath, error);
		}
	}

	private isGitMetadata(path: string): boolean {
		const gitdir = pathInRepository(this.repositoryRoot, ".git");
		return path === gitdir || path.startsWith(`${gitdir}/`);
	}

	private isStatusPathRelevant(path: string): boolean {
		if (this.isGitMetadata(path)) return false;
		const relative = path === this.repositoryRoot ? "."
			: this.repositoryRoot === "." ? path : path.slice(this.repositoryRoot.length + 1);
		return this.statusScan!.filepaths.some((target) => target === "." || relative === "." || relative === target ||
			relative.startsWith(`${target}/`) || target.startsWith(`${relative}/`));
	}

	private assertWritable(): void {
		if (this.statusScan) throw new Error("Status scans cannot write repository files.");
	}

	private forgetPath(path: string): void {
		const normalized = this.normalized(path);
		if (!this.isGitMetadata(normalized)) invalidateStatusHashCache(this.adapter, normalized);
		this.knownFilePaths.delete(normalized);
		this.validatedStats.delete(normalized);
		this.nestedGitDirectoryCache.delete(normalized);
	}

	private async assertRepositoryBoundary(path: string): Promise<void> {
		const normalizedPath = this.normalized(path);
		let relativePath: string;
		if (this.repositoryRoot === ".") relativePath = normalizedPath;
		else if (normalizedPath === this.repositoryRoot) relativePath = "";
		else if (normalizedPath.startsWith(`${this.repositoryRoot}/`)) relativePath = normalizedPath.slice(this.repositoryRoot.length + 1);
		else throw new Error(`Git operation path "${normalizedPath}" escapes repository root "${this.repositoryRoot}".`);

		const segments = relativePath.split("/").filter(Boolean);
		let candidate = this.repositoryRoot === "." ? "" : this.repositoryRoot;
		for (const segment of segments) {
			candidate = candidate ? `${candidate}/${segment}` : segment;
			if (segment === ".git" && candidate === (this.repositoryRoot === "." ? ".git" : `${this.repositoryRoot}/.git`)) break;
			if (candidate !== this.repositoryRoot && await this.isNestedGitRepository(candidate)) {
				throw new Error(`Repository boundary blocked access into nested Git repository at "${candidate}".`);
			}
		}
	}

	private async isNestedGitRepository(path: string): Promise<boolean> {
		const normalizedPath = this.normalized(path);
		if (normalizedPath === this.repositoryRoot || this.knownFilePaths.has(normalizedPath)) return false;
		const cached = this.nestedGitDirectoryCache.get(normalizedPath);
		if (cached !== undefined) return cached;
		this.scanMetrics.nestedRepositoryChecks += 1;
		const hasMetadata = await this.scanRead(() => this.adapter.exists(`${normalizedPath}/.git`));
		this.nestedGitDirectoryCache.set(normalizedPath, hasMetadata);
		return hasMetadata;
	}

	private fileSystemError(path: string, cause?: unknown): Error & { code: string } {
		if (cause && typeof cause === "object" && "code" in cause) {
			return cause as Error & { code: string };
		}
		const error = new Error(`ENOENT: no such file or directory, '${path}'`) as Error & { code: string };
		error.code = "ENOENT";
		return error;
	}

	private unsupportedLinkError(path: string): Error & { code: string } {
		const error = new Error(`EINVAL: symbolic links are not supported for '${path}'`) as Error & { code: string };
		error.code = "EINVAL";
		return error;
	}

	private adapterOperationError(operation: string, path: string, cause: unknown): Error & { code?: string } {
		const record = cause && typeof cause === "object" ? cause as Record<string, unknown> : null;
		const code = record && typeof record.code === "string" ? record.code : "";
		const message = cause instanceof Error
			? cause.message
			: record && typeof record.message === "string"
				? record.message
				: String(cause ?? "adapter error");
		const detail = message || code || "adapter error";
		const error = new Error(`${operation} '${path}' failed: ${detail}`) as Error & { code?: string };
		if (code) error.code = code;
		return error;
	}
}

function isMissingPathError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const candidate = error as { code?: unknown; message?: unknown };
	return candidate.code === "ENOENT" || /no such file|not found/i.test(String(candidate.message ?? ""));
}
