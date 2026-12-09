/** Large real-NAS workload. Every mutation is confined to a unique test folder. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import { DavClient } from '../src/dav';
import { DEFAULTS } from '../src/types';
import type { Settings, State, Transport } from '../src/types';
import { parallel } from '../src/util';
import { MemoryVault, decode } from '../tests/helpers';

process.loadEnvFile('.env');
const env=(name:string):string=>{const value=process.env[name];assert.ok(value,`Missing ${name}`);return value;};
const prefix=env('OPENCLOUD_TEST_PATH');assert.ok(prefix.startsWith('/OpenCloud-Sync-Development-Test'));
await mkdir('.private',{recursive:true});
const fixtureFile='.private/live-stress-fixture.json';
interface Fixture {path:string;notes:number;ignored:number}
const seeding=!!process.env.LIVE_STRESS_SEED_ONLY;
const fixture:Fixture=seeding&&!process.env.LIVE_STRESS_RESUME_SEED?{path:prefix+'/.stress-'+Date.now(),notes:Number(process.env.LIVE_STRESS_NOTES??3000),ignored:600}:JSON.parse(await readFile(fixtureFile,'utf8'));
assert.ok(fixture.path.startsWith(prefix+'/.stress-')&&/^\d+$/.test(fixture.path.slice((prefix+'/.stress-').length)));
assert.ok(fixture.notes>=1000&&fixture.notes<=5000);
const config:Settings={...structuredClone(DEFAULTS),enabled:true,syncDeletions:true,url:env('OPENCLOUD_URL'),spaceId:env('OPENCLOUD_SPACE_ID'),username:env('OPENCLOUD_USERNAME'),remotePath:fixture.path};
const password=env('OPENCLOUD_PASSWORD');
const authorization='Basic '+Buffer.from(config.username+':'+password).toString('base64');
const space=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId);
const root=space+fixture.path;
let inFlight=0,maxInFlight=0;
const samples:{ms:number;method:string;status:number}[]=[];
const transport:Transport=async request=>{
  assert.ok(request.url.startsWith(root+'/'),'Refuse a request outside this run fixture.');
  inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);const start=performance.now();
  try {
    const response=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});
    const data=await response.arrayBuffer();samples.push({ms:performance.now()-start,method:request.method,status:response.status});
    return {status:response.status,headers:Object.fromEntries(response.headers.entries()),data};
  } catch(error){throw new Error('Live NAS request failed: '+(error instanceof Error?error.name:'connection failure'));}finally{inFlight--;}
};
const admin=new DavClient(config,password,transport);
const paths=Array.from({length:fixture.notes},(_,i)=>(i<1000?'flat':`notes-${i%100}`)+`/note-${i}.${i%5?'md':'txt'}`);
if(seeding){
  await writeFile(fixtureFile,JSON.stringify(fixture),{mode:0o600});
  for(const path of [prefix,fixture.path]){
    const response=await fetch(space+path,{method:'MKCOL',headers:{Authorization:authorization},redirect:'error',signal:AbortSignal.timeout(30000)});
    assert.ok([201,405].includes(response.status));await response.arrayBuffer();
  }
  await admin.ensureRoot();
  const start=performance.now();let done=0;
  const seed=async(path:string,body:string)=>{
    for(let attempt=0;;attempt++)try{const response=await admin.request('PUT',path,{'Content-Type':'application/octet-stream'},body);assert.ok([201,204].includes(response.status));return;}catch(error){if(attempt>=3)throw error;console.log(JSON.stringify({stage:'seed_retry',attempt:attempt+1}));await new Promise(resolve=>setTimeout(resolve,1000*(attempt+1)));}
  };
  await parallel(['flat','media',...Array.from({length:100},(_,i)=>`notes-${i}`)],4,path=>admin.ensureDirectory(path));
  const existing=new Set<string>();
  if(process.env.LIVE_STRESS_RESUME_SEED)await parallel(['flat','media',...Array.from({length:100},(_,i)=>`notes-${i}`)],4,async path=>{for(const entry of await admin.list(path))if(!entry.directory)existing.add(entry.path);});
  console.log(JSON.stringify({stage:'seed_checkpoint',existing:existing.size}));
  await parallel(paths,4,async path=>{
    const body='# Synthetic stress note\n'+path+'\n'+'Test content. '.repeat(path.endsWith('note-1.md')?16000:70);
    if(!existing.has(path))await seed(path,body);
    if(++done%250===0)console.log(JSON.stringify({stage:'seeding_notes',done,total:fixture.notes,elapsedSeconds:Math.round((performance.now()-start)/1000)}));
  });
  await parallel(Array.from({length:fixture.ignored},(_,i)=>`media/ignored-${i}.${i%2?'png':'pdf'}`),4,async path=>{if(!existing.has(path))await seed(path,'Ignored synthetic attachment');});
  await writeFile(fixtureFile,JSON.stringify(fixture),{mode:0o600});
  console.log(JSON.stringify({stage:'seed_complete',notes:fixture.notes,ignored:fixture.ignored,elapsedMs:Math.round(performance.now()-start),maxInFlight}));
} else {
  interface Client {local:MemoryVault;engine:SyncEngine;saved?:State;online:boolean;calls:number;dropPath?:string;inject:number[]}
  const clients:Client[]=Array.from({length:3},()=>({local:new MemoryVault(),engine:null!,online:true,calls:0,inject:[]}));
  const create=(c:Client)=>new SyncEngine(config,password,c.local,async request=>{
    c.calls++;if(!c.online)throw new Error('Synthetic client offline (no NAS request sent).');
    const status=c.inject.shift();if(status)return {status,headers:{'retry-after':'0'},data:new ArrayBuffer(0)};
    const response=await transport(request);
    if(c.dropPath&&request.method==='PUT'&&decodeURIComponent(new URL(request.url).pathname).endsWith('/'+c.dropPath)){
      c.dropPath=undefined;throw new Error('Synthetic lost acknowledgement after real NAS accepted PUT.');
    }
    return response;
  },c.saved,async state=>{c.saved=structuredClone(state);});
  for(const c of clients)c.engine=create(c);
  let stage='starting';
  const heartbeat=setInterval(()=>console.log(JSON.stringify({stage,clients:clients.map(c=>({files:c.local.files.size,phase:c.engine.progress.phase,requests:c.calls}))})),15000);heartbeat.unref();
  const measurements:Record<string,unknown>[]=[];
  const round=async(name:string,active=clients,allowErrors=false)=>{
    stage=name;
    for(const c of clients){c.calls=0;c.local.reads=0;}samples.length=0;
    const start=performance.now();await Promise.all(active.map(c=>c.engine.sync()));let recoveries=0;
    if(!allowErrors)for(let retry=0;retry<3;retry++){
      const failed=active.filter(c=>c.engine.progress.phase==='error'||c.engine.progress.phase==='retrying');if(!failed.length)break;
      recoveries+=failed.length;await new Promise(resolve=>setTimeout(resolve,2000));await Promise.all(failed.map(c=>c.engine.sync()));
    }
    if(!allowErrors)for(const c of active)assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);
    const timings=samples.map(s=>s.ms).sort((a,b)=>a-b);
    const result={name,elapsedMs:Math.round(performance.now()-start),requests:clients.map(c=>c.calls),localReads:clients.map(c=>c.local.reads),nasRequests:samples.length,p50Ms:Math.round(timings[Math.floor(timings.length*.5)]??0),p95Ms:Math.round(timings[Math.floor(timings.length*.95)]??0),nas5xx:samples.filter(s=>s.status>=500).length,recoveries,errors:active.filter(c=>c.engine.progress.phase==='error').length};
    measurements.push(result);console.log(JSON.stringify(result));
  };
  console.log(JSON.stringify({stage:'starting_real_clients',notes:fixture.notes,ignored:fixture.ignored,clients:3,maxConfiguredConcurrency:12}));
  await round('initial_three_clients');
  for(const c of clients){assert.equal(c.local.files.size,fixture.notes);assert.equal(c.engine.tree.files.size,fixture.notes);}
  await round('settle_after_initial_capability_probes');
  for(let i=0;i<3;i++){await round('warm_idle_'+i);for(const c of clients){assert.equal(c.calls,1);assert.equal(c.local.reads,0);}}
  for(let i=0;i<3;i++)for(let j=0;j<10;j++){const path=paths[1000+i*10+j]!;clients[i]!.local.set(path,`Client ${i} burst ${j}`);clients[i]!.engine.mark(path);}
  await round('thirty_concurrent_distinct_edits');await round('converge_distinct_edits');
  for(const c of clients)for(let i=0;i<3;i++)for(let j=0;j<10;j++)assert.equal(c.local.text(paths[1000+i*10+j]!),`Client ${i} burst ${j}`);
  const offline=clients[2]!;offline.online=false;
  offline.local.set(paths[1100]!,'Offline local change');offline.engine.mark(paths[1100]!);
  clients[0]!.local.set(paths[1101]!,'Online independent change');clients[0]!.engine.mark(paths[1101]!);
  await round('one_offline_client',clients,true);assert.equal(offline.engine.progress.phase,'error');
  offline.online=true;offline.engine=create(offline);await round('reconnect_after_process_restart');await round('converge_reconnected_clients');
  for(const c of clients){assert.equal(c.local.text(paths[1100]!),'Offline local change');assert.equal(c.local.text(paths[1101]!),'Online independent change');}
  for(let i=0;i<3;i++){clients[i]!.local.set(paths[1200]!,'Identical concurrent edit');clients[i]!.engine.mark(paths[1200]!);}
  await round('identical_simultaneous_edit',clients,true);await round('reconcile_identical_edit');
  for(const c of clients)assert.equal(c.engine.state.conflicts[paths[1200]!],undefined);
  const first=clients[0]!;first.local.set(paths[1201]!,'Accepted before connection loss');first.engine.mark(paths[1201]!);first.dropPath=paths[1201];
  await round('lost_response_after_real_accepted_put',[first],true);assert.equal(first.engine.progress.phase,'error');
  first.engine=create(first);await round('recover_lost_response_and_restart');
  for(const c of clients){assert.equal(c.local.text(paths[1201]!),'Accepted before connection loss');assert.equal(c.engine.state.conflicts[paths[1201]!],undefined);}
  for(let i=0;i<2;i++){clients[i]!.local.set(paths[1202]!,`Different edit from client ${i}`);clients[i]!.engine.mark(paths[1202]!);}
  await round('differing_simultaneous_edits',clients.slice(0,2),true);await round('preserve_real_conflict');
  let conflictCount=0;for(const c of clients.slice(0,2)){const conflict=c.engine.state.conflicts[paths[1202]!];if(conflict){conflictCount++;assert.ok(c.local.files.has(conflict.copyPath));}}
  assert.ok(conflictCount>=1);
  const removed=paths.slice(-40);
  await parallel(removed,4,async path=>{const r=await admin.request('DELETE',path);assert.equal(r.status,204);});
  await round('forty_remote_deletions');for(const c of clients)for(const path of removed)assert.equal(c.local.files.has(path),false);
  first.inject=[429,503];await round('synthetic_rate_limit_and_503_on_real_transport',[first]);
  await round('final_warm_idle');for(const c of clients){assert.equal(c.calls,1);assert.equal(c.local.reads,0);}
  const version=JSON.parse(await readFile('manifest.json','utf8')).version;
  const report={version,date:new Date().toISOString(),target:'Real OpenCloud NAS, one isolated development folder; three independent engine clients with in-memory local vaults',notes:fixture.notes,ignoredFiles:fixture.ignored,clients:3,maxInFlight,measurements,passed:true,limitations:['Network outage, dropped acknowledgements, 429 and 503 are injected per client; accepted writes and normal requests target the real NAS.','Engine clients are not physical mobile devices or three Obsidian UI instances.','Timings include shared network, NAS and local fixture overhead; they do not establish maximum NAS capacity.']};
  clearInterval(heartbeat);await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-stress.json',JSON.stringify(report,null,2)+'\n');console.log('PASS: live NAS scale and multi-client recovery workload.');
}
