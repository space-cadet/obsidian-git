import type { DataAdapter, Stat } from "obsidian";
import * as git from "isomorphic-git";
import { cachedHeadBlobMapFromDelta, cacheHeadBlobDelta } from "./ChangesSnapshotCache";
import { getStatusHashCache } from "./RepositoryStatusCache";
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

/** Parse Git index v2/v3 binary directly into a path map. Returns null for unsupported versions. */
export function parseGitIndexBinary(bytes: Uint8Array): Map<string, IndexEntry> | null {
	if (bytes.byteLength < 12) return null;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (view.getUint32(0) !== 0x44495243) return null; // "DIRC"
	const version = view.getUint32(4);
	if (version !== 2 && version !== 3) return null;
	const count = view.getUint32(8);
	const decoder = new TextDecoder();
	const entries = new Map<string, IndexEntry>();
	let offset = 12;

	for (let i = 0; i < count; i++) {
		if (offset + 62 > bytes.byteLength) return null;
		const entryStart = offset;
		const ctimeSeconds = view.getUint32(offset);
		const mtimeSeconds = view.getUint32(offset + 8);
		const size = view.getUint32(offset + 36);
		const oid = toHex(bytes, offset + 40, 20);
		const flags = view.getUint16(offset + 60);
		const stage = (flags >> 12) & 3;
		const extended = version === 3 && (flags & 0x4000) !== 0;
		const nameStart = offset + (extended ? 64 : 62);
		let nameEnd = nameStart;
		while (nameEnd < bytes.byteLength && bytes[nameEnd] !== 0) nameEnd++;
		if (nameEnd >= bytes.byteLength) return null;
		const path = decoder.decode(bytes.subarray(nameStart, nameEnd));
		entries.set(path, { oid, size, mtimeSeconds, ctimeSeconds, stage });
		const rawLen = (nameEnd - entryStart) + 1;
		offset = entryStart + Math.ceil(rawLen / 8) * 8;
	}
	return entries;
}

function extractIndexChecksum(bytes: Uint8Array): string {
	return bytes.byteLength >= 32 ? toHex(bytes, bytes.byteLength - 20, 20) : "";
}

interface IgnoreRule {
	negated: boolean;
	dirOnly: boolean;
	anchored: boolean;
	regex: RegExp;
}

function compileGlob(pattern: string): RegExp {
	let out = "";
	for (let i = 0; i < pattern.length; i++) {
		const ch = pattern[i];
		if (ch === "*") {
			if (pattern[i + 1] === "*") {
				if (pattern[i + 2] === "/") { out += "(?:.*/)?"; i += 2; }
				else { out += ".*"; i += 1; }
			} else out += "[^/]*";
		} else if (ch === "?") out += "[^/]";
		else if ("\\^$.|+()[]{}".includes(ch)) out += `\\${ch}`;
		else out += ch;
	}
	return new RegExp(`^${out}$`);
}

export function compileIgnoreRules(content: string): IgnoreRule[] {
	const rules: IgnoreRule[] = [];
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const negated = line.startsWith("!");
		let body = negated ? line.slice(1) : line;
		const dirOnly = body.endsWith("/");
		if (dirOnly) body = body.slice(0, -1);
		const anchored = body.startsWith("/") || body.includes("/");
		if (body.startsWith("/")) body = body.slice(1);
		if (!body) continue;
		rules.push({ negated, dirOnly, anchored, regex: compileGlob(body) });
	}
	return rules;
}

function ruleMatchesTarget(rule: IgnoreRule, target: string, targetIsDir: boolean): boolean {
	if (rule.dirOnly && !targetIsDir) return false;
	const basename = target.includes("/") ? target.slice(target.lastIndexOf("/") + 1) : target;
	if (rule.anchored ? rule.regex.test(target) : rule.regex.test(basename) || rule.regex.test(target)) {
		return true;
	}
	// A non-negated rule like ".trash/*" also prunes the directory ".trash" when all children match.
	if (targetIsDir && !rule.negated && !rule.dirOnly && rule.anchored) {
		return rule.regex.test(`${target}/_`);
	}
	return false;
}

export function matchesIgnoreRules(rules: readonly IgnoreRule[], relPath: string, isDir: boolean): boolean {
	// If any ancestor directory is ignored, all descendants inside it are also ignored.
	const parts = relPath.split("/");
	let prefix = "";
	for (let i = 0; i < parts.length - 1; i++) {
		prefix = prefix ? `${prefix}/${parts[i]}` : parts[i];
		let ancestorIgnored = false;
		for (const rule of rules) {
			if (ruleMatchesTarget(rule, prefix, true)) ancestorIgnored = !rule.negated;
		}
		if (ancestorIgnored) return true;
	}
	let ignored = false;
	for (const rule of rules) {
		if (ruleMatchesTarget(rule, relPath, isDir)) ignored = !rule.negated;
	}
	return ignored;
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
	try {
		await walkTree(headOid, "");
	} catch (error) {
		if (isMissingError(error)) return new Map();
		throw error;
	}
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
 * .git/index v2/v3 parsing, compiled ignore rules, parallel directory walking,
 * and VerifiedHashCache. Returns null if the repository uses an unsupported
 * index format or core.autocrlf (caller falls back).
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
	const indexPath = pathInRepo(dir, ".git/index");
	metrics.statCalls += 1;
	metrics.indexStatCalls += 1;
	const indexStat = await adapter.stat(indexPath).catch(() => null);
	if (indexStat && indexStat.type === "file") {
		const rawIndex = new Uint8Array(await adapter.readBinary(indexPath));
		const parsed = parseGitIndexBinary(rawIndex);
		if (!parsed) return null;
		indexMap = parsed;
		indexChecksum = extractIndexChecksum(rawIndex);
	}

	// 3. Read immutable HEAD tree (reconstructed from saved delta on cold startup, or cached in memory).
	const headMap = await readHeadBlobMap(adapter, fs, dir, indexChecksum, indexMap);

	// 4. Load root .git/info/exclude once; per-directory .gitignore files load once per visited folder.
	const baseIgnoreRules: IgnoreRule[] = [];
	try {
		const text = await adapter.read(pathInRepo(dir, ".git/info/exclude"));
		baseIgnoreRules.push(...compileIgnoreRules(text));
	} catch (error) {
		if (!isMissingError(error)) throw error;
	}

	// Build tracked directory set so ignored directories with tracked files are never skipped.
	const tracked = new Set<string>([...headMap.keys(), ...indexMap.keys()]);
	const trackedDirs = new Set<string>(["."]);
	for (const p of tracked) {
		const parts = p.split("/");
		for (let i = 1; i < parts.length; i++) trackedDirs.add(parts.slice(0, i).join("/"));
	}

	// 5. Collect worktree stats in parallel with bounded concurrency (32), using loadedStats as a stat shortcut.
	const worktreeStats = new Map<string, Stat>();
	const nestedGitDirs = new Set<string>();
	const nestedGitChecks = new Map<string, Promise<boolean>>();
	const isNestedGit = (relDir: string): Promise<boolean> => {
		if (relDir === "." || relDir === ".git" || relDir.startsWith(".git/") || trackedDirs.has(relDir)) {
			return Promise.resolve(false);
		}
		let pending = nestedGitChecks.get(relDir);
		if (!pending) {
			pending = limit(async () => {
				metrics.nestedRepositoryChecks += 1;
				if (await adapter.exists(pathInRepo(dir, `${relDir}/.git`))) {
					nestedGitDirs.add(relDir);
					return true;
				}
				return false;
			});
			nestedGitChecks.set(relDir, pending);
		}
		return pending;
	};
	const isInsideNestedGit = (relPath: string): boolean => {
		for (const nested of nestedGitDirs) {
			if (relPath === nested || relPath.startsWith(`${nested}/`)) return true;
		}
		return false;
	};

	const hasLoadedFolders = Boolean(
		loadedStats && [...loadedStats.values()].some((stat) => stat.type === "folder"),
	);

	if (loadedStats && hasLoadedFolders) {
		const prefix = dir === "." ? "" : `${dir}/`;
		const candidateDirs: string[] = [];
		for (const [rawVaultPath, stat] of loadedStats) {
			const vaultPath = rawVaultPath.replace(/^\/+|\/+$/g, "") || ".";
			if (dir !== "." && vaultPath !== dir && !vaultPath.startsWith(prefix)) continue;
			const rel = dir === "." ? vaultPath : vaultPath === dir ? "." : vaultPath.slice(prefix.length);
			if (!rel || rel === "." || rel === ".git" || rel.startsWith(".git/")) continue;
			if (!pathMatchesScope(rel, scopes)) continue;
			if (stat.type === "folder") candidateDirs.push(rel);
			else if (stat.type === "file") worktreeStats.set(rel, stat);
		}
		await Promise.all(
			candidateDirs.map(async (relDir) => {
				if (!trackedDirs.has(relDir) && matchesIgnoreRules(baseIgnoreRules, relDir, true)) return;
				await isNestedGit(relDir);
			}),
		);
		// List root directory once to discover untracked root dotfiles (e.g. .gitignore) omitted by Obsidian's Vault index.
		if (pathMatchesScope(".", scopes)) {
			metrics.directoryLists += 1;
			const rootListed = await limit(() => adapter.list(dir));
			const stripRoot = (full: string): string => {
				const norm = full.replace(/^\.\//, "");
				return dir !== "." && norm.startsWith(`${dir}/`) ? norm.slice(dir.length + 1) : norm;
			};
			await Promise.all(
				rootListed.files.map(async (file) => {
					const rel = stripRoot(file);
					if (rel === ".git" || rel.startsWith(".git/") || worktreeStats.has(rel) || !pathMatchesScope(rel, scopes)) return;
					if (!tracked.has(rel) && matchesIgnoreRules(baseIgnoreRules, rel, false)) return;
					metrics.statCalls += 1;
					try {
						const st = await limit(() => adapter.stat(pathInRepo(dir, rel)));
						if (st && st.type === "file") worktreeStats.set(rel, st);
					} catch (error) {
						if (!isMissingError(error)) throw error;
					}
				}),
			);
		}
		// Check any tracked hidden/dotfiles in subdirectories (starting with "." or containing "/.").
		const trackedHidden = [...tracked].filter(
			(rel) => (rel.startsWith(".") || rel.includes("/.")) && !worktreeStats.has(rel) && pathMatchesScope(rel, scopes),
		);
		await Promise.all(
			trackedHidden.map(async (rel) => {
				metrics.statCalls += 1;
				try {
					const st = await limit(() => adapter.stat(pathInRepo(dir, rel)));
					if (st && st.type === "file") worktreeStats.set(rel, st);
				} catch (error) {
					if (!isMissingError(error)) throw error;
				}
			}),
		);
		for (const rel of [...worktreeStats.keys()]) {
			if (isInsideNestedGit(rel)) worktreeStats.delete(rel);
			else if (!tracked.has(rel) && matchesIgnoreRules(baseIgnoreRules, rel, false)) worktreeStats.delete(rel);
		}
	} else {
		const visitedDirs = new Set<string>();
		const walkDir = async (relDir: string, inheritedRules: readonly IgnoreRule[]): Promise<void> => {
			if (visitedDirs.has(relDir) || !pathMatchesScope(relDir, scopes)) return;
			if (relDir !== "." && !trackedDirs.has(relDir) && matchesIgnoreRules(inheritedRules, relDir, true)) return;
			if (relDir !== "." && await isNestedGit(relDir)) return;
			visitedDirs.add(relDir);
			metrics.directoryLists += 1;
			const listed = await limit(() => adapter.list(relDir === "." ? dir : pathInRepo(dir, relDir)));
			const strip = (full: string): string => {
				const norm = full.replace(/^\.\//, "");
				return dir !== "." && norm.startsWith(`${dir}/`) ? norm.slice(dir.length + 1) : norm;
			};
			let dirRules = inheritedRules;
			const gitignoreRel = relDir === "." ? ".gitignore" : `${relDir}/.gitignore`;
			if (listed.files.some((file) => strip(file) === gitignoreRel)) {
				try {
					const text = await limit(() => adapter.read(pathInRepo(dir, gitignoreRel)));
					const localRules = compileIgnoreRules(text);
					if (localRules.length > 0) dirRules = [...inheritedRules, ...localRules];
				} catch (error) {
					if (!isMissingError(error)) throw error;
				}
			}

			const extraFolders: string[] = [];
			await Promise.all(
				listed.files.map(async (file) => {
					const rel = strip(file);
					if (rel === ".git" || rel.startsWith(".git/") || !pathMatchesScope(rel, scopes)) return;
					const localRel = relDir === "." ? rel : rel.slice(relDir.length + 1);
					if (!tracked.has(rel) && (matchesIgnoreRules(dirRules, rel, false) || (localRel !== rel && matchesIgnoreRules(dirRules, localRel, false)))) return;
					const fullVaultPath = pathInRepo(dir, rel);
					const loaded = loadedStats?.get(fullVaultPath);
					if (loaded && loaded.type === "file") {
						worktreeStats.set(rel, loaded);
						return;
					}
					metrics.statCalls += 1;
					try {
						const st = await limit(() => adapter.stat(fullVaultPath));
						if (!st) return;
						if (st.type === "file") worktreeStats.set(rel, st);
						else if (st.type === "folder") extraFolders.push(rel);
					} catch (error) {
						if (!isMissingError(error)) throw error;
					}
				}),
			);

			const childFolders = [
				...listed.folders.map(strip).filter((rel) => rel !== ".git" && !rel.startsWith(".git/")),
				...extraFolders,
			];
			if (childFolders.length > 0) {
				await Promise.all(childFolders.map((rel) => walkDir(rel, dirRules)));
			}
		};
		await walkDir(".", baseIgnoreRules);
	}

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
					&& indexEntry.mtimeSeconds === Math.floor(before.mtime / 1000)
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
