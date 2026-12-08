import { DavClient, DavError } from './dav';
import { CONFLICT_DIR, Rules, safePath } from './rules';
import { RemoteTree } from './tree';
import { emptyState, idleProgress } from './types';
import type { Baseline, Conflict, LocalEntry, LocalVault, Progress, Settings, State, Transport } from './types';
import { hash, parallel } from './util';

export function targetKey(settings:Settings):string {
  return JSON.stringify([settings.url.replace(/\/+$/,''),settings.spaceId,settings.remotePath.replace(/^\/+|\/+$/g,''),settings.username,settings.rules]);
}
export class SyncEngine {
  readonly state:State;readonly client:DavClient;readonly tree:RemoteTree;readonly rules:Rules;
  progress:Progress=idleProgress();
  private dirty=new Map<string,number>();private sequence=0;private initialized=false;
  private active:Promise<void>|null=null;private disposed=false;private started=0;
  constructor(readonly settings:Settings,password:string,private local:LocalVault,transport:Transport,
    saved:State|undefined,private persist:(state:State)=>Promise<void>,private notify:(progress:Progress)=>void=()=>{}) {
    this.rules=new Rules(settings.rules,local.excludedPrefixes??[]);
    this.state=saved?.version===1&&saved.target===targetKey(settings)?saved:emptyState(targetKey(settings));
    this.client=new DavClient(settings,password,transport,()=>this.emit());
    this.tree=new RemoteTree(this.client,this.state,this.rules);
    this.progress.lastSuccess=this.state.lastSuccess;
  }
  mark(path:string):void {safePath(path);if(this.rules.mode(path)!=='ignore')this.dirty.set(path,++this.sequence);}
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
    const locals=this.local.list();const present=new Set<string>();
    for(const file of locals) {
      present.add(file.path);const base=this.state.baselines[file.path];
      if(this.rules.mode(file.path)!=='ignore'&&(!base||base.mtime!==file.mtime||base.size!==file.size))this.mark(file.path);
    }
    for(const path of Object.keys(this.state.baselines))if(!present.has(path)||!this.tree.files.has(path))this.mark(path);
    // Resume remote files whose previous download failed before a restart.
    for(const [path,remote] of this.tree.files)if(this.rules.download(path)&&this.state.baselines[path]?.etag!==remote.etag)this.mark(path);
    this.initialized=true;
  }
  sync():Promise<void> {
    if(this.disposed)return Promise.resolve();
    if(this.active)return this.active;
    this.active=this.cycle().finally(()=>{this.active=null;});return this.active;
  }
  stop():void {this.disposed=true;}
  get running():boolean{return this.active!==null;}
  get pending():number{return this.dirty.size;}
  async flush():Promise<void>{await this.active;}
  private async cycle():Promise<void> {
    this.started=performance.now();this.client.resetMetrics();this.progress={...idleProgress(),phase:'checking',lastSuccess:this.state.lastSuccess};this.emit();
    let needsSave=!this.initialized;
    try {
      await this.initialize();
      const previousRoot=this.state.directories['']?.etag;
      const changed=await this.tree.scan();
      needsSave ||= previousRoot!==this.state.directories['']?.etag;
      for(const path of changed)this.mark(path);
      const jobs=[...this.dirty.entries()];this.progress.total=jobs.length;
      needsSave ||= jobs.length>0;
      // Large remote disappearance must be reviewed rather than mass-deleted.
      const disappeared=jobs.filter(([path])=>this.rules.mode(path)==='both'&&this.state.baselines[path]&&!this.tree.files.has(path));
      if(this.settings.syncDeletions&&disappeared.length>=10&&disappeared.length>Object.keys(this.state.baselines).length/4)throw new Error('Many remote notes disappeared. Deletions are paused; review the server and disable deletion propagation.');
      await parallel(jobs,this.settings.concurrency,async([path,revision])=>{
        if(this.disposed)return;
        try {await this.reconcile(path);if(this.dirty.get(path)===revision)this.dirty.delete(path);this.progress.done++;this.emit();}
        catch(error){if(error instanceof DavError&&[409,412].includes(error.status))this.tree.invalidate();throw error;}
      });
      this.state.lastSuccess=Date.now();this.progress.lastSuccess=this.state.lastSuccess;
      this.progress.phase='idle';this.progress.current='';this.progress.error='';
    } catch(error) {
      this.progress.phase='error';this.progress.error=error instanceof Error?error.message:'Synchronization failed.';
    } finally {if(needsSave)await this.persist(this.state);this.emit();}
  }
  private async currentHash(path:string,entry:LocalEntry,base?:Baseline):Promise<string> {
    if(base&&base.mtime===entry.mtime&&base.size===entry.size&&!this.dirty.has(path))return base.hash;
    return hash(await this.local.read(path));
  }
  private async baseline(path:string,contentHash:string,etag:string):Promise<void> {
    const info=await this.local.stat(path);
    if(info)this.state.baselines[path]={hash:contentHash,etag,mtime:info.mtime,size:info.size};
    delete this.state.conflicts[path];
  }
  private async reconcile(path:string):Promise<void> {
    const mode=this.rules.mode(path);if(mode==='ignore')return;
    const remote=this.tree.files.get(path);const local=await this.local.stat(path);const base=this.state.baselines[path];
    if(this.state.conflicts[path])return;
    const canUpload=!!local&&this.rules.upload(path,this.local.embedded(path));
    const canDownload=this.rules.download(path);
    if(!local&&!remote) {delete this.state.baselines[path];return;}
    if(!local&&remote) {
      if(base&&this.settings.syncDeletions&&mode==='both') {
        if(remote.etag!==base.etag){await this.conflict(path,'',remote.etag,canDownload);return;}
        await this.client.archive(path,remote.etag);this.tree.files.delete(path);delete this.state.baselines[path];return;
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
        await this.local.trash(path);delete this.state.baselines[path];return;
      }
      if(canUpload&&(!base||localHash!==base.hash))await this.push(path,localHash);
      return;
    }
    if(!base) {
      if(!canDownload) {if(canUpload)await this.conflict(path,localHash,remote.etag,false);return;}
      const content=await this.client.download(path,remote.etag);
      if(await hash(content)===localHash)await this.baseline(path,localHash,remote.etag);
      else await this.conflict(path,localHash,remote.etag,true,content);
      return;
    }
    const localChanged=localHash!==base.hash;const remoteChanged=remote.etag!==base.etag;
    if(localChanged&&remoteChanged){await this.conflict(path,localHash,remote.etag,canDownload);return;}
    if(remoteChanged) {if(canDownload)await this.pull(path,remote.etag,localHash);else if(canUpload)await this.conflict(path,localHash,remote.etag,false);return;}
    if(localChanged&&canUpload){await this.push(path,localHash,remote.etag);return;}
    // Refresh changed local timestamps without re-reading them on the next poll.
    if(!localChanged&&(local.mtime!==base.mtime||local.size!==base.size))await this.baseline(path,localHash,remote.etag);
  }
  private async push(path:string,expectedHash:string,etag?:string):Promise<void> {
    this.progress.phase='uploading';this.progress.current=path;this.emit();
    const content=await this.local.read(path);if(await hash(content)!==expectedHash){this.mark(path);return;}
    const uploaded=await this.client.upload(path,content,etag);this.tree.files.set(path,uploaded);
    // A newer local edit must remain queued, even if it occurred during PUT.
    const current=await this.local.stat(path);
    if(current&&await hash(await this.local.read(path))===expectedHash)await this.baseline(path,expectedHash,uploaded.etag);
    else {this.state.baselines[path]={hash:expectedHash,etag:uploaded.etag,mtime:-1,size:content.length};this.mark(path);}
    this.progress.uploads++;
  }
  private async pull(path:string,etag:string,expectedLocalHash:string|null):Promise<void> {
    this.progress.phase='downloading';this.progress.current=path;this.emit();
    const content=await this.client.download(path,etag);const current=await this.local.stat(path);
    if((expectedLocalHash===null&&current)||(expectedLocalHash!==null&&(!current||await hash(await this.local.read(path))!==expectedLocalHash))) {
      await this.conflict(path,current?await hash(await this.local.read(path)):'',etag,true,content);return;
    }
    const expected=current?await this.local.read(path):null;
    if(expected&&await hash(expected)!==expectedLocalHash){this.mark(path);return;}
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
      const bytes=content??await this.client.download(path,etag);
      const filename=path.split('/').pop()!;
      copyPath=CONFLICT_DIR+'/'+Date.now()+'-'+crypto.randomUUID().slice(0,8)+'/'+filename;
      await this.local.write(copyPath,bytes);
    }
    this.state.conflicts[path]={path,localHash,remoteEtag:etag,copyPath,at:Date.now()};this.emit();
  }
  async resolve(path:string,choice:'local'|'remote'):Promise<void> {
    if(this.running)throw new Error('Wait for the current sync to finish.');
    this.active=this.resolveInternal(path,choice).finally(()=>{this.active=null;});
    return this.active;
  }
  private async resolveInternal(path:string,choice:'local'|'remote'):Promise<void> {
    const conflict=this.state.conflicts[path];if(!conflict)throw new Error('Conflict no longer exists.');
    const remote=await this.client.stat(path);
    if(!remote||remote.etag!==conflict.remoteEtag)throw new Error('The remote file changed again. Refresh the conflict before resolving.');
    const local=await this.local.stat(path);
    const localHash=local?await hash(await this.local.read(path)):'';
    if(localHash!==conflict.localHash)throw new Error('The local file changed again. Refresh the conflict before resolving.');
    if(choice==='local') {
      if(!local||!this.rules.upload(path,this.local.embedded(path)))throw new Error('This file cannot be uploaded under the current rules.');
      await this.push(path,localHash,remote.etag);
    } else {
      if(!this.rules.download(path))throw new Error('Downloading this file is disabled by its rule.');
      await this.pull(path,remote.etag,local?localHash:null);
    }
    delete this.state.conflicts[path];await this.persist(this.state);this.emit();
  }
  async refreshConflict(path:string):Promise<void> {
    if(this.running)throw new Error('Wait for the current sync to finish.');
    delete this.state.conflicts[path];this.mark(path);this.tree.invalidate();await this.sync();
  }
}
