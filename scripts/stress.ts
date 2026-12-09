/** Deterministic scale/reconnection workload; not a measurement of NAS capacity. */
import assert from 'node:assert/strict';
import { writeFile, mkdir } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import type { State, Transport } from '../src/types';
import { MemoryDav, MemoryVault, settings, encode, decode } from '../tests/helpers';
import { vaultPaths, vaultBody } from './vault-fixture';

// Index synthetic listings so the generator does not scan every remote file for
// every folder. XML parsing, hashing and reconciliation still use shipping code.
class IndexedDav extends MemoryDav {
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
    for(const path of dirs)this.mkdir(to+path.slice(from.length));
    for(const path of files){this.set(to+path.slice(from.length),this.files.get(path)!);this.remove(path);}
    for(const path of dirs){this.dirs.delete(path);this.tags.delete(path);this.children.delete(path);}
    this.children.get(from.includes('/')?from.slice(0,from.lastIndexOf('/')):'')?.delete(from);
    this.touch(from);this.tags.delete(from);return files;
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
      const xml='<d:multistatus xmlns:d="DAV:">'+paths.map(p=>'<d:response><d:href>'+this.root+p.split('/').map(encodeURIComponent).join('/')+'</d:href><d:propstat><d:prop><d:getetag>'+quote(this.tags.get(p)??'"0"')+'</d:getetag><d:resourcetype>'+(this.dirs.has(p)?'<d:collection/>':'')+'</d:resourcetype><d:getcontentlength>'+(this.files.get(p)?.length??0)+'</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>').join('')+'</d:multistatus>';
      return {status:207,headers:{},data:encode(xml).buffer as ArrayBuffer};
    };
  }
}

const count=Number(process.env.STRESS_NOTES??50000);const clientCount=Number(process.env.STRESS_CLIENTS??6);
assert.ok(count>=4000&&count<=100000);assert.ok(clientCount>=2&&clientCount<=10);
const output=process.env.STRESS_REPORT??'artifacts/stress-current.json';
assert.ok(/^artifacts\/[a-z0-9.-]+\.json$/.test(output));
const remote=new IndexedDav();const paths=vaultPaths(count);
assert.equal(new Set(paths).size,count);
for(let i=0;i<paths.length;i++)remote.set(paths[i]!,vaultBody(i,paths));
for(let i=0;i<20000;i++)remote.set(`90 Adjuntos/${i%2?'Documentos PDF':'Imágenes'}/${2000+i%20}/Importación ${Math.floor(i/20)%30}/original-${i}.${i%2?'pdf':'png'}`,'ignored');
const depthCounts:Record<string,number>={};for(const path of paths){const depth=path.split('/').length-1;depthCounts[depth]=(depthCounts[depth]??0)+1;}
const sizes=[...remote.files].filter(([path])=>/\.(md|txt)$/.test(path)).map(([,data])=>data.length);
const shape={layout:'Uneven projects, journals, areas, resources, archives and attachments',folders:remote.dirs.size-1,noteFolderDepthCounts:depthCounts,maxFolderDepth:Math.max(...Object.keys(depthCounts).map(Number)),maxChildrenPerFolder:remote.widestFolder,unicodePaths:paths.filter(path=>/[^\x00-\x7f]/.test(path)).length,rootNotes:depthCounts[0]??0,noteSizeBytes:{min:Math.min(...sizes),max:Math.max(...sizes),mean:Math.round(sizes.reduce((a,b)=>a+b,0)/count)},samplePaths:[paths[0],paths[10],paths[18],paths[35],paths[70],paths[85],paths[97],paths[99]]};
assert.ok(shape.folders>1000&&shape.maxFolderDepth>=10&&shape.rootNotes>0);
console.log(JSON.stringify({stage:'seeded',notes:count,ignored:20000,clients:clientCount,shape}));
interface Client {local:MemoryVault;engine:SyncEngine;saved?:State;online:boolean;calls:number;persistMs:number;persistBytes:number}
const clients:Client[]=Array.from({length:clientCount},()=>({local:new MemoryVault(),engine:null!,online:true,calls:0,persistMs:0,persistBytes:0}));
function createEngine(client:Client,saved?:State):SyncEngine {
  const transport:Transport=async request=>{client.calls++;if(!client.online)throw new Error('Synthetic airplane mode');return remote.transport(request);};
  const config=settings();config.syncDeletions=true;
  return new SyncEngine(config,'fake',client.local,transport,saved,async state=>{const start=performance.now();client.saved=structuredClone(state);client.persistBytes+=JSON.stringify(state).length;client.persistMs+=performance.now()-start;});
}
for(const client of clients)client.engine=createEngine(client);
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
const branch=paths.find(path=>path.startsWith('10 Proyectos/'))!.split('/').slice(0,4).join('/');
const burst=paths.filter(path=>path.startsWith(branch+'/')).slice(0,20);assert.equal(burst.length,20);
for(let i=0;i<burst.length;i++)remote.set(burst[i]!,`remote burst ${i}`);
await round('twenty_edits_one_branch');
for(const c of clients)for(let i=0;i<burst.length;i++)assert.equal(c.local.text(burst[i]!),`remote burst ${i}`);
const ancestors=new Set<string>(['']);let ancestor=branch;while(ancestor){ancestors.add(ancestor);ancestor=ancestor.includes('/')?ancestor.slice(0,ancestor.lastIndexOf('/')):'';}
assert.ok(remote.calls.filter(call=>call.depth==='1').every(call=>ancestors.has(call.path)||call.path.startsWith(branch+'/')),'An edit in one project must not relist unrelated branches.');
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
// Move a populated project. Only the client with an ignored local attachment
// keeps the old branch; the others must remove its empty ancestor folders.
clients[0]!.local.set(branch+'/recuerdo.png','local attachment',false);
const movedTo='80 Archivo/Proyectos terminados/Proyecto movido';const moved=remote.moveFolder(branch,movedTo);
await round('move_populated_project_branch');
for(let i=0;i<clients.length;i++) {
  const c=clients[i]!;
  for(const old of moved){assert.equal(c.local.files.has(old),false);assert.ok(c.local.files.has(movedTo+old.slice(branch.length)));}
  assert.equal(c.local.dirs.has(branch),i===0);
}
assert.equal(clients[0]!.local.text(branch+'/recuerdo.png'),'local attachment');
// Another NAS move while the last client is offline, with an unsynced note
// inside the old nested tree. Its edit survives and recreates its upload path.
const source=paths.find(path=>path.startsWith('80 Archivo/')&&path.split('/').length>=10)!;
const parent=source.slice(0,source.lastIndexOf('/'));const offlineNew=parent+'/Nota offline nueva.md';
offline.online=false;offline.local.set(offlineNew,'Offline note in moved ancestor');offline.engine.mark(offlineNew);
const offlineMovedTo='80 Archivo/Recuperado del móvil/Rama movida';const offlineMoved=remote.moveFolder(parent,offlineMovedTo);
await round('nas_move_while_client_has_offline_nested_upload',clients,true);assert.equal(offline.engine.progress.phase,'error');
assert.ok(offline.saved?.pendingPaths?.includes(offlineNew));
offline.engine.stop();await offline.engine.flush();offline.engine=createEngine(offline,structuredClone(offline.saved));
offline.online=true;await round('restart_and_reconnect_after_nested_move');await round('converge_after_nested_move');
assert.equal(decode(remote.files.get(offlineNew)!),'Offline note in moved ancestor');
for(const c of clients) {
  assert.equal(c.local.text(offlineNew),'Offline note in moved ancestor');
  for(const old of offlineMoved){assert.equal(c.local.files.has(old),false);assert.ok(c.local.files.has(offlineMovedTo+old.slice(parent.length)));}
}
// Reset two large clients while the remaining clients keep polling normally.
// NAS authority must discard stale/offline/local-only edits without uploads.
const resetting=clients.slice(0,2);
for(let n=0;n<resetting.length;n++) {
  const c=resetting[n]!;c.engine.stop();await c.engine.flush();c.engine=createEngine(c,structuredClone(c.saved));
  for(let i=0;i<paths.length;i+=23)if(c.local.files.has(paths[i]!)){c.local.set(paths[i]!,`discard stale client ${n}`);c.engine.mark(paths[i]!);}
  for(let i=0;i<100;i++)c.local.set(`99 Recuperación/Cliente ${n}/Nivel 1/Nivel 2/local-${i}.md`,'discard local-only');
  await c.engine.beginRecovery();
}
await round('reset_two_large_clients_from_nas_while_others_poll');
assert.ok(remote.calls.every(call=>['PROPFIND','GET'].includes(call.method)),'Recovery may not mutate the NAS.');
for(const c of resetting) {
  assert.equal(c.engine.state.recovery,undefined);
  assert.equal([...c.local.files.keys()].some(path=>path.startsWith('99 Recuperación/')),false);
  for(const [path,data]of remote.files)if(c.engine.rules.download(path))assert.equal(c.local.text(path),decode(data));
}
assert.equal(clients[0]!.local.text(branch+'/recuerdo.png'),'local attachment');
await round('warm_idle_after_reset');
for(const c of clients){assert.equal(c.calls,1);assert.equal(c.local.reads,0);}
const report={version:JSON.parse(await (await import('node:fs/promises')).readFile('manifest.json','utf8')).version,platform:'Node, deterministic indexed WebDAV transport; independent engine caches and in-memory vaults',notes:count,ignoredFiles:20000,clients:clientCount,shape,branchMoveNotes:moved.length,offlineBranchMoveNotes:offlineMoved.length,measurements,peakRssMiB:Math.round(process.memoryUsage().rss/1024/1024),passed:true,limitations:['Synthetic HTTP transport, not NAS capacity or latency.','Wikilinks, frontmatter and embeds are fixture content; actual Obsidian link resolution is covered by separate UI tests.','UI/mobile hardware and scheduling are tested separately.']};
await mkdir('artifacts',{recursive:true});await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log('PASS: scale, concurrent clients, offline recovery and collision preservation.');
