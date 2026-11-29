import type { DataAdapter } from 'obsidian';
import * as git from 'isomorphic-git';
import { ObsidianGitFs } from './repository';
import { normalizeRepositoryFilePath, normalizeRepositoryRoot } from './repositoryPaths';

export interface DiffOptions { mode?: 'unstaged' | 'staged' | 'range'; from?: string; to?: string; path?: string }
export interface FileDiff { path: string; added: number; removed: number; binary: boolean; patch: string }

// One contiguous hunk keeps memory linear even for long manuscripts. Unchanged
// prefixes and suffixes are trimmed; separated edits may share a hunk.
export function unifiedDiff(path: string, before: string, after: string): FileDiff {
 const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
 const a = lines(before), b = lines(after);
 let start = 0, endA = a.length, endB = b.length;
 while (start < endA && start < endB && a[start] === b[start]) start++;
 while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
 if (start === endA && start === endB) return { path, added: 0, removed: 0, binary: false, patch: '' };
 const lo = Math.max(0, start - 3), hiA = Math.min(a.length, endA + 3), hiB = Math.min(b.length, endB + 3);
 const emit = (prefix: string, line: string) => prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
 let patch = `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -${hiA === lo ? lo : lo + 1},${hiA - lo} +${hiB === lo ? lo : lo + 1},${hiB - lo} @@\n`;
 for (let i = lo; i < start; i++) patch += emit(' ', a[i]);
 for (let i = start; i < endA; i++) patch += emit('-', a[i]);
 for (let i = start; i < endB; i++) patch += emit('+', b[i]);
 for (let i = endA; i < hiA; i++) patch += emit(' ', a[i]);
 return { path, added: endB - start, removed: endA - start, binary: false, patch };
}

export async function readDiff(adapter: DataAdapter, root: string, options: DiffOptions = {}): Promise<FileDiff[]> {
 const dir = normalizeRepositoryRoot(root), fs = new ObsidianGitFs(adapter, dir);
 const filter = options.path ? normalizeRepositoryFilePath(options.path) : undefined;
 if (filter === '.git' || filter?.startsWith('.git/')) throw new Error('Git metadata cannot be read as a note.');
 const mode = options.mode ?? 'unstaged';
 if (mode === 'range' && (!options.from || !options.to)) throw new Error('Range diff requires from and to refs.');
 const trees = mode === 'range' ? [git.TREE({ ref: options.from! }), git.TREE({ ref: options.to! })]
 : mode === 'staged' ? [git.TREE({ ref: 'HEAD' }), git.STAGE()] : [git.STAGE(), git.WORKDIR()];
 // Like Git diff, compare tracked files only. Walking untracked folders can
 // otherwise hash every attachment and plugin bundle in a large mobile vault.
 const tracked = mode === 'unstaged' ? await git.listFiles({ fs, dir }) : null;
 const relevant = tracked ? new Set<string>(['.']) : null;
 for (const path of tracked ?? []) {
  relevant!.add(path);
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) relevant!.add(parts.slice(0, i).join('/'));
 }
 const startedAt = Date.now();
 const result: FileDiff[] = [];
 let bytes = 0;
 await git.walk({ fs, dir, trees, map: async (path, entries) => {
  if (Date.now() - startedAt > 30000) throw new Error('Diff scan exceeded 30 seconds. Retry with a file or folder path filter.');
  if (path === '.') return;
  if (relevant && !relevant.has(path)) return null;
  if (filter && path !== filter && !path.startsWith(filter + '/') && !filter.startsWith(path + '/')) return null;
  const [left, right] = entries;
  const lt = await left?.type(), rt = await right?.type();
  if (lt === 'tree' || rt === 'tree') return;
  if (lt === 'commit' || rt === 'commit') throw new Error(`Submodule diff is unsupported: ${path}`);
  const oldOid = await left?.oid(), newOid = await right?.oid();
  if (oldOid === newOid) return;
  if (result.length >= 200) throw new Error('Diff exceeds 200 changed files. Retry with a file or folder path filter; for staged changes use mode=staged.');
  const content = async (entry: typeof left, oid: string | undefined) => {
   if (!entry || !oid) return new Uint8Array(0);
   const data = await entry.content() ?? (await git.readBlob({ fs, dir, oid })).blob;
   bytes += data.byteLength;
   if (bytes > 4 * 1024 * 1024) throw new Error('Diff exceeds 4 MiB. Use a narrower path filter.');
   return data;
  };
  const a = await content(left, oldOid), b = await content(right, newOid);
  if (a.some(value => value === 0) || b.some(value => value === 0)) result.push({ path, added: 0, removed: 0, binary: true, patch: `Binary files differ: ${path}\n` });
  else result.push(unifiedDiff(path, new TextDecoder().decode(a), new TextDecoder().decode(b)));
  return undefined;
 }});
 return result.sort((a,b) => a.path.localeCompare(b.path));
}
