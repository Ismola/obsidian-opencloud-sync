import { DavClient, DavError } from './dav';
import { Rules } from './rules';
import type { DirectoryCache, RemoteEntry, State } from './types';

export interface ScanProgress { current:string; scanned:number; pending:number; found:number }
export interface ScanResult { changed:Set<string>; complete:boolean; checkpoint:boolean; removedDirectories?:string[]; restarted?:boolean }

/** Bounded, resumable discovery. Partial listings never authorize deletions. */
export class RemoteTree {
  readonly files=new Map<string,RemoteEntry>();
  private observed=new Set<string>();
  private cacheEntries=new WeakMap<DirectoryCache,Map<string,RemoteEntry>>();
  attachmentVersion=0;
  static readonly batchSize=32;
  constructor(private client:DavClient,private state:State,private rules:Rules) {
    // Old note-only caches need one metadata refresh, retaining all baselines.
    if(rules.hasReferencedRules)for(const cache of [...Object.values(state.directories),...Object.values(state.discovery?.directories??{})])if(cache&&cache.attachmentNames===undefined)cache.dirty=true;
    for(const cache of Object.values(state.directories))this.load(cache);
    for(const cache of Object.values(state.discovery?.directories??{}))if(cache)this.load(cache);
  }
  *attachmentPaths():Iterable<string> {
    for(const [folder,cache]of Object.entries(this.state.directories))for(const name of cache.attachmentNames??[])yield folder?folder+'/'+name:name;
  }
  private keep(entry:RemoteEntry):boolean {
    return entry.directory || this.rules.download(entry.path) || !!this.state.baselines[entry.path];
  }
  private load(cache:DirectoryCache):void {
    // Older caches may include every image and unrelated file on the NAS.
    cache.children=cache.children.filter(entry=>this.keep(entry));
    for(const entry of cache.children)if(!entry.directory&&!this.rules.skipDirectory(entry.path.includes('/')?entry.path.slice(0,entry.path.lastIndexOf('/')):''))this.files.set(entry.path,entry);
  }
  private caches(path:string):DirectoryCache[] {
    const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    return [this.state.directories[parent],this.state.discovery?.directories[parent]].filter((cache):cache is DirectoryCache=>!!cache);
  }
  private dirtyParents(path:string):void {
    for(;;){const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';for(const cache of [this.state.directories[parent],this.state.discovery?.directories[parent]])if(cache)cache.dirty=true;if(!parent)break;path=parent;}
  }
  record(entry:RemoteEntry):void {
    this.files.set(entry.path,entry);if(this.incomplete)this.observed.add(entry.path);
    // A fresh per-file validator must survive both the final discovery merge
    // and a restart, without making its whole parent directory appear fresh.
    for(const cache of this.caches(entry.path)) {
      let entries=this.cacheEntries.get(cache);if(!entries){entries=new Map(cache.children.map(child=>[child.path,child]));this.cacheEntries.set(cache,entries);}
      const old=entries.get(entry.path);
      if(!old||old.etag!==entry.etag||old.id!==entry.id||old.size!==entry.size)this.dirtyParents(entry.path);
      if(old){Object.assign(old,entry);if(!entry.id)delete old.id;}else{cache.children.push({...entry});entries.set(entry.path,cache.children[cache.children.length-1]!);}
    }
  }
  forget(path:string):void {
    this.files.delete(path);if(this.incomplete)this.observed.add(path);
    for(const cache of this.caches(path)){const index=cache.children.findIndex(entry=>entry.path===path);if(index>=0){this.dirtyParents(path);cache.children.splice(index,1);}this.cacheEntries.get(cache)?.delete(path);}
  }
  invalidate():void {this.state.directories={};delete this.state.discovery;this.files.clear();this.observed.clear();}
  get incomplete():boolean {return !!this.state.discovery;}
  async scan(notify:(progress:ScanProgress)=>void=()=>{}):Promise<ScanResult> {
    if(!this.state.discovery) {
      const root=await this.client.stat('');if(!root?.directory)throw new Error('The selected remote folder is unavailable.');
      if(this.state.directories['']?.etag===root.etag&&!this.state.directories['']?.dirty)return {changed:new Set(),complete:true,checkpoint:false};
      this.state.discovery={pending:[{path:'',expected:root.etag}],directories:{},scanned:0};
      this.observed.clear();
    }
    const discovery=this.state.discovery;
    // A failed batch leaves its previous checkpoint and complete tree intact.
    const queue=discovery.pending.slice();let head=0;let launched=0;let scanned=0;
    const patches:Record<string,DirectoryCache|null>={};
    const changed=new Set<string>();const found=new Map<string,RemoteEntry>();let newFiles=0;
    const folderIds=new Map<string,string|false>();
    for(const directory of Object.values(this.state.directories))for(const child of directory.children)if(child.directory&&child.id)folderIds.set(child.id,folderIds.has(child.id)?false:child.path);
    const cache=(path:string):DirectoryCache|undefined=>{
      if(Object.prototype.hasOwnProperty.call(patches,path))return patches[path]??undefined;
      if(Object.prototype.hasOwnProperty.call(discovery.directories,path))return discovery.directories[path]??undefined;
      return this.state.directories[path];
    };
    const drop=(prefix:string)=>{
      for(const path of new Set([...Object.keys(this.state.directories),...Object.keys(discovery.directories),...Object.keys(patches)]))
        if(path===prefix||path.startsWith(prefix+'/'))patches[path]=null;
    };
    const relocate=(from:string,to:string,etag:string):boolean=>{
      if(this.state.directories[from]?.etag!==etag||this.state.directories[from]?.dirty)return false;
      const paths=Object.keys(this.state.directories).filter(path=>path===from||path.startsWith(from+'/')).sort((a,b)=>a.length-b.length);
      const included=new Set([to]);
      for(const source of paths) {
        const target=to+source.slice(from.length);
        if(!included.has(target))continue;
        const previous=this.state.directories[source]!;
        if(previous.dirty){queue.push({path:target,expected:previous.etag});continue;}
        const children=previous.children.map(entry=>({...entry,path:to+entry.path.slice(from.length)})).filter(entry=>this.keep(entry)&&!this.rules.skipDirectory(entry.directory?entry.path:target));
        patches[target]={etag:previous.etag,children,...(previous.attachmentNames?{attachmentNames:previous.attachmentNames.slice()}:{})};for(const child of children)if(child.directory)included.add(child.path);
        for(const entry of children)if(!entry.directory){found.set(entry.path,entry);changed.add(entry.path);if(!this.files.has(entry.path))newFiles++;}
      }
      return true;
    };
    const visit=async(path:string,expected:string):Promise<void>=>{
      const old=cache(path);if(old?.etag===expected&&!old.dirty)return;
      let entries:RemoteEntry[];
      try {entries=await this.client.list(path);} catch(error) {
        // A folder may disappear while a large resumable traversal is running.
        // Only its confirmed 404 is handled here; permissions and malformed
        // responses still abort the batch without changing the complete tree.
        if(path&&error instanceof DavError&&error.status===404){drop(path);scanned++;return;}
        throw error;
      }
      const self=entries.find(e=>e.path===path);if(!self?.directory)throw new Error('Incomplete folder metadata.');
      const children=entries.filter(e=>e.path!==path&&this.keep(e)&&!this.rules.skipDirectory(e.directory?e.path:(e.path.includes('/')?e.path.slice(0,e.path.lastIndexOf('/')):'')));
      const previous=new Map(old?.children.map(e=>[e.path,e])??[]);
      const nextPaths=new Set(children.map(e=>e.path));
      for(const entry of old?.children??[])if(entry.directory&&!nextPaths.has(entry.path))drop(entry.path);
      for(const entry of children) {
        const before=previous.get(entry.path);
        if(entry.directory) {
          if(cache(entry.path)?.etag!==entry.etag||cache(entry.path)?.dirty) {
            const source=entry.id?folderIds.get(entry.id):undefined;
            if(!source||source===entry.path||!relocate(source,entry.path,entry.etag))queue.push({path:entry.path,expected:entry.etag});
          }
        } else {
          if(before?.directory)drop(before.path);
          if(!this.files.has(entry.path)&&!found.has(entry.path))newFiles++;
          found.set(entry.path,entry);
          if(!before||before.etag!==entry.etag||before.id!==entry.id)changed.add(entry.path);
        }
      }
      const attachmentNames=this.rules.hasReferencedRules?entries.filter(entry=>!entry.directory&&this.rules.attachmentCandidate(entry.path)).map(entry=>entry.path.slice(path?path.length+1:0)):undefined;
      patches[path]={etag:self.etag,children,...(attachmentNames?{attachmentNames}:{})};scanned++;
      notify({current:path,scanned:discovery.scanned+scanned,pending:queue.length-head,found:this.files.size+newFiles});
    };
    notify({current:'',scanned:discovery.scanned,pending:queue.length,found:this.files.size});
    await new Promise<void>((resolve,reject)=>{
      let active=0;let failure:Error|undefined;
      const pump=()=>{
        const limit=discovery.scanned===0?1:RemoteTree.batchSize;
        while(active<this.client.settings.concurrency&&head<queue.length&&launched<limit&&!failure) {
          const next=queue[head++]!;active++;launched++;
          void visit(next.path,next.expected).then(()=>{active--;pump();},error=>{failure=error instanceof Error?error:new Error('Folder discovery failed.');active--;pump();});
        }
        if(!active){if(failure)reject(failure);else resolve();}
      };
      pump();
    });
    Object.assign(discovery.directories,patches);discovery.pending=queue.slice(head);discovery.scanned+=scanned;
    for(const [path,entry]of found)this.files.set(path,entry);
    if(discovery.pending.length)return {changed,complete:false,checkpoint:true};
    // A folder walk is not a server-side snapshot. Moves made while traversing
    // it can otherwise turn a partial location into authoritative absence.
    // Revisit only changed branches; unchanged directories retain their ETags.
    const root=await this.client.stat('');
    if(!root?.directory)throw new Error('The selected remote folder is unavailable.');
    if(cache('')?.etag!==root.etag||cache('')?.dirty){
      discovery.pending=[{path:'',expected:root.etag}];discovery.restarts=(discovery.restarts??0)+1;
      return {changed,complete:false,checkpoint:true,restarted:true};
    }
    // Only a complete traversal makes absence authoritative.
    const oldFiles=new Set(this.files.keys());
    const removedDirectories=Object.keys(discovery.directories).filter(path=>path&&discovery.directories[path]===null&&this.state.directories[path]);
    for(const [path,directory]of Object.entries(discovery.directories))if(directory)this.state.directories[path]=directory;else delete this.state.directories[path];
    const present=new Set<string>();
    for(const directory of Object.values(this.state.directories))for(const entry of directory.children)if(!entry.directory){present.add(entry.path);if(!this.observed.has(entry.path))this.files.set(entry.path,entry);}
    for(const path of oldFiles)if(!present.has(path)&&!this.observed.has(path)){this.files.delete(path);changed.add(path);}
    for(const path of Object.keys(this.state.baselines))if(!this.files.has(path))changed.add(path);
    // A failed final validator request may resume with no pending folders.
    // Reconstruct unsynchronized jobs rather than losing the discovered files.
    for(const [path,entry]of this.files)if(this.rules.download(path)&&(this.state.baselines[path]?.etag!==entry.etag||this.state.baselines[path]?.id!==entry.id))changed.add(path);
    delete this.state.discovery;
    this.observed.clear();
    this.attachmentVersion++;
    return {changed,complete:true,checkpoint:true,removedDirectories};
  }
}
