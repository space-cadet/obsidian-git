import type { DataAdapter } from 'obsidian';
import type { CommitHistory, CommitFileChange, LocalCommit } from './repository';
import { normalizeRepositoryRoot } from './repositoryPaths';

const MAX_BYTES = 1_000_000;
const stores = new WeakMap<DataAdapter, HistoryStore>();
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const oid = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
function validCommit(value: LocalCommit): boolean {
 return !!value && oid(value.oid) && typeof value.message === 'string' &&
  [value.author, value.committer].every(person => !!person && typeof person.name === 'string' && typeof person.email === 'string' && Number.isFinite(person.timestamp));
}
function validHistory(value: CommitHistory): boolean {
 return !!value && typeof value.hasMore === 'boolean' && Array.isArray(value.commits) && value.commits.length <= 500 && value.commits.every(validCommit);
}
function validFiles(value: CommitFileChange[]): boolean {
 return Array.isArray(value) && value.length <= 1000 && value.every(file => !!file && typeof file.path === 'string' && ['Added','Modified','Deleted'].indexOf(file.status) !== -1);
}
interface SavedHistory {
 version: 1;
 histories: Array<[string, CommitHistory]>;
 refs: Array<[string, string]>;
 details: Array<[string, CommitFileChange[]]>;
}
class HistoryStore {
 histories = new Map<string, CommitHistory>();
 refs = new Map<string, string>();
 details = new Map<string, CommitFileChange[]>();
 constructor(private readonly save?: (value: unknown) => void) {}
 persist(): void {
  while(this.histories.size > 12) this.histories.delete(this.histories.keys().next().value!);
  while(this.details.size > 100) this.details.delete(this.details.keys().next().value!);
  for(const [ref, key] of this.refs) if(!this.histories.has(key)) this.refs.delete(ref);
  const snapshot = (): SavedHistory => ({version:1,histories:[...this.histories],refs:[...this.refs],details:[...this.details]});
  // localStorage uses UTF-16; budget conservatively at two bytes per character.
  while(JSON.stringify(snapshot()).length * 2 > MAX_BYTES) {
   if(this.details.size) this.details.delete(this.details.keys().next().value!);
   else if(this.histories.size) this.histories.delete(this.histories.keys().next().value!);
   else break;
   for(const [ref,key] of this.refs) if(!this.histories.has(key)) this.refs.delete(ref);
  }
  try { this.save?.(snapshot()); } catch { /* Cache storage must never prevent history reads. */ }
 }
}
function store(adapter: DataAdapter): HistoryStore {
 let value=stores.get(adapter);if(!value){value=new HistoryStore();stores.set(adapter,value);}return value;
}
export function configureCommitHistoryCache(adapter: DataAdapter, saved: unknown, save: (value: unknown) => void): void {
 const value=new HistoryStore(save);stores.set(adapter,value);
 if(!saved || typeof saved!=='object')return;
 try {
  if(JSON.stringify(saved).length*2>MAX_BYTES)return;
  const data=saved as Partial<SavedHistory>;
  if(data.version!==1)return;
  for(const item of (Array.isArray(data.histories)?data.histories:[]).slice(-12)) {
   if(Array.isArray(item)&&typeof item[0]==='string'&&validHistory(item[1])) value.histories.set(item[0],clone(item[1]));
  }
  for(const item of (Array.isArray(data.refs)?data.refs:[]).slice(-24)) {
   if(Array.isArray(item)&&typeof item[0]==='string'&&typeof item[1]==='string'&&value.histories.has(item[1]))value.refs.set(item[0],item[1]);
  }
  for(const item of (Array.isArray(data.details)?data.details:[]).slice(-100)) {
   if(Array.isArray(item)&&typeof item[0]==='string'&&validFiles(item[1]))value.details.set(item[0],clone(item[1]));
  }
 }catch { /* Discard malformed cache data. */ }
}
function refKey(root:string,ref:string,depth:number):string{return JSON.stringify([normalizeRepositoryRoot(root),ref,depth]);}
export function cachedCommitHistory(adapter:DataAdapter,key:string):CommitHistory|undefined {
 const history=store(adapter).histories.get(key);return history?clone(history):undefined;
}
/** A preview is deliberately separate from a ref-validated immutable cache hit. */
export function cachedHistoryPreview(adapter:DataAdapter,root:string,ref:string,depth:number):CommitHistory|undefined {
 const key=store(adapter).refs.get(refKey(root,ref,depth));return key?cachedCommitHistory(adapter,key):undefined;
}
export function cacheCommitHistory(adapter:DataAdapter,key:string,root:string,ref:string,depth:number,history:CommitHistory):void {
 if(!validHistory(history))return;
 const value=store(adapter), reference=refKey(root,ref,depth);
 if(value.histories.has(key) && value.refs.get(reference)===key)return;
 value.histories.delete(key);value.histories.set(key,clone(history));
 value.refs.set(reference,key);value.persist();
}
export function cachedCommitDetails(adapter:DataAdapter,root:string,hash:string):CommitFileChange[]|undefined {
 const files=store(adapter).details.get(JSON.stringify([normalizeRepositoryRoot(root),hash]));return files?clone(files):undefined;
}
export function cacheCommitDetails(adapter:DataAdapter,root:string,hash:string,files:CommitFileChange[]):void {
 if(!oid(hash)||!validFiles(files))return;
 const value=store(adapter),key=JSON.stringify([normalizeRepositoryRoot(root),hash]);
 value.details.delete(key);value.details.set(key,clone(files));value.persist();
}
export function clearRepositoryHistoryCache(adapter:DataAdapter,root:string):void {
 const value=store(adapter),normalized=normalizeRepositoryRoot(root),prefix=`[${JSON.stringify(normalized)},`;
 for(const [ref,key] of value.refs) if(ref.startsWith(prefix)){value.refs.delete(ref);value.histories.delete(key);}
 for(const key of value.details.keys()) if(key.startsWith(prefix)) value.details.delete(key);
 value.persist();
}
