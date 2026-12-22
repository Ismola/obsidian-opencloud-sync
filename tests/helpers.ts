import type { LocalEntry, LocalVault, Settings, TransferRequest, TransferResponse } from '../src/types';
import { DEFAULTS } from '../src/types';
import { bytesEqual } from '../src/util';
import { generatedConflictFolder } from '../src/rules';
export const encode=(s:string):Uint8Array=>new TextEncoder().encode(s);
export const decode=(s:Uint8Array):string=>new TextDecoder().decode(s);
export const settings=():Settings=>({...structuredClone(DEFAULTS),enabled:true,url:'https://test.example.com',spaceId:'storage$space',username:'test-user',remotePath:'/Test',secretName:'fake-test-secret'});
export class MemoryVault implements LocalVault {
  excludedPrefixes?:string[];
  files=new Map<string,{data:Uint8Array;mtime:number;embedded:boolean}>();reads=0;writes=0;clock=1;
  dirs=new Set<string>();moves=0;
  set(path:string,body:string|Uint8Array,embedded=false):void {let parent=path;while(parent.includes('/')){parent=parent.slice(0,parent.lastIndexOf('/'));this.dirs.add(parent);}this.files.set(path,{data:typeof body==='string'?encode(body):body.slice(),mtime:++this.clock,embedded});}
  list():LocalEntry[]{return [...this.files].map(([path,e])=>({path,mtime:e.mtime,size:e.data.length,embedded:e.embedded}));}
  async stat(path:string):Promise<LocalEntry|null>{const e=this.files.get(path);return e?{path,mtime:e.mtime,size:e.data.length,embedded:e.embedded}:null;}
  async read(path:string):Promise<Uint8Array>{this.reads++;const e=this.files.get(path);if(!e)throw new Error('Missing local file');return e.data.slice();}
  async write(path:string,data:Uint8Array,expected?:Uint8Array|null):Promise<void>{
    const existing=this.files.get(path);
    if(expected===null&&existing)throw new Error('Local file appeared');
    if(expected&&(!existing||!bytesEqual(existing.data,expected)))throw new Error('Local file changed');
    this.writes++;this.set(path,data);
  }
  async trash(path:string):Promise<void>{this.files.delete(path);}
  async remove(path:string,expected:Uint8Array):Promise<void>{if(!bytesEqual(await this.read(path),expected))throw new Error('Local file changed');this.files.delete(path);}
  async move(from:string,to:string,expected:Uint8Array):Promise<void>{if(this.files.has(to)||!bytesEqual(await this.read(from),expected))throw Error('Local move changed');const file=this.files.get(from)!;this.set(to,file.data,file.embedded);this.files.delete(from);this.moves++;}
  async removeEmptyFolder(path:string):Promise<boolean|'retry'>{
    if(this.files.has(path)||[...this.files.keys(),...this.dirs].some(p=>p.startsWith(path+'/')))return false;
    this.dirs.delete(path);return true;
  }
  async resetContent(stopped:()=>boolean,progress:(path:string)=>void,keep?:ReadonlySet<string>):Promise<void>{
    const config=this.excludedPrefixes?.[0]??'.obsidian';
    for(const path of [...this.files.keys()])if(path!==config&&!path.startsWith(config+'/')&&!keep?.has(path)){
      if(stopped())throw new Error('Stopped');this.files.delete(path);progress(path);
    }
    const keptFolders=new Set<string>();for(let path of keep??[])while(path.includes('/')){path=path.slice(0,path.lastIndexOf('/'));if(keptFolders.has(path))break;keptFolders.add(path);}
    for(const path of [...this.dirs])if(path!==config&&!path.startsWith(config+'/')&&!config.startsWith(path+'/')&&!keptFolders.has(path))this.dirs.delete(path);
  }
  async cleanupConflicts(activeCopies:string[],resolvedCopies?:string[]):Promise<void>{
    for(const path of [...this.files.keys()]) {
      const folder=path.slice(0,path.lastIndexOf('/'));
      if((!resolvedCopies||resolvedCopies.includes(path))&&generatedConflictFolder(folder)&&!activeCopies.some(p=>p.startsWith(folder+'/'))&&[...this.files.keys()].filter(p=>p.startsWith(folder+'/')).length===1)this.files.delete(path);
    }
  }
  embedded(path:string):boolean{return this.files.get(path)?.embedded??false;}
  text(path:string):string{return decode(this.files.get(path)!.data);}
}
const xml=(s:string)=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
export class MemoryDav {
  ids=new Map<string,string>();private identity=0;
  files=new Map<string,Uint8Array>();dirs=new Set(['']);tags=new Map([['','"0"']]);clock=0;
  calls:{method:string;path:string;depth?:string}[]=[];
  failPath:string|null=null;malformed=false;ignorePutCondition=false;ignoreMoveCondition=false;
  afterGet:((path:string)=>void)|null=null;
  root='https://test.example.com/remote.php/dav/spaces/storage%24space/Test/';
  touch(path:string):void {const value='"'+(++this.clock)+'"';this.tags.set(path,value);let p=path;while(p.includes('/')){p=p.slice(0,p.lastIndexOf('/'));this.tags.set(p,value);}this.tags.set('',value);}
  mkdir(path:string):void {let current='';for(const part of path.split('/').filter(Boolean)){current=current?current+'/'+part:part;this.dirs.add(current);if(!this.ids.has(current))this.ids.set(current,'resource-'+(++this.identity));if(!this.tags.has(current))this.touch(current);}}
  set(path:string,body:string|Uint8Array):void{if(!this.ids.has(path))this.ids.set(path,'resource-'+(++this.identity));this.mkdir(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'');this.files.set(path,typeof body==='string'?encode(body):body.slice());this.touch(path);}
  remove(path:string):void{this.ids.delete(path);this.files.delete(path);this.touch(path);this.tags.delete(path);}
  reset():void{this.calls=[];}
  private response(status:number,data:string|Uint8Array='',headers:Record<string,string>={}):TransferResponse {
    const b=typeof data==='string'?encode(data):data;return {status,headers,data:b.slice().buffer as ArrayBuffer};
  }
  transport=async(request:TransferRequest):Promise<TransferResponse>=>{
    const relative=(url:string)=>decodeURIComponent(new URL(url).pathname.slice(new URL(this.root).pathname.length));
    const path=relative(request.url);
    const method=request.method;this.calls.push({method,path,depth:request.headers.Depth});
    if(this.failPath===path)return this.response(403);
    const exists=this.files.has(path)||this.dirs.has(path);
    if(method==='PROPFIND') {
      if(!exists)return this.response(404);
      if(this.malformed)return this.response(207,'<not-xml');
      const paths=[path];
      if(request.headers.Depth==='1')for(const candidate of [...this.dirs,...this.files.keys()])if(candidate!==path&&(candidate.includes('/')?candidate.slice(0,candidate.lastIndexOf('/')):'')===path)paths.push(candidate);
      return this.response(207,'<d:multistatus xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns">'+paths.map(p=>'<d:response><d:href>'+this.root+p.split('/').map(encodeURIComponent).join('/')+'</d:href><d:propstat><d:prop><d:getetag>'+xml(this.tags.get(p)??'"0"')+'</d:getetag><d:resourcetype>'+(this.dirs.has(p)?'<d:collection/>':'')+'</d:resourcetype><d:getcontentlength>'+(this.files.get(p)?.length??0)+'</d:getcontentlength>'+ (this.ids.has(p)?'<oc:fileid>'+xml(this.ids.get(p)!)+'</oc:fileid>':'')+'</d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('')+'</d:multistatus>');
    }
    if(method==='MKCOL'){if(exists)return this.response(405);this.mkdir(path);return this.response(201);}
    if(method==='PUT') {
      const match=request.headers['If-Match'];if(!this.ignorePutCondition&&match&&match!==this.tags.get(path))return this.response(412);
      const body=typeof request.body==='string'?encode(request.body):new Uint8Array(request.body??new ArrayBuffer(0));this.set(path,body);return this.response(exists?204:201,'',{etag:this.tags.get(path)!});
    }
    if(method==='GET') {
      const bytes=this.files.get(path);if(!bytes)return this.response(404);
      if(request.headers['If-Match']&&request.headers['If-Match']!==this.tags.get(path))return this.response(412);
      const response=this.response(200,bytes,{etag:this.tags.get(path)!});this.afterGet?.(path);return response;
    }
    if(method==='MOVE') {
      if(!exists)return this.response(404);
      const dest=relative(request.headers.Destination!);
      if(!this.ignoreMoveCondition&&request.headers.Overwrite==='F'&&(this.files.has(dest)||this.dirs.has(dest)))return this.response(412);
      const data=this.files.get(path)!,id=this.ids.get(path);this.remove(path);this.set(dest,data);if(id)this.ids.set(dest,id);return this.response(201,'',{etag:this.tags.get(dest)!});
    }
    if(method==='DELETE'){if(!exists)return this.response(404);this.remove(path);return this.response(204);}
    return this.response(405);
  };
}
