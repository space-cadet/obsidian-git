import type { DataAdapter, Stat } from "obsidian";
import * as git from "isomorphic-git";
import ignore, { type Ignore } from "ignore";
import { cachedHeadBlobMapFromDelta, cacheHeadBlobDelta } from "./ChangesSnapshotCache";
import { getStatusHashCache } from "./RepositoryStatusCache";
import { readDirectoryMetadata } from "./DirectoryMetadata";
import { normalizeRepositoryFilePath, normalizeRepositoryRoot } from "./repositoryPaths";

export type FastStatusMatrixRow = [string, 0 | 1, 0 | 1 | 2, 0 | 1 | 2 | 3];

export interface IndexEntry {
	oid: string;
	size: number;
	mtimeSeconds: number;
	ctimeSeconds: number;
	stage: number;
}

export interface FastScanMetrics {
	directoryLists: number;
	statCalls: number;
	indexStatCalls: number;
	nestedRepositoryChecks: number;
	worktreeFileReads: number;
	worktreeBytesRead: number;
	hashCacheHits: number;
	cachePersistenceFailed: boolean;
}

const headTreeCaches = new WeakMap<DataAdapter, Map<string, Map<string, string>>>();
const gitObjectCaches = new WeakMap<DataAdapter, Map<string, Record<string, unknown>>>();
const MAX_HEAD_TREES = 8;

function toHex(bytes: Uint8Array, start: number, length: number): string {
	let hex = "";
	for (let i = 0; i < length; i++) {
		const byte = bytes[start + i];
		hex += (byte < 16 ? "0" : "") + byte.toString(16);
	}
	return hex;
}

function pathInRepo(dir: string, rel: string): string {
	const safe = normalizeRepositoryFilePath(rel);
	return dir === "." ? safe : `${dir}/${safe}`;
}

function isMissingError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = "code" in error ? String(error.code) : "";
	const msg = "message" in error ? String(error.message) : "";
	return code === "ENOENT" || code === "NotFoundError" || code === "NoCommitError" || /ENOENT|no such file|not found/i.test(msg);
}

function createLimiter(concurrency: number) {
	let active = 0;
	const queue: Array<() => void> = [];
	return async function limit<T>(task: () => Promise<T>): Promise<T> {
		if (active >= concurrency) {
			await new Promise<void>((resolve) => queue.push(resolve));
		} else {
			active += 1;
		}
		try {
			return await task();
		} finally {
			const next = queue.shift();
			if (next) next();
			else active -= 1;
		}
	};
}

/** Parse ordinary Git index v2/v3 entries; unsupported features return null. */
export function parseGitIndexBinary(bytes: Uint8Array): Map<string, IndexEntry> | null {
	if (bytes.byteLength < 32) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0) !== 0x44495243) return null; // "DIRC"
	const version = view.getUint32(4);
	if (version !== 2 && version !== 3) return null;
	const count = view.getUint32(8);
	const decoder = new TextDecoder();
	const entries = new Map<string, IndexEntry>();
	const entriesEnd = bytes.byteLength - 20;
	let offset = 12;

	for (let i = 0; i < count; i++) {
		if (offset + 62 > entriesEnd) return null;
		const entryStart = offset;
		const ctimeSeconds = view.getUint32(offset);
		const mtimeSeconds = view.getUint32(offset + 8);
		const mode = view.getUint32(offset + 24);
		const size = view.getUint32(offset + 36);
		const oid = toHex(bytes, offset + 40, 20);
		const flags = view.getUint16(offset + 60);
		const stage = (flags >> 12) & 3;
		// Unmerged entries, links, gitlinks and extended flags need semantics
		// beyond this blob map. Let the existing library scanner handle them.
		if (stage !== 0 || mode !== 0o100644 || (flags & 0xc000) !== 0) return null;
		const nameStart = offset + 62;
		let nameEnd = nameStart;
		while (nameEnd < entriesEnd && bytes[nameEnd] !== 0) nameEnd++;
		if (nameEnd >= entriesEnd) return null;
		const path = decoder.decode(bytes.subarray(nameStart, nameEnd));
		try {
			if (normalizeRepositoryFilePath(path) !== path || entries.has(path)) return null;
		} catch { return null; }
		entries.set(path, { oid, size, mtimeSeconds, ctimeSeconds, stage });
		const rawLen = (nameEnd - entryStart) + 1;
		offset = entryStart + Math.ceil(rawLen / 8) * 8;
		if (offset > entriesEnd) return null;
	}
	// Unknown optional extensions start with uppercase; required extensions
	// (such as split-index "link") must be interpreted by the fallback reader.
	while (offset < entriesEnd) {
		if (offset + 8 > entriesEnd || bytes[offset] < 65 || bytes[offset] > 90) return null;
		const length = view.getUint32(offset + 4);
		offset += 8 + length;
		if (offset > entriesEnd) return null;
	}
	return entries;
}

function extractIndexChecksum(bytes: Uint8Array): string {
	return bytes.byteLength >= 32 ? toHex(bytes, bytes.byteLength - 20, 20) : "";
}

/** A matcher is always evaluated relative to the directory containing its rules. */
interface IgnoreContext {
	base: string;
	matcher: Ignore;
}

export function compileIgnoreRules(content: string): Ignore {
	return ignore({ ignorecase: false }).add(content);
}

export function matchesIgnoreRules(rules: Ignore, relPath: string, isDir: boolean): boolean {
	return rules.ignores(isDir ? `${relPath}/` : relPath);
}

function isIgnored(contexts: readonly IgnoreContext[], path: string, directory: boolean): boolean {
	const parts = path.split("/");
	// A child .gitignore cannot revive a path inside an excluded parent.
	for (let length = 1; length <= parts.length; length++) {
		const candidate = parts.slice(0, length).join("/");
		const isDirectory = length < parts.length || directory;
		let ignored = false;
		for (const { base, matcher } of contexts) {
			if (base && !candidate.startsWith(`${base}/`)) continue;
			const relative = base ? candidate.slice(base.length + 1) : candidate;
			const result = matcher.test(isDirectory ? `${relative}/` : relative);
			if (result.ignored) ignored = true;
			else if (result.unignored) ignored = false;
		}
		if (ignored) return true;
	}
	return false;
}

function getSharedGitCache(adapter: DataAdapter, dir: string): Record<string, unknown> {
	let map = gitObjectCaches.get(adapter);
	if (!map) {
		map = new Map();
		gitObjectCaches.set(adapter, map);
	}
	let cache = map.get(dir);
	if (!cache) {
		cache = {};
		map.set(dir, cache);
	}
	return cache;
}

async function readHeadBlobMap(
	adapter: DataAdapter,
	fs: git.PromiseFsClient,
	dir: string,
	indexChecksum: string,
	indexMap: ReadonlyMap<string, IndexEntry>,
): Promise<Map<string, string>> {
	let headOid: string;
	try {
		headOid = await git.resolveRef({ fs, dir, ref: "HEAD" });
	} catch (error) {
		if (isMissingError(error)) return new Map();
		throw error;
	}
	let adapterCache = headTreeCaches.get(adapter);
	if (!adapterCache) {
		adapterCache = new Map();
		headTreeCaches.set(adapter, adapterCache);
	}
	const key = `${dir}\0${headOid}`;
	const cached = adapterCache.get(key);
	if (cached) {
		cacheHeadBlobDelta(adapter, dir, headOid, indexChecksum, cached, indexMap);
		return cached;
	}

	// Reconstruct HEAD from persisted HEAD-vs-index delta on cold startup without touching .pack files.
	const fromDelta = cachedHeadBlobMapFromDelta(adapter, dir, headOid, indexChecksum, indexMap);
	if (fromDelta) {
		adapterCache.set(key, fromDelta);
		return fromDelta;
	}

	const cache = getSharedGitCache(adapter, dir);
	const blobs = new Map<string, string>();
	const walkTree = async (oid: string, prefix: string): Promise<void> => {
		const { tree } = await git.readTree({ fs, dir, oid, cache });
		const subtrees: Array<Promise<void>> = [];
		for (const entry of tree) {
			const entryPath = prefix ? `${prefix}/${entry.path}` : entry.path;
			if (entry.type === "blob") blobs.set(entryPath, entry.oid);
			else if (entry.type === "tree") subtrees.push(walkTree(entry.oid, entryPath));
		}
		if (subtrees.length > 0) await Promise.all(subtrees);
	};
	// A resolved commit with a missing tree is an error, not an empty HEAD.
	await walkTree(headOid, "");
	adapterCache.set(key, blobs);
	while (adapterCache.size > MAX_HEAD_TREES) {
		adapterCache.delete(adapterCache.keys().next().value!);
	}
	cacheHeadBlobDelta(adapter, dir, headOid, indexChecksum, blobs, indexMap);
	return blobs;
}

function pathMatchesScope(path: string, scopes: readonly string[]): boolean {
	return scopes.some((base) => base === "." || path === "." || base === path || base.startsWith(`${path}/`) || path.startsWith(`${base}/`));
}

/**
 * Fast repository status scanner using cached/persisted HEAD trees, direct
 * .git/index v2/v3 parsing, directory-scoped ignore matchers, parallel directory walking,
 * and VerifiedHashCache. Returns null for unsupported index features or
 * core.autocrlf (caller falls back).
 */
export async function readFastStatusMatrix(
	adapter: DataAdapter,
	repositoryPath: string,
	fs: git.PromiseFsClient,
	metrics: FastScanMetrics,
	scopes: readonly string[],
	forceVerify: boolean,
	loadedStats?: ReadonlyMap<string, Stat>,
): Promise<FastStatusMatrixRow[] | null> {
	const dir = normalizeRepositoryRoot(repositoryPath);
	const hashes = getStatusHashCache(adapter, dir);
	const startedAt = Date.now();
	const limit = createLimiter(32);

	// 1. Read .git/config signature for VerifiedHashCache (e.g. core.autocrlf).
	let configBytes: Uint8Array | string = "";
	try {
		configBytes = new Uint8Array(await adapter.readBinary(pathInRepo(dir, ".git/config")));
	} catch (error) {
		if (!isMissingError(error)) throw error;
	}
	const configText = typeof configBytes === "string" ? configBytes : new TextDecoder().decode(configBytes);
	hashes.setSignature((await git.hashBlob({ object: configBytes })).oid);
	if (/^\s*autocrlf\s*=\s*(true|input)\b/im.test(configText)) return null;

	// 2. Read .git/index directly (single stat + binary read).
	let indexMap: Map<string, IndexEntry> = new Map();
	let indexChecksum = "";
	// Seconds-resolution mtime of the index file itself; 0 when unknown, which
	// makes every index shortcut below ineligible (safe, merely slower).
	let indexMtimeSeconds = 0;
	const indexPath = pathInRepo(dir, ".git/index");
	metrics.statCalls += 1;
	metrics.indexStatCalls += 1;
	const indexStat = await adapter.stat(indexPath).catch((error) => {
		if (isMissingError(error)) return null;
		throw error;
	});
	if (indexStat && indexStat.type === "file") {
		const rawIndex = new Uint8Array(await adapter.readBinary(indexPath));
		const parsed = parseGitIndexBinary(rawIndex);
		if (!parsed) return null;
		indexMap = parsed;
		indexChecksum = extractIndexChecksum(rawIndex);
		indexMtimeSeconds = Math.floor(indexStat.mtime / 1000);
	}

	// 3. Read immutable HEAD tree (reconstructed from saved delta on cold startup, or cached in memory).
	const headMap = await readHeadBlobMap(adapter, fs, dir, indexChecksum, indexMap);

	// One filesystem inventory for every scan. Loaded metadata only saves stat
	// calls; it never decides whether a path exists or whether a folder is complete.
	const contexts: IgnoreContext[] = [];
	try {
		contexts.push({ base: "", matcher: compileIgnoreRules(await adapter.read(pathInRepo(dir, ".git/info/exclude"))) });
	} catch (error) {
		if (!isMissingError(error)) throw error;
	}
	const tracked = new Set<string>([...headMap.keys(), ...indexMap.keys()]);
	const trackedDirs = new Set<string>();
	for (const path of tracked) {
		const parts = path.split("/");
		for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join("/"));
	}
	const worktreeStats = new Map<string, Stat>();
	const nestedGitDirs = new Set<string>();
	const relativePath = (full: string): string => {
		const normalized = full.replace(/^\.\//, "");
		return dir !== "." && normalized.startsWith(`${dir}/`) ? normalized.slice(dir.length + 1) : normalized;
	};
	const walkDirectory = async (relative: string, inherited: readonly IgnoreContext[]): Promise<void> => {
		if (!pathMatchesScope(relative, scopes)) return;
		if (relative !== "." && !trackedDirs.has(relative) && isIgnored(inherited, relative, true)) return;
		const full = relative === "." ? dir : pathInRepo(dir, relative);
		metrics.directoryLists++;
		const listed = await limit(() => readDirectoryMetadata(adapter, full));
		// The fresh listing itself discovers nested repositories, even when the
		// parent tracks descendants. No extra exists() bridge call is needed.
		if (relative !== ".") {
			metrics.nestedRepositoryChecks++;
			if ([...listed.files, ...listed.folders].some((path) => relativePath(path) === `${relative}/.git`)) {
				nestedGitDirs.add(relative);
				return;
			}
		}
		let rules = inherited;
		const ignorePath = relative === "." ? ".gitignore" : `${relative}/.gitignore`;
		if (listed.files.some((path) => relativePath(path) === ignorePath)) {
			try {
				const content = await limit(() => adapter.read(pathInRepo(dir, ignorePath)));
				rules = [...inherited, { base: relative === "." ? "" : relative, matcher: compileIgnoreRules(content) }];
			} catch (error) {
				if (!isMissingError(error)) throw error;
			}
		}
		const extraFolders: string[] = [];
		await Promise.all(listed.files.map(async (entry) => {
			const path = relativePath(entry);
			if (path === ".git" || path.startsWith(".git/") || !pathMatchesScope(path, scopes)) return;
			if (!tracked.has(path) && isIgnored(rules, path, false)) return;
			const vaultPath = pathInRepo(dir, path);
			const loaded = listed.stats.get(vaultPath) ?? loadedStats?.get(vaultPath);
			if (loaded?.type === "file") {
				worktreeStats.set(path, { ...loaded });
				return;
			}
			metrics.statCalls++;
			try {
				const stat = await limit(() => adapter.stat(vaultPath));
				if (stat?.type === "file") worktreeStats.set(path, stat);
				else if (stat?.type === "folder") extraFolders.push(path);
			} catch (error) {
				if (!isMissingError(error)) throw error;
			}
		}));
		const folders = new Set([...listed.folders.map(relativePath), ...extraFolders]);
		await Promise.all([...folders].filter((path) => path !== ".git" && !path.startsWith(".git/"))
			.map((path) => walkDirectory(path, rules)));
	};
	await walkDirectory(".", contexts);
	const isInsideNestedGit = (path: string): boolean => {
		for (const nested of nestedGitDirs) if (path === nested || path.startsWith(`${nested}/`)) return true;
		return false;
	};

	// 6. Three-way comparison with VerifiedHashCache safeguards.
	const allPaths = new Set<string>([...headMap.keys(), ...indexMap.keys(), ...worktreeStats.keys()]);
	const rows: FastStatusMatrixRow[] = [];

	await Promise.all(
		[...allPaths].map(async (path) => {
			if (!pathMatchesScope(path, scopes) || isInsideNestedGit(path)) return;
			const headOid = headMap.get(path);
			const indexEntry = indexMap.get(path);
			const stageOid = indexEntry?.oid;
			const stat = worktreeStats.get(path);

			let workdirOid: string | undefined;
			if (!headOid && !stageOid && stat) {
				workdirOid = "42";
			} else if (stat) {
				const before = { ...stat };
				workdirOid = !forceVerify ? hashes.get(path, before, startedAt) : undefined;
				if (workdirOid) {
					metrics.hashCacheHits += 1;
				} else if (
					!forceVerify
					&& !hashes.needsHash(path)
					&& indexEntry
					&& indexEntry.size === before.size
					// Racily clean: an entry whose mtime is not strictly older than the
					// index file may describe a file edited again within the same
					// timestamp tick, so its size/mtime cannot prove it is unchanged.
					&& indexEntry.mtimeSeconds < indexMtimeSeconds
					&& indexEntry.mtimeSeconds === Math.floor(before.mtime / 1000)
					&& indexEntry.ctimeSeconds === Math.floor(before.ctime / 1000)
					&& Math.max(before.ctime, before.mtime) < startedAt - 2000
				) {
					workdirOid = indexEntry.oid;
				} else {
					const revision = hashes.revision;
					const content = new Uint8Array(await limit(() => adapter.readBinary(pathInRepo(dir, path))));
					metrics.worktreeFileReads += 1;
					metrics.worktreeBytesRead += content.byteLength;
					workdirOid = (await git.hashBlob({ object: content })).oid;
					metrics.statCalls += 1;
					const after = await limit(() => adapter.stat(pathInRepo(dir, path)));
					hashes.put(path, before, after, workdirOid, revision, startedAt);
				}
			}

			const entry = [undefined, headOid, workdirOid, stageOid];
			rows.push([
				path,
				entry.indexOf(headOid) as 0 | 1,
				entry.indexOf(workdirOid) as 0 | 1 | 2,
				(indexEntry?.stage ? 3 : entry.indexOf(stageOid)) as 0 | 1 | 2 | 3,
			]);
		}),
	);

	rows.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
	return rows;
}
