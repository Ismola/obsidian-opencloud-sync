import { DavClient } from './dav';
import { Rules } from './rules';
import type { DirectoryCache, RemoteEntry, State } from './types';

/** Transactional directory discovery. Unchanged trees use one metadata request. */
export class RemoteTree {
  readonly files=new Map<string,RemoteEntry>();
  constructor(private client:DavClient,private state:State,private rules:Rules) {
    for(const cache of Object.values(state.directories))for(const entry of cache.children)if(!entry.directory&&!rules.skipDirectory(entry.path.includes('/')?entry.path.slice(0,entry.path.lastIndexOf('/')):''))this.files.set(entry.path,entry);
  }
  invalidate():void {this.state.directories={};}
  async scan():Promise<Set<string>> {
    const root=await this.client.stat('');if(!root?.directory)throw new Error('The selected remote folder is unavailable.');
    if(this.state.directories['']?.etag===root.etag)return new Set();
    const changed=new Set<string>();
    const rebuilding=!this.state.directories[''];
    if(rebuilding)for(const path of [...this.files.keys(),...Object.keys(this.state.baselines)])changed.add(path);
    const pendingDirectories=new Map<string,DirectoryCache|null>();
    const pendingFiles=new Map<string,RemoteEntry|null>();
    const drop=(prefix:string)=>{
      for(const path of this.files.keys())if(path===prefix||path.startsWith(prefix+'/')){pendingFiles.set(path,null);changed.add(path);}
      for(const path of Object.keys(this.state.directories))if(path===prefix||path.startsWith(prefix+'/'))pendingDirectories.set(path,null);
    };
    const queue:{path:string;expected:string}[]=[{path:'',expected:root.etag}];
    const visit=async(path:string,expected:string):Promise<void>=>{
      const old=this.state.directories[path];if(old?.etag===expected)return;
      const entries=await this.client.list(path);
      const self=entries.find(e=>e.path===path);if(!self?.directory)throw new Error('Incomplete folder metadata.');
      const children=entries.filter(e=>e.path!==path&&!this.rules.skipDirectory(e.directory?e.path:(e.path.includes('/')?e.path.slice(0,e.path.lastIndexOf('/')):'')));
      const oldByPath=new Map(old?.children.map(e=>[e.path,e])??[]);
      const nextPaths=new Set(children.map(e=>e.path));
      for(const previous of old?.children??[])if(!nextPaths.has(previous.path)) {
        if(previous.directory)drop(previous.path);else{changed.add(previous.path);pendingFiles.set(previous.path,null);}
      }
      for(const entry of children) {
        const previous=oldByPath.get(entry.path);
        if(entry.directory) {
          if(previous&&!previous.directory){pendingFiles.set(entry.path,null);changed.add(entry.path);}
          if(this.state.directories[entry.path]?.etag!==entry.etag)queue.push({path:entry.path,expected:entry.etag});
        } else {
          if(previous?.directory)drop(previous.path);
          if(!previous||previous.etag!==entry.etag){changed.add(entry.path);pendingFiles.set(entry.path,entry);}
        }
      }
      pendingDirectories.set(path,{etag:self.etag,children});
    };
    // A single queue bounds discovery across the entire tree, including deep
    // hierarchies, rather than multiplying concurrency at every depth.
    await new Promise<void>((resolve,reject)=>{
      let active=0;let failure:unknown;
      const pump=()=>{
        while(active<this.client.settings.concurrency&&queue.length&&!failure) {
          const next=queue.shift()!;active++;
          void visit(next.path,next.expected).then(()=>{active--;pump();},error=>{failure=error;active--;pump();});
        }
        if(!active){if(failure)reject(failure);else if(!queue.length)resolve();}
      };
      pump();
    });
    // Commit only when every requested listing has passed validation.
    if(rebuilding)this.files.clear();
    for(const [path,entry] of pendingFiles)if(entry)this.files.set(path,entry);else this.files.delete(path);
    for(const [path,cache]of pendingDirectories)if(cache)this.state.directories[path]=cache;else delete this.state.directories[path];
    return changed;
  }
}
