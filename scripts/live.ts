/** Real OpenCloud integration test. Credentials are loaded only from ignored .env. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { SyncEngine } from '../src/engine';
import { DEFAULTS } from '../src/types';
import type { Settings, State, Transport } from '../src/types';
import { DavClient } from '../src/dav';
import { parallel } from '../src/util';
import { MemoryVault, encode } from '../tests/helpers';

process.loadEnvFile('.env');
const requireEnv=(name:string):string=>{const value=process.env[name];if(!value)throw new Error(`Missing ${name} in local .env`);return value;};
const testPrefix=requireEnv('OPENCLOUD_TEST_PATH');
assert.ok(testPrefix.startsWith('/OpenCloud-Sync-Development-Test'),'Use the dedicated development test folder.');
const run='.engine-'+Date.now();
const config:Settings={...structuredClone(DEFAULTS),enabled:true,url:requireEnv('OPENCLOUD_URL'),spaceId:requireEnv('OPENCLOUD_SPACE_ID'),username:requireEnv('OPENCLOUD_USERNAME'),remotePath:testPrefix+'/'+run};
const password=requireEnv('OPENCLOUD_PASSWORD');
const auth='Basic '+Buffer.from(config.username+':'+password).toString('base64');
const space=config.url.replace(/\/+$/,'')+'/remote.php/dav/spaces/'+encodeURIComponent(config.spaceId);
for(const path of [testPrefix,testPrefix+'/'+run]) {
  const r=await fetch(space+path,{method:'MKCOL',headers:{Authorization:auth},redirect:'error'});assert.ok([201,405].includes(r.status),`Create test folder: HTTP ${r.status}`);await r.arrayBuffer();
}
const calls:{method:string;path:string;status:number}[]=[];
const transport:Transport=async request=>{
  const url=new URL(request.url);
  assert.equal(url.origin,new URL(config.url).origin);
  assert.ok(decodeURIComponent(url.pathname).includes(testPrefix+'/'+run+'/'));
  const r=await fetch(request.url,{method:request.method,headers:request.headers,body:request.body,redirect:'error'});
  const data=await r.arrayBuffer();calls.push({method:request.method,path:decodeURIComponent(url.pathname).split('/'+run+'/')[1]??'',status:r.status});
  return {status:r.status,headers:Object.fromEntries(r.headers.entries()),data};
};
const admin=new DavClient(config,password,transport);
await admin.ensureRoot();
const count=Number(process.env.LIVE_NOTE_COUNT??1000);
assert.ok(count>=1&&count<=5000);
const notePaths=Array.from({length:count},(_,i)=>`notes-${i%20}/note-${i}.md`);
console.log(`Seeding ${count} synthetic notes and 100 remote images in an isolated NAS folder...`);
const seedStart=performance.now();
await parallel(Array.from({length:20},(_,i)=>`notes-${i}`),4,path=>admin.ensureDirectory(path));
await admin.ensureDirectory('media');
await parallel(notePaths,4,async path=>{const r=await admin.request('PUT',path,{'Content-Type':'text/markdown'},'# Synthetic test note\n'+path+'\n'+'Content. '.repeat(60));assert.ok([201,204].includes(r.status));});
await parallel(Array.from({length:100},(_,i)=>`media/remote-${i}.png`),4,async path=>{const r=await admin.request('PUT',path,{'Content-Type':'image/png'},'synthetic remote image; do not download');assert.ok([201,204].includes(r.status));});
await admin.request('PUT','remote.txt',{'Content-Type':'text/plain'},'Remote TXT fixture\n');
const seedMs=performance.now()-seedStart;
console.log('Seeding complete. Testing the actual sync engine against the NAS.');
const local=new MemoryVault();let snapshot:State|undefined;
const engine=new SyncEngine(config,password,local,transport,undefined,async state=>{snapshot=structuredClone(state);});
const measurements:Record<string,unknown>[]=[];
async function runSync(name:string):Promise<void> {
  calls.length=0;local.reads=0;const start=performance.now();await engine.sync();
  assert.notEqual(engine.progress.phase,'error',engine.progress.error);
  const result={name,elapsedMs:Math.round(performance.now()-start),requests:calls.length,localReads:local.reads,uploads:engine.progress.uploads,downloads:engine.progress.downloads};
  measurements.push(result);console.log(JSON.stringify(result));
}
await runSync('initial_pull');
assert.equal(local.list().filter(f=>f.path.endsWith('.md')).length,count);assert.equal(local.text('remote.txt'),'Remote TXT fixture\n');
assert.equal(local.list().some(f=>f.path.endsWith('.png')),false);assert.equal(calls.some(c=>c.method==='GET'&&c.path.endsWith('.png')),false);
for(let i=0;i<3;i++){await runSync('unchanged_'+(i+1));assert.equal(calls.length,1);assert.equal(local.reads,0);}
local.set('notes-0/note-0.md','Local edit\n');engine.mark('notes-0/note-0.md');await runSync('local_edit');
assert.equal(new TextDecoder().decode(await admin.download('notes-0/note-0.md',(await admin.stat('notes-0/note-0.md'))!.etag)),'Local edit\n');
await admin.request('PUT','notes-1/note-1.md',{},'NAS edit\n');await runSync('remote_edit');assert.equal(local.text('notes-1/note-1.md'),'NAS edit\n');
local.set('local.txt','Local TXT fixture\n');engine.mark('local.txt');await runSync('new_local_txt');assert.ok(await admin.stat('local.txt'));
local.set('pasted.png','local pasted image',true);engine.mark('pasted.png');await runSync('embedded_image_upload');assert.ok(await admin.stat('pasted.png'));
assert.equal(calls.some(c=>c.method==='GET'&&c.path.endsWith('.png')),false);
local.set('notes-2/note-2.md','LOCAL CONFLICT\n');engine.mark('notes-2/note-2.md');await admin.request('PUT','notes-2/note-2.md',{},'REMOTE CONFLICT\n');await runSync('simultaneous_edits');
assert.equal(local.text('notes-2/note-2.md'),'LOCAL CONFLICT\n');assert.equal(local.text(engine.state.conflicts['notes-2/note-2.md']!.copyPath),'REMOTE CONFLICT\n');
await engine.resolve('notes-2/note-2.md','remote');assert.equal(local.text('notes-2/note-2.md'),'REMOTE CONFLICT\n');
await runSync('warm_after_transfers');
calls.length=0;local.reads=0;
const restarted=new SyncEngine(config,password,local,transport,snapshot,async state=>{snapshot=structuredClone(state);});
const restartStart=performance.now();await restarted.sync();assert.notEqual(restarted.progress.phase,'error',restarted.progress.error);assert.equal(calls.filter(c=>c.method==='PROPFIND'&&c.path!=='').length,0);
measurements.push({name:'restart',elapsedMs:Math.round(performance.now()-restartStart),requests:calls.length,localReads:local.reads});
const report={date:new Date().toISOString(),platform:'Node 24, real OpenCloud NAS over HTTPS; in-memory local vault',noteCount:count,remoteImages:100,seedMs:Math.round(seedMs),measurements,checks:'MD/TXT both directions; automatic image download absent; embedded image upload; conflicts; persisted cache restart',limitations:['Desktop Obsidian UI and automatic scheduling are tested separately.','This does not constitute Android or iOS hardware testing.'],passed:true};
await mkdir('artifacts',{recursive:true});await writeFile('artifacts/live-engine.json',JSON.stringify(report,null,2)+'\n');
console.log('PASS: live OpenCloud integration tests. No credentials written to artifacts.');
