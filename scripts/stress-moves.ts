/** Intensive synthetic race test, using shipping sync code and indexed fixtures. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import { IndexedDav, IndexedMemoryVault } from './indexed-dav';
import { settings, decode } from '../tests/helpers';
import type { State } from '../src/types';
import { vaultPaths, vaultBody } from './vault-fixture';
const count=Number(process.env.MOVE_STRESS_NOTES??100000),clientCount=Number(process.env.MOVE_STRESS_CLIENTS??6);
assert.ok(count>=4000&&count<=100000);assert.ok(clientCount>=2&&clientCount<=6);
const output=process.env.MOVE_STRESS_REPORT??'artifacts/stress-moves-0.1.13.json';assert.ok(/^artifacts\/[a-z0-9.-]+\.json$/.test(output));
const remote=new IndexedDav(),paths=vaultPaths(count).map(p=>'vault/'+p);
for(let i=0;i<count;i++)remote.set(paths[i]!,vaultBody(i,paths));
for(let i=0;i<20000;i++)remote.set(`vault/90 Adjuntos/Área ${i%40}/imagen-${i}.png`,'ignored');
interface Client {local:IndexedMemoryVault;engine:SyncEngine;saved?:State;online:boolean;calls:number;gets:number;errors412:number;errors404:number}
const clients:Client[]=Array.from({length:clientCount},()=>({local:new IndexedMemoryVault(),engine:null!,online:true,calls:0,gets:0,errors412:0,errors404:0}));
const make=(c:Client)=>new SyncEngine({...settings(),syncDeletions:true},'fake',c.local,async request=>{
  if(!c.online)throw Error('Controlled offline client');c.calls++;if(request.method==='GET')c.gets++;
  if(churn>0&&request.method==='GET'&&decodeURIComponent(request.url).includes('/Incoming')&&++churnGets%30===0){remote.moveFolder(incoming,incoming==='Incoming'?'Incoming moved':'Incoming');incoming=incoming==='Incoming'?'Incoming moved':'Incoming';churn--;}
  const target=decodeURIComponent(new URL(request.url).pathname.slice(new URL(remote.root).pathname.length));
  if(racingEdits>0&&request.method==='GET'&&target.startsWith('Incoming')&&remote.files.has(target)&&++racingGets%17===0){remote.set(target,'Remote edit racing GET '+target);racingEdits--;}
  const response=await remote.transport(request);if(response.status===412)c.errors412++;if(response.status===404)c.errors404++;return response;
},c.saved,async state=>{c.saved=structuredClone(state);});
let incoming='Incoming',churn=0,churnGets=0,racingEdits=0,racingGets=0;for(const c of clients)c.engine=make(c);
const results:Record<string,unknown>[]=[];
async function round(name:string,active=clients){
  remote.reset();for(const c of clients){c.calls=0;c.gets=0;c.errors412=0;c.errors404=0;}const start=performance.now();let rounds=0;
  do{rounds++;await Promise.all(active.map(c=>c.engine.sync()));}while(rounds<20&&active.some(c=>c.engine.progress.phase==='retrying'));
  for(const c of active)assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);
  const result={name,elapsedMs:Math.round(performance.now()-start),cycles:rounds,requests:clients.map(c=>c.calls),downloads:clients.map(c=>c.gets),moves:clients.map(c=>c.engine.progress.moves),http412:clients.map(c=>c.errors412),http404:clients.map(c=>c.errors404)};results.push(result);console.log(JSON.stringify(result));
}
console.log(JSON.stringify({notes:count,clients:clientCount,folders:remote.dirs.size-1,maxDepth:Math.max(...paths.map(p=>p.split('/').length-1))}));
await round('initial_complex_vault');for(const c of clients)assert.equal(c.local.files.size,count);
await round('warm_idle');for(const c of clients){assert.equal(c.calls,1);assert.equal(c.gets,0);}
clients[0]!.local.set('vault/90 Adjuntos/local-only.png','preserve ignored attachment');
remote.moveFolder('vault','Moved vault');await round('move_every_note_and_folder');
for(const c of clients){assert.equal(c.gets,0);assert.equal(c.engine.progress.moves,count);assert.ok(c.calls<=6,'Intact subtree must reuse directory metadata');}
const offline=clients[clients.length-1]!;offline.online=false;
const changed=paths.slice(0,32).map(p=>p.replace('vault/','Moved vault/'));
for(const p of changed){offline.local.set(p,'offline edit '+p);offline.engine.mark(p);}await offline.engine.checkpoint();
for(const p of changed.slice(0,4))remote.set(p,'NAS edit '+p);
remote.moveFolder('Moved vault','Reorganized vault');await round('mass_move_while_one_client_is_offline',clients.slice(0,-1));
offline.engine.stop();await offline.engine.flush();offline.engine=make(offline);offline.online=true;
await round('restart_and_reconnect_after_mass_move');await round('converge_new_locations');
for(const p of changed.slice(4))for(const c of clients)assert.equal(c.local.text(p.replace('Moved vault/','Reorganized vault/')),'offline edit '+p);
const conflicts=Object.values(offline.engine.state.conflicts);assert.equal(conflicts.length,4);
for(const conflict of conflicts){assert.ok(conflict.path.startsWith('Reorganized vault/'));assert.ok(offline.local.text(conflict.copyPath).startsWith('NAS edit '));}
assert.equal(remote.dirs.has('Moved vault'),false);
await offline.engine.resolveAll('remote');
// Repeated moves of an actively edited project leave unrelated directories cached.
let branch=[...remote.dirs].find(p=>p.startsWith('Reorganized vault/10 Proyectos/')&&p.split('/').length===5)!;
assert.ok(branch);for(let i=0;i<12;i++){
  const next='Reorganized vault/80 Archivo/Ronda '+i+'/Proyecto — movido';const parent=next.slice(0,next.lastIndexOf('/'));remote.mkdir(parent);remote.moveFolder(branch,next);await round('repeat_project_move_'+i);branch=next;
}
// New notes move during GETs. The responses are genuine fixture 404/412 results,
// rather than fabricated error statuses, and final contents must converge.
for(let i=0;i<1800;i++)remote.set(`Incoming/Proyecto ${i%60}/Nivel 1/Nivel 2/Nota ${i}.md`,'new note '+i);
churn=12;racingEdits=60;await round('twelve_moves_during_active_discovery_and_downloads');assert.equal(churn,0);assert.equal(racingEdits,0);
assert.ok(clients.reduce((sum,c)=>sum+c.errors412,0)>=60,'Conditional GET races must exercise genuine 412 responses');
for(const c of clients)for(let i=0;i<1800;i++)assert.equal(c.local.text(`${incoming}/Proyecto ${i%60}/Nivel 1/Nivel 2/Nota ${i}.md`),decode(remote.files.get(`${incoming}/Proyecto ${i%60}/Nivel 1/Nivel 2/Nota ${i}.md`)!));
for(const c of clients)for(const [path,bytes]of remote.files)if(c.engine.rules.download(path))assert.equal(c.local.text(path),decode(bytes));
for(const c of clients)for(const path of c.local.files.keys())if(c.engine.rules.download(path))assert.ok(remote.files.has(path),'Orphan note left after move');
assert.equal(clients[0]!.local.text('vault/90 Adjuntos/local-only.png'),'preserve ignored attachment');
await round('final_warm_idle');for(const c of clients){assert.equal(c.calls,1);assert.equal(c.gets,0);}
await mkdir('artifacts',{recursive:true});
const report={version:JSON.parse(await readFile('manifest.json','utf8')).version,notes:count,clients:clientCount,ignored:20000,folders:remote.dirs.size-1,concurrentDiscoveryMoves:12,concurrentRemoteEdits:60,projectMoves:12,offlineConflictsPreserved:4,results,peakRssMiB:Math.round(process.memoryUsage().rss/1024/1024),passed:true,limitations:['Indexed synthetic HTTP and vaults; not NAS capacity or physical mobile testing.','All fixtures have deterministic synthetic paths and note contents.']};
await writeFile(output,JSON.stringify(report,null,2)+'\n');console.log('PASS: intensive complex moves, restarts, offline edits and concurrent discovery.');
