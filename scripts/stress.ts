/** Deterministic scale/reconnection workload; not a measurement of NAS capacity. */
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import type { State, Transport } from '../src/types';
import { MemoryDav, MemoryVault, settings, encode, decode } from '../tests/helpers';

// Index synthetic listings so the generator does not scan every remote file for
// every folder. XML parsing, hashing and reconciliation still use shipping code.
class IndexedDav extends MemoryDav {
  private children=new Map<string,Set<string>>();
  private index(path:string):void {const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';let children=this.children.get(parent);if(!children){children=new Set();this.children.set(parent,children);}children.add(path);}
  mkdir(path:string):void {super.mkdir(path);let current='';for(const part of path.split('/').filter(Boolean)){current=current?current+'/'+part:part;this.index(current);}}
  set(path:string,body:string|Uint8Array):void {super.set(path,body);this.index(path);}
  remove(path:string):void {super.remove(path);this.children.get(path.includes('/')?path.slice(0,path.lastIndexOf('/')):'')?.delete(path);}
  constructor(){
    super();const fallback=this.transport;
    this.transport=async request=>{
      if(request.method!=='PROPFIND')return fallback(request);
      const path=decodeURIComponent(new URL(request.url).pathname.slice(new URL(this.root).pathname.length));
      this.calls.push({method:'PROPFIND',path,depth:request.headers.Depth});
      if(!this.dirs.has(path)&&!this.files.has(path))return {status:404,headers:{},data:new ArrayBuffer(0)};
      const paths=[path,...(request.headers.Depth==='1'?this.children.get(path)??[]:[])];
      const quote=(s:string)=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;');
      const xml='<d:multistatus xmlns:d="DAV:">'+paths.map(p=>'<d:response><d:href>'+this.root+p.split('/').map(encodeURIComponent).join('/')+'</d:href><d:propstat><d:prop><d:getetag>'+quote(this.tags.get(p)??'"0"')+'</d:getetag><d:resourcetype>'+(this.dirs.has(p)?'<d:collection/>':'')+'</d:resourcetype><d:getcontentlength>'+(this.files.get(p)?.length??0)+'</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('')+'</d:multistatus>';
      return {status:207,headers:{},data:encode(xml).buffer as ArrayBuffer};
    };
  }
}

const count=Number(process.env.STRESS_NOTES??50000);const clientCount=Number(process.env.STRESS_CLIENTS??6);
assert.ok(count>=4000&&count<=100000);assert.ok(clientCount>=2&&clientCount<=10);
const output=process.env.STRESS_REPORT??'artifacts/stress-current.json';
assert.ok(/^artifacts\/[a-z0-9.-]+\.json$/.test(output));
const remote=new IndexedDav();const paths=Array.from({length:count},(_,i)=>`notes-${i%200}/note-${i}.${i%5?'md':'txt'}`);
const body='# Synthetic note\n'+'Sample text. '.repeat(70);
for(const path of paths)remote.set(path,body+path);
for(let i=0;i<20000;i++)remote.set(`media-${i%50}/ignored-${i}.${i%2?'png':'pdf'}`,'ignored');
console.log(JSON.stringify({stage:'seeded',notes:count,ignored:20000,clients:clientCount}));
interface Client {local:MemoryVault;engine:SyncEngine;saved?:State;online:boolean;calls:number;persistMs:number;persistBytes:number}
const clients:Client[]=Array.from({length:clientCount},()=>({local:new MemoryVault(),engine:null!,online:true,calls:0,persistMs:0,persistBytes:0}));
for(const client of clients){
  const transport:Transport=async request=>{client.calls++;if(!client.online)throw new Error('Synthetic airplane mode');return remote.transport(request);};
  client.engine=new SyncEngine(settings(),'fake',client.local,transport,undefined,async state=>{const start=performance.now();client.saved=structuredClone(state);client.persistBytes+=JSON.stringify(state).length;client.persistMs+=performance.now()-start;});
}
const measurements:Record<string,unknown>[]=[];
async function round(name:string,active=clients,allowErrors=false):Promise<void>{
  for(const c of clients){c.calls=0;c.local.reads=0;c.persistMs=0;c.persistBytes=0;}remote.reset();
  const start=performance.now();await Promise.all(active.map(c=>c.engine.sync()));
  if(!allowErrors)for(const c of active)assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);
  const result={name,elapsedMs:Math.round(performance.now()-start),requests:clients.map(c=>c.calls),localReads:clients.map(c=>c.local.reads),persistMs:Math.round(clients.reduce((n,c)=>n+c.persistMs,0)),persistBytes:clients.reduce((n,c)=>n+c.persistBytes,0),errors:active.filter(c=>c.engine.progress.phase==='error').length};
  measurements.push(result);console.log(JSON.stringify(result));
}
await round('initial_parallel_download');
for(const c of clients){assert.equal(c.local.files.size,count);assert.equal(c.engine.tree.files.size,count);}
for(let i=0;i<3;i++){await round('warm_idle_'+i);for(const c of clients){assert.equal(c.calls,1);assert.equal(c.local.reads,0);assert.equal(c.persistBytes,0);}}
for(let i=0;i<20;i++)remote.set(paths[i*200]!,`remote burst ${i}`);
await round('twenty_edits_one_branch');
for(const c of clients)for(let i=0;i<20;i++)assert.equal(c.local.text(paths[i*200]!),`remote burst ${i}`);
const offline=clients[clientCount-1]!;offline.online=false;
for(let i=0;i<clientCount;i++){const c=clients[i]!;c.local.set(paths[i]!,`client ${i} offline-safe edit`);c.engine.mark(paths[i]!);}
await round('one_client_offline',clients,true);assert.equal(offline.engine.progress.phase,'error');
offline.online=true;await round('reconnect_distinct_edits');await round('converge_after_reconnect');
for(const c of clients)for(let i=0;i<clientCount;i++)assert.equal(c.local.text(paths[i]!),`client ${i} offline-safe edit`);
// Differing simultaneous edits must preserve both sides rather than overwrite.
for(let i=0;i<2;i++){clients[i]!.local.set(paths[99]!,`conflicting client ${i}`);clients[i]!.engine.mark(paths[99]!);}
await round('same_note_collision',clients.slice(0,2),true);
await round('reconcile_collision',clients.slice(0,2));
const conflicts=clients.slice(0,2).flatMap(c=>Object.values(c.engine.state.conflicts));assert.ok(conflicts.length>=1);
for(const c of clients.slice(0,2))if(c.engine.state.conflicts[paths[99]!])assert.ok(c.local.files.has(c.engine.state.conflicts[paths[99]!]!.copyPath));
const report={version:JSON.parse(await (await import('node:fs/promises')).readFile('manifest.json','utf8')).version,platform:'Node, deterministic indexed WebDAV transport; independent engine caches and in-memory vaults',notes:count,ignoredFiles:20000,clients:clientCount,measurements,peakRssMiB:Math.round(process.memoryUsage().rss/1024/1024),passed:true,limitations:['Synthetic HTTP transport, not NAS capacity or latency.','UI/mobile hardware and scheduling are tested separately.']};
await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log('PASS: scale, concurrent clients, offline recovery and collision preservation.');
