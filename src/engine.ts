import { DavClient, DavError,DavDownloadLimitError } from './dav';
import { CONFLICT_DIR, Rules, safePath } from './rules';
import { RemoteTree } from './tree';
import { emptyState, idleProgress } from './types';
import type { Baseline, BulkResolution, FileSyncStatus, LocalEntry, LocalVault, Progress, Settings, State, Transport } from './types';
import { bytesEqual, hash, parallel, SyncStoppedError } from './util';
import { referenceTargets } from './references';
import { sameRemoteTarget,targetRules } from './settings-data';

export function targetKey(settings:Settings):string {
  return JSON.stringify([settings.url.replace(/\/+$/,''),settings.spaceId,settings.remotePath.replace(/^\/+|\/+$/g,''),settings.username,targetRules(settings.rules)]);
}
class ConflictResolutionError extends Error {}
export class SyncEngine {
  readonly state:State;readonly client:DavClient;readonly tree:RemoteTree;readonly rules:Rules;
  progress:Progress=idleProgress();
  bulkResolution:BulkResolution|undefined;
  private dirty=new Map<string,number>();private sequence=0;private initialized=false;
  private localDirty=new Set<string>();
  private transferring=new Set<string>();
  private recheck=new Set<string>();
  private folders=new Set<string>();
  private managedFolders=new Set<string>();
  private absentFolders=new Set<string>();
  private unavailableFolders=new Map<string,string>();
  private moveOrigins:Map<string,string[]>|undefined;
  private retryReasons=new Map<string,{reason:string;attempts:number}>();
  private referencedPaths=new Set<string>();private referenceRevision=-1;private referenceTree=-1;
  private priorityNote:((path:string,revision:number)=>void)|undefined;
  private active:Promise<void>|null=null;private disposed=false;private started=0;
  constructor(readonly settings:Settings,password:string,private local:LocalVault,transport:Transport,
    saved:State|undefined,private persist:(state:State)=>Promise<void>,private notify:(progress:Progress)=>void=()=>{},
    private fileChanged:(path:string)=>void=()=>{},private persistQueue?:(target:string,paths:string[])=>Promise<void>) {
    this.rules=new Rules(settings.rules,local.excludedPrefixes??[],path=>this.referencedPaths.has(path)||(local.referenced?.(path)??local.embedded(path)));
    const target=targetKey(settings);
    this.state=saved?.version===1&&sameRemoteTarget(saved.target,target)?saved:emptyState(target);
    if(this.state.target!==target){
      // A filter change needs fresh membership, not discarded note baselines,
      // conflicts or capabilities. An old partial traversal used different rules.
      delete this.state.discovery;for(const cache of Object.values(this.state.directories))cache.dirty=true;
    }
    this.state.target=target;
    this.client=new DavClient(settings,password,transport,()=>this.emit(),this.state.staging??=[]);
    this.tree=new RemoteTree(this.client,this.state,this.rules);
    for(const path of this.state.managedFolders??[]){safePath(path);if(!this.rules.skipDirectory(path))this.managedFolders.add(path);}
    for(const path of Object.keys(this.state.baselines))if(this.rules.mode(path)==='both')this.rememberParents(path);
    for(const path of this.state.pendingFolders??[]){safePath(path);if(!this.rules.skipDirectory(path))this.folders.add(path);}
    this.progress.lastSuccess=this.state.lastSuccess;
    for(const path of this.state.pendingPaths??[])this.mark(path);
  }
  mark(path:string,localChange=true):void {safePath(path);if(this.rules.mode(path)!=='ignore'){const revision=++this.sequence;this.dirty.set(path,revision);if(localChange)this.localDirty.add(path);this.fileChanged(path);}}
  fileStatus(entry:LocalEntry):FileSyncStatus {
    const path=entry.path;
    if(!this.rules.download(path)&&!this.rules.upload(path,entry.embedded))return 'excluded';
    if(this.state.conflicts[path])return 'conflict';
    if(this.transferring.has(path))return 'syncing';
    const base=this.state.baselines[path];const remote=this.tree.files.get(path);
    if(!base||this.dirty.has(path)||base.mtime!==entry.mtime||base.size!==entry.size||!remote||remote.etag!==base.etag)return 'unsynced';
    return 'synced';
  }
  private emit():void {
    this.progress.requests=this.client?.requests??0;this.progress.bytes=this.client?.bytes??0;
    this.progress.elapsedMs=this.started?performance.now()-this.started:0;
    this.progress.conflicts=Object.keys(this.state.conflicts).length;
    this.notify({...this.progress});
  }
  private async initialize():Promise<void> {
    if(this.initialized)return;
    await this.client.ensureRoot();
    if(!this.state.capabilities){await this.client.verifyCapabilities();this.state.capabilities=true;}
    await this.cleanupConflicts();
    const locals=this.local.list();const present=new Set<string>();
    for(const file of locals) {
      present.add(file.path);const base=this.state.baselines[file.path];
      if((this.rules.download(file.path)||this.rules.upload(file.path,file.embedded))&&(!base||base.mtime!==file.mtime||base.size!==file.size))this.mark(file.path);
    }
    for(const path of Object.keys(this.state.baselines))if(!present.has(path)||!this.tree.files.has(path))this.mark(path,false);
    // Resume remote files whose previous download failed before a restart.
    for(const [path,remote] of this.tree.files)if(this.rules.download(path)&&this.state.baselines[path]?.etag!==remote.etag)this.mark(path,false);
    this.initialized=true;
  }
  sync():Promise<void> {
    if(this.disposed)return Promise.resolve();
    if(this.active){if(this.priorityNote)for(const [path,revision]of this.dirty)this.priorityNote(path,revision);return this.active;}
    this.active=this.cycle().finally(()=>{this.active=null;this.emit();});return this.active;
  }
  stop():void {this.disposed=true;this.client.stop();}
  get running():boolean{return this.active!==null;}
  get pending():number{return this.dirty.size;}
  get pendingFolders():number{return this.settings.syncDeletions||this.state.recovery?this.folders.size:0;}
  get pendingDetails():{path:string;reason:string;attempts:number}[] {
    const result=[];
    for(const path of this.dirty.keys()){result.push({path,...this.retryReasons.get(path)??{reason:'Local changes queued for the next check.',attempts:0}});if(result.length===10)break;}
    return result;
  }
  async flush():Promise<void>{await this.active;}
  async checkpoint():Promise<void>{if(this.dirty.size){if(this.persistQueue)await this.persistQueue(this.state.target,[...this.dirty.keys()]);else await this.save();}}
  private async refreshReferences():Promise<boolean> {
    if(!this.rules.hasReferencedRules||!this.local.referenceLinks)return false;
    const revision=this.local.referenceVersion??0;
    if(this.referenceRevision===revision&&this.referenceTree===this.tree.attachmentVersion)return false;
    const targets=referenceTargets(this.local.referenceLinks(),this.tree.attachmentPaths());
    this.referencedPaths=targets;let changed=false;
    for(const path of targets){
      const remote=this.tree.files.get(path);
      if(!remote){this.recheck.add(path);this.mark(path,false);changed=true;}
      else if(this.state.baselines[path]?.etag!==remote.etag||this.state.baselines[path]?.id!==remote.id){this.mark(path,false);changed=true;}
    }
    this.referenceRevision=revision;this.referenceTree=this.tree.attachmentVersion;return changed;
  }
  private async transferJobs(jobs:[string,number][],complete:boolean,deferred:Set<string>,process:(job:[string,number])=>Promise<void>):Promise<void> {
    const notes=jobs.filter(([path])=>!this.rules.attachmentCandidate(path)),attachments=jobs.filter(([path])=>this.rules.attachmentCandidate(path));
    await parallel(notes,this.settings.concurrency,process);
    if(!complete||!attachments.length){await parallel(attachments,this.settings.concurrency,process);return;}
    // At default concurrency, leave room for notes and newly added local files
    // while attachments download. The observer cannot apply moves/deletions.
    const initial=new Set(jobs.map(([path])=>path)),queues=[new Map<string,number>(),new Map<string,number>()];
    const active=new Map<string,Promise<void>>(),lanes=new Set<number>();let failure:unknown;let accepting=true;
    const lane=(path:string)=>/\.(md|txt|canvas|base)$/i.test(path)&&!this.rules.attachmentCandidate(path)?0:1;
    const eligible=(path:string)=>!this.disposed&&!failure&&!deferred.has(path)&&!this.unavailableParent(path)&&this.rules.mode(path)!=='ignore'&&(lane(path)===0||(this.localDirty.has(path)&&!initial.has(path)));
    const pump=()=>{
      if(this.disposed||failure)return;
      for(let kind=0;kind<2;kind++){
        if(lanes.has(kind))continue;
        const queue=queues[kind]!;let next:[string,number]|undefined;
        while(queue.size){next=queue.entries().next().value;queue.delete(next![0]);if(eligible(next![0]))break;next=undefined;}
        if(!next)continue;
        const [path,revision]=next;this.progress.total++;lanes.add(kind);
        const task=process([path,revision]).catch(error=>{failure??=error;}).finally(()=>{
          active.delete(path);lanes.delete(kind);const latest=this.dirty.get(path);
          if(accepting&&latest!==undefined&&latest!==revision&&eligible(path))queues[lane(path)]!.set(path,latest);
          pump();
        });active.set(path,task);
      }
    };
    const enqueue=(path:string,revision:number)=>{
      if(!accepting||active.has(path)||!eligible(path))return;
      queues[lane(path)]!.set(path,revision);pump();
    };
    this.priorityNote=enqueue;
    let finished=false;let finish!:()=>void;const done=new Promise<void>(resolve=>{finish=resolve;});
    let observer:RemoteTree|undefined,observerState:State|undefined;
    const observe=async()=>{
      while(!finished&&!this.disposed&&!failure){
        let timer:ReturnType<typeof setTimeout>|undefined;
        await Promise.race([new Promise<void>(resolve=>{timer=setTimeout(resolve,Math.max(10,this.settings.pollSeconds*1000));}),done]);
        if(timer!==undefined)clearTimeout(timer);if(finished||this.disposed||failure)return;
        const root=await this.client.stat('');if(!root?.directory)throw new Error('The selected remote folder is unavailable.');
        if(!observer&&root.etag===this.state.directories['']?.etag)continue;
        if(!observer){
          observerState={...emptyState(this.state.target),baselines:this.state.baselines,directories:structuredClone(this.state.directories)};
          // Index-maintenance dirtiness is not a remote content change.
          for(const cache of Object.values(observerState.directories))delete cache.dirty;
          observer=new RemoteTree(this.client,observerState,this.rules);
        }
        const scan=await observer.scan();let identities:Map<string,string>|undefined;
        for(const path of scan.changed){
          const entry=observer.files.get(path);if(!entry||!(/\.(md|txt|canvas|base)$/i.test(path))||this.rules.mode(path)==='ignore')continue;
          if(entry.id&&this.state.baselines[path]?.id!==entry.id){
            identities??=new Map(Object.entries(this.state.baselines).flatMap(([key,value])=>value.id?[[value.id,key]]:[]));
            // Moves/deletions remain exclusive to the next ordinary complete
            // discovery. Do not strand offline edits at the former path.
            const from=identities.get(entry.id);if(from&&from!==path)continue;
          }
          this.tree.record(entry);this.mark(path,false);const revision=this.dirty.get(path);if(revision!==undefined)enqueue(path,revision);
        }
      }
    };
    const monitor=observe().catch(error=>{failure??=error;});
    try {
      for(const [path,revision]of this.dirty)enqueue(path,revision);
      await parallel(attachments,Math.max(1,this.settings.concurrency-2),async job=>{if(failure)throw failure;await process(job);});
    } finally {finished=true;finish();await monitor;accepting=false;this.priorityNote=undefined;while(active.size)await Promise.all(active.values());}
    if(failure)throw failure;
  }
  private async cycle():Promise<void> {
    if(this.state.recovery){await this.recoveryCycle();return;}
    this.absentFolders.clear();this.unavailableFolders.clear();this.moveOrigins=undefined;
    this.started=performance.now();this.client.resetMetrics();this.progress={...idleProgress(),phase:'checking',scanComplete:false,lastSuccess:this.state.lastSuccess};this.emit();
    let needsSave=!this.initialized||this.dirty.size>0||this.pendingFolders>0;
    let lastCheckpoint=0;
    const deferred=new Set<string>();let lastFailure='';let transientFailures=0;
    try {
      await this.initialize();
      if(this.client.pendingStages){const cleaned=await this.client.cleanupStages();needsSave ||= cleaned;}
      if(this.state.resolvedCopies?.length){needsSave=true;await this.cleanupConflicts();}
      let complete=false;let restarts=0;let referencePasses=0;let referenceWork=false;
      do {
        if(this.disposed)throw new SyncStoppedError();
        this.progress.phase='discovering';this.progress.current='';this.emit();
        const scan=await this.tree.scan(status=>{
          this.progress.scanCurrent=status.current;this.progress.foldersScanned=status.scanned;
          this.progress.foldersPending=status.pending;this.progress.discovered=status.found;this.progress.scanComplete=false;this.emit();
        });
        complete=scan.complete;needsSave ||= scan.checkpoint;
        if(scan.restarted)restarts++;
        this.progress.scanComplete=complete;this.progress.foldersPending=this.state.discovery?.pending.length??0;
        this.progress.discovered=this.tree.files.size;
        for(const path of scan.changed)this.mark(path,false);
        if(complete)for(const path of scan.removedDirectories??[])this.queueFolder(path);
        if(complete&&this.settings.syncDeletions&&this.state.folderCleanupVersion!==1){
          // Repair known orphan folders forgotten by older boolean cleanup.
          // Once per target; unchanged checks keep their one-request behavior.
          for(const path of this.managedFolders)if(!this.state.directories[path])this.queueFolder(path);
          this.state.folderCleanupVersion=1;needsSave=true;
        }
        if(complete&&this.settings.syncDeletions)lastFailure=await this.confirmMissingFolders([...new Set([...(scan.removedDirectories??[]),...this.folders])].filter(path=>!this.state.directories[path]))||lastFailure;
        if(complete&&this.settings.syncDeletions&&this.local.move){const moved=await this.applyRemoteMoves();needsSave ||= moved>0;lastFailure=this.progress.error||lastFailure;}
        if(complete)needsSave=(await this.refreshReferences())||needsSave;
        const jobs=[...this.dirty.entries()].filter(([path])=>{
          if(!complete&&this.settings.syncDeletions&&this.rules.mode(path)==='both'){
            const id=this.tree.files.get(path)?.id;
            if(this.state.baselines[path]||(id&&this.possibleMove(id,path)))return false;
          }
          const blocked=this.unavailableParent(path);
          if(blocked){this.retryReasons.set(path,{reason:blocked,attempts:(this.retryReasons.get(path)?.attempts??0)+1});return false;}
          return !deferred.has(path);
        });this.progress.total+=jobs.length;
        needsSave ||= jobs.length>0;
        // Only complete discovery can authorize any deletion, including local
        // removals. The optional limit runs before scheduling any of those jobs.
        const limit=this.settings.remoteDeletionLimit??0;
        if(complete&&this.settings.syncDeletions&&limit>0) {
          const disappeared=jobs.filter(([path])=>this.rules.mode(path)==='both'&&this.state.baselines[path]&&!this.tree.files.has(path)).length;
          if(disappeared>limit)throw new Error(`${disappeared} remote notes disappeared, exceeding the Remote deletion limit (${limit}). Raise the limit or set it to 0 (unlimited) in settings, then Save and reconnect.`);
        }
        await this.transferJobs(jobs,complete,deferred,async([path,revision])=>{
          if(this.disposed)throw new SyncStoppedError();
          try {
            let reconciled:void|false=undefined;
            for(let attempt=0;attempt<3;attempt++)try{reconciled=await this.reconcile(path,complete);break;}catch(error){
              if(!(error instanceof DavError)||(![409,412].includes(error.status)&&!(error.status===404&&error.method==='GET')))throw error;
              this.retryReasons.set(path,{reason:error.message,attempts:(this.retryReasons.get(path)?.attempts??0)+1});
              // A hot file must not cancel unrelated transfers or lose the
              // cache. Refresh a bounded number of times, then retain its job
              // for the next normal poll and for recovery after a restart.
              this.recheck.add(path);if(error.status===409)this.client.forgetParent(path);
              if(attempt===2){deferred.add(path);lastFailure=error.message;this.fileChanged(path);return;}
            }
            if(reconciled===false){this.progress.total--;return;}
            this.retryReasons.delete(path);
            if(this.dirty.get(path)===revision){this.dirty.delete(path);this.localDirty.delete(path);}this.fileChanged(path);this.progress.done++;this.emit();
          } catch(error){
            if(error instanceof DavError&&(error.transient||error.metadataInvalid||error instanceof DavDownloadLimitError)) {
              // A failed write may already have committed. Reconcile against a
              // fresh validator next time, without advancing its old baseline.
              this.recheck.add(path);deferred.add(path);this.progress.failed++;
              lastFailure=error.message;this.progress.error=lastFailure;
              this.retryReasons.set(path,{reason:error.message,attempts:(this.retryReasons.get(path)?.attempts??0)+1});
              // Rotate failed jobs behind work not yet attempted. A widespread
              // outage has a bounded request budget and cannot starve healthy
              // files by retrying the same failing prefix on every cycle.
              const latest=this.dirty.get(path);
              if(latest!==undefined){this.dirty.delete(path);this.dirty.set(path,latest);}
              this.fileChanged(path);this.emit();
              // Several corrupt paths do not establish a service-wide outage:
              // keep them queued and allow healthy files to finish the scan.
              if(error.transient&&++transientFailures>=Math.max(4,this.settings.concurrency))throw error;
              return;
            }
            if(error instanceof DavError&&[409,412].includes(error.status))this.recheck.add(path);
            throw error;
          }
        });
        if(!complete&&needsSave&&(!lastCheckpoint||performance.now()-lastCheckpoint>=5000)) {
          await this.save();needsSave=false;lastCheckpoint=performance.now();
        }
        referenceWork=complete&&referencePasses++<2&&await this.refreshReferences();needsSave ||= referenceWork;
      } while((!complete&&restarts<2)||referenceWork);
      if(this.disposed)throw new SyncStoppedError();
      if(complete)lastFailure=await this.cleanupFolders()||lastFailure;
      if(complete&&!this.dirty.size&&!this.pendingFolders){this.state.lastSuccess=Date.now();this.progress.lastSuccess=this.state.lastSuccess;}
      this.progress.phase=!complete||this.dirty.size||this.pendingFolders?'retrying':'idle';this.progress.current='';this.progress.error=lastFailure;
    } catch(error) {
      this.progress.phase=error instanceof SyncStoppedError?'paused':'error';this.progress.error=error instanceof SyncStoppedError?'':error instanceof Error?error.message:'Synchronization failed.';
    } finally {if(needsSave)await this.save();this.emit();}
  }
  private absentParent(path:string):boolean {
    while(path.includes('/')){path=path.slice(0,path.lastIndexOf('/'));if(this.absentFolders.has(path))return true;}
    return false;
  }
  private possibleMove(id:string,path:string):boolean {
    if(!this.settings.syncDeletions||this.rules.mode(path)!=='both')return false;
    if(!this.moveOrigins){this.moveOrigins=new Map();for(const from of new Set([...Object.keys(this.state.baselines),...Object.keys(this.state.conflicts)])){
      const id=this.state.conflicts[from]?.id??this.state.baselines[from]?.id;if(!id||this.rules.mode(from)!=='both')continue;
      const paths=this.moveOrigins.get(id)??[];paths.push(from);this.moveOrigins.set(id,paths);
    }}
    return this.moveOrigins.get(id)?.some(from=>from!==path)??false;
  }
  private unavailableParent(path:string):string|undefined {
    for(;;){const reason=this.unavailableFolders.get(path);if(reason)return reason;if(!path.includes('/'))return undefined;path=path.slice(0,path.lastIndexOf('/'));}
  }
  private async confirmMissingFolders(paths:string[]):Promise<string> {
    const removed=new Set(paths);
    const roots=paths.filter(path=>{let parent=path;while(parent.includes('/')){parent=parent.slice(0,parent.lastIndexOf('/'));if(removed.has(parent))return false;}return true;});
    let failure='';await parallel(roots,this.settings.concurrency,async path=>{
      // A confirmed missing parent proves its old descendant paths are absent.
      // Listing omissions alone still cannot authorize removal or a local move.
      try {
        const metadata=await this.client.stat(path);
        if(!metadata){this.absentFolders.add(path);this.client.forgetParent(path+'/missing');}
      }catch(error){
        if(!(error instanceof DavError)||(!error.transient&&!error.metadataInvalid))throw error;
        failure=error.message;this.unavailableFolders.set(path,failure);this.progress.failed++;
      }
    });
    return failure;
  }
  private async applyRemoteMoves():Promise<number> {
    const sources=new Map<string,string|false>();const destinations=new Map<string,string|false>();
    for(const path of new Set([...Object.keys(this.state.baselines),...Object.keys(this.state.conflicts)])){
      const id=this.state.conflicts[path]?.id??this.state.baselines[path]?.id;
      if(id&&!this.tree.files.has(path)&&this.rules.mode(path)==='both')sources.set(id,sources.has(id)?false:path);
    }
    if(!sources.size)return 0;
    for(const entry of this.tree.files.values())if(entry.id&&sources.has(entry.id))destinations.set(entry.id,destinations.has(entry.id)?false:entry.path);
    const jobs=[...sources].flatMap(([id,from])=>{const to=destinations.get(id);return from&&to&&!this.unavailableParent(from)&&!this.state.baselines[to]&&this.rules.mode(to)==='both'&&!this.state.conflicts[to]?[{from,to}]:[];});
    let moved=0;
    await parallel(jobs,this.settings.concurrency,async({from,to})=>{
      if(this.disposed)throw new SyncStoppedError();
      const base=this.state.baselines[from];const conflict=this.state.conflicts[from];const remote=this.tree.files.get(to)!;
      try {
        if(await this.local.stat(to))return;
        const source=await this.local.stat(from);
        const bytes=source?await this.local.read(from):null;
        if(!this.absentParent(from)&&await this.client.stat(from))return;
        if(!source&&(await this.local.stat(from)||await this.local.stat(to)))return;
        const oldRevision=this.dirty.get(from),newRevision=this.dirty.get(to);
        this.transferring.add(from);this.transferring.add(to);this.progress.phase='moving';this.progress.current=to;this.emit();
        if(bytes)await this.local.move!(from,to,bytes);
        const current=source?await this.local.stat(to):null;if(source&&!current)throw new Error('The moved local note disappeared.');
        const unchanged=!!base&&!!current&&await hash(await this.local.read(to))===base.hash;
        // A missing source is a queued local deletion. Move its common baseline
        // too, so unchanged remote contents can be deleted at the new path and
        // a concurrent content edit still becomes a reviewable conflict.
        if(base)this.state.baselines[to]={...base,mtime:unchanged?current!.mtime:-1,size:current?.size??base.size,id:remote.id};delete this.state.baselines[from];
        if(conflict){this.state.conflicts[to]={...conflict,path:to,id:remote.id};delete this.state.conflicts[from];}
        this.queueParents(from);this.rememberParents(to);
        if(this.dirty.get(from)===oldRevision){this.dirty.delete(from);this.localDirty.delete(from);}
        if(this.dirty.get(to)===newRevision){this.dirty.delete(to);this.localDirty.delete(to);}
        this.retryReasons.delete(from);this.retryReasons.delete(to);
        if(!unchanged||remote.etag!==base?.etag)this.mark(to);
        if(await this.local.stat(from))this.mark(from);
        moved++;if(source)this.progress.moves++;this.progress.done++;this.progress.total++;
      } catch(error) {
        if(this.disposed||error instanceof SyncStoppedError)throw new SyncStoppedError();
        if(error instanceof DavError){
          if(!error.transient&&!error.metadataInvalid)throw error;
          this.unavailableFolders.set(from,error.message);this.unavailableFolders.set(to,error.message);
          this.progress.error=error.message;this.progress.failed++;
        }
        // A local edit/destination collision falls back to ordinary guarded
        // reconciliation. It must never be discarded to complete a fast move.
        this.mark(from);this.mark(to,false);
      } finally {this.transferring.delete(from);this.transferring.delete(to);this.fileChanged(from);this.fileChanged(to);this.emit();}
    });
    return moved;
  }
  /** Persist the read-only recovery barrier before issuing any NAS requests. */
  async beginRecovery(fresh=false):Promise<void> {
    if(this.running)throw new Error('Stop the current sync before starting recovery.');
    if(this.disposed)throw new SyncStoppedError();
    if(fresh&&!this.local.resetContent)throw new Error('This vault adapter cannot perform a fresh local reset.');
    this.state.recovery={stage:'discovering',startedAt:Date.now(),...(fresh?{fresh:true as const}:{})};
    this.tree.invalidate();this.dirty.clear();this.localDirty.clear();this.recheck.clear();this.retryReasons.clear();this.folders.clear();
    this.bulkResolution=undefined;this.initialized=false;this.absentFolders.clear();this.unavailableFolders.clear();
    // Events/polls may arrive while a large state file is being written. They
    // must join this barrier rather than begin recovery before it commits.
    this.active=this.save().catch(error=>{this.stop();throw error;}).finally(()=>{this.active=null;this.emit();});
    await this.active;
  }
  private async recoveryCycle():Promise<void> {
    const recovery=this.state.recovery!;this.absentFolders.clear();this.unavailableFolders.clear();
    this.started=performance.now();this.client.resetMetrics();
    this.progress={...idleProgress(),phase:'discovering',scanComplete:false,lastSuccess:this.state.lastSuccess};this.emit();
    try {
      // Never run capability write probes or ordinary two-way reconciliation
      // while this persisted barrier is present, including after restarts.
      let complete=false;let restarts=0;let checkpoint=performance.now();
      do {
        if(this.disposed)throw new SyncStoppedError();
        const scan=await this.tree.scan(status=>{
          this.progress.scanCurrent=status.current;this.progress.foldersScanned=status.scanned;
          this.progress.foldersPending=status.pending;this.progress.discovered=status.found;this.emit();
        });
        complete=scan.complete;
        if(scan.restarted&&++restarts>=2){this.progress.phase='retrying';return;}
        if(recovery.stage==='restoring')for(const path of scan.changed)if(this.rules.download(path))this.mark(path,false);
        if(performance.now()-checkpoint>=5000){await this.save();checkpoint=performance.now();}
      }while(!complete);
      this.progress.scanComplete=true;this.progress.foldersPending=0;this.progress.discovered=this.tree.files.size;
      if(recovery.fresh&&recovery.stage==='discovering'){recovery.stage='clearing';await this.save();}
      if(recovery.stage==='clearing'){
        if(!this.local.resetContent)throw new Error('This vault adapter cannot perform a fresh local reset.');
        await this.local.resetContent(()=>this.disposed,path=>{this.progress.current='Removing local: '+path;this.emit();});
        this.state.baselines={};this.state.conflicts={};this.state.resolvedCopies=[];this.state.lastSuccess=0;
        this.managedFolders.clear();this.folders.clear();this.dirty.clear();this.localDirty.clear();this.recheck.clear();this.retryReasons.clear();
        this.referencedPaths.clear();this.referenceRevision=-1;this.referenceTree=-1;
        this.progress.lastSuccess=0;this.state.folderCleanupVersion=1;
        recovery.stage='restoring';
        for(const path of this.tree.files.keys())if(this.rules.download(path))this.mark(path,false);
        await this.save();checkpoint=performance.now();
      }
      await this.refreshReferences();
      if(recovery.stage==='discovering') {
        const paths=new Set([...this.local.list().map(file=>file.path),...this.tree.files.keys(),...Object.keys(this.state.baselines),...Object.keys(this.state.conflicts)]);
        for(const path of paths)if(this.rules.download(path))this.mark(path,false);
        for(const path of this.managedFolders)if(!this.rules.skipDirectory(path))this.folders.add(path);
        recovery.stage='restoring';await this.save();checkpoint=performance.now();
      }
      // Vault events can add jobs while a recovery is in progress. Keep their
      // revisions so a later edit cannot be accidentally acknowledged here.
      const jobs=[...this.dirty.entries()].filter(([path])=>this.rules.download(path));
      this.progress.total=jobs.length;let failures=0;let aborted=false;
      for(let offset=0;offset<jobs.length&&!aborted;offset+=32) {
        await parallel(jobs.slice(offset,offset+32),this.settings.concurrency,async([path,revision])=>{
          if(aborted)return;
          if(this.disposed)throw new SyncStoppedError();
          this.transferring.add(path);this.fileChanged(path);
          try {
            await this.restorePath(path);
            if(this.dirty.get(path)===revision){this.dirty.delete(path);this.localDirty.delete(path);}
            this.retryReasons.delete(path);this.progress.done++;
          } catch(error) {
            if(this.disposed||error instanceof SyncStoppedError)throw new SyncStoppedError();
            this.recheck.add(path);this.progress.failed++;
            const reason=error instanceof Error?error.message:'Recovery failed.';
            this.progress.error=reason;this.retryReasons.set(path,{reason,attempts:(this.retryReasons.get(path)?.attempts??0)+1});
            // Rotate failures so an outage cannot starve the rest on retry.
            const latest=this.dirty.get(path);if(latest!==undefined){this.dirty.delete(path);this.dirty.set(path,latest);}
            if(!(error instanceof DavError&&[404,409,412].includes(error.status))&&++failures>=Math.max(4,this.settings.concurrency))aborted=true;
          } finally {this.transferring.delete(path);this.fileChanged(path);this.emit();}
        });
        if(performance.now()-checkpoint>=5000){await this.save();checkpoint=performance.now();}
      }
      if(this.disposed)throw new SyncStoppedError();
      await this.refreshReferences();
      const folderError=await this.cleanupFolders(true);
      if(folderError)this.progress.error=folderError;
      const waiting=[...this.dirty.keys()].some(path=>this.rules.download(path));
      if(!waiting&&!this.folders.size) {
        // Also remove excluded/local-only content created while recovery was
        // interrupted, without re-downloading already restored notes.
        if(recovery.fresh)await this.local.resetContent!(()=>this.disposed,path=>{this.progress.current='Removing local: '+path;this.emit();},new Set(Object.keys(this.state.baselines)));
        await this.save();await this.cleanupConflicts();
        this.state.lastRecovery={completedAt:Date.now()};
        this.state.lastSuccess=Date.now();this.progress.lastSuccess=this.state.lastSuccess;
        delete this.state.recovery;
        try{await this.save();}catch(error){this.state.recovery=recovery;throw error;}
        // Capability safeguards already validated on this target remain valid.
        // Requeue only upload-only files; recovered notes need no startup scan.
        this.initialized=this.state.capabilities;
        for(const file of this.local.list())if(!this.rules.download(file.path)&&this.rules.upload(file.path,file.embedded)){
          const base=this.state.baselines[file.path];if(!base||base.mtime!==file.mtime||base.size!==file.size)this.mark(file.path);
        }
        this.progress.phase='idle';
      } else this.progress.phase='retrying';
      this.progress.current='';
    } catch(error) {
      this.progress.phase=error instanceof SyncStoppedError?'paused':'error';
      this.progress.error=error instanceof SyncStoppedError?'':error instanceof Error?error.message:'Recovery failed.';
    } finally {await this.save();this.emit();}
  }
  private async restorePath(path:string):Promise<void> {
    let remote=this.tree.files.get(path);
    if(!remote||this.recheck.has(path)) {
      const entry=await this.client.stat(path);
      if(entry?.directory)throw new Error('A remote folder occupies the local file path.');
      remote=entry??undefined;if(remote)this.tree.record(remote);else this.tree.forget(path);
      this.recheck.delete(path);
    }
    const local=await this.local.stat(path);if(!this.rules.download(path,remote?.size??local?.size))return;
    const before=local?await this.local.read(path):null;
    this.progress.phase='downloading';this.progress.current=path;this.emit();
    const content=remote?await this.download(path,remote.etag):null;
    if(this.disposed)throw new SyncStoppedError();
    if(content&&remote) {
      // Even equal bytes need a recheck: the editor may have changed during GET.
      const current=await this.local.stat(path);const bytes=current?await this.local.read(path):null;
      if((before===null)!==(bytes===null)||(before&&bytes&&!bytesEqual(before,bytes)))throw new Error('The local file changed during recovery; retrying.');
      if(!before||!bytesEqual(before,content))await this.local.write(path,content,before,false);
      const digest=await hash(content);
      if(await hash(await this.local.read(path))!==digest)throw new Error('The local file changed after recovery; retrying.');
      const conflict=this.state.conflicts[path];
      await this.baseline(path,digest,remote.etag);
      if(conflict?.copyPath)(this.state.resolvedCopies??=[]).push(conflict.copyPath);
      this.progress.downloads++;
    } else {
      if(before)await this.local.remove(path,before);
      delete this.state.baselines[path];
      const conflict=this.state.conflicts[path];
      if(conflict?.copyPath)(this.state.resolvedCopies??=[]).push(conflict.copyPath);
      delete this.state.conflicts[path];
      this.rememberParents(path);
      let parent=path;while(parent.includes('/')){parent=parent.slice(0,parent.lastIndexOf('/'));if(!this.rules.skipDirectory(parent))this.folders.add(parent);}
    }
  }
  private async save():Promise<void>{this.state.pendingPaths=[...this.dirty.keys()];this.state.pendingFolders=[...this.folders];this.state.managedFolders=[...this.managedFolders];await this.persist(this.state);}
  private rememberParents(path:string):void {
    while(path.includes('/')){path=path.slice(0,path.lastIndexOf('/'));if(this.managedFolders.has(path))break;if(!this.rules.skipDirectory(path))this.managedFolders.add(path);}
  }
  private queueFolder(path:string):void {
    if(this.settings.syncDeletions&&this.local.removeEmptyFolder&&!this.folders.has(path)&&this.managedFolders.has(path)&&!this.rules.skipDirectory(path))this.folders.add(path);
  }
  private queueParents(path:string):void {
    this.rememberParents(path);
    while(path.includes('/')){path=path.slice(0,path.lastIndexOf('/'));this.queueFolder(path);}
  }
  private async cleanupFolders(recovery=false):Promise<string> {
    if((!this.settings.syncDeletions&&!recovery)||!this.local.removeEmptyFolder)return '';
    let failure='';let errors=0;
    // Deepest first; never walk the vault or re-probe unchanged directories.
    for(const path of [...this.folders].sort((a,b)=>b.split('/').length-a.split('/').length)) {
      if(this.disposed)throw new SyncStoppedError();
      const blocked=this.unavailableParent(path);if(blocked){failure=blocked;continue;}
      try {
        // A complete cached tree avoids an extra probe for retained parents.
        // Missing candidates need a confirmed 404, including after a restart.
        if(!this.state.directories[path]&&(this.absentFolders.has(path)||this.absentParent(path)||!await this.client.stat(path))) {
          const removed=await this.local.removeEmptyFolder(path);
          if(removed==='retry')continue;
          if(removed)this.managedFolders.delete(path);
          else if([...this.folders].some(child=>child.startsWith(path+'/')))continue;
        }
        this.folders.delete(path);
      } catch(error) {
        if(!(error instanceof DavError)||(!error.transient&&!error.metadataInvalid))throw error;
        this.progress.failed++;failure=error.message;
        if(++errors>=Math.max(4,this.settings.concurrency))break;
      }
    }
    return failure;
  }
  private async currentHash(path:string,entry:LocalEntry,base?:Baseline):Promise<string> {
    if(base&&base.mtime===entry.mtime&&base.size===entry.size&&!this.localDirty.has(path))return base.hash;
    return hash(await this.local.read(path));
  }
  private async baseline(path:string,contentHash:string,etag:string):Promise<void> {
    const info=await this.local.stat(path);
    if(info){const remote=this.tree.files.get(path);this.state.baselines[path]={hash:contentHash,etag,mtime:info.mtime,size:info.size,...(remote?.etag===etag&&remote.id?{id:remote.id}:{})};}
    if(info&&this.rules.mode(path)==='both')this.rememberParents(path);
    delete this.state.conflicts[path];
    this.fileChanged(path);
  }
  private async cleanupConflicts():Promise<void> {
    const legacy=this.state.conflictCleanupVersion!==1;
    await this.local.cleanupConflicts?.(Object.values(this.state.conflicts).map(conflict=>conflict.copyPath).filter(Boolean),legacy?undefined:this.state.resolvedCopies??[]);
    this.state.conflictCleanupVersion=1;this.state.resolvedCopies=[];
  }
  private async reconcile(path:string,discoveryComplete=true):Promise<void|false> {
    const mode=this.rules.mode(path);if(mode==='ignore')return;
    const base=this.state.baselines[path];
    // A committed cache still describes the old location until the traversal
    // finishes. Uploading an offline edit there can recreate a moved parent
    // before the conditional write discovers its stale validator.
    if(!discoveryComplete&&base&&mode==='both'&&this.settings.syncDeletions)return false;
    let remote=this.tree.files.get(path);const local=await this.local.stat(path);
    const canUpload=!!local&&this.rules.upload(path,this.local.embedded(path));
    let canDownload=this.rules.download(path,remote?.size);
    if(!canUpload&&!canDownload)return;
    // Let complete discovery correlate resource IDs before creating a second
    // local copy of a moved note. Otherwise an offline edit can be stranded at
    // the old path while its new path is downloaded during an early batch.
    if(!discoveryComplete&&!local&&remote?.id&&this.possibleMove(remote.id,path))return false;
    if(!discoveryComplete&&!local&&(!remote||base))return false;
    // Upload-only NAS assets are deliberately absent from the global index.
    // Probe only a local file that may actually need uploading. During partial
    // discovery, a missing cached path is not evidence of remote absence.
    if(this.recheck.has(path)||(local&&(!remote&&(!discoveryComplete||mode==='upload'||base))&&!this.absentParent(path))) {
      const previouslyPresent=!!remote;
      const metadata=await this.client.stat(path);
      if(metadata?.directory)throw new Error('A remote folder occupies the path of a local file.');
      remote=metadata??undefined;if(remote)this.tree.record(remote);else this.tree.forget(path);
      canDownload=this.rules.download(path,remote?.size);
      this.recheck.delete(path);
      // A move can also race the final root validation. Discover its new
      // location before restoring an edited note at a just-disappeared path.
      if(previouslyPresent&&!remote&&base?.id&&mode==='both'&&this.settings.syncDeletions)return false;
    }
    if(!discoveryComplete&&!remote&&base&&this.settings.syncDeletions)return false;
    if(this.state.conflicts[path]){
      if(discoveryComplete&&!local&&!remote){
        const metadata=this.absentParent(path)?null:await this.client.stat(path);
        if(metadata){if(!metadata.directory)this.tree.record(metadata);}
        else await this.clearAbsentConflict(path,false);
      }
      return;
    }
    if(!local&&!remote) {if(base&&discoveryComplete&&mode==='both')this.queueParents(path);delete this.state.baselines[path];return;}
    if(!local&&remote) {
      if(mode==='both'&&!canDownload)return;
      if(base&&this.settings.syncDeletions&&mode==='both') {
        if(remote.etag!==base.etag||!!(base.id&&remote.id&&base.id!==remote.id)){await this.conflict(path,'',remote.etag,canDownload);return;}
        await this.client.remove(path,remote.etag);this.tree.forget(path);delete this.state.baselines[path];return;
      }
      if(canDownload&&!base)await this.pull(path,remote.etag,null);
      // A remote edit after a local deletion is preserved as a conflict copy.
      else if(canDownload&&base&&remote.etag!==base.etag)await this.conflict(path,'',remote.etag,true);
      return;
    }
    if(!local)return;
    const localHash=await this.currentHash(path,local,base);
    if(!remote) {
      if(base&&this.settings.syncDeletions&&mode==='both'&&localHash===base.hash) {
        if(await hash(await this.local.read(path))!==localHash)throw new Error('A note changed during deletion. Retrying.');
        if(this.disposed)throw new SyncStoppedError();
        await this.local.trash(path);this.queueParents(path);delete this.state.baselines[path];return;
      }
      if(canUpload&&(!base||localHash!==base.hash))await this.push(path,localHash);
      return;
    }
    if(!base) {
      if(!canDownload) {if(canUpload)await this.conflict(path,localHash,remote.etag,false);return;}
      const content=await this.download(path,remote.etag);
      if(await hash(content)===localHash)await this.baseline(path,localHash,remote.etag);
      else await this.conflict(path,localHash,remote.etag,true,content);
      return;
    }
    const localChanged=localHash!==base.hash;const remoteChanged=remote.etag!==base.etag||!!(base.id&&remote.id&&base.id!==remote.id);
    if(localChanged&&remoteChanged){
      if(canDownload){
        const content=await this.download(path,remote.etag);
        if(await hash(content)===localHash){
          // Lost acknowledgements and identical edits are already converged.
          // Verify local content again: an editor may have changed it during GET.
          if(await hash(await this.local.read(path))!==localHash){this.mark(path);return;}
          await this.baseline(path,localHash,remote.etag);
        }else await this.conflict(path,localHash,remote.etag,true,content);
      }else await this.conflict(path,localHash,remote.etag,false);
      return;
    }
    if(remoteChanged) {if(canDownload)await this.pull(path,remote.etag,localHash);else if(canUpload&&!this.rules.download(path))await this.conflict(path,localHash,remote.etag,false);return;}
    if(localChanged&&canUpload){await this.push(path,localHash,remote.etag);return;}
    // Refresh changed local timestamps without re-reading them on the next poll.
    if(!localChanged&&(local.mtime!==base.mtime||local.size!==base.size||base.id!==remote.id))await this.baseline(path,localHash,remote.etag);
  }
  private async push(path:string,expectedHash:string,etag?:string):Promise<void> {
    this.transferring.add(path);this.fileChanged(path);
    try{await this.pushInternal(path,expectedHash,etag);}finally{this.transferring.delete(path);this.fileChanged(path);}
  }
  private async pushInternal(path:string,expectedHash:string,etag?:string):Promise<void> {
    this.progress.phase='uploading';this.progress.current=path;this.emit();
    const content=await this.local.read(path);if(await hash(content)!==expectedHash){this.mark(path);return;}
    const previous=this.tree.files.get(path);
    const uploaded=await this.client.upload(path,content,etag,this.rules.download(path,content.length));
    if(etag&&previous?.etag===etag&&previous.id&&!uploaded.id)uploaded.id=previous.id;
    this.tree.record(uploaded);
    // A newer local edit must remain queued, even if it occurred during PUT.
    const current=await this.local.stat(path);
    if(current&&await hash(await this.local.read(path))===expectedHash)await this.baseline(path,expectedHash,uploaded.etag);
    else {this.state.baselines[path]={hash:expectedHash,etag:uploaded.etag,mtime:-1,size:content.length};this.mark(path);}
    this.progress.uploads++;
  }
  private async pull(path:string,etag:string,expectedLocalHash:string|null):Promise<void> {
    this.transferring.add(path);this.fileChanged(path);
    try{await this.pullInternal(path,etag,expectedLocalHash);}finally{this.transferring.delete(path);this.fileChanged(path);}
  }
  private download(path:string,etag:string):Promise<Uint8Array>{return this.client.download(path,etag,this.rules.downloadLimit(path),this.tree.files.get(path)?.size??0);}
  private async pullInternal(path:string,etag:string,expectedLocalHash:string|null):Promise<void> {
    this.progress.phase='downloading';this.progress.current=path;this.emit();
    const content=await this.download(path,etag);const current=await this.local.stat(path);
    const expected=current?await this.local.read(path):null;
    const actualHash=expected?await hash(expected):null;
    if((expectedLocalHash===null&&current)||(expectedLocalHash!==null&&actualHash!==expectedLocalHash)) {
      await this.conflict(path,actualHash??'',etag,true,content);return;
    }
    if(this.disposed)throw new SyncStoppedError();
    await this.local.write(path,content,expected);
    const receivedHash=await hash(content);
    // A vault adapter can emit an editor change before its write promise
    // resolves. Verify again after leaving the adapter's suppression window.
    if(await hash(await this.local.read(path))!==receivedHash) {
      this.state.baselines[path]={hash:receivedHash,etag,mtime:-1,size:content.length};this.mark(path);
    } else await this.baseline(path,receivedHash,etag);
    this.progress.downloads++;
  }
  private async conflict(path:string,localHash:string,etag:string,download:boolean,content?:Uint8Array):Promise<void> {
    let copyPath='';
    if(download) {
      const bytes=content??await this.download(path,etag);
      const filename=path.split('/').pop()!;
      copyPath=CONFLICT_DIR+'/'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'/'+filename;
      await this.local.write(copyPath,bytes);
    }
    const id=this.tree.files.get(path)?.id;
    this.state.conflicts[path]={path,localHash,remoteEtag:etag,copyPath,at:Date.now(),...(id?{id}:{})};this.fileChanged(path);this.emit();
  }
  async resolve(path:string,choice:'local'|'remote'):Promise<void> {
    if(this.state.recovery)throw new Error('Finish the local reset from NAS before resolving conflicts.');
    if(this.running)throw new Error('Wait for the current sync to finish.');
    this.active=this.resolveInternal(path,choice).finally(()=>{this.active=null;this.emit();});
    return this.active;
  }
  async resolveAll(choice:'local'|'remote'|'refresh'):Promise<BulkResolution> {
    if(this.state.recovery)throw new Error('Finish the local reset from NAS before resolving conflicts.');
    if(this.running)throw new Error('Wait for the current sync to finish.');
    if(this.disposed)throw new SyncStoppedError();
    const paths=Object.keys(this.state.conflicts);
    const batch:BulkResolution={choice,total:paths.length,processed:0,resolved:0,failed:0,active:true,errors:[]};
    this.bulkResolution=batch;
    this.active=this.resolveAllInternal(paths,batch).catch(error=>{
      this.progress.phase=this.disposed?'paused':'error';this.progress.error=this.disposed?'':error instanceof Error?error.message:'Conflict resolution failed.';throw error;
    }).finally(()=>{batch.active=false;this.active=null;this.emit();});
    this.emit();await this.active;return batch;
  }
  private async resolveAllInternal(paths:string[],batch:BulkResolution):Promise<void> {
    this.started=performance.now();this.client.resetMetrics();
    this.progress={...idleProgress(),phase:'checking',total:paths.length,lastSuccess:this.state.lastSuccess};
    let aborted=false;let failures=0;
    try {
      // Snapshot the current conflicts. Bound transfers and persist each chunk
      // only after its workers finish; no worker can save a half-resolved peer.
      for(let offset=0;offset<paths.length&&!this.disposed&&!aborted;offset+=32) {
        if(typeof navigator!=='undefined'&&navigator.onLine===false){aborted=true;batch.errors.push({path:'',message:'Offline. Unprocessed conflicts remain available.'});break;}
        await parallel(paths.slice(offset,offset+32),this.settings.concurrency,async path=>{
          if(this.disposed||aborted)return;
          try {
            if(batch.choice==='refresh')await this.refreshConflictInternal(path,false);
            else await this.resolveInternal(path,batch.choice,false);
            batch.resolved++;failures=0;
          }
          catch(error) {
            if(this.disposed||error instanceof SyncStoppedError)return;
            batch.failed++;if(batch.errors.length<10)batch.errors.push({path,message:error instanceof Error?error.message:'Conflict resolution failed.'});
            // Changed versions and rules skip only their file. Bound a wider
            // network/storage outage while allowing healthy files to complete.
            if(!(error instanceof ConflictResolutionError)&&!(error instanceof DavError&&[409,412].includes(error.status))&&++failures>=Math.max(4,this.settings.concurrency))aborted=true;
          }
          batch.processed++;this.progress.done=batch.processed;this.emit();
        });
        await this.save();
      }
    } finally {
      // Commit resolutions before deleting their auxiliary copies. Interrupted
      // batches leave unresolved conflicts intact and cleanup can resume safely.
      await this.save();await this.cleanupConflicts();await this.save();
    }
    this.progress.phase=this.disposed?'paused':aborted?'error':this.dirty.size?'retrying':'idle';
    this.progress.current='';this.progress.failed=batch.failed;this.progress.error=batch.errors[0]?.message??'';
  }
  private async resolveInternal(path:string,choice:'local'|'remote',persist=true):Promise<void> {
    const conflict=this.state.conflicts[path];if(!conflict)throw new ConflictResolutionError('Conflict no longer exists.');
    const remote=await this.client.stat(path);
    const local=await this.local.stat(path);
    if(!remote){
      if(local)throw new ConflictResolutionError('The remote file is unavailable. Refresh the conflict after checking the NAS.');
      await this.clearAbsentConflict(path,persist);return;
    }
    const localHash=local?await hash(await this.local.read(path)):'';
    if(remote.etag!==conflict.remoteEtag||localHash!==conflict.localHash||!!(conflict.id&&remote.id&&conflict.id!==remote.id)) {
      await this.refreshConflictInternal(path,persist);
      if(!this.state.conflicts[path])return;
      throw new ConflictResolutionError('The conflict has been updated to the latest versions. Choose again to apply them.');
    }
    if(choice==='local') {
      if(!local){
        if(!this.settings.syncDeletions||this.rules.mode(path)!=='both')throw new ConflictResolutionError('Enable note deletion propagation to apply this local deletion.');
        if(await this.local.stat(path))throw new ConflictResolutionError('The local note changed. Refresh the conflict and choose again.');
        await this.client.remove(path,remote.etag);this.tree.forget(path);delete this.state.baselines[path];delete this.state.conflicts[path];this.queueParents(path);this.fileChanged(path);
      }else{
        if(!this.rules.upload(path,this.local.embedded(path)))throw new ConflictResolutionError('This file cannot be uploaded under the current rules.');
        await this.push(path,localHash,remote.etag);
      }
    } else {
      if(!this.rules.download(path,remote.size))throw new ConflictResolutionError('Downloading this file is disabled by its reference filter or size limit.');
      await this.pull(path,remote.etag,local?localHash:null);
    }
    if(this.state.conflicts[path]) {
      if(persist)await this.save();this.emit();
      throw new ConflictResolutionError('The note changed during resolution. Review the conflict again.');
    }
    if(conflict.copyPath)(this.state.resolvedCopies??=[]).push(conflict.copyPath);
    // Persist the successful resolution before deleting its auxiliary copy;
    // the queued cleanup can resume after a crash or a local deletion error.
    if(persist){await this.save();await this.cleanupConflicts();await this.save();}
    this.progress.phase=this.dirty.size?'retrying':'idle';this.progress.current='';this.emit();
  }
  async refreshConflict(path:string):Promise<void> {
    if(this.state.recovery)throw new Error('Finish the local reset from NAS before resolving conflicts.');
    if(this.running)throw new Error('Wait for the current sync to finish.');
    if(this.disposed)throw new SyncStoppedError();
    this.started=performance.now();this.client.resetMetrics();
    this.progress={...idleProgress(),phase:'checking',current:path,total:1,lastSuccess:this.state.lastSuccess};
    this.active=this.refreshConflictInternal(path).then(()=>{this.progress.done=1;}).catch(error=>{
      this.progress.phase=this.disposed?'paused':'error';this.progress.error=this.disposed?'':error instanceof Error?error.message:'Could not refresh conflict.';throw error;
    }).finally(()=>{this.active=null;this.emit();});
    this.emit();await this.active;
  }
  private async refreshConflictInternal(path:string,persist=true):Promise<void> {
    const previous=this.state.conflicts[path];if(!previous)throw new ConflictResolutionError('Conflict no longer exists.');
    // Refresh only this path. Re-running ordinary reconciliation could restore
    // the stale conflict and relist tens of thousands of unrelated notes.
    for(let attempt=0;attempt<3;attempt++) {
      if(this.disposed)throw new SyncStoppedError();
      try {
        const remote=await this.client.stat(path);
        if(!remote&&!await this.local.stat(path)){await this.clearAbsentConflict(path,persist);return;}
        if(!remote||remote.directory)throw new ConflictResolutionError('The remote file is unavailable. Check its location on the NAS.');
        const content=this.rules.download(path,remote.size)?await this.download(path,remote.etag):undefined;
        const local=await this.local.stat(path);const localHash=local?await hash(await this.local.read(path)):'';
        if(this.disposed)throw new SyncStoppedError();
        this.tree.record(remote);this.recheck.delete(path);
        let copyPath=previous.copyPath;
        if(content&&await hash(content)===localHash)await this.baseline(path,localHash,remote.etag);
        else {
          if(content&&(!copyPath||!await this.local.stat(copyPath)||!bytesEqual(await this.local.read(copyPath),content))) {
            copyPath=CONFLICT_DIR+'/'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'/'+path.split('/').pop()!;
            await this.local.write(copyPath,content,null);
          }
          this.state.conflicts[path]={path,localHash,remoteEtag:remote.etag,copyPath,at:Date.now(),...(remote.id?{id:remote.id}:{})};
        }
        if(previous.copyPath&&(!this.state.conflicts[path]||previous.copyPath!==copyPath))(this.state.resolvedCopies??=[]).push(previous.copyPath);
        this.fileChanged(path);
        if(persist){await this.save();await this.cleanupConflicts();await this.save();}
        this.progress.phase=this.dirty.size?'retrying':'idle';this.progress.current='';this.emit();return;
      }catch(error){if(!(error instanceof DavError&&error.status===412)||attempt===2)throw error;}
    }
  }
  private async clearAbsentConflict(path:string,persist:boolean):Promise<void> {
    const conflict=this.state.conflicts[path];if(!conflict)return;
    if(conflict.copyPath)(this.state.resolvedCopies??=[]).push(conflict.copyPath);
    this.tree.forget(path);delete this.state.conflicts[path];delete this.state.baselines[path];this.queueParents(path);this.fileChanged(path);
    if(persist){await this.save();await this.cleanupConflicts();await this.save();}
    this.progress.phase=this.dirty.size?'retrying':'idle';this.progress.current='';this.emit();
  }
}
