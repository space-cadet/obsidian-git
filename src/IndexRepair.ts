import type { DataAdapter } from "obsidian";
import * as git from "isomorphic-git";
import { ObsidianGitFs, invalidateRepositorySnapshot, readChanges } from "./repository";
import { repositoryMutationCoordinator } from "./RepositoryMutationCoordinator";
import { normalizeRepositoryRoot } from "./repositoryPaths";

/**
 * Recovery for a missing, empty or unreadable `.git/index`. The index is
 * rebuilt from HEAD, so staged-but-uncommitted selections are lost; working
 * files are never modified. The previous index is always copied aside first
 * and can be restored.
 */

export type IndexState = "healthy" | "missing" | "empty" | "invalid";

export interface IndexHealth {
	state: IndexState;
	size: number | null;
	reason?: string;
}

export interface IndexBackup {
	filename: string;
	size: number;
	validFormat: boolean;
}

export interface IndexRepairResult {
	backupFilename: string | null;
	trackedFiles: number;
}

const BACKUP_PATTERN = /^index\.obsidian-git-backup-(\d+)$/;

function gitPath(root: string, name: string): string {
	const base = root === "." ? ".git" : `${root}/.git`;
	return name ? `${base}/${name}` : base;
}

function isMissing(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = "code" in error ? String(error.code) : "";
	const message = "message" in error ? String(error.message) : "";
	return code === "ENOENT" || /ENOENT|no such file|not found/i.test(message);
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export async function checkIndexHealth(adapter: DataAdapter, repositoryPath: string): Promise<IndexHealth> {
	const root = normalizeRepositoryRoot(repositoryPath);
	let size: number | null;
	try {
		const stat = await adapter.stat(gitPath(root, "index"));
		if (!stat || stat.type !== "file") return await missingIndexHealth(adapter, root);
		size = Number.isFinite(stat.size) ? stat.size : null;
	} catch (error) {
		if (isMissing(error)) return await missingIndexHealth(adapter, root);
		throw error;
	}
	if (size === 0) return { state: "empty", size, reason: "The Git index file is empty." };
	try {
		await git.listFiles({ fs: new ObsidianGitFs(adapter, root), dir: root });
		return { state: "healthy", size };
	} catch (error) {
		return { state: "invalid", size, reason: describe(error) };
	}
}

/** A repository with no commits legitimately has no index file yet. */
async function missingIndexHealth(adapter: DataAdapter, root: string): Promise<IndexHealth> {
	try {
		await git.resolveRef({ fs: new ObsidianGitFs(adapter, root), dir: root, ref: "HEAD" });
	} catch (error) {
		const code = error && typeof error === "object" && "code" in error ? error.code : "";
		if (code === "NotFoundError" || code === "NoCommitError") return { state: "healthy", size: null };
		throw error;
	}
	return { state: "missing", size: null, reason: "The Git index file is missing." };
}

/** Newest repair backup, or null. Validates only the file signature. */
export async function findLatestIndexBackup(adapter: DataAdapter, repositoryPath: string): Promise<IndexBackup | null> {
	const root = normalizeRepositoryRoot(repositoryPath);
	let files: string[];
	try {
		files = (await adapter.list(gitPath(root, ""))).files;
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
	const newest = files
		.map((path) => path.split("/").pop() ?? path)
		.map((name) => ({ name, stamp: Number(BACKUP_PATTERN.exec(name)?.[1] ?? NaN) }))
		.filter((entry) => Number.isFinite(entry.stamp))
		.sort((left, right) => right.stamp - left.stamp)[0];
	if (!newest) return null;
	const bytes = new Uint8Array(await adapter.readBinary(gitPath(root, newest.name)));
	return { filename: newest.name, size: bytes.byteLength, validFormat: hasIndexSignature(bytes) };
}

function hasIndexSignature(bytes: Uint8Array): boolean {
	return bytes.byteLength >= 32 && String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) === "DIRC";
}

async function assertNoIndexLock(adapter: DataAdapter, root: string): Promise<void> {
	if (await adapter.exists(gitPath(root, "index.lock"))) {
		throw new Error("A Git index.lock file exists. Another Git operation may still be running; try again once it finishes.");
	}
}

async function readIndexBytes(adapter: DataAdapter, root: string): Promise<Uint8Array | null> {
	try {
		return new Uint8Array(await adapter.readBinary(gitPath(root, "index")));
	} catch (error) {
		if (isMissing(error)) return null;
		throw error;
	}
}

async function removeIndex(adapter: DataAdapter, root: string): Promise<void> {
	try {
		await adapter.remove(gitPath(root, "index"));
	} catch (error) {
		if (!isMissing(error)) throw error;
	}
}

async function writeIndexBytes(adapter: DataAdapter, root: string, bytes: Uint8Array): Promise<void> {
	await adapter.writeBinary(gitPath(root, "index"), bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
}

/**
 * Replaces an unhealthy index with one that matches HEAD. Files that differ
 * from HEAD in the working tree appear as unstaged changes. A healthy index is
 * never replaced.
 */
export async function rebuildIndexFromHead(adapter: DataAdapter, repositoryPath: string): Promise<IndexRepairResult> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const root = normalizeRepositoryRoot(repositoryPath);
		const health = await checkIndexHealth(adapter, repositoryPath);
		if (health.state === "healthy") throw new Error("The Git index is healthy; no repair is needed.");
		await assertNoIndexLock(adapter, root);

		const fs = new ObsidianGitFs(adapter, root);
		let headFiles: string[] = [];
		try {
			headFiles = await git.listFiles({ fs, dir: root, ref: "HEAD" });
		} catch (error) {
			const code = error && typeof error === "object" && "code" in error ? error.code : "";
			if (code !== "NotFoundError" && code !== "NoCommitError") throw error;
		}

		const original = await readIndexBytes(adapter, root);
		let backupFilename: string | null = null;
		invalidateRepositorySnapshot(root);
		try {
			if (original && original.byteLength > 0) {
				backupFilename = `index.obsidian-git-backup-${Date.now()}`;
				await adapter.writeBinary(
					gitPath(root, backupFilename),
					original.buffer.slice(original.byteOffset, original.byteOffset + original.byteLength) as ArrayBuffer,
				);
			}
			await removeIndex(adapter, root);

			// Stage the files that exist so the new index carries real stat data,
			// then reset every path whose content differs from HEAD (and every
			// path that is gone) back to the HEAD version, so nothing is staged
			// that the user did not stage before.
			const present: string[] = [];
			const gone: string[] = [];
			// Checked in bounded batches so a large repository cannot flood the mobile file bridge.
			for (let start = 0; start < headFiles.length; start += 64) {
				const batch = headFiles.slice(start, start + 64);
				const found = await Promise.all(batch.map((path) => adapter.exists(root === "." ? path : `${root}/${path}`)));
				batch.forEach((path, index) => (found[index] ? present : gone).push(path));
			}
			if (present.length > 0) await git.add({ fs, dir: root, filepath: present, force: true });
			const differing = present.length > 0
				? (await readChanges(adapter, root, undefined, undefined, { forceVerify: true }))
					.filter((change) => change.staged)
					.map((change) => change.path)
				: [];
			const cache = {};
			for (const path of [...differing, ...gone]) {
				await git.resetIndex({ fs, dir: root, filepath: path, ref: "HEAD", cache });
			}
			await git.listFiles({ fs, dir: root });
		} catch (error) {
			// Put things back exactly as they were before the attempt.
			await removeIndex(adapter, root);
			if (original && original.byteLength > 0) await writeIndexBytes(adapter, root, original);
			throw new Error(`Index repair failed and the previous index was put back: ${describe(error)}`);
		} finally {
			invalidateRepositorySnapshot(root);
		}
		return { backupFilename, trackedFiles: headFiles.length };
	});
}

/**
 * Restores the newest repair backup. The index being replaced is copied aside
 * first, and the replacement is verified readable or rolled back.
 */
export async function restoreLatestIndexBackup(adapter: DataAdapter, repositoryPath: string): Promise<string> {
	return repositoryMutationCoordinator.run(repositoryPath, async () => {
		const root = normalizeRepositoryRoot(repositoryPath);
		const backup = await findLatestIndexBackup(adapter, repositoryPath);
		if (!backup) throw new Error("No Git index repair backup was found.");
		if (!backup.validFormat) throw new Error(`The newest index backup is not a valid Git index: ${backup.filename}.`);
		await assertNoIndexLock(adapter, root);

		const backupBytes = new Uint8Array(await adapter.readBinary(gitPath(root, backup.filename)));
		const current = await readIndexBytes(adapter, root);
		invalidateRepositorySnapshot(root);
		try {
			if (current && current.byteLength > 0) {
				await adapter.writeBinary(
					gitPath(root, `index.obsidian-git-pre-restore-${Date.now()}`),
					current.buffer.slice(current.byteOffset, current.byteOffset + current.byteLength) as ArrayBuffer,
				);
			}
			await writeIndexBytes(adapter, root, backupBytes);
			await git.listFiles({ fs: new ObsidianGitFs(adapter, root), dir: root });
		} catch (error) {
			await removeIndex(adapter, root);
			if (current && current.byteLength > 0) await writeIndexBytes(adapter, root, current);
			throw new Error(`Restoring ${backup.filename} failed and the previous index was put back: ${describe(error)}`);
		} finally {
			invalidateRepositorySnapshot(root);
		}
		return backup.filename;
	});
}
