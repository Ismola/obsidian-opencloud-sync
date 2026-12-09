import { XMLParser, XMLValidator } from 'fast-xml-parser';
import type { RemoteEntry, Settings, TransferRequest, TransferResponse, Transport } from './types';
import { INTERNAL, safePath } from './rules';
import { arrayBuffer, bytesEqual, SyncStoppedError } from './util';

const BODY = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/><d:resourcetype/><d:getcontentlength/></d:prop></d:propfind>';
const parser=new XMLParser({removeNSPrefix:true, ignoreAttributes:false, processEntities:false, parseTagValue:false, trimValues:true});
const decodeXml=(s:string)=>s.replace(/&quot;/g,'"').replace(/&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');
const items = <T>(value:T|T[]|undefined):T[] => value===undefined?[]:Array.isArray(value)?value:[value];
export class DavError extends Error { constructor(public status:number){super(`OpenCloud returned HTTP ${status}.`);} }
export class DavClient {
  readonly root: string; requests=0; bytes=0;
  private auth: string; private ensured=new Set<string>();
  private ensuring=new Map<string,Promise<void>>();
  private retryAt=0;
  private cancellation=new AbortController();
  constructor(readonly settings:Settings, password:string, private transport:Transport, private tick:()=>void=()=>{}) {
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
  stop():void {this.cancellation.abort();}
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
  private async transfer(request:TransferRequest):Promise<TransferResponse> {
    const signal=this.cancellation.signal;
    if(signal.aborted)return Promise.reject(new SyncStoppedError());
    let cancel=()=>{};let timer:ReturnType<typeof globalThis.setTimeout>|undefined;
    try {return await new Promise<TransferResponse>((resolve,reject)=>{
      cancel=()=>reject(new SyncStoppedError());
      timer=globalThis.setTimeout(()=>reject(new Error('OpenCloud did not respond within 30 seconds. Pause and retry when the connection is available.')),30000);
      signal.addEventListener('abort',cancel,{once:true});
      // Obsidian requestUrl has no abort API. Ignore an in-flight response after
      // cancellation, release the engine immediately, and start no more work.
      void this.transport(request).then(resolve,reject);
    });} finally {if(timer!==undefined)globalThis.clearTimeout(timer);signal.removeEventListener('abort',cancel);}
  }
  async request(method:string,path:string,headers:Record<string,string>={},body?:string|ArrayBuffer):Promise<TransferResponse> {
    return this.send({url:this.url(path),method,headers:{Authorization:this.auth,...headers},body});
  }
  private async send(request:TransferRequest):Promise<TransferResponse> {
    for(let attempt=0;;attempt++) {
      if(this.cancellation.signal.aborted)throw new SyncStoppedError();
      await this.wait(this.retryAt-performance.now());
      this.requests++;this.tick();
      const response=await this.transfer(request);
      response.headers=Object.fromEntries(Object.entries(response.headers).map(([k,v])=>[k.toLowerCase(),v]));
      this.bytes+=response.data.byteLength;this.tick();
      // A DELETE response can fail after the server already removed the file.
      // Retry through reconciliation and a fresh stat, never blindly at a path
      // another device may have recreated. OpenCloud can ignore DELETE If-Match.
      if(response.status===429||response.status>=500) {
        const hint=response.headers['retry-after'];
        const requested=hint?(/^[\d.]+$/.test(hint)?Number(hint)*1000:Date.parse(hint)-Date.now()):0;
        const delay=Math.min(300000,Math.max(Number.isFinite(requested)?requested:0,250*3**attempt*(.8+Math.random()*.4)));
        // Share the server cooldown with sibling workers and add jitter so
        // reconnecting devices do not retry in lockstep. Pause remains immediate.
        this.retryAt=Math.max(this.retryAt,performance.now()+delay);
        if(request.method!=='DELETE'&&attempt<2)continue;
      }
      return response;
    }
  }
  async ensureRoot():Promise<void> {
    const response=await this.request('PROPFIND','',{Depth:'0','Content-Type':'application/xml'},BODY);
    if(response.status===404)throw new Error('The remote folder does not exist. Create the chosen folder in OpenCloud first.');
    if(response.status!==207)throw new DavError(response.status);
    this.parse(response,'');this.ensured.add('');
  }
  async ensureDirectory(path:string):Promise<void> {
    safePath(path,true);if(this.ensured.has(path))return;
    const pending=this.ensuring.get(path);if(pending)return pending;
    const create=(async()=>{
      const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
      if(path){await this.ensureDirectory(parent);const response=await this.request('MKCOL',path);if(![201,405].includes(response.status))throw new DavError(response.status);}
      this.ensured.add(path);
    })();
    this.ensuring.set(path,create);
    try{await create;}finally{this.ensuring.delete(path);}
  }
  forgetParent(path:string):void {
    const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';
    if(parent)for(const directory of this.ensured)if(directory===parent||directory.startsWith(parent+'/'))this.ensured.delete(directory);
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
      result.push({path,etag,directory:isDirectory,size:Number(prop.getcontentlength||0)});
      if(isDirectory)this.ensured.add(path);
    }
    if(!result.some(entry=>entry.path===directory))throw new Error('Incomplete WebDAV listing.');
    return result;
  }
  async list(path:string):Promise<RemoteEntry[]> {
    const response=await this.request('PROPFIND',path,{Depth:'1','Content-Type':'application/xml'},BODY);
    if(response.status!==207)throw new DavError(response.status);
    return this.parse(response,path);
  }
  async stat(path:string):Promise<RemoteEntry|null> {
    const response=await this.request('PROPFIND',path,{Depth:'0','Content-Type':'application/xml'},BODY);
    if(response.status===404)return null;
    if(response.status!==207)throw new DavError(response.status);
    const result=this.parse(response,path);return result.find(entry=>entry.path===path)??null;
  }
  async download(path:string,etag:string):Promise<Uint8Array> {
    const response=await this.request('GET',path,{'If-Match':etag});
    if(response.status!==200)throw new DavError(response.status);
    if(!response.headers.etag)throw new Error('OpenCloud returned a file without an ETag. Its version cannot be verified.');
    // Some WebDAV frontends ignore GET conditions: verify the returned validator.
    if(response.headers.etag!==etag)throw new DavError(412);
    return new Uint8Array(response.data);
  }
  async upload(path:string,data:Uint8Array,etag?:string,allowVerificationDownload=true):Promise<RemoteEntry> {
    safePath(path);await this.ensureDirectory(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'');
    if(etag) {
      const response=await this.request('PUT',path,{'If-Match':etag,'Content-Type':'application/octet-stream'},arrayBuffer(data));
      if(![200,201,204].includes(response.status))throw new DavError(response.status);
      if(response.headers.etag&&/^"[^"\r\n]*"$/.test(response.headers.etag))return {path,etag:response.headers.etag,directory:false,size:data.length};
    } else {
      // OpenCloud can ignore If-None-Match on PUT. Stage then MOVE with
      // Overwrite: F, which atomically refuses an already-created target.
      await this.ensureDirectory(INTERNAL+'/staging');
      const staging=INTERNAL+'/staging/'+crypto.randomUUID();
      const put=await this.request('PUT',staging,{'Content-Type':'application/octet-stream'},arrayBuffer(data));
      if(![200,201,204].includes(put.status))throw new DavError(put.status);
      const moved=await this.request('MOVE',staging,{Destination:this.url(path),Overwrite:'F'});
      if(![201,204].includes(moved.status)) {
        await this.request('DELETE',staging).catch(()=>undefined);
        throw new DavError(moved.status);
      }
      if(moved.headers.etag&&/^"[^"\r\n]*"$/.test(moved.headers.etag))return {path,etag:moved.headers.etag,directory:false,size:data.length};
    }
    // A stat after PUT/MOVE can already describe another client's later edit.
    // Without a validator on the write response, verify bytes under that ETag
    // before binding it to our uploaded content in the synchronization baseline.
    const metadata=await this.stat(path);if(!metadata||metadata.directory)throw new Error('Uploaded file metadata is unavailable.');
    if(!allowVerificationDownload)throw new Error('Upload response has no strong ETag. Verification downloads are disabled for this upload-only file.');
    if(!bytesEqual(await this.download(path,metadata.etag),data))throw new DavError(412);
    return metadata;
  }
  async remove(path:string,etag:string):Promise<void> {
    safePath(path);
    const current=await this.stat(path);if(!current)return;
    if(current.directory)throw new Error('A remote folder occupies the path of the deleted note.');
    if(current.etag!==etag)throw new DavError(412);
    const response=await this.request('DELETE',path,{'If-Match':etag});
    if(![204,404].includes(response.status))throw new DavError(response.status);
  }
  async verifyCapabilities():Promise<void> {
    await this.ensureDirectory(INTERNAL+'/probes');
    const id=crypto.randomUUID();const one=INTERNAL+'/probes/'+id;const two=one+'-other';
    try {
      const first=await this.request('PUT',one,{},'one');if(![201,204].includes(first.status))throw new DavError(first.status);
      const wrong=await this.request('PUT',one,{'If-Match':'"opencloud-sync-invalid-etag"'},'must-not-write');
      if(wrong.status!==412)throw new Error('This server does not enforce conditional updates. Sync remains stopped.');
      const second=await this.request('PUT',two,{},'two');if(![201,204].includes(second.status))throw new DavError(second.status);
      const move=await this.request('MOVE',two,{Destination:this.url(one),Overwrite:'F'});
      if(move.status!==412)throw new Error('This server does not enforce safe file creation. Sync remains stopped.');
    } finally {await this.request('DELETE',one).catch(()=>undefined);await this.request('DELETE',two).catch(()=>undefined);}
  }
}
