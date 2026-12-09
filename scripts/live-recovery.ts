/** Real NAS I/O with explicitly injected HTTP failures; no production paths. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import { DavClient } from '../src/dav';
import { DEFAULTS } from '../src/types';
import type { State, Transport } from '../src/types';
import { MemoryVault } from '../tests/helpers';
process.loadEnvFile('.env');const e=process.env;
for(const key of ['OPENCLOUD_URL','OPENCLOUD_SPACE_ID','OPENCLOUD_USERNAME','OPENCLOUD_PASSWORD','OPENCLOUD_TEST_PATH'])assert.ok(e[key],`Missing ${key}`);
assert.ok(e.OPENCLOUD_TEST_PATH!.startsWith('/OpenCloud-Sync-Development-Test'));
const path=e.OPENCLOUD_TEST_PATH+'/.recovery-'+Date.now();
const config={...structuredClone(DEFAULTS),enabled:true,url:e.OPENCLOUD_URL!,spaceId:e.OPENCLOUD_SPACE_ID!,username:e.OPENCLOUD_USERNAME!,remotePath:path};
const auth='Basic '+Buffer.from(e.OPENCLOUD_USERNAME+':'+e.OPENCLOUD_PASSWORD).toString('base64');
const space=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId);
for(const folder of [e.OPENCLOUD_TEST_PATH!,path]){const r=await fetch(space+folder,{method:'MKCOL',headers:{Authorization:auth},redirect:'error'});assert.ok([201,405].includes(r.status));await r.arrayBuffer();}
let requests=0;const actualStatuses:Record<string,number>={};
const real:Transport=async request=>{
  assert.ok(request.url.startsWith(space+path+'/'));requests++;
  const r=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error',signal:AbortSignal.timeout(30000)});
  actualStatuses[r.status]=(actualStatuses[r.status]??0)+1;
  return {status:r.status,headers:Object.fromEntries(r.headers.entries()),data:await r.arrayBuffer()};
};
const admin=new DavClient(config,e.OPENCLOUD_PASSWORD!,real);await admin.ensureRoot();
for(let i=0;i<16;i++){const r=await admin.request('PUT',`note-${i}.txt`,{},`original ${i}`);assert.ok([201,204].includes(r.status));}
let broken=true;let injected=0;let losePut=false;let loseMove=false;
const relative=(url:string)=>decodeURIComponent(url.slice(admin.root.length+1));
const fault:Transport=async request=>{
  const file=relative(request.url);
  if(broken&&request.method==='GET'&&file==='note-0.txt'){injected++;return {status:500,headers:{'x-request-id':'injected-test-500'},data:new ArrayBuffer(0)};}
  const response=await real(request);
  if(losePut&&request.method==='PUT'&&file==='note-1.txt'){losePut=false;injected++;return {status:500,headers:{},data:new ArrayBuffer(0)};}
  if(loseMove&&request.method==='MOVE'&&relative(request.headers.Destination!)==='new.md'){loseMove=false;injected++;return {status:500,headers:{},data:new ArrayBuffer(0)};}
  return response;
};
const local=new MemoryVault();let saved:State|undefined;
let client=new SyncEngine(config,e.OPENCLOUD_PASSWORD!,local,fault,undefined,async state=>{saved=structuredClone(state);});
const start=performance.now();await client.sync();assert.equal(client.progress.phase,'retrying');assert.equal(local.files.size,15);assert.equal(client.pending,1);assert.equal(client.progress.failed,1);
console.log('PASS: one persistent injected 500 retained; 15 other NAS notes downloaded.');
broken=false;client=new SyncEngine(config,e.OPENCLOUD_PASSWORD!,local,fault,saved,async state=>{saved=structuredClone(state);});
await client.sync();assert.equal(client.progress.phase,'idle',client.progress.error);assert.equal(local.files.size,16);
local.set('note-1.txt','accepted PUT with lost acknowledgement');client.mark('note-1.txt');losePut=true;await client.sync();assert.equal(client.progress.phase,'idle',client.progress.error);assert.deepEqual(client.state.conflicts,{});
local.set('new.md','accepted MOVE with lost acknowledgement');client.mark('new.md');loseMove=true;await client.sync();assert.equal(client.progress.phase,'retrying');assert.equal(client.pending,1);
await client.sync();assert.equal(client.progress.phase,'idle',client.progress.error);assert.equal(client.pending,0);assert.deepEqual(client.state.conflicts,{});
const peerLocal=new MemoryVault();const peer=new SyncEngine(config,e.OPENCLOUD_PASSWORD!,peerLocal,real,undefined,async()=>{});await peer.sync();assert.equal(peer.progress.phase,'idle',peer.progress.error);
assert.equal(peerLocal.files.size,17);assert.equal(peerLocal.text('note-1.txt'),local.text('note-1.txt'));assert.equal(peerLocal.text('new.md'),local.text('new.md'));
await mkdir('artifacts',{recursive:true});
await writeFile('artifacts/live-recovery.json',JSON.stringify({date:new Date().toISOString(),platform:'Node 24; real OpenCloud HTTPS; two in-memory client vaults',fixture:{initialNotes:16,clients:2},injectedHttp500:injected,actualNasStatuses:actualStatuses,requests,elapsedMs:Math.round(performance.now()-start),checks:['Other files progress after a persistent per-file 500','Queued retry survives restart','Accepted PUT and MOVE with injected HTTP 500 converge without false conflicts','Second client receives all final contents'],limitations:['HTTP 500 responses in this test are deliberately injected; this does not reproduce the reported NAS error.','Not Android/iOS hardware testing.'],passed:true},null,2)+'\n');
console.log('PASS: restart, accepted writes and second-client convergence; report artifacts/live-recovery.json.');
