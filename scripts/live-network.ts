/** Real NAS HTTP with controlled connection faults, isolated synthetic files. */
import assert from 'node:assert/strict';
import { mkdir,readFile,writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { SyncEngine } from '../src/engine';
import { DavClient } from '../src/dav';
import { DEFAULTS } from '../src/types';
import type { State,Transport } from '../src/types';
import { MemoryVault } from '../tests/helpers';
import { parallel } from '../src/util';
process.loadEnvFile('.env');const env=process.env;
for(const key of ['OPENCLOUD_URL','OPENCLOUD_SPACE_ID','OPENCLOUD_USERNAME','OPENCLOUD_PASSWORD','OPENCLOUD_TEST_PATH'])assert.ok(env[key]);
const prefix=env.OPENCLOUD_TEST_PATH!;assert.ok(prefix.startsWith('/OpenCloud-Sync-Development-Test'));
const remotePath=prefix+'/.network-'+Date.now(),config={...structuredClone(DEFAULTS),enabled:true,syncDeletions:true,url:env.OPENCLOUD_URL!,spaceId:env.OPENCLOUD_SPACE_ID!,username:env.OPENCLOUD_USERNAME!,remotePath};
const root=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId)+remotePath;
const statuses:Record<string,number>={},faults:Record<string,number>={};let maximum=0,inFlight=0;
const real:Transport=async request=>{
  assert.ok(request.url.startsWith(root+'/'),'Outside isolated fixture');inFlight++;maximum=Math.max(maximum,inFlight);
  try{const r=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});const data=await r.arrayBuffer();statuses[request.method+' '+r.status]=(statuses[request.method+' '+r.status]??0)+1;return {status:r.status,headers:Object.fromEntries(r.headers.entries()),data};}catch{throw Error('Controlled NAS test transport interrupted');}finally{inFlight--;}
};
const admin=new DavClient(config,env.OPENCLOUD_PASSWORD!,real);const auth='Basic '+Buffer.from(config.username+':'+env.OPENCLOUD_PASSWORD).toString('base64');
const created=await fetch(root,{method:'MKCOL',headers:{Authorization:auth},redirect:'error',signal:AbortSignal.timeout(30000)});assert.ok([201,405].includes(created.status));await created.arrayBuffer();
interface Client {local:MemoryVault;engine:SyncEngine;saved?:State;online:boolean;delay:number;calls:number}
const clients:Client[]=Array.from({length:3},(_,i)=>({local:new MemoryVault(),engine:null!,online:true,delay:i*20,calls:0}));
let dropPut=false,blockCleanup=false,dropGet=false;const relative=(url:string)=>decodeURIComponent(url.slice(root.length+1));
const make=(c:Client,index:number)=>new SyncEngine(config,env.OPENCLOUD_PASSWORD!,c.local,async request=>{
  if(!c.online){faults.offline=(faults.offline??0)+1;throw Error('Controlled offline client');}c.calls++;if(c.delay)await delay(c.delay);
  const path=relative(request.url);
  if(index===0&&blockCleanup&&request.method==='PROPFIND'&&path.startsWith('.opencloud-sync/staging/')){faults.cleanup_interrupted=(faults.cleanup_interrupted??0)+1;throw Error('Cleanup disconnected');}
  const result=await real(request);
  if(index===0&&dropPut&&request.method==='PUT'&&path.startsWith('.opencloud-sync/staging/')){dropPut=false;faults.accepted_put_response_lost=(faults.accepted_put_response_lost??0)+1;throw Error('Response lost after accepted staging PUT');}
  if(index===1&&dropGet&&request.method==='GET'&&path==='new-0.md'){dropGet=false;faults.download_response_lost=(faults.download_response_lost??0)+1;throw Error('Interrupted download body');}
  return result;
},c.saved,async state=>{c.saved=structuredClone(state);});
for(const [i,c]of clients.entries())c.engine=make(c,i);
const results:Record<string,unknown>[]=[];const start=performance.now();
async function settle(name:string,active=clients){let cycles=0;const began=performance.now();const before=clients.map(c=>c.calls);do{cycles++;await Promise.all(active.map(c=>c.engine.sync()));}while(cycles<8&&active.some(c=>c.engine.progress.phase!=='idle'));for(const c of active)assert.equal(c.engine.progress.phase,'idle',c.engine.progress.error);const row={name,elapsedMs:Math.round(performance.now()-began),cycles,requests:clients.map((c,i)=>c.calls-before[i]!),pending:clients.map(c=>c.engine.pending)};results.push(row);console.log(JSON.stringify(row));}
const paths=Array.from({length:96},(_,i)=>`Workspace/Área ${i%12}/Proyecto/2026/Nivel/Nota ${i}.md`);
try{
  await admin.ensureRoot();await parallel(paths,4,async(path)=>{await admin.ensureDirectory(path.slice(0,path.lastIndexOf('/')));const r=await admin.request('PUT',path,{},'original '+paths.indexOf(path));assert.ok([201,204].includes(r.status));});
  await settle('initial_three_real_nas_clients');for(const c of clients)assert.equal(c.local.files.size,96);
  const offline=clients[2]!;offline.online=false;offline.local.set(paths[0]!,'offline edit');offline.engine.mark(paths[0]!);
  for(const path of paths.slice(1,3)){offline.local.files.delete(path);offline.engine.mark(path);}await offline.engine.checkpoint();
  assert.ok([201,204].includes((await admin.request('PUT',paths[2]!,{},'NAS edit collides with deletion')).status));
  assert.ok([201,204].includes((await admin.request('MOVE','Workspace',{Destination:admin.url('Moved workspace'),Overwrite:'F'})).status));
  for(let i=0;i<16;i++){clients[0]!.local.set('new-'+i+'.md','new content '+i);clients[0]!.engine.mark('new-'+i+'.md');}
  dropPut=true;blockCleanup=true;dropGet=true;await Promise.all(clients.slice(0,2).map(c=>c.engine.sync()));
  assert.ok(clients[0]!.engine.state.staging!.length>0,'Interrupted staging cleanup was not persisted');assert.ok(clients[0]!.engine.progress.uploads>=12,'A failed upload blocked healthy notes');
  clients[0]!.engine.stop();await clients[0]!.engine.flush();blockCleanup=false;clients[0]!.engine=make(clients[0]!,0);
  await settle('reconnect_cleans_own_stage_and_finishes_healthy_transfers',clients.slice(0,2));
  assert.equal(clients[0]!.engine.state.staging!.length,0);
  offline.engine.stop();await offline.engine.flush();offline.engine=make(offline,2);offline.online=true;
  await settle('offline_edit_and_deletion_follow_remote_folder_move');
  const moved=(path:string)=>path.replace('Workspace/','Moved workspace/');
  assert.equal((await admin.download(moved(paths[0]!), (await admin.stat(moved(paths[0]!)))!.etag)).length,'offline edit'.length);
  assert.equal(await admin.stat(moved(paths[1]!)),null);
  const conflict=offline.engine.state.conflicts[moved(paths[2]!)];assert.ok(conflict);assert.equal(offline.local.text(conflict.copyPath),'NAS edit collides with deletion');
  await offline.engine.resolve(moved(paths[2]!),'local');assert.equal(await admin.stat(moved(paths[2]!)),null);
  await settle('resolve_conflicting_deletion_then_converge');
  for(const c of clients){assert.equal(Object.keys(c.engine.state.conflicts).length,0);for(let i=0;i<16;i++)assert.equal(c.local.text('new-'+i+'.md'),'new content '+i);assert.equal(c.local.text(moved(paths[0]!)),'offline edit');assert.equal(c.local.files.has(moved(paths[1]!)),false);assert.equal(c.local.files.has(moved(paths[2]!)),false);}
  await settle('final_warm_idle');for(const c of clients)assert.equal(c.engine.progress.requests,1);
  const report={version:JSON.parse(await readFile('manifest.json','utf8')).version,notes:96,newNotes:16,clients:3,results,injectedConnectionFaults:faults,actualNasStatuses:statuses,maximumConcurrentRequests:maximum,elapsedMs:Math.round(performance.now()-start),passed:true,limitations:['Actual NAS HTTP with independent in-memory vaults, not mobile hardware.','Connection loss and extra 0/20/40 ms client latency are deliberately injected, not observed NAS faults.','All mutations are confined to a unique hidden synthetic fixture.']};await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-network-0.1.14.json',JSON.stringify(report,null,2)+'\n');console.log('PASS: real NAS interrupted staging, independent uploads and moved offline deletions.');
}finally{for(const c of clients)c.engine.stop();const r=await admin.request('DELETE','');assert.ok([204,404].includes(r.status),'Fixture cleanup failed');console.log(JSON.stringify({isolatedFixtureCleaned:true}));}
