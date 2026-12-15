import { readDiff } from "./GitDiff";
import type { App } from "obsidian";
import {
	commitChanges,
	inspectLocalRepository,
	invalidateRepositorySnapshot,
	readCommitChanges,
	readCommits,
	readRepositorySnapshot,
	stageFile,
	unstageFiles,
	restoreFilesFromIndex,
	type ChangedFile,
} from "./repository";
import {
	pullRepository,
	pushRepository,
	type RemoteCredential,
} from "./remote";

// Matches the Integration Provider API v1 contract implemented by obsidian-ai
// (src/integrations/types.ts). The host validates this shape at runtime, so
// keep the structure plain JSON: no functions classes or private fields.
export const INTEGRATION_PROVIDER_API_VERSION = 1;

const MAX_DEPTH = 50;
const MAX_FILES = 200;

export interface GitSyncPluginLike {
	app: App;
	refreshIntegrationStage?: (paths: string[], repositoryPath?: string) => Promise<void>;
	refreshIntegrationRepository?: (repositoryPath: string, kind: "commit" | "pull" | "push") => Promise<void>;
	repositories?: Array<{ id: string; name: string; root: string }>;
	selectedRepositoryId?: string;
	getRepositoryOperationContext?: (repositoryId?: string) => {
		repositoryId: string;
		settings: GitSyncPluginLike["settings"];
		credential: RemoteCredential | null;
	};
	settings: {
		repositoryPath: string;
		remoteUrl: string;
		branchName: string;
		remoteUsername: string;
		authorName: string;
		authorEmail: string;
	};
	getRemoteCredential?: () => RemoteCredential | null;
}

type ToolOutput = { success: true; content: string } | { error: string };

type CapabilityExecute = (
	args: Record<string, unknown>,
	context: unknown,
) => Promise<ToolOutput>;

interface IntegrationCapability {
	id: string;
	title: string;
	description: string;
	risk: "read" | "write" | "remote-write" | "destructive";
	inputSchema: Record<string, unknown>;
	execute: CapabilityExecute;
}

interface RepositoryAccess {
	adapter: GitSyncPluginLike["app"]["vault"]["adapter"];
	repositoryId: string;
	repositoryPath: string;
	branch: string | null;
	head: string | null;
	settings: GitSyncPluginLike["settings"];
	credential: RemoteCredential | null;
}

function repositoryAccess(plugin: GitSyncPluginLike, repositoryId?: string): Omit<RepositoryAccess, "branch" | "head"> {
	if (plugin.getRepositoryOperationContext) {
		const context = plugin.getRepositoryOperationContext(repositoryId);
		return {
			adapter: plugin.app.vault.adapter,
			repositoryId: context.repositoryId,
			repositoryPath: context.settings.repositoryPath.trim() || ".",
			settings: context.settings,
			credential: context.credential,
		};
	}
	if (repositoryId && repositoryId !== plugin.selectedRepositoryId) {
		throw new Error(`Unknown repository ID "${repositoryId}".`);
	}
	return {
		adapter: plugin.app.vault.adapter,
		repositoryId: plugin.selectedRepositoryId ?? "selected",
		repositoryPath: plugin.settings.repositoryPath.trim() || ".",
		settings: { ...plugin.settings },
		credential: plugin.getRemoteCredential?.() ?? null,
	};
}

async function requireRepository(
	plugin: GitSyncPluginLike,
	repositoryId?: string,
): Promise<RepositoryAccess | { error: string }> {
	const access = repositoryAccess(plugin, repositoryId);
	const { adapter, repositoryPath } = access;
	const state = await inspectLocalRepository(adapter, repositoryPath);
	if (state.kind === "missing") {
		return {
			error: `No Git repository found at "${state.repositoryPath}". Configure the repository path in the Git Sync plugin settings.`,
		};
	}
	return {
		...access,
		branch: "branch" in state ? state.branch : null,
		head: "head" in state ? state.head : null,
	};
}

function formatFileList(files: ChangedFile[]): string {
	return files
		.map((file) => `- ${file.path} (${file.status})${file.staged ? " [staged]" : ""}`)
		.join("\n");
}

function readLimit(value: unknown, fallback: number): number {
	const limit = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
	return Math.max(1, Math.min(limit, MAX_FILES));
}

function authorFromSettings(settings: GitSyncPluginLike["settings"]): {
	name: string;
	email: string;
} {
	return {
		name: settings.authorName.trim() || "Obsidian",
		email: settings.authorEmail.trim() || "obsidian@localhost",
	};
}

function remoteUrlFromSettings(settings: GitSyncPluginLike["settings"]): string {
	return settings.remoteUrl.trim();
}

function readDepth(value: unknown): number {
	const depth = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : 10;
	return Math.max(1, Math.min(depth, MAX_DEPTH));
}

export function createIntegrationProvider(plugin: GitSyncPluginLike): {
	id: string;
	displayName: string;
	apiVersion: number;
	capabilities: Array<{
		id: string;
		title: string;
		description: string;
		risk: "read" | "write" | "remote-write" | "destructive";
		inputSchema: Record<string, unknown>;
		execute: CapabilityExecute;
	}>;
} {
	const guard = async (
		args: Record<string, unknown>,
		run: (repo: RepositoryAccess) => Promise<ToolOutput>,
	): Promise<ToolOutput> => {
		try {
			if (args.repositoryId !== undefined && (typeof args.repositoryId !== "string" || !args.repositoryId.trim())) {
				return { error: "repositoryId must be a non-empty repository ID." };
			}
			const repo = await requireRepository(plugin, typeof args.repositoryId === "string" ? args.repositoryId.trim() : undefined);
			if ("error" in repo) return repo;
			return await run(repo);
		} catch (error) {
			return {
				error: error instanceof Error ? error.message : String(error),
			};
		}
	};

	const capabilities: IntegrationCapability[] = [
        ...(["diff", "diff_stat"] as const).map((kind): IntegrationCapability => ({
            id: `git.${kind}`, title: kind === "diff" ? "Read file diffs" : "Diff line counts",
            description: "Compare tracked index and working files (mode=unstaged), HEAD and index (mode=staged), or two refs (mode=range). For reviewing a pending commit use staged. Untracked files are excluded, matching Git diff. Prefer a repository-relative file or folder path in large vaults. Never read private plugin configuration: use git.repositories to discover repository IDs. Binary files are identified. Output is bounded; retry with a narrower path if a limit is reached. Counts describe the displayed contiguous replacement hunk.",
            risk: "read",
            inputSchema: { type: "object", properties: {
                mode: { type: "string", enum: ["unstaged", "staged", "range"], default: "unstaged", description: "Use staged to review the next commit; unstaged compares tracked working files to the index." },
                from: { type: "string" }, to: { type: "string" }, path: { type: "string" },
                maxChars: { type: "number", minimum: 1000, maximum: 50000, default: 20000, description: "Maximum response characters. Longer output is explicitly marked partial; use a narrower path to review the remainder." },
            }, additionalProperties: false },
            execute: async (args) => guard(args, async (repo) => {
                if (args.mode !== undefined && ["unstaged", "staged", "range"].indexOf(String(args.mode)) === -1) return { error: "Invalid diff mode." };
                const files = await readDiff(repo.adapter, repo.repositoryPath, {
                    mode: args.mode as "unstaged" | "staged" | "range" | undefined,
                    from: typeof args.from === "string" ? args.from : undefined,
                    to: typeof args.to === "string" ? args.to : undefined,
                    path: typeof args.path === "string" ? args.path : undefined,
                });
                const content = kind === "diff" ? files.map(file => file.patch).join("\n")
                    : files.map(file => `${file.path}: ${file.binary ? "binary" : `+${file.added} -${file.removed}`}`).join("\n");
                const maxChars = typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
                    ? Math.max(1000, Math.min(50000, Math.floor(args.maxChars))) : 20000;
                if (content.length > maxChars) {
                    const cut = content.lastIndexOf("\n", maxChars);
                    return { success: true, content: content.slice(0, cut > 0 ? cut : maxChars) + "\n\n[PARTIAL DIFF: response limit reached. This is not the complete patch. Use git.diff_stat to choose a file or folder, then call git.diff with path to review the remaining changes.]" };
                }
                return { success: true, content: content || "No differences." };
            }),
        })),

		...(["unstage", "restore"] as const).map((operation): IntegrationCapability => ({
			id: `git.${operation}`,
			title: operation === "unstage" ? "Unstage files" : "Restore files from index",
			description: operation === "unstage"
				? "Unstage explicit repository-relative files, preserving working copies."
				: "Discard unstaged edits in explicit repository-relative files by restoring the index version. Requires confirmed=true after the user approves these paths. Preserves staged changes.",
			risk: operation === "restore" ? "destructive" : "write",
			inputSchema: {
				type: "object",
				properties: {
					paths: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_FILES },
					...(operation === "restore" ? { confirmed: { type: "boolean", description: "True only after user approval to discard unstaged edits in these files." } } : {}),
				},
				required: operation === "restore" ? ["paths", "confirmed"] : ["paths"],
				additionalProperties: false,
			},
			execute: async (args) => guard(args, async (repo) => {
				if (!Array.isArray(args.paths) || args.paths.length === 0 || args.paths.length > MAX_FILES || args.paths.some(path => typeof path !== "string" || !path.trim())) {
					return { error: `paths must contain 1–${MAX_FILES} explicit repository-relative files.` };
				}
				if (operation === "restore" && args.confirmed !== true) return { error: "User confirmation is required before discarding unstaged edits." };
				const paths = [...new Set((args.paths as string[]).map(path => path.trim()))];
				await (operation === "unstage" ? unstageFiles : restoreFilesFromIndex)(repo.adapter, repo.repositoryPath, paths);
				await plugin.refreshIntegrationStage?.(paths, repo.repositoryPath);
				return { success: true, content: `${operation === "unstage" ? "Unstaged" : "Restored from index"}:\n${paths.join("\n")}` };
			}),
		})),

			{
				id: "git.status",
				title: "Repository status",
				description:
					"Show the configured Git repository's branch, HEAD commit, and a summary of working-tree changes (counts plus the changed paths, up to 100). Read-only. Uses a short-lived (2-minute) snapshot of the working tree, so results may be momentarily stale after staging or committing elsewhere. Prefer this over git.changed_files unless you need to filter by status or list more than 100 paths.",
				risk: "read",
				inputSchema: {
					type: "object",
					properties: {},
					additionalProperties: false,
				},
				execute: async (args) =>
					guard(args, async (repo) => {
						const snapshot = await readRepositorySnapshot(
							repo.adapter,
							repo.repositoryPath,
						);
						const files = snapshot.changes;
						const { staged, unstaged, conflicts } = snapshot.counts;
						const byStatus = new Map<string, number>();
						for (const file of files) {
							byStatus.set(file.status, (byStatus.get(file.status) ?? 0) + 1);
						}
						const lines = [
							`Repository: ${repo.repositoryPath}`,
							`Branch: ${repo.branch ?? "(detached HEAD)"}`,
							`HEAD: ${repo.head ?? "(unknown)"}`,
							`Changes: ${files.length} total (${staged} staged, ${unstaged} unstaged)`,
						];
						if (conflicts > 0) lines.push(`Conflicts: ${conflicts}`);
						for (const [status, count] of byStatus) lines.push(`  ${status}: ${count}`);
						if (files.length > 0) {
							lines.push("", formatFileList(files.slice(0, MAX_FILES)));
							if (files.length > MAX_FILES) {
								lines.push(`... ${files.length - MAX_FILES} more (use git.changed_files)`);
							}
						}
						return { success: true, content: lines.join("\n") };
					}),
			},
			{
				id: "git.changed_files",
				title: "List changed files",
				description:
					"List files that differ between the working tree, index, and HEAD. Optionally filter by status (e.g. Modified, Added, Deleted, Untracked) and limit the number of results. Read-only. Shares a short-lived (2-minute) snapshot with git.status — if you just called git.status, its changed-paths list already came from this snapshot.",
				risk: "read",
				inputSchema: {
					type: "object",
					properties: {
						status: {
							type: "string",
							description:
								"Only return files with this status label (e.g. Modified, Added, Deleted, Untracked).",
						},
						limit: {
							type: "number",
							description: `Maximum number of files to return (default 100, max ${MAX_FILES}).`,
						},
					},
					additionalProperties: false,
				},
				execute: async (args) =>
					guard(args, async (repo) => {
						const snapshot = await readRepositorySnapshot(
							repo.adapter,
							repo.repositoryPath,
						);
						const files = snapshot.changes;
						const statusFilter =
							typeof args.status === "string" && args.status.trim()
								? args.status.trim().toLowerCase()
								: null;
						const filtered = statusFilter
							? files.filter((file) => file.status.toLowerCase() === statusFilter)
							: files;
						const limit = readLimit(args.limit, 100);
						const shown = filtered.slice(0, limit);
						const lines =
							shown.length > 0
								? formatFileList(shown)
								: "No matching changed files.";
						return {
							success: true,
							content:
								filtered.length > limit
									? `${lines}\n... ${filtered.length - limit} more`
									: lines,
						};
					}),
			},
			{
				id: "git.log",
				title: "Commit history",
				description:
					"List recent commits on the current branch, newest first: short hash, message, author, and date. Optionally pass depth (default 10, max 50). Read-only.",
				risk: "read",
				inputSchema: {
					type: "object",
					properties: {
						depth: {
							type: "number",
							description: `Number of commits to return (default 10, max ${MAX_DEPTH}).`,
						},
					},
					additionalProperties: false,
				},
				execute: async (args) =>
					guard(args, async (repo) => {
						const history = await readCommits(
							repo.adapter,
							repo.repositoryPath,
							readDepth(args.depth),
						);
						if (history.commits.length === 0) {
							return { success: true, content: "No commits yet." };
						}
						const lines = history.commits.map((commit) => {
							const date = new Date(commit.author.timestamp * 1000)
								.toISOString()
								.slice(0, 10);
							const firstLine = commit.message.split(/\r?\n/, 1)[0];
							return `- ${commit.oid.slice(0, 8)} ${firstLine} (${commit.author.name}, ${date})`;
						});
						if (history.hasMore) lines.push("... older commits available");
						return { success: true, content: lines.join("\n") };
					}),
			},
			{
				id: "git.commit_changes",
				title: "Files changed in a commit",
				description:
					"List the files added, modified, or deleted in a specific commit given its full or short hash. Read-only.",
				risk: "read",
				inputSchema: {
					type: "object",
					properties: {
						oid: {
							type: "string",
							description: "Commit hash (full or unambiguous short form).",
						},
					},
					required: ["oid"],
					additionalProperties: false,
				},
				execute: async (args) =>
					guard(args, async (repo) => {
						const oid = typeof args.oid === "string" ? args.oid.trim() : "";
						if (!oid) return { error: "Missing required argument: oid." };
						const changes = await readCommitChanges(repo.adapter, repo.repositoryPath, oid);
						if (changes.length === 0) {
							return { success: true, content: "No file changes in this commit." };
						}
						return {
							success: true,
							content: changes
								.map((change) => `- ${change.status}: ${change.path}`)
								.join("\n"),
						};
					}),
			},
			{
				id: "git.stage",
				title: "Stage paths",
				description:
				"Stage explicit vault-relative paths for the next commit. Paths that exist are added or updated in the index; paths that no longer exist are staged as deletions. Nothing outside the given paths is touched. Write operation — prefer checking git.status or git.changed_files first.",
			risk: "write",
			inputSchema: {
				type: "object",
				properties: {
					paths: {
						type: "array",
						items: { type: "string" },
						description: `Vault-relative file paths to stage (at least 1, at most ${MAX_FILES} per call).`,
					},
				},
				required: ["paths"],
				additionalProperties: false,
			},
		execute: async (args) =>
			guard(args, async (repo) => {
					const paths = Array.isArray(args.paths)
						? args.paths
								.filter(
									(path): path is string =>
										typeof path === "string" && path.trim().length > 0,
								)
								.map((path) => path.trim())
						: [];
					if (paths.length === 0) {
						return {
							error:
								"Missing required argument: paths (a non-empty array of vault-relative paths).",
						};
					}
					if (paths.length > MAX_FILES) {
						return {
							error: `Too many paths (${paths.length}); stage at most ${MAX_FILES} per call.`,
						};
					}
						await stageFile(repo.adapter, repo.repositoryPath, paths);
						await plugin.refreshIntegrationStage?.(paths, repo.repositoryPath);
					return {
						success: true,
						content: `Staged ${paths.length} path(s):\n${paths
							.map((path) => `- ${path}`)
							.join("\n")}`,
					};
				}),
			},
			{
				id: "git.commit",
				title: "Commit staged changes",
				description:
				"Commit whatever is currently staged with the given message, using the author configured in the Git Sync plugin settings. Stage first with git.stage unless files were staged elsewhere. Returns the new commit hash. Write operation.",
			risk: "write",
			inputSchema: {
				type: "object",
				properties: {
					message: {
						type: "string",
						description: "Commit message (required, non-empty).",
					},
				},
				required: ["message"],
				additionalProperties: false,
			},
			execute: async (args) =>
				guard(args, async (repo) => {
					const message =
						typeof args.message === "string" ? args.message.trim() : "";
					if (!message) {
						return { error: "Missing required argument: message." };
					}
					const oid = await commitChanges(
						repo.adapter,
						repo.repositoryPath,
						message,
						authorFromSettings(repo.settings),
					);
					if (!oid) {
						return { error: "Nothing staged to commit." };
					}
					await plugin.refreshIntegrationRepository?.(repo.repositoryPath, "commit");
					const firstLine = message.split(/\r?\n/, 1)[0];
					return {
						success: true,
						content: `Committed ${oid.slice(0, 8)}: ${firstLine}`,
					};
				}),
			},
			{
				id: "git.pull",
				title: "Pull from remote",
				description:
				"Fetch and merge the configured remote branch into the current branch, using the credentials saved in the Git Sync plugin settings. Remote write operation — merges into your working branch.",
			risk: "remote-write",
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			execute: async (args) =>
				guard(args, async (repo) => {
					const remoteUrl = remoteUrlFromSettings(repo.settings);
					if (!remoteUrl) {
						return {
							error:
								"No remote URL configured. Set it in the Git Sync plugin settings.",
						};
					}
					const result = await pullRepository({
						adapter: repo.adapter,
						repositoryPath: repo.repositoryPath,
						remoteUrl,
						branchName:
							repo.settings.branchName.trim() || repo.branch || "main",
						credential: repo.credential,
						author: authorFromSettings(repo.settings),
					});
					invalidateRepositorySnapshot(repo.repositoryPath);
					await plugin.refreshIntegrationRepository?.(repo.repositoryPath, "pull");
					return {
						success: true,
						content: [result.summary, ...result.details]
							.filter(Boolean)
							.join("\n"),
					};
				}),
			},
			{
				id: "git.push",
				title: "Push to remote",
				description:
				"Push the current branch to the configured remote, using the credentials saved in the Git Sync plugin settings. Remote write operation.",
			risk: "remote-write",
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			execute: async (args) =>
				guard(args, async (repo) => {
					const remoteUrl = remoteUrlFromSettings(repo.settings);
					if (!remoteUrl) {
						return {
							error:
								"No remote URL configured. Set it in the Git Sync plugin settings.",
						};
					}
					const result = await pushRepository({
						adapter: repo.adapter,
						repositoryPath: repo.repositoryPath,
						remoteUrl,
						branchName:
							repo.settings.branchName.trim() || repo.branch || "main",
						credential: repo.credential,
						author: authorFromSettings(repo.settings),
					});
					invalidateRepositorySnapshot(repo.repositoryPath);
					await plugin.refreshIntegrationRepository?.(repo.repositoryPath, "push");
					return {
						success: true,
						content: [result.summary, ...result.details]
							.filter(Boolean)
							.join("\n"),
					};
				}),
			},
		];
	return {
		id: "obsidian-git",
		displayName: "Git Sync",
		apiVersion: INTEGRATION_PROVIDER_API_VERSION,
		capabilities: [
			{
				id: "git.repositories",
				title: "List repositories",
				description: "List registered vault repositories and identify the selected repository. Read-only.",
				risk: "read" as const,
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
				execute: async () => ({
					success: true as const,
					content: JSON.stringify({
						selectedRepositoryId: plugin.selectedRepositoryId ?? null,
						repositories: plugin.repositories?.map(({ id, name, root }) => ({ id, name, root })) ?? [{
							id: plugin.selectedRepositoryId ?? "selected",
							name: plugin.settings.repositoryPath || "Vault root",
							root: plugin.settings.repositoryPath || ".",
						}],
					}, null, 2),
				}),
			},
			...capabilities.map((capability) => {
				const properties = capability.inputSchema.properties && typeof capability.inputSchema.properties === "object"
					? capability.inputSchema.properties as Record<string, unknown>
					: {};
				return {
					...capability,
					description: `${capability.description} Optional repositoryId targets a registered repository; omitted uses the repository selected when this call starts.`,
					inputSchema: {
						...capability.inputSchema,
						properties: {
							repositoryId: { type: "string", description: "Registered repository ID. Omit to use the selected repository captured at call start." },
							...properties,
						},
					},
				};
			}),
		],
	};
}
