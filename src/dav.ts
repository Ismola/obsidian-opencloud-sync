import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { RemoteEntry, Settings, TransferRequest, TransferResponse, Transport } from './types';
import { INTERNAL, safePath } from './rules';
import { arrayBuffer, bytesEqual, SyncStoppedError } from './util';

const BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:" xmlns:oc="http://owncloud.org/ns"><d:prop><d:getetag/><d:resourcetype/><d:getcontentlength/><oc:fileid/></d:prop></d:propfind>';
const parser=new XMLParser({removeNSPrefix:true, ignoreAttributes:false, processEntities:false, parseTagValue:false, trimValues:true});
const decodeXml=(s:string)=>s.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const items = <T>(value:T|T[]|undefined):T[] => value===undefined?[]:Array.isArray(value)?value:[value];
function missingParentMetadata(response:TransferResponse):boolean {
  if(response.status!==500||response.data.byteLength>16384)return false;
  const xml=new TextDecoder().decode(response.data);
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)return false;
  try {
    const message=(parser.parse(xml) as {error?:{message?:unknown}}).error?.message;
    return typeof message==='string'&&/\bMissing parent ID on node\b/.test(message);
  } catch{return false;}
}
export class DavError extends Error {
  constructor(public status:number,readonly method='',readonly path='',readonly requestId='',readonly metadataInvalid=false) {
    super(`OpenCloud returned HTTP ${status}.${method?` ${method} /${path}`:''}${requestId?` (request ${requestId})`:''}${metadataInvalid?' OpenCloud cannot read the parent metadata for this path (Missing parent ID on node). Server repair is required; this file remains queued.':''}`);
  }
  get transient():boolean{return !this.metadataInvalid&&(this.status===429||(this.status>=500&&this.status<600));}
}
export class DavConnectionError extends DavError {
  constructor(method:string,path:string,timeoutMs=0){
    super(0,method,path);
    this.message=(timeoutMs?`OpenCloud did not respond within ${Math.ceil(timeoutMs/1000)} seconds.`:'OpenCloud connection was interrupted.')+' '+method+' /'+path;
  }
  override get transient():boolean{return true;}
}
function transferTimeout(bytes:number):number {return Math.min(300000,Math.max(30000,Number.isFinite(bytes)&&bytes>0?Math.ceil(bytes/65536)*1000+10000:0));}
export class DavDownloadVersionError extends DavError {
  constructor(path:string,etag:string|undefined){
    super(412,'GET',path);
    // This is a client-side verification failure after HTTP 200, not a 412
    // returned by OpenCloud. Keep the same bounded reconciliation behavior.
    this.message=`Download version could not be verified. GET /${path}. `+(etag?.startsWith('W/')
      ?'A proxy returned a weak ETag. Disable caching and content transformations for WebDAV.'
      :!etag?'The download has no ETag. Check proxy caching and content transformations.'
      :'The download ETag differs from the listed version; the file remains queued.');
  }
}
export class DavDownloadLimitError extends DavError {
  constructor(path:string){super(0,'GET',path);this.message=`Download exceeds the configured size limit. GET /${path}. The local file was preserved; check the server metadata or raise this rule's limit.`;}
}
export class DavClient {
  readonly root: string; requests=0; bytes=0;
  private auth: string; private ensured=new Set<string>();
  private ensuring=new Map<string,Promise<void>>();
  private retryAt=0;
  private inFlight=0;private waiters=new Set<()=>void>();
  private parallelism:number;private recoverAt=0;private successes=0;
  private cancellation=new AbortController();
  constructor(readonly settings:Settings, password:string, private transport:Transport, private tick:()=>void=()=>{},private stages:string[]=[]) {
    this.parallelism=Math.max(1,settings.concurrency);
    const origin=new URL(settings.url);
    if(origin.protocol!=='https:' && !(origin.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(origin.hostname)))throw new Error('Use HTTPS for your OpenCloud server.');
    if(origin.username||origin.password||origin.search||origin.hash)throw new Error('Use a server URL without embedded credentials or query parameters.');
    const root=settings.remotePath.replace(/^\/+|\/+$/g,'');safePath(root,true);
    if(!settings.spaceId || /[\/\\?#\x00-\x1f]/.test(settings.spaceId))throw new Error('Enter a valid Space ID.');
    this.root=origin.toString().replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(settings.spaceId)+(root?'/'+root.split('/').map(encodeURIComponent).join('/'):'');
    this.auth='Basic '+btoa(Array.from(new TextEncoder().encode(settings.username+':'+password),c=>String.fromCharCode(c)).join(''));
  }
  url(path:string):string {safePath(path,true);return this.root+'/'+path.split('/').map(encodeURIComponent).join('/');}
  resetMetrics():void {this.requests=0;this.bytes=0;}
  get concurrency():number{return this.parallelism;}
  private failure(response:TransferResponse,method:string,path:string):DavError {
    const id=response.headers['x-request-id']??response.headers['request-id']??'';
    return new DavError(response.status,method,path,/^[a-zA-Z0-9_./:-]{1,128}$/.test(id)?id:'',missingParentMetadata(response));
  }
  stop():void {this.cancellation.abort();}
  get pendingStages():number{return this.stages.length;}
  private forgetStage(path:string):void {const index=this.stages.indexOf(path);if(index>=0)this.stages.splice(index,1);}
  private async cleanStage(path:string):Promise<void> {
    // Only UUIDs allocated by this client are tracked. Never enumerate or purge
    // the shared staging directory: another client may be uploading there.
    if(!/^\.opencloud-sync\/staging\/[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(path)){this.forgetStage(path);return;}
    const metadata=await this.stat(path);
    if(metadata&&!metadata.directory)await this.remove(path,metadata.etag);
    this.forgetStage(path);
  }
  async cleanupStages():Promise<boolean> {
    const before=this.stages.length;
    for(const path of this.stages.slice(0,8))try{await this.cleanStage(path);}catch(error){if(error instanceof SyncStoppedError)throw error;break;}
    return this.stages.length!==before;
  }
  private async wait(ms:number):Promise<void> {
    if(this.cancellation.signal.aborted)throw new SyncStoppedError();
    if(ms<=0)return;
    const signal=this.cancellation.signal;
    await new Promise<void>((resolve,reject)=>{
      const done=()=>{globalThis.clearTimeout(timer);signal.removeEventListener('abort',cancel);resolve();};
      const cancel=()=>{globalThis.clearTimeout(timer);signal.removeEventListener('abort',cancel);reject(new SyncStoppedError());};
      const timer=globalThis.setTimeout(done,ms);signal.addEventListener('abort',cancel,{once:true});
    });
  }
  private async acquire():Promise<void> {
    for(;;) {
      if(this.cancellation.signal.aborted)throw new SyncStoppedError();
      while(this.retryAt>performance.now())await this.wait(this.retryAt-performance.now());
      if(this.inFlight<this.parallelism){this.inFlight++;return;}
      const signal=this.cancellation.signal;
      await new Promise<void>((resolve,reject)=>{
        const wake=()=>{this.waiters.delete(wake);signal.removeEventListener('abort',cancel);resolve();};
        const cancel=()=>{this.waiters.delete(wake);signal.removeEventListener('abort',cancel);reject(new SyncStoppedError());};
        this.waiters.add(wake);signal.addEventListener('abort',cancel,{once:true});
      });
    }
  }
  private async transfer(request:TransferRequest,timeoutMs:number):Promise<TransferResponse> {
    const signal=this.cancellation.signal;
    if(signal.aborted)return Promise.reject(new SyncStoppedError());
    let cancel=()=>{};let timer:ReturnType<typeof globalThis.setTimeout>|undefined;
    const path=decodeURIComponent(new URL(request.url).pathname.slice(new URL(this.root).pathname.length)).replace(/^\/+/,'');
    try {return await new Promise<TransferResponse>((resolve,reject)=>{
      cancel=()=>reject(new SyncStoppedError());
      timer=globalThis.setTimeout(()=>reject(new DavConnectionError(request.method,path,timeoutMs)),timeoutMs);
      signal.addEventListener('abort',cancel,{once:true});
      // Obsidian requestUrl has no abort API. Ignore an in-flight response after
      // cancellation, release the engine immediately, and start no more work.
      void Promise.resolve().then(()=>{if(signal.aborted)throw new SyncStoppedError();return this.transport(request);}).then(resolve,error=>reject(error instanceof SyncStoppedError?error:new DavConnectionError(request.method,path)));
    });} finally {if(timer!==undefined)globalThis.clearTimeout(timer);signal.removeEventListener('abort',cancel);}
  }
  async request(method:string,path:string,headers:Record<string,string>={},body?:string|ArrayBuffer,timeoutMs?:number):Promise<TransferResponse> {
    const size=body instanceof ArrayBuffer?body.byteLength:typeof body==='string'?body.length:0;
    return this.send({url:this.url(path),method,headers:{Authorization:this.auth,...headers},body},timeoutMs??transferTimeout(size));
  }
  private async send(request:TransferRequest,timeoutMs:number):Promise<TransferResponse> {
    for(let attempt=0;;attempt++) {
      if(this.cancellation.signal.aborted)throw new SyncStoppedError();
      await this.acquire();
      try {
        this.requests++;this.tick();
        const response=await this.transfer(request,timeoutMs);
        response.headers=Object.fromEntries(Object.entries(response.headers).map(([k,v])=>[k.toLowerCase(),v]));
        this.bytes+=response.data.byteLength;this.tick();
        // This is a persistent storage metadata failure, not overload. Repeating
        // the same request or reducing concurrency cannot repair it. Retain its
        // job and report only an allowlisted diagnosis, never the raw body.
        if(missingParentMetadata(response))return response;
        // DELETE/MOVE can commit before an error response. Reconcile with fresh
        // metadata instead of repeating either non-idempotent operation. A MOVE
        // retry would turn an accepted creation into a misleading source 404.
        if(response.status===429||response.status>=500) {
          this.parallelism=Math.max(1,Math.floor(this.parallelism/2));this.successes=0;this.recoverAt=performance.now()+60000;
          const hint=response.headers['retry-after'];
          const requested=hint?(/^[\d.]+$/.test(hint)?Number(hint)*1000:Date.parse(hint)-Date.now()):0;
          const delay=Math.min(300000,Math.max(Number.isFinite(requested)?requested:0,250*3**attempt*(.8+Math.random()*.4)));
          // Share the server cooldown with sibling workers and add jitter so
          // reconnecting devices do not retry in lockstep. Pause remains immediate.
          this.retryAt=Math.max(this.retryAt,performance.now()+delay);
          if(!['DELETE','MOVE'].includes(request.method)&&attempt<2)continue;
        } else if(response.status>=200&&response.status<400&&this.parallelism<this.settings.concurrency) {
          if(++this.successes>=20&&performance.now()>=this.recoverAt){this.parallelism++;this.successes=0;this.recoverAt=performance.now()+60000;}
        }
        return response;
      } finally {this.inFlight--;for(const wake of this.waiters)wake();}
    }
  }
  async ensureRoot():Promise<void> {
    const response=await this.request('PROPFIND','',{Depth:'0','Content-Type':'application/xml'},BODY);
    if(response.status===404)throw new Error('The remote folder does not exist. Create the chosen folder in OpenCloud first.');
    if(response.status!==207)throw this.failure(response,'PROPFIND','');
    this.parse(response,'');this.ensured.add('');
  }
  async ensureDirectory(path:string):Promise<void> {
    safePath(path,true);if(this.ensured.has(path))return;
    const pending=this.ensuring.get(path);if(pending)return pending;
    const create=(async()=>{
      const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
      if(path){await this.ensureDirectory(parent);const response=await this.request('MKCOL',path);if(![201,405].includes(response.status))throw this.failure(response,'MKCOL',path);}
      this.ensured.add(path);
    })();
    this.ensuring.set(path,create);
    try{await create;}finally{this.ensuring.delete(path);}
  }
  forgetParent(path:string):void {
    let parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    if(parent)for(const directory of this.ensured)if(directory===parent||directory.startsWith(parent+'/'))this.ensured.delete(directory);
    // A NAS move may remove the entire branch. Keeping an ensured ancestor
    // would make every attempt to recreate its children fail with HTTP 409.
    while(parent){this.ensured.delete(parent);parent=parent.includes('/')?parent.slice(0,parent.lastIndexOf('/')):'';}
  }
  private parse(response:TransferResponse, directory:string):RemoteEntry[] {
    const xml=new TextDecoder().decode(response.data);
    if(/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)throw new Error('Invalid WebDAV XML; synchronization stopped.');
    const document=parser.parse(xml) as {multistatus?:{response?:unknown[]|unknown}};
    const responses=items(document.multistatus?.response) as Record<string,unknown>[];
    if(!responses.length)throw new Error('Empty WebDAV listing; synchronization stopped.');
    const root=new URL(this.root);const base=root.pathname;const decodedBase=decodeURIComponent(base);
    const seen=new Set<string>();const result:RemoteEntry[]=[];
    for(const r of responses) {
      if(typeof r.href!=='string')throw new Error('Missing WebDAV resource path.');
      const href=new URL(decodeXml(r.href),this.root+'/');
      if(href.origin!==root.origin)throw new Error('WebDAV returned a different server.');
      let decoded:string;
      try{decoded=decodeURIComponent(href.pathname);}catch{throw new Error('Invalid encoded WebDAV path.');}
      if(decoded!==decodedBase && decoded!==decodedBase+'/' && !decoded.startsWith(decodedBase+'/'))throw new Error('WebDAV returned a path outside the selected folder.');
      const path=decoded.slice(decodedBase.length).replace(/^\/+|\/+$/g,'');safePath(path,true);
      if(path!==directory && (path.includes('/')?path.slice(0,path.lastIndexOf('/')):'')!==directory)throw new Error('WebDAV listing escaped the requested directory.');
      if(seen.has(path))throw new Error('Duplicate WebDAV path.');seen.add(path);
      const successful=items(r.propstat as Record<string,unknown>|Record<string,unknown>[]).filter(s=>typeof s.status==='string'&&/\s200\s/.test(s.status));
      const prop=Object.assign({},...successful.map(s=>s.prop)) as Record<string,unknown>;
      if(typeof prop.getetag!=='string'||!prop.getetag)throw new Error('Missing ETag or incomplete WebDAV listing.');
      const etag=decodeXml(prop.getetag);
      if(!/^"[^"\r\n]*"$/.test(etag))throw new Error('The server must provide strong, quoted ETags.');
      const type=prop.resourcetype;
      const isDirectory=!!type&&typeof type==='object'&&'collection' in type;
      const id=typeof prop.fileid==='string'&&prop.fileid.length<=1024&&!/[\x00-\x1f\x7f]/.test(prop.fileid)?decodeXml(prop.fileid):undefined;
      result.push({path,etag,directory:isDirectory,size:Number(prop.getcontentlength||0),...(id?{id}:{})});
      if(isDirectory)this.ensured.add(path);
    }
    if(!result.some(entry=>entry.path===directory))throw new Error('Incomplete WebDAV listing.');
    return result;
  }
  async list(path:string):Promise<RemoteEntry[]> {
    const response=await this.request('PROPFIND',path,{Depth:'1','Content-Type':'application/xml'},BODY);
    if(response.status!==207)throw this.failure(response,'PROPFIND',path);
    return this.parse(response,path);
  }
  async stat(path:string):Promise<RemoteEntry|null> {
    const response=await this.request('PROPFIND',path,{Depth:'0','Content-Type':'application/xml'},BODY);
    if(response.status===404)return null;
    if(response.status!==207)throw this.failure(response,'PROPFIND',path);
    const result=this.parse(response,path);return result.find(entry=>entry.path===path)??null;
  }
  async download(path:string,etag:string,maxBytes=0,expectedBytes=0):Promise<Uint8Array> {
    // PROPFIND describes the origin representation. CDN recompression can
    // change its strong GET ETag to W/"..." even when the note is unchanged.
    // Ask for original bytes instead of weakening If-Match or accepting a weak
    // validator. Fresh strong downloads still take exactly one request.
    const response=await this.request('GET',path,{'If-Match':etag,'Accept-Encoding':'identity','Cache-Control':'no-cache, no-transform'},undefined,transferTimeout(expectedBytes));
    if(response.status!==200)throw this.failure(response,'GET',path);
    // Some WebDAV frontends ignore GET conditions: verify the returned validator.
    if(response.headers.etag!==etag)throw new DavDownloadVersionError(path,response.headers.etag);
    if(maxBytes&&response.data.byteLength>maxBytes)throw new DavDownloadLimitError(path);
    return new Uint8Array(response.data);
  }
  async upload(path:string,data:Uint8Array,etag?:string,allowVerificationDownload=true):Promise<RemoteEntry> {
    safePath(path);
    if(etag) {
      const response=await this.request('PUT',path,{'If-Match':etag,'Content-Type':'application/octet-stream'},arrayBuffer(data));
      if(![200,201,204].includes(response.status))throw this.failure(response,'PUT',path);
      if(response.headers.etag&&/^"[^"\r\n]*"$/.test(response.headers.etag))return {path,etag:response.headers.etag,directory:false,size:data.length};
    } else {
      await this.ensureDirectory(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'');
      // OpenCloud can ignore If-None-Match on PUT. Stage then MOVE with
      // Overwrite: F, which atomically refuses an already-created target.
      await this.ensureDirectory(INTERNAL+'/staging');
      const staging=INTERNAL+'/staging/'+crypto.randomUUID();
      this.stages.push(staging);
      try {
        const put=await this.request('PUT',staging,{'Content-Type':'application/octet-stream'},arrayBuffer(data));
        if(![201,204].includes(put.status))throw this.failure(put,'PUT',path);
        const moved=await this.request('MOVE',staging,{Destination:this.url(path),Overwrite:'F'});
        if(![201,204].includes(moved.status))throw this.failure(moved,'MOVE',path);
        this.forgetStage(staging);
        if(moved.headers.etag&&/^"[^"\r\n]*"$/.test(moved.headers.etag))return {path,etag:moved.headers.etag,directory:false,size:data.length};
      } finally {
        if(this.stages.includes(staging)&&!this.cancellation.signal.aborted)await this.cleanStage(staging).catch(()=>undefined);
      }
    }
    // A stat after PUT/MOVE can already describe another client's later edit.
    // Without a validator on the write response, verify bytes under that ETag
    // before binding it to our uploaded content in the synchronization baseline.
    const metadata=await this.stat(path);if(!metadata||metadata.directory)throw new Error('Uploaded file metadata is unavailable.');
    if(!allowVerificationDownload)throw new Error('Upload response has no strong ETag. Verification downloads are disabled for this upload-only file.');
    if(!bytesEqual(await this.download(path,metadata.etag,0,metadata.size),data))throw new DavError(412);
    return metadata;
  }
  async remove(path:string,etag:string):Promise<void> {
    safePath(path);
    const current=await this.stat(path);if(!current)return;
    if(current.directory)throw new Error('A remote folder occupies the path of the deleted note.');
    if(current.etag!==etag)throw new DavError(412);
    const response=await this.request('DELETE',path,{'If-Match':etag});
    if(![204,404].includes(response.status))throw this.failure(response,'DELETE',path);
  }
  async verifyCapabilities():Promise<void> {
    await this.ensureDirectory(INTERNAL+'/probes');
    const id=crypto.randomUUID();const one=INTERNAL+'/probes/'+id;const two=one+'-other';
    try {
      const first=await this.request('PUT',one,{},'one');if(![201,204].includes(first.status))throw this.failure(first,'PUT',one);
      const wrong=await this.request('PUT',one,{'If-Match':'"opencloud-sync-invalid-etag"'},'must-not-write');
      if(wrong.status===429||wrong.status>=500)throw this.failure(wrong,'PUT',one);
      if(wrong.status!==412)throw new Error('This server does not enforce conditional updates. Sync remains stopped.');
      const second=await this.request('PUT',two,{},'two');if(![201,204].includes(second.status))throw this.failure(second,'PUT',two);
      const move=await this.request('MOVE',two,{Destination:this.url(one),Overwrite:'F'});
      if(move.status===429||move.status>=500)throw this.failure(move,'MOVE',one);
      if(move.status!==412)throw new Error('This server does not enforce safe file creation. Sync remains stopped.');
    } finally {await this.request('DELETE',one).catch(()=>undefined);await this.request('DELETE',two).catch(()=>undefined);}
  }
}
