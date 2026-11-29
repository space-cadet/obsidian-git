import type { DataAdapter, Stat } from "obsidian";

interface DirectoryMetadata {
	files: string[];
	folders: string[];
	stats: ReadonlyMap<string, Stat>;
}

/** Internal Capacitor adapter methods, detected at runtime and never required. */
interface MobileDirectoryAdapter {
	fs?: { readdir?: (path: string) => Promise<unknown> };
	getFullPath?: (path: string) => string;
	queue?: <T>(operation: () => Promise<T>) => Promise<T>;
}

/**
	* Capacitor readdir already returns fresh size/mtime/ctime for every child.
	* Obsidian's public list() drops them. Retain them in the adapter's own queue;
	* other hosts and incompatible adapter versions use the public API.
	*/
export async function readDirectoryMetadata(adapter: DataAdapter, directory: string): Promise<DirectoryMetadata> {
	const mobile = adapter as DataAdapter & MobileDirectoryAdapter;
	if (typeof mobile.fs?.readdir === "function" && typeof mobile.getFullPath === "function" && typeof mobile.queue === "function") {
		try {
			const entries = await mobile.queue(() => mobile.fs!.readdir!(mobile.getFullPath!(directory)));
			if (Array.isArray(entries)) {
				const stats = new Map<string, Stat>();
				const result: DirectoryMetadata = { files: [], folders: [], stats };
				for (const entry of entries) {
					if (!entry || typeof entry.name !== "string" || !entry.name || entry.name === "." || entry.name === ".."
						|| /[/\\\0]/.test(entry.name) || (entry.type !== "file" && entry.type !== "directory")) {
						throw new Error("Unsupported native directory entry.");
					}
					const path = directory === "." || directory === "" ? entry.name : `${directory}/${entry.name}`;
					const type = entry.type === "directory" ? "folder" : "file";
					(type === "folder" ? result.folders : result.files).push(path);
					if ([entry.size, entry.mtime, entry.ctime].every(value => typeof value === "number" && Number.isFinite(value) && value >= 0)) {
						stats.set(path, { type, size: entry.size, mtime: entry.mtime, ctime: entry.ctime });
					}
				}
				return result;
			}
		} catch {
			// Retry through Obsidian's supported implementation. Real access failures
			// still propagate from list(); compatibility failures only cost one retry.
		}
	}
	return { ...await adapter.list(directory), stats: new Map() };
}
