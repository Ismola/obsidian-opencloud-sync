import assert from 'node:assert/strict';
import { MemoryDav, MemoryVault, encode } from '../tests/helpers';

// Index synthetic listings so the generator does not scan every remote file for
// every folder. XML parsing, hashing and reconciliation still use shipping code.
export class IndexedDav extends MemoryDav {
  private children=new Map<string,Set<string>>();
  private index(path:string):void {const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';let children=this.children.get(parent);if(!children){children=new Set();this.children.set(parent,children);}children.add(path);}
  mkdir(path:string):void {super.mkdir(path);let current='';for(const part of path.split('/').filter(Boolean)){current=current?current+'/'+part:part;this.index(current);}}
  set(path:string,body:string|Uint8Array):void {super.set(path,body);this.index(path);}
  remove(path:string):void {super.remove(path);this.children.get(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'')?.delete(path);}
  get widestFolder():number{return Math.max(...[...this.children.values()].map(children=>children.size));}
  moveFolder(from:string,to:string):string[] {
    assert.ok(this.dirs.has(from)&&!this.dirs.has(to));
    const files=[...this.files.keys()].filter(path=>path.startsWith(from+'/'));
    const dirs=[...this.dirs].filter(path=>path===from||path.startsWith(from+'/'));
    const directoryTags=new Map(dirs.map(path=>[path,this.tags.get(path)]));
    for(const path of dirs){const next=to+path.slice(from.length),id=this.ids.get(path),tag=this.tags.get(path);this.mkdir(next);if(id)this.ids.set(next,id);if(tag)this.tags.set(next,tag);}
    for(const path of files){const next=to+path.slice(from.length),id=this.ids.get(path),tag=this.tags.get(path);this.set(next,this.files.get(path)!);if(id)this.ids.set(next,id);if(tag)this.tags.set(next,tag);this.remove(path);}
    for(const path of dirs){const tag=directoryTags.get(path);if(tag)this.tags.set(to+path.slice(from.length),tag);}
    for(const path of dirs){this.dirs.delete(path);this.tags.delete(path);this.ids.delete(path);this.children.delete(path);}
    this.children.get(from.includes('/')?from.slice(0,from.lastIndexOf('/')):'')?.delete(from);
    this.touch(from);this.tags.delete(from);return files;
  }
  removeFolder(from:string):string[] {
    assert.ok(from&&this.dirs.has(from));const files=[...this.files.keys()].filter(path=>path.startsWith(from+'/'));
    for(const path of files)this.remove(path);
    for(const path of [...this.dirs])if(path===from||path.startsWith(from+'/')){this.dirs.delete(path);this.tags.delete(path);this.ids.delete(path);this.children.delete(path);}
    this.children.get(from.includes('/')?from.slice(0,from.lastIndexOf('/')):'')?.delete(from);this.touch(from);this.tags.delete(from);return files;
  }
  constructor(){
    super();const fallback=this.transport;
    this.transport=async request=>{
      const path=decodeURIComponent(new URL(request.url).pathname.slice(new URL(this.root).pathname.length));
      if(request.method!=='PROPFIND') {
        const target=request.method==='MOVE'?decodeURIComponent(new URL(request.headers.Destination!).pathname.slice(new URL(this.root).pathname.length)):path;
        const parent=target.includes('/')?target.slice(0,target.lastIndexOf('/')):'';
        if(['MKCOL','PUT','MOVE'].includes(request.method)&&!this.dirs.has(parent)){this.calls.push({method:request.method,path});return {status:409,headers:{},data:new ArrayBuffer(0)};}
        return fallback(request);
      }
      this.calls.push({method:'PROPFIND',path,depth:request.headers.Depth});
      if(!this.dirs.has(path)&&!this.files.has(path))return {status:404,headers:{},data:new ArrayBuffer(0)};
      const paths=[path,...(request.headers.Depth==='1'?this.children.get(path)??[]:[])];
      const quote=(s:string)=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
      const xml='<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'+paths.map(p=>'<d:response><d:href>'+this.root+p.split('/').map(encodeURIComponent).join('/')+'</d:href><d:propstat><d:prop><d:getetag>'+quote(this.tags.get(p)??'"0"')+'</d:getetag><d:resourcetype>'+(this.dirs.has(p)?'<d:collection/>':'')+'</d:resourcetype><d:getcontentlength>'+(this.files.get(p)?.length??0)+'</d:getcontentlength>'+(this.ids.has(p)?'<oc:fileid>'+quote(this.ids.get(p)!)+'</oc:fileid>':'')+'</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('')+'</d:multistatus>';
      return {status:207,headers:{},data:encode(xml).buffer as ArrayBuffer};
    };
  }
}


/** Model folder checks without a whole-vault scan for each empty directory. */
export class IndexedMemoryVault extends MemoryVault {
  private sorted:string[]=[];private stamp=-1;private count=-1;
  async removeEmptyFolder(path:string):Promise<boolean|'retry'> {
    if(this.files.has(path))return false;
    if(this.stamp!==this.clock||this.count!==this.files.size){this.sorted=[...this.files.keys()].sort();this.stamp=this.clock;this.count=this.files.size;}
    const prefix=path+'/';let low=0,high=this.sorted.length;
    while(low<high){const middle=(low+high)>>>1;if(this.sorted[middle]!<prefix)low=middle+1;else high=middle;}
    if(this.sorted[low]?.startsWith(prefix))return false;
    for(const child of this.dirs)if(child.startsWith(prefix))return false;
    this.dirs.delete(path);return true;
  }
}
