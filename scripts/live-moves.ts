/** Reproduce NAS directory shape with synthetic names/content in an isolated run. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { DavClient } from '../src/dav';
import { SyncEngine } from '../src/engine';
import { DEFAULTS } from '../src/types';
import type { State, Transport } from '../src/types';
import { parallel, hash, sleep } from '../src/util';
import { MemoryVault } from '../tests/helpers';
process.loadEnvFile('.env');
const env=(key:string)=>{const value=process.env[key];assert.ok(value,`Missing ${key}`);return value;};
const prefix=env('OPENCLOUD_TEST_PATH');assert.ok(prefix.startsWith('/OpenCloud-Sync-Development-Test'));
const fixturePath='.private/live-moves-fixture.json';await mkdir('.private',{recursive:true,mode:0o700});
interface Fixture {root:string;paths:string[];folders:string[];size:number;source:'anonymized NAS shape'}
let fixture:Fixture;
if(process.env.MOVE_SEED_ONLY){
  const layout=JSON.parse(await readFile('.private/nas-layout.json','utf8')) as {notes:{path:string;size:number}[];folders:string[]};
  const mappings=new Map<string,string>();let index=0;
  const folder=(path:string):string=>{if(!path)return 'Bóveda';const cached=mappings.get(path);if(cached)return cached;const parent=path.includes('/')?path.slice(0,path.lastIndexOf('/')):'';const mapped=folder(parent)+'/Área '+(++index)+' — proyecto';mappings.set(path,mapped);return mapped;};
  const notes=layout.notes.map((note,i)=>{const parent=note.path.includes('/')?note.path.slice(0,note.path.lastIndexOf('/')):'';return folder(parent)+'/Nota '+i+' — revisión.'+(note.path.toLowerCase().endsWith('.txt')?'txt':'md');});
  for(let i=0;i<128;i++)folder(layout.folders[Math.floor(i*layout.folders.length/128)]!);
  fixture={root:prefix+'/.moves-'+Date.now(),paths:notes,folders:['Bóveda',...mappings.values()],size:notes.length,source:'anonymized NAS shape'};
  await writeFile(fixturePath,JSON.stringify(fixture),{mode:0o600});
}else fixture=JSON.parse(await readFile(fixturePath,'utf8'));
assert.ok(fixture.root.startsWith(prefix+'/.moves-')&&/^\d+$/.test(fixture.root.slice((prefix+'/.moves-').length)));
const config={...structuredClone(DEFAULTS),enabled:true,syncDeletions:true,url:env('OPENCLOUD_URL'),spaceId:env('OPENCLOUD_SPACE_ID'),username:env('OPENCLOUD_USERNAME'),remotePath:fixture.root};
const secret=env('OPENCLOUD_PASSWORD');const root=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId)+fixture.root+'/';
let inFlight=0,maximum=0;let statuses:Record<string,number>={};
const transport:Transport=async request=>{
  assert.ok(request.url.startsWith(root),'Only this isolated fixture may be accessed');inFlight++;maximum=Math.max(maximum,inFlight);
  try{const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});const data=await response.arrayBuffer();const key=request.method+' '+response.status;statuses[key]=(statuses[key]??0)+1;return {status:response.status,headers:Object.fromEntries(response.headers.entries()),data};}
  catch{throw Error('Isolated NAS move fixture connection failed.');}finally{inFlight--;}
};
const admin=new DavClient(config,secret,transport);
const seedBody=(i:number)=>'# Synthetic note '+i+'\n\n[[Nota relacionada]]\n'+('Contenido de prueba. '.repeat(10+i%30));
if(process.env.MOVE_SEED_ONLY){
  try {
  const response=await fetch(root,{method:'MKCOL',headers:{Authorization:'Basic '+Buffer.from(config.username+':'+secret).toString('base64')},redirect:'error',signal:AbortSignal.timeout(30000)});assert.ok([201,405].includes(response.status));await response.arrayBuffer();
  let done=0;await admin.ensureRoot();await parallel(fixture.folders,4,async path=>{await admin.ensureDirectory(path);if(++done%100===0)console.log(JSON.stringify({stage:'seed_folders',done,total:fixture.folders.length}));});
  done=0;await parallel(fixture.paths,4,async path=>{const n=fixture.paths.indexOf(path);const r=await admin.request('PUT',path,{},seedBody(n));assert.ok([201,204].includes(r.status));if(++done%200===0)console.log(JSON.stringify({stage:'seed_notes',done,total:fixture.size}));});
  await admin.ensureDirectory('Bóveda/Adjuntos ignorados');await parallel(Array.from({length:100},(_,i)=>i),4,async i=>{const r=await admin.request('PUT','Bóveda/Adjuntos ignorados/original-'+i+'.png',{},'ignored');assert.ok([201,204].includes(r.status));});
  console.log(JSON.stringify({stage:'seed_complete',notes:fixture.size,folders:fixture.folders.length,maximum}));
  } catch(error) {await admin.request('DELETE','');throw error;}
}else {
  interface Client {local:MemoryVault;engine:SyncEngine;saved?:State;online:boolean;calls:number;gets:number}
  const clients:Client[]=Array.from({length:3},()=>({local:new MemoryVault(),engine:null!,online:true,calls:0,gets:0}));
  const create=(c:Client)=>new SyncEngine(config,secret,c.local,async request=>{if(!c.online)throw Error('Controlled offline client');c.calls++;if(request.method==='GET')c.gets++;return transport(request);},c.saved,async state=>{c.saved=structuredClone(state);});
  for(const c of clients)c.engine=create(c);
  let stage='starting';const measurements:Record<string,unknown>[]=[];
  const heartbeat=setInterval(()=>console.log(JSON.stringify({stage,clients:clients.map(c=>({files:c.local.files.size,phase:c.engine.progress.phase,pending:c.engine.pending,requests:c.calls}))})),15000);heartbeat.unref();
  const round=async(name:string,allowOffline=false)=>{
    stage=name;statuses={};for(const c of clients){c.calls=0;c.gets=0;}const start=performance.now();let cycles=0;
    do{cycles++;await Promise.all(clients.filter(c=>!allowOffline||c.online).map(c=>c.engine.sync()));}while(cycles<5&&clients.some(c=>(!allowOffline||c.online)&&['retrying','error'].includes(c.engine.progress.phase)));
    for(const c of clients)if(!allowOffline||c.online)assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);
    const result={name,elapsedMs:Math.round(performance.now()-start),cycles,requests:clients.map(c=>c.calls),downloads:clients.map(c=>c.gets),moves:clients.map(c=>c.engine.progress.moves),http:{...statuses}};measurements.push(result);console.log(JSON.stringify(result));
  };
  const move=async(from:string,to:string)=>{const result=await admin.request('MOVE',from,{Destination:admin.url(to),Overwrite:'F'});assert.ok([201,204].includes(result.status),'Fixture MOVE failed');};
  try {
    await round('initial_three_clients');for(const c of clients)assert.equal(c.local.files.size,fixture.size);
    await round('warm_idle');for(const c of clients){assert.equal(c.calls,1);assert.equal(c.gets,0);}
    await move('Bóveda','Archivo movido');await round('move_entire_large_vault');
    for(const c of clients){assert.equal(c.gets,0);assert.equal(c.engine.progress.moves,fixture.size);for(const old of fixture.paths)assert.equal(c.local.text(old.replace('Bóveda/','Archivo movido/')),seedBody(fixture.paths.indexOf(old)));}
    await round('warm_after_move');for(const c of clients)assert.equal(c.calls,1);
    const offline=clients[2]!;offline.online=false;
    const edited=fixture.paths.slice(0,10).map(path=>path.replace('Bóveda/','Archivo movido/'));
    for(const path of edited){offline.local.set(path,'Offline edit follows identity');offline.engine.mark(path);}await offline.engine.checkpoint();
    await move('Archivo movido','Bóveda de vuelta');await round('move_again_while_one_client_is_offline',true);
    offline.engine.stop();await offline.engine.flush();offline.engine=create(offline);offline.online=true;
    await round('offline_restart_and_reconnect_after_move');await round('converge_offline_edits');
    for(const c of clients)for(const path of edited)assert.equal(c.local.text(path.replace('Archivo movido/','Bóveda de vuelta/')),'Offline edit follows identity');
    assert.equal(await admin.stat('Archivo movido'),null);
    // Rename many individual notes while all clients are traversing snapshots.
    const currentPaths=fixture.paths.map(path=>path.replace('Bóveda/','Bóveda de vuelta/'));const renames=currentPaths.filter(path=>!edited.includes(path.replace('Bóveda de vuelta/','Archivo movido/'))).slice(0,180);
    let changing=true;const mutations=parallel(renames,4,async path=>{await move(path,path.replace(/\.(md|txt)$/,' — movida.$1'));}).finally(()=>{changing=false;});
    stage='individual_moves_during_live_sync';let ticks=0;
    while(changing){await Promise.all(clients.map(c=>c.engine.sync()));ticks++;await sleep(100);}
    await mutations;await round('settle_after_180_concurrent_note_renames');
    for(const c of clients)for(const old of renames){assert.equal(c.local.files.has(old),false);assert.ok(c.local.files.has(old.replace(/\.(md|txt)$/,' — movida.$1')));}
    for(const c of clients)assert.deepEqual(c.engine.state.conflicts,{});
    await round('final_warm_idle');for(const c of clients){assert.equal(c.calls,1);assert.equal(c.gets,0);}
    // Restore the fixture's top-level move before removing our isolated data.
    await move('Bóveda de vuelta','Bóveda');
    const version=JSON.parse(await readFile('manifest.json','utf8')).version;
    const report={version,notes:fixture.size,folders:fixture.folders.length,maxDepth:Math.max(...fixture.paths.map(path=>path.split('/').length-1)),clients:3,source:fixture.source,originalPathsOrContentsPublished:false,maximumConcurrentRequests:maximum,concurrentRenamePasses:ticks,measurements,passed:true,limitations:['Real NAS HTTP and moves; clients use independent in-memory vaults rather than physical mobiles.','The directory shape is based on the NAS; all test names and note contents are synthetic.','Offline state is controlled per client; no HTTP response errors are injected.']};
    await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-moves-0.1.13.json',JSON.stringify(report,null,2)+'\n');console.log('PASS: real NAS complex moves and offline recovery.');
  } finally {
    clearInterval(heartbeat);for(const c of clients)c.engine.stop();
    const result=await admin.request('DELETE','');assert.ok([204,404].includes(result.status),'Fixture cleanup failed');console.log(JSON.stringify({isolatedFixtureCleaned:true}));
  }
}
