import { DEFAULT_DETECTION } from './sync/config';
import type { RemoteDetectionSettings } from './sync/config';
export type Mode = 'both' | 'upload' | 'download' | 'ignore';
export type FileSyncStatus = 'synced' | 'syncing' | 'unsynced' | 'conflict' | 'excluded';
export interface Rule { name: string; kind: 'extensions' | 'regex'; pattern: string; mode: Mode; embeddedOnly?: boolean; referencedOnly?:boolean; maxDownloadMB?:number }
export interface Settings {
  enabled: boolean; url: string; spaceId: string; username: string; secretName: string;
  remotePath: string; pollSeconds: number; debounceMs: number; concurrency: number;
  syncDeletions: boolean; remoteDeletionLimit: number; showFileStatus: boolean; keepScreenAwake: boolean; notifySyncFailures:boolean; rules: Rule[];
  remoteDetection:RemoteDetectionSettings;
}
export const DEFAULTS: Settings = {
  enabled: false, url: '', spaceId: '', username: '', secretName: '', remotePath: '/Obsidian',
  pollSeconds: 2, debounceMs: 600, concurrency: 4, syncDeletions: false, remoteDeletionLimit: 0, showFileStatus: true, keepScreenAwake: true, notifySyncFailures:true,
  remoteDetection:{...DEFAULT_DETECTION},
  rules: [
    {name: 'Obsidian files', kind: 'extensions', pattern: 'md,txt,canvas,base', mode: 'both'},
    {name: 'Referenced attachments', kind: 'regex', pattern: '.', mode: 'both', referencedOnly: true, maxDownloadMB:10}
  ]
};
export interface RemoteEntry { path: string; etag: string; directory: boolean; size: number; id?:string }
export interface LocalEntry { path: string; mtime: number; size: number; embedded: boolean }
export interface Baseline { hash: string; etag: string; mtime: number; size: number; id?:string }
export interface DirectoryCache { etag: string; children: RemoteEntry[]; dirty?:boolean; attachmentNames?:string[] }
export interface Discovery {
  pending: {path: string; expected: string}[];
  directories: Record<string, DirectoryCache | null>;
  scanned: number;
  restarts?:number;
}
export interface Conflict { path: string; localHash: string; remoteEtag: string; copyPath: string; at: number; id?:string }
export interface State {
  version: 1; target: string; baselines: Record<string, Baseline>;
  directories: Record<string, DirectoryCache>; conflicts: Record<string, Conflict>;
  capabilities: boolean; lastSuccess: number;
  discovery?: Discovery;
  conflictCleanupVersion?:1; resolvedCopies?:string[];
  pendingPaths?:string[];
  pendingFolders?:string[];
  staging?:string[];
  managedFolders?:string[];
  folderCleanupVersion?:1;
  recovery?:{stage:'discovering'|'clearing'|'restoring';startedAt:number;fresh?:true};
  lastRecovery?:{completedAt:number};
}
export function emptyState(target: string): State {
  return {version: 1, target, baselines: {}, directories: {}, conflicts: {}, capabilities: false, lastSuccess: 0,conflictCleanupVersion:1,resolvedCopies:[]};
}
export interface LocalVault {
  readonly excludedPrefixes?: string[];
  list(): LocalEntry[]; stat(path: string): Promise<LocalEntry | null>;
  read(path: string): Promise<Uint8Array>; write(path: string, data: Uint8Array, expected?: Uint8Array | null, preserveBinary?:boolean): Promise<void>;
  trash(path: string): Promise<void>; remove(path:string,expected:Uint8Array):Promise<void>; embedded(path: string): boolean;
  // false preserves real contents; retry retains work while the vault index settles.
  removeEmptyFolder?(path:string):Promise<boolean|'retry'>;
  resetContent?(stopped:()=>boolean,progress:(path:string)=>void,keep?:ReadonlySet<string>):Promise<void>;
  cleanupConflicts?(activeCopies:string[],resolvedCopies?:string[]):Promise<void>;
  move?(from:string,to:string,expected:Uint8Array):Promise<void>;
  readonly referenceVersion?:number;
  referenceLinks?():readonly FileReference[];
  referenced?(path:string):boolean;
}
export interface FileReference { source:string; link:string; resolved?:string }
export interface TransferResponse { status: number; headers: Record<string, string>; data: ArrayBuffer }
export interface TransferRequest { url: string; method: string; headers: Record<string,string>; body?: string | ArrayBuffer }
export type Transport = (request: TransferRequest) => Promise<TransferResponse>;
export interface BulkResolution {
  choice:'local'|'remote'|'refresh';total:number;processed:number;resolved:number;failed:number;active:boolean;
  errors:{path:string;message:string}[];
}
export interface Progress {
  phase: 'paused' | 'idle' | 'retrying' | 'checking' | 'discovering' | 'uploading' | 'downloading' | 'moving' | 'error';
  current: string; done: number; total: number; uploads: number; downloads: number;
  requests: number; bytes: number; elapsedMs: number; lastSuccess: number; moves:number;
  conflicts: number; error: string; failed: number;
  scanCurrent: string; foldersScanned: number; foldersPending: number;
  discovered: number; scanComplete: boolean;
}
export const idleProgress = (): Progress => ({phase:'idle', current:'', done:0, total:0, uploads:0, downloads:0, requests:0, bytes:0, elapsedMs:0, lastSuccess:0, conflicts:0, error:'',failed:0,scanCurrent:'',foldersScanned:0,foldersPending:0,discovered:0,scanComplete:true,moves:0});
